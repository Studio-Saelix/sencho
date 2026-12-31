/**
 * Unit tests for DockerController — validateApiData, state-safe container ops,
 * disk usage, classified resources, orphan detection, and error paths.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// ── Hoisted mocks ──────────────────────────────────────────────────────

const { mockDocker, composeDirRef, allStacksRef, unreadableRef, mockExecFileAsync, mockAssertComposeInputs, mockAuthoredFileArgs, mockAuthoredEnvArgs, MockComposeExpansionRefusal } = vi.hoisted(() => {
  class MockComposeExpansionRefusal extends Error {
    constructor(message: string) {
      super(message);
      this.name = 'ComposeExpansionRefusal';
    }
  }
  const mockDocker = {
    df: vi.fn(),
    listImages: vi.fn().mockResolvedValue([]),
    listVolumes: vi.fn().mockResolvedValue({ Volumes: [] }),
    listNetworks: vi.fn().mockResolvedValue([]),
    listContainers: vi.fn().mockResolvedValue([]),
    getContainer: vi.fn(),
    getImage: vi.fn(),
    getVolume: vi.fn(),
    getNetwork: vi.fn(),
    pruneContainers: vi.fn().mockResolvedValue({ SpaceReclaimed: 0 }),
    pruneImages: vi.fn().mockResolvedValue({ SpaceReclaimed: 0 }),
    pruneNetworks: vi.fn().mockResolvedValue({}),
    pruneVolumes: vi.fn().mockResolvedValue({ SpaceReclaimed: 0 }),
    createNetwork: vi.fn(),
    modem: { dial: vi.fn() },
  };
  return {
    mockDocker,
    composeDirRef: { current: '/test/compose' },
    allStacksRef: { current: [] as string[] },
    unreadableRef: { current: [] as string[] },
    mockExecFileAsync: vi.fn(),
    mockAssertComposeInputs: vi.fn<(opts: unknown) => Promise<void>>().mockResolvedValue(undefined),
    mockAuthoredFileArgs: vi.fn<() => string[]>(() => []),
    mockAuthoredEnvArgs: vi.fn<() => Promise<string[]>>(async () => []),
    MockComposeExpansionRefusal,
  };
});

vi.mock('../services/FileSystemService', () => ({
  FileSystemService: {
    getInstance: () => ({
      getStacks: async () => allStacksRef.current,
      getStacksStrict: async () => allStacksRef.current,
      listStacksForTeardown: async () => ({ stacks: allStacksRef.current, unreadable: unreadableRef.current }),
      getBaseDir: () => composeDirRef.current,
    }),
  },
}));

// `compose ps` composition is guarded by the alias-expansion helper, whose own
// read is covered by its tests. Here it stays out of the way, and the test
// below drives it to prove the ps path is behind it.
vi.mock('../helpers/composeExpansionGuard', () => ({
  assertComposeInputsWithinExpansionLimits: mockAssertComposeInputs,
  ComposeExpansionRefusal: MockComposeExpansionRefusal,
}));

// The ps path builds its compose prefix from these helpers; a fixed prefix lets
// the test assert the guard sees the whole invocation, not only the -f values.
vi.mock('../utils/authoredComposeArgs', () => ({
  authoredComposeFileArgs: mockAuthoredFileArgs,
  authoredComposeEnvFileArgs: mockAuthoredEnvArgs,
}));

vi.mock('../services/NodeRegistry', () => ({
  NodeRegistry: {
    getInstance: () => ({
      getDocker: () => mockDocker,
      getDefaultNodeId: () => 1,
      getComposeDir: () => composeDirRef.current,
    }),
  },
}));

// The decrypt overlays this installation recorded, as `node/stack/operation`.
const recordedOverlaysRef = vi.hoisted(() => ({ current: new Set<string>() }));

vi.mock('../services/DatabaseService', () => ({
  DatabaseService: {
    getInstance: () => ({
      hasStackDecryptOverlay: (node: number, stack: string, id: string) => recordedOverlaysRef.current.has(`${node}/${stack}/${id}`),
      getStackComposeFiles: () => [],
      getGitSource: () => undefined,
      getStackProjectEnvFiles: () => [],
    }),
  },
}));

// Prevent COMPOSE_DIR related issues
vi.mock('child_process', () => ({
  exec: vi.fn(),
  execFile: vi.fn(),
}));
vi.mock('util', () => ({
  promisify: () => mockExecFileAsync,
}));

import Docker from 'dockerode';
import DockerController, {
  PruneOwnershipUnknownError,
  selectMainWebPort,
  parseExitCode,
  isContainerFailed,
} from '../services/DockerController';
import { PrunePlanStaleError } from '../services/prunePlan';
import { errorMessageForLog } from '../utils/safeLog';
import { CacheService } from '../services/CacheService';
import { StackUpdateRecoveryService } from '../services/StackUpdateRecoveryService';
import { ServiceUpdateRecoveryService } from '../services/ServiceUpdateRecoveryService';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';

beforeEach(async () => {
  vi.clearAllMocks();
  // Container stop, restart, and removal consult the Docker endpoint guard; the
  // tests that are not about it run with it out of the way.
  const guard = await import('../helpers/dockerEndpointGuard');
  vi.spyOn(guard, 'evaluateDockerEndpointContainer').mockResolvedValue(null);
  composeDirRef.current = '/test/compose';
  unreadableRef.current = [];
  allStacksRef.current = [
    'my-stack', 'any-stack', 'alpha', 'beta', 'MyApp', 'stack-a', 'stack-b',
    'requested', 'other', 'app', 'effective-stack', 'declared-stack',
  ];
  mockExecFileAsync.mockResolvedValue({ stdout: '', stderr: '' });
  mockAuthoredFileArgs.mockReturnValue([]);
  mockAuthoredEnvArgs.mockResolvedValue([]);
  // Empty held sets by default so the held-image exclusion paths (getDiskUsage
  // with excludeHeldImages, estimateManagedReclaim) are hermetic. The
  // DatabaseService mock above exposes none of the recovery-row queries, so
  // an unspied getHeldImageIds would return null and the fail-closed
  // predicate would treat every image as held. Tests that need specific
  // holds re-spy after this beforeEach runs.
  vi.spyOn(StackUpdateRecoveryService.getInstance(), 'getHeldImageIds').mockReturnValue(new Set());
  vi.spyOn(ServiceUpdateRecoveryService.getInstance(), 'getHeldImageIds').mockReturnValue(new Set());
  vi.spyOn(fs, 'stat').mockResolvedValue({ isDirectory: () => true } as Awaited<ReturnType<typeof fs.stat>>);
});

/** Hold specific images via the stack-side recovery service for one test. */
const holdStackImages = (ids: string[]) => {
  vi.spyOn(StackUpdateRecoveryService.getInstance(), 'getHeldImageIds').mockReturnValue(new Set(ids));
};

/**
 * Answer the typed `docker system df?type=` sections (volume, container) that
 * the Resources figures and volume prune use instead of the slow full df.
 */
const mockDfSections = (sections: { volume?: object; container?: object }) => {
  mockDocker.modem.dial.mockImplementation(
    (opts: { path: string; options?: { type?: string } }, cb: (err: Error | null, data?: unknown) => void) => {
      const type = opts.options?.type;
      cb(null, type === 'volume' ? (sections.volume ?? { Volumes: [] }) : (sections.container ?? { Containers: [] }));
    },
  );
};

// ── validateApiData ────────────────────────────────────────────────────

// The remedy has to match the cause of the refusal: a name collision is fixed by
// renaming the project, a container left by a removed folder by taking it down
// once its owner is confirmed.
const renameRemedy = (project: string) =>
  `rename the Compose project "${project}" by giving one of the stacks a different project name`;
// Containers left under the project name by another stack folder: renaming that
// folder's stack changes nothing, so the containers go or this stack renames.
const leftoverRemedy = (project: string, folder: string) =>
  `remove the containers of project "${project}" that were started from ${folder}, or give this stack a different Compose project name`;
// A folder that is not a stack cannot be renamed or stopped through Sencho.
const foreignFolderRemedy = (project: string, dir: string) =>
  `give this stack a different Compose project name, or remove the containers of project "${project}" started from ${dir}`;
const TAKE_DOWN_ONCE = 'stop the stack, then take it down with volumes kept and confirm the containers it lists, '
  + 'or remove them on the host with `docker rm -f <container id>` (named volumes are kept; data inside the containers and in anonymous volumes is lost)';
const REMOVED_FOLDER_REMEDY = 'check that it does not belong to another project, whose folder Sencho may not see. '
  + `If it does, give this stack a different Compose project name. If it is this stack's own, ${TAKE_DOWN_ONCE}`;

describe('DockerController - validateApiData', () => {
  it('throws when response is a string (HTML from wrong port)', async () => {
    mockDocker.listImages.mockResolvedValue('<html>Not Docker</html>');

    const dc = DockerController.getInstance(1);
    await expect(dc.getImages()).rejects.toThrow('Invalid response from Docker API');
  });

  it('passes through valid object data', async () => {
    const imageData = [{ Id: 'sha256:abc', RepoTags: ['nginx:latest'], Size: 100 }];
    mockDocker.listImages.mockResolvedValue(imageData);

    const dc = DockerController.getInstance(1);
    const result = await dc.getImages();
    expect(result).toEqual(imageData);
  });
});

// ── State-safe container operations ────────────────────────────────────

describe('DockerController - startContainer', () => {
  it('starts a container successfully', async () => {
    const mockStart = vi.fn().mockResolvedValue(undefined);
    mockDocker.getContainer.mockReturnValue({ start: mockStart });

    const dc = DockerController.getInstance(1);
    await dc.startContainer('abc123');

    expect(mockStart).toHaveBeenCalled();
  });

  it('silently ignores 304 already-started error', async () => {
    const mockStart = vi.fn().mockRejectedValue({ statusCode: 304 });
    mockDocker.getContainer.mockReturnValue({ start: mockStart });

    const dc = DockerController.getInstance(1);
    await expect(dc.startContainer('abc123')).resolves.toBeUndefined();
  });

  it('rethrows other errors', async () => {
    const mockStart = vi.fn().mockRejectedValue(new Error('container not found'));
    mockDocker.getContainer.mockReturnValue({ start: mockStart });

    const dc = DockerController.getInstance(1);
    await expect(dc.startContainer('abc123')).rejects.toThrow('container not found');
  });
});

describe('DockerController - stopContainer', () => {
  it('stops a container successfully', async () => {
    const mockStop = vi.fn().mockResolvedValue(undefined);
    mockDocker.getContainer.mockReturnValue({ stop: mockStop });

    const dc = DockerController.getInstance(1);
    await dc.stopContainer('abc123');

    expect(mockStop).toHaveBeenCalled();
  });

  it('silently ignores 304 already-stopped error', async () => {
    const mockStop = vi.fn().mockRejectedValue({ statusCode: 304 });
    mockDocker.getContainer.mockReturnValue({ stop: mockStop });

    const dc = DockerController.getInstance(1);
    await expect(dc.stopContainer('abc123')).resolves.toBeUndefined();
  });

  it('rethrows other errors', async () => {
    const err = new Error('permission denied');
    const mockStop = vi.fn().mockRejectedValue(err);
    mockDocker.getContainer.mockReturnValue({ stop: mockStop });

    const dc = DockerController.getInstance(1);
    await expect(dc.stopContainer('abc123')).rejects.toThrow('permission denied');
  });
});

describe('DockerController - Docker endpoint guard on stop and restart', () => {
  const refusal = {
    reason: 'provider' as const,
    service: 'socket-proxy',
    message: 'Service "socket-proxy" carries the Docker connection Sencho is using.',
  };

  async function spyOnGuard(result: typeof refusal | null) {
    const guard = await import('../helpers/dockerEndpointGuard');
    return vi.spyOn(guard, 'evaluateDockerEndpointContainer').mockResolvedValue(result);
  }

  it.each(['stop', 'restart'] as const)('refuses %s of the protected container before touching Docker', async (action) => {
    const evaluate = await spyOnGuard(refusal);
    const op = vi.fn().mockResolvedValue(undefined);
    mockDocker.getContainer.mockReturnValue({ stop: op, restart: op });

    const dc = DockerController.getInstance(1);
    const call = action === 'stop' ? dc.stopContainer('abc123') : dc.restartContainer('abc123');

    await expect(call).rejects.toMatchObject({ name: 'DockerEndpointProtectedError', code: 'docker_endpoint_protected' });
    expect(evaluate).toHaveBeenCalledWith('abc123', action, expect.anything(), { allowProvider: false });
    expect(op).not.toHaveBeenCalled();
  });

  it('refuses to remove the protected container and removes the rest', async () => {
    const guard = await import('../helpers/dockerEndpointGuard');
    const guardSpy = vi.spyOn(guard, 'evaluateDockerEndpointContainer').mockImplementation(async (id: string) => (id === 'proxy' ? refusal : null));
    const remove = vi.fn().mockResolvedValue(undefined);
    mockDocker.getContainer.mockReturnValue({ remove });

    const results = await DockerController.getInstance(1).removeContainers(['proxy', 'orphan']);

    expect(results[0]).toMatchObject({ id: 'proxy', success: false, refused: true, error: refusal.message });
    expect(results[1]).toEqual({ id: 'orphan', success: true });
    expect(guardSpy).toHaveBeenCalledWith('proxy', 'stop', expect.anything(), { allowProvider: false });
    expect(remove).toHaveBeenCalledTimes(1);
  });

  it('refuses a whole batch before touching any container when one of them is protected', async () => {
    const guard = await import('../helpers/dockerEndpointGuard');
    vi.spyOn(guard, 'evaluateDockerEndpointContainer').mockImplementation(async (id: string) => (id === 'proxy' ? refusal : null));
    const stop = vi.fn().mockResolvedValue(undefined);
    mockDocker.getContainer.mockReturnValue({ stop });

    await expect(
      DockerController.getInstance(1).assertNoDockerEndpointContainers(['web', 'proxy', 'db'], 'stop'),
    ).rejects.toMatchObject({ code: 'docker_endpoint_protected' });
    expect(stop).not.toHaveBeenCalled();
  });

  it('skips the check for a caller that has just checked the whole batch', async () => {
    const evaluate = await spyOnGuard(refusal);
    const restart = vi.fn().mockResolvedValue(undefined);
    mockDocker.getContainer.mockReturnValue({ restart });

    await DockerController.getInstance(1).restartContainer('abc123', { endpointGuard: 'batch-checked' });

    expect(evaluate).not.toHaveBeenCalled();
    expect(restart).toHaveBeenCalledTimes(1);
  });

  it('runs the check for Auto-Heal and lets only the provider through, so a refusal still stops the restart', async () => {
    const evaluate = await spyOnGuard(refusal);
    const restart = vi.fn().mockResolvedValue(undefined);
    mockDocker.getContainer.mockReturnValue({ restart });

    await expect(
      DockerController.getInstance(1).restartContainer('abc123', { endpointGuard: 'allow-provider-restart' }),
    ).rejects.toMatchObject({ code: 'docker_endpoint_protected' });

    expect(evaluate).toHaveBeenCalledWith('abc123', 'restart', expect.anything(), { allowProvider: true });
    expect(restart).not.toHaveBeenCalled();
  });

  it('proceeds when the guard has no objection', async () => {
    await spyOnGuard(null);
    const stop = vi.fn().mockResolvedValue(undefined);
    mockDocker.getContainer.mockReturnValue({ stop });

    await DockerController.getInstance(1).stopContainer('abc123');

    expect(stop).toHaveBeenCalledTimes(1);
  });
});

// ── removeContainers ───────────────────────────────────────────────────

describe('DockerController - removeContainers', () => {
  it('removes multiple containers and returns results', async () => {
    const mockRemove = vi.fn().mockResolvedValue(undefined);
    mockDocker.getContainer.mockReturnValue({ remove: mockRemove });

    const dc = DockerController.getInstance(1);
    const results = await dc.removeContainers(['c1', 'c2']);

    expect(results).toEqual([
      { id: 'c1', success: true },
      { id: 'c2', success: true },
    ]);
  });

  it('returns failure result for containers that cannot be removed', async () => {
    let callCount = 0;
    mockDocker.getContainer.mockImplementation(() => ({
      remove: vi.fn().mockImplementation(() => {
        callCount++;
        if (callCount === 2) throw new Error('in use');
        return Promise.resolve();
      }),
    }));

    const dc = DockerController.getInstance(1);
    const results = await dc.removeContainers(['c1', 'c2']);

    expect(results[0]).toEqual({ id: 'c1', success: true });
    expect(results[1]).toMatchObject({ id: 'c2', success: false, error: 'in use' });
  });
});

// ── getDiskUsage ───────────────────────────────────────────────────────

describe('DockerController - getDiskUsage', () => {
  it('calculates reclaimable space correctly', async () => {
    mockDocker.df.mockResolvedValue({
      LayersSize: 800,                                  // total image-layer bytes on disk
      Images: [
        { Id: 'img1', Containers: 0, Size: 500, SharedSize: 0 },  // reclaimable (unused)
        { Id: 'img2', Containers: 1, Size: 300, SharedSize: 0 },  // not reclaimable (in use); used = 300
      ],
      Containers: [
        { State: 'running', SizeRw: 100 },              // not reclaimable (running)
        { State: 'exited', SizeRw: 200 },                // reclaimable (stopped)
      ],
      Volumes: [
        { UsageData: { RefCount: 0, Size: 400 } },      // reclaimable (unused)
        { UsageData: { RefCount: 1, Size: 300 } },      // not reclaimable (in use)
      ],
      BuildCache: [
        { ID: 'bc1', InUse: false, Size: 600 },          // reclaimable
        { ID: 'bc2', InUse: true, Size: 250 },           // not reclaimable
      ],
    });

    const dc = DockerController.getInstance(1);
    const usage = await dc.getDiskUsage();

    // 800 LayersSize - 300 used-by-in-use-image = 500 reclaimable
    expect(usage.reclaimableImages).toBe(500);
    expect(usage.reclaimableImageCount).toBe(1);
    expect(usage.reclaimableContainers).toBe(200);
    expect(usage.reclaimableVolumes).toBe(400);
    expect(usage.reclaimableBuildCache).toBe(600);
    expect(usage.reclaimableBuildCacheCount).toBe(1);
  });

  it('uses daemon-reported ImageUsage.Reclaimable when present (API v1.44+)', async () => {
    // Modern Docker daemons compute Reclaimable server-side and ship the exact
    // value `docker system df` displays. Trust it over any client-side fallback.
    mockDocker.df.mockResolvedValue({
      LayersSize: 10_000_000_000,
      ImageUsage: { Reclaimable: 7_837_305_085, TotalSize: 10_000_000_000, ActiveCount: 11, TotalCount: 33 },
      Images: [
        { Id: 'a', Containers: 0, Size: 5_000_000_000, SharedSize: 0 },  // a fallback formula would say 5G
        { Id: 'b', Containers: 1, Size: 3_000_000_000, SharedSize: 0 },
      ],
      Containers: [],
      Volumes: [],
    });

    const dc = DockerController.getInstance(1);
    const usage = await dc.getDiskUsage();

    expect(usage.reclaimableImages).toBe(7_837_305_085);
    expect(usage.reclaimableImageCount).toBe(1);
  });

  it('does not double-count shared layers across unused images', async () => {
    // Three images sharing a 400MB base layer: two unused (800MB virtual each),
    // one in-use (600MB virtual). Total on-disk: 1GB. The in-use image holds
    // its unique 200MB; pruning the two unused frees the remaining 800MB.
    // The previous formula summed VirtualSize and would have returned 1.6GB
    // (impossibly larger than LayersSize).
    mockDocker.df.mockResolvedValue({
      LayersSize: 1_000_000_000,
      Images: [
        { Id: 'a', Containers: 0, VirtualSize: 800_000_000, SharedSize: 400_000_000 },
        { Id: 'b', Containers: 0, VirtualSize: 800_000_000, SharedSize: 400_000_000 },
        { Id: 'c', Containers: 1, VirtualSize: 600_000_000, SharedSize: 400_000_000 },
      ],
      Containers: [],
      Volumes: [],
    });

    const dc = DockerController.getInstance(1);
    const usage = await dc.getDiskUsage();

    expect(usage.reclaimableImages).toBe(800_000_000);
    expect(usage.reclaimableImageCount).toBe(2);
  });

  it('skips active images only when no usable size is available', async () => {
    // Truly unaccountable image: both VirtualSize and Size are -1 / missing.
    // Skipping leaks at most one image's worth of bytes into the reclaim
    // total, but modern daemons never return this shape; the prior "always
    // skip on -1" path moved any image with SharedSize=-1 into the leak set.
    mockDocker.df.mockResolvedValue({
      LayersSize: 1000,
      Images: [
        { Id: 'known', Containers: 1, VirtualSize: 400, SharedSize: 100 },
        { Id: 'truly-lost', Containers: 1, VirtualSize: -1, Size: -1 },
      ],
      Containers: [],
      Volumes: [],
    });

    const dc = DockerController.getInstance(1);
    const usage = await dc.getDiskUsage();

    // truly-lost is unaccountable and skipped; used = 400 - 100 = 300
    expect(usage.reclaimableImages).toBe(700);
    expect(usage.reclaimableImageCount).toBe(0);
  });

  it('treats SharedSize=-1 conservatively (full Size counts as used)', async () => {
    // Older daemons may report SharedSize as -1 (unknown) while Size is
    // accurate. Treating SharedSize as 0 in that case under-reports
    // reclaimable, which is the safe direction; the prior skip-on-(-1)
    // path made the image's full Size look reclaimable.
    mockDocker.df.mockResolvedValue({
      LayersSize: 1000,
      Images: [
        { Id: 'modern', Containers: 1, Size: 400, SharedSize: 100 },
        { Id: 'no-shared-info', Containers: 1, Size: 300, SharedSize: -1 },
      ],
      Containers: [],
      Volumes: [],
    });

    const dc = DockerController.getInstance(1);
    const usage = await dc.getDiskUsage();

    // modern: used += 400 - 100 = 300
    // no-shared-info: shared treated as 0, used += 300 - 0 = 300; total = 600
    // (the old buggy formula skipped no-shared-info, leaving used=300 and
    //  reclaimable=700 — i.e. the in-use 300 bytes looked reclaimable)
    expect(usage.reclaimableImages).toBe(400);
  });

  it('handles empty arrays gracefully', async () => {
    mockDocker.df.mockResolvedValue({
      Images: [],
      Containers: [],
      Volumes: [],
    });

    const dc = DockerController.getInstance(1);
    const usage = await dc.getDiskUsage();

    expect(usage.reclaimableImages).toBe(0);
    expect(usage.reclaimableContainers).toBe(0);
    expect(usage.reclaimableVolumes).toBe(0);
  });

  it('handles missing fields gracefully', async () => {
    mockDocker.df.mockResolvedValue({});

    const dc = DockerController.getInstance(1);
    const usage = await dc.getDiskUsage();

    expect(usage.reclaimableImages).toBe(0);
    expect(usage.reclaimableContainers).toBe(0);
    expect(usage.reclaimableVolumes).toBe(0);
  });

  it('counts only prune-eligible container states (created/exited/dead)', async () => {
    // `docker container prune` removes stopped containers (created/exited/dead).
    // Paused and restarting containers survive it, so counting them would leave
    // a residue the banner can never clear no matter which prune runs.
    mockDocker.df.mockResolvedValue({
      Images: [],
      Volumes: [],
      Containers: [
        { State: 'exited', SizeRw: 200 },      // prunable
        { State: 'created', SizeRw: 50 },      // prunable
        { State: 'dead', SizeRw: 25 },         // prunable
        { State: 'paused', SizeRw: 1000 },     // survives prune
        { State: 'restarting', SizeRw: 1000 }, // survives prune
        { State: 'running', SizeRw: 1000 },    // in use
      ],
    });

    const dc = DockerController.getInstance(1);
    const usage = await dc.getDiskUsage();

    expect(usage.reclaimableContainers).toBe(275);
    expect(usage.reclaimableContainerCount).toBe(3);
  });

  it('sizes stopped containers by the writable layer (SizeRw), not SizeRootFs', async () => {
    // SizeRootFs includes the read-only image layers, which removing a
    // container never frees. A stopped container that wrote nothing reclaims 0.
    mockDocker.df.mockResolvedValue({
      Images: [],
      Volumes: [],
      Containers: [
        { State: 'exited', SizeRw: 0, SizeRootFs: 500_000_000 }, // wrote nothing
        { State: 'exited', SizeRw: 1_500, SizeRootFs: 900_000 }, // writable layer only
      ],
    });

    const dc = DockerController.getInstance(1);
    const usage = await dc.getDiskUsage();

    expect(usage.reclaimableContainers).toBe(1_500);
    expect(usage.reclaimableContainerCount).toBe(2);
  });

  it('estimateSystemReclaim returns same bytes as getDiskUsage for every target type when no images are held', async () => {
    // Scoped to the no-holds case: estimateSystemReclaim('images') now
    // excludes rollback-held images (getDiskUsage({ excludeHeldImages: true })),
    // so the equality only holds when the held set is empty (the beforeEach
    // default). The deliberate divergence with a hold present is asserted by
    // the companion test below.
    mockDocker.df.mockResolvedValue({
      LayersSize: 1_000_000_000,
      Images: [
        { Id: 'a', Containers: 0, Size: 500_000_000, SharedSize: 0 },
        { Id: 'b', Containers: 1, Size: 300_000_000, SharedSize: 0 },
      ],
      Containers: [
        { State: 'exited', SizeRw: 200 },
      ],
      Volumes: [
        { UsageData: { RefCount: 0, Size: 400 } },
      ],
    });

    const dc = DockerController.getInstance(1);
    const usage = await dc.getDiskUsage();

    // Each estimateSystemReclaim(target) must equal the corresponding
    // getDiskUsage() field. knownStackNames is unused in the fast path
    // but retained for call-site symmetry.
    const expectations: Array<[target: 'images' | 'containers' | 'volumes' | 'networks', expected: number]> = [
      ['images', usage.reclaimableImages],
      ['containers', usage.reclaimableContainers],
      ['volumes', usage.reclaimableVolumes],
      ['networks', 0],
    ];
    for (const [target, expected] of expectations) {
      const estimate = await dc.estimateSystemReclaim(target, []);
      expect(estimate.reclaimableBytes).toBe(expected);
    }

    // The fast path uses only docker.df(), never the classified-resources
    // API calls that estimateSystemReclaim previously incurred via
    // getDiskUsageClassified (listImages, listVolumes, etc.).
    expect(mockDocker.df).toHaveBeenCalledTimes(5); // 1 getDiskUsage + 4 estimateSystemReclaim
    expect(mockDocker.listImages).not.toHaveBeenCalled();
    expect(mockDocker.listVolumes).not.toHaveBeenCalled();
    expect(mockDocker.listNetworks).not.toHaveBeenCalled();
    expect(mockDocker.listContainers).not.toHaveBeenCalled();
  });

  it('estimateSystemReclaim images estimate excludes held bytes; other targets are untouched', async () => {
    // The deliberate divergence: the estimate claims "what a prune can free",
    // so the images estimate must drop the held image's unique bytes while the
    // other targets still match the raw daemon figure exactly.
    holdStackImages(['held-1']);
    mockDocker.df.mockResolvedValue({
      LayersSize: 2_000_000,
      Images: [
        { Id: 'held-1', Containers: 0, Size: 1_000, VirtualSize: 1_000, SharedSize: 0 },
        { Id: 'free-1', Containers: 0, Size: 500, VirtualSize: 500, SharedSize: 0 },
        { Id: 'used-1', Containers: 1, Size: 800, VirtualSize: 800, SharedSize: 0 },
      ],
      Containers: [
        { State: 'exited', SizeRw: 200 },
      ],
      Volumes: [
        { UsageData: { RefCount: 0, Size: 400 } },
      ],
    });

    const dc = DockerController.getInstance(1);
    const usage = await dc.getDiskUsage();

    // Base reclaimable images: LayersSize 2_000_000 minus the in-use image's
    // 800 = 1_999_200. Held unique bytes = 1_000. Estimate = 1_998_200.
    expect(usage.reclaimableImages).toBe(1_999_200);
    const estimate = await dc.estimateSystemReclaim('images', []);
    expect(estimate.reclaimableBytes).toBe(usage.reclaimableImages - 1_000);

    const containers = await dc.estimateSystemReclaim('containers', []);
    expect(containers.reclaimableBytes).toBe(usage.reclaimableContainers);
    const volumes = await dc.estimateSystemReclaim('volumes', []);
    expect(volumes.reclaimableBytes).toBe(usage.reclaimableVolumes);
    const networks = await dc.estimateSystemReclaim('networks', []);
    expect(networks.reclaimableBytes).toBe(0);
  });

  // ── held-image exclusion (excludeHeldImages) ──────────────────────────

  it('getDiskUsage default keeps rollback-held images in the reclaimable figure', async () => {
    holdStackImages(['held-1']);
    mockDocker.df.mockResolvedValue({
      ImageUsage: { Reclaimable: 1_500 },
      Images: [
        { Id: 'held-1', Containers: 0, Size: 1_000, VirtualSize: 1_000, SharedSize: 0 },
        { Id: 'free-1', Containers: 0, Size: 500, VirtualSize: 500, SharedSize: 0 },
      ],
      Volumes: [],
      Containers: [],
    });

    const dc = DockerController.getInstance(1);
    const usage = await dc.getDiskUsage();

    // Default call keeps the daemon's own figure: held images are "unused
    // Docker data" for callers whose claim is not "what a prune can free".
    expect(usage.reclaimableImages).toBe(1_500);
    expect(usage.reclaimableImageCount).toBe(2);
  });

  it('getDiskUsage with excludeHeldImages subtracts held bytes and count on the daemon-reclaimable fast path', async () => {
    holdStackImages(['held-1']);
    mockDocker.df.mockResolvedValue({
      ImageUsage: { Reclaimable: 1_500 },
      Images: [
        { Id: 'held-1', Containers: 0, Size: 1_000, VirtualSize: 1_000, SharedSize: 0 },
        { Id: 'free-1', Containers: 0, Size: 500, VirtualSize: 500, SharedSize: 0 },
      ],
      Volumes: [],
      Containers: [],
    });

    const dc = DockerController.getInstance(1);
    const usage = await dc.getDiskUsage({ excludeHeldImages: true });

    expect(usage.reclaimableImages).toBe(500);
    expect(usage.reclaimableImageCount).toBe(1);
  });

  it('getDiskUsage with excludeHeldImages subtracts held unique bytes on the LayersSize fallback path', async () => {
    holdStackImages(['held-1']);
    mockDocker.df.mockResolvedValue({
      LayersSize: 2_000,
      Images: [
        { Id: 'held-1', Containers: 0, Size: 1_000, VirtualSize: 1_000, SharedSize: 200 },
        { Id: 'free-1', Containers: 0, Size: 500, VirtualSize: 500, SharedSize: 0 },
        { Id: 'used-1', Containers: 1, Size: 800, VirtualSize: 800, SharedSize: 0 },
      ],
      Volumes: [],
      Containers: [],
    });

    const dc = DockerController.getInstance(1);
    const usage = await dc.getDiskUsage({ excludeHeldImages: true });

    // Base: LayersSize 2_000 minus the in-use image's 800 = 1_200, count 2.
    // Held unique bytes = 1_000 - 200 = 800. Excluded: 400, count 1.
    expect(usage.reclaimableImages).toBe(400);
    expect(usage.reclaimableImageCount).toBe(1);
  });

  it('getDiskUsage with excludeHeldImages clamps at zero when held bytes exceed the figure', async () => {
    holdStackImages(['held-1']);
    mockDocker.df.mockResolvedValue({
      ImageUsage: { Reclaimable: 100 },
      Images: [
        { Id: 'held-1', Containers: 0, Size: 1_000, VirtualSize: 1_000, SharedSize: 0 },
      ],
      Volumes: [],
      Containers: [],
    });

    const dc = DockerController.getInstance(1);
    const usage = await dc.getDiskUsage({ excludeHeldImages: true });

    expect(usage.reclaimableImages).toBe(0);
    expect(usage.reclaimableImageCount).toBe(0);
  });

  it('getDiskUsage with excludeHeldImages does not subtract a held image that a container references', async () => {
    holdStackImages(['held-1']);
    mockDocker.df.mockResolvedValue({
      ImageUsage: { Reclaimable: 1_500 },
      Images: [
        // Held but in use: never part of the reclaimable set, so exclusion
        // must leave both bytes and count untouched.
        { Id: 'held-1', Containers: 1, Size: 1_000, VirtualSize: 1_000, SharedSize: 0 },
        { Id: 'free-1', Containers: 0, Size: 500, VirtualSize: 500, SharedSize: 0 },
      ],
      Volumes: [],
      Containers: [],
    });

    const dc = DockerController.getInstance(1);
    const usage = await dc.getDiskUsage({ excludeHeldImages: true });

    expect(usage.reclaimableImages).toBe(1_500);
    expect(usage.reclaimableImageCount).toBe(1);
  });

  it('getDiskUsage with excludeHeldImages fails closed to zero when the held lookup fails', async () => {
    // Held state unknown: claim 0. Prune skips every image, so the figure
    // must not advertise bytes no prune can free.
    vi.spyOn(StackUpdateRecoveryService.getInstance(), 'getHeldImageIds').mockReturnValue(null);
    mockDocker.df.mockResolvedValue({
      ImageUsage: { Reclaimable: 1_500 },
      Images: [
        { Id: 'free-1', Containers: 0, Size: 1_500, VirtualSize: 1_500, SharedSize: 0 },
      ],
      Volumes: [],
      Containers: [],
    });

    const dc = DockerController.getInstance(1);
    const excluded = await dc.getDiskUsage({ excludeHeldImages: true });
    expect(excluded.reclaimableImages).toBe(0);
    expect(excluded.reclaimableImageCount).toBe(0);

    const plain = await dc.getDiskUsage();
    expect(plain.reclaimableImages).toBe(1_500);
    expect(plain.reclaimableImageCount).toBe(1);
  });

  it('getDiskUsage with excludeHeldImages claims 0 bytes when two unused images share a layer and the held lookup fails', async () => {
    // Discriminating assertion is reclaimableImages (bytes). Treating every
    // unused image as held subtracts unique bytes (500 + 500) from the
    // daemon figure (1_500) and leaves a 500-byte shared-layer residue.
    // Count already reaches 0 on that path; the figure must be 0.
    vi.spyOn(StackUpdateRecoveryService.getInstance(), 'getHeldImageIds').mockReturnValue(null);
    vi.spyOn(ServiceUpdateRecoveryService.getInstance(), 'getHeldImageIds').mockReturnValue(null);
    mockDocker.df.mockResolvedValue({
      ImageUsage: { Reclaimable: 1_500 },
      Images: [
        { Id: 'img-a', Containers: 0, Size: 1_000, VirtualSize: 1_000, SharedSize: 500 },
        { Id: 'img-b', Containers: 0, Size: 1_000, VirtualSize: 1_000, SharedSize: 500 },
      ],
      Volumes: [],
      Containers: [],
    });

    const dc = DockerController.getInstance(1);
    const excluded = await dc.getDiskUsage({ excludeHeldImages: true });
    expect(excluded.reclaimableImages).toBe(0);
    expect(excluded.reclaimableImageCount).toBe(0);

    const plain = await dc.getDiskUsage();
    expect(plain.reclaimableImages).toBe(1_500);
    expect(plain.reclaimableImageCount).toBe(2);
  });

  it('getDiskUsage with excludeHeldImages subtracts service-scoped holds too', async () => {
    // The unified predicate unions stack and service holds; a regression that
    // dropped the service arm from the figure paths would not be caught by
    // the stack-only tests.
    vi.spyOn(ServiceUpdateRecoveryService.getInstance(), 'getHeldImageIds').mockReturnValue(new Set(['held-svc']));
    mockDocker.df.mockResolvedValue({
      ImageUsage: { Reclaimable: 1_500 },
      Images: [
        { Id: 'held-svc', Containers: 0, Size: 700, VirtualSize: 700, SharedSize: 0 },
        { Id: 'free-1', Containers: 0, Size: 800, VirtualSize: 800, SharedSize: 0 },
      ],
      Volumes: [],
      Containers: [],
    });

    const dc = DockerController.getInstance(1);
    const usage = await dc.getDiskUsage({ excludeHeldImages: true });

    expect(usage.reclaimableImages).toBe(800);
    expect(usage.reclaimableImageCount).toBe(1);
  });

  it('getDiskUsage with excludeHeldImages clamps bytes but keeps the remaining count', async () => {
    // Mixed boundary: held bytes exceed the daemon figure (bytes clamp to 0)
    // while a non-held image keeps the count positive. Pins the bytes-side
    // clamp independently of the count-side one.
    holdStackImages(['held-1']);
    mockDocker.df.mockResolvedValue({
      ImageUsage: { Reclaimable: 100 },
      Images: [
        { Id: 'held-1', Containers: 0, Size: 1_000, VirtualSize: 1_000, SharedSize: 0 },
        { Id: 'free-1', Containers: 0, Size: 50, VirtualSize: 50, SharedSize: 0 },
      ],
      Volumes: [],
      Containers: [],
    });

    const dc = DockerController.getInstance(1);
    const usage = await dc.getDiskUsage({ excludeHeldImages: true });

    expect(usage.reclaimableImages).toBe(0);
    expect(usage.reclaimableImageCount).toBe(1);
  });
});

// ── pruneSystem ────────────────────────────────────────────────────────

describe('DockerController - pruneSystem', () => {
  it('prunes containers and returns reclaimed bytes', async () => {
    mockDocker.pruneContainers.mockResolvedValue({ SpaceReclaimed: 1024 });

    const dc = DockerController.getInstance(1);
    const result = await dc.pruneSystem('containers');

    expect(result).toEqual({ success: true, reclaimedBytes: 1024 });
  });

  it('prunes unused images through the verified enumeration, never the bulk API', async () => {
    mockDocker.listImages.mockResolvedValue([
      { Id: 'img-free', RepoTags: ['app:1'], Containers: 0, SharedSize: 0, Size: 2048 },
      { Id: 'img-used', RepoTags: ['app:2'], Containers: 1, SharedSize: 0, Size: 4096 },
    ]);
    const removeFn = vi.fn().mockResolvedValue(undefined);
    mockDocker.getImage.mockImplementation((_ref: string) => ({
      inspect: vi.fn().mockResolvedValue({ Id: 'img-free' }),
      remove: removeFn,
    }));

    const dc = DockerController.getInstance(1);
    const result = await dc.pruneSystem('images');

    expect(mockDocker.pruneImages).not.toHaveBeenCalled();
    expect(mockDocker.getImage).toHaveBeenCalledWith('img-free');
    expect(removeFn).toHaveBeenCalledWith({ force: false, noprune: true });
    expect(result).toMatchObject({ success: true, reclaimedBytes: 2048, reclaimedBytesUnknown: false });
  });

  it('prunes images when the engine reports Containers: -1 as unavailable', async () => {
    // Engine 28.2 and older cannot prove a container count in the image list.
    // The unforced removal is what keeps a container-referenced image safe.
    mockDocker.listImages.mockResolvedValue([
      { Id: 'img-free', RepoTags: ['app:1'], Containers: -1, SharedSize: 0, Size: 2048 },
    ]);
    const removeFn = vi.fn().mockResolvedValue(undefined);
    mockDocker.getImage.mockReturnValue({ remove: removeFn });

    const dc = DockerController.getInstance(1);
    const result = await dc.pruneSystem('images');

    expect(removeFn).toHaveBeenCalledWith({ force: false, noprune: true });
    expect(result).toMatchObject({ success: true, reclaimedBytes: 2048 });
  });

  it('prunes an unused image that carries two tags in one repository', async () => {
    // Docker refuses a non-forced ID delete while two tags reference the image,
    // even two tags in one repository. The reviewed tags but the last are
    // cleared first, then the image is deleted by its full ID.
    let images = [{
      Id: 'img-two', RepoTags: ['app:latest', 'app:1'], Containers: 0, SharedSize: 0, Size: 2048,
    }];
    mockDocker.listImages.mockImplementation(async () => structuredClone(images));
    const removes: string[] = [];
    mockDocker.getImage.mockImplementation((ref: string) => ({
      inspect: vi.fn().mockResolvedValue({ Id: 'img-two' }),
      remove: vi.fn().mockImplementation(async () => {
        removes.push(ref);
        if (ref === 'app:1') images[0] = { ...images[0], RepoTags: ['app:latest'] };
        else images = [];
      }),
    }));

    const dc = DockerController.getInstance(1);
    const result = await dc.pruneSystem('images');

    expect(removes).toEqual(['app:1', 'img-two']);
    expect(result).toMatchObject({ success: true, reclaimedBytes: 2048 });
  });

  it('excludes a container-referenced image when the count is unavailable', async () => {
    // Engine 28.2 cannot report a count. A two-tag image held by a stopped
    // container must never reach the delete, which would otherwise fail as a
    // multi-reference conflict on every scheduled run.
    mockDocker.listImages.mockResolvedValue([
      { Id: 'img-used', RepoTags: ['app:1', 'app:latest'], Containers: -1, SharedSize: 0, Size: 4096 },
      { Id: 'img-free', RepoTags: ['app:3'], Containers: -1, SharedSize: 0, Size: 2048 },
    ]);
    mockDocker.listContainers.mockResolvedValue([{ ImageID: 'img-used' }]);
    const removeFn = vi.fn().mockResolvedValue(undefined);
    mockDocker.getImage.mockReturnValue({ remove: removeFn });

    const result = await DockerController.getInstance(1).pruneSystem('images');

    expect(mockDocker.getImage).not.toHaveBeenCalledWith('img-used');
    expect(mockDocker.getImage).toHaveBeenCalledWith('img-free');
    expect(result).toMatchObject({ success: true, reclaimedBytes: 2048 });
    expect(result.failures ?? []).toEqual([]);
  });

  it('skips an image the daemon proves in use when the count was unavailable', async () => {
    // With no count, an unforced delete is the only container check. A conflict
    // that names a container is the daemon's proof of use, not a prune failure.
    mockDocker.listImages.mockResolvedValue([
      { Id: 'img-free', RepoTags: ['app:1'], Containers: -1, SharedSize: 0, Size: 2048 },
      { Id: 'img-used', RepoTags: ['app:2'], Containers: -1, SharedSize: 0, Size: 4096 },
    ]);
    mockDocker.getImage.mockImplementation((ref: string) => ({
      remove: vi.fn().mockImplementation(async () => {
        if (ref === 'img-used') {
          throw Object.assign(
            new Error('conflict: image is being used by running container abc'),
            { statusCode: 409 },
          );
        }
      }),
    }));

    const result = await DockerController.getInstance(1).pruneSystem('images');

    expect(result).toMatchObject({ success: true, reclaimedBytes: 2048 });
    expect(result.failures ?? []).toEqual([]);
  });

  it('includes label filter when provided', async () => {
    mockDocker.pruneContainers.mockResolvedValue({ SpaceReclaimed: 0 });

    const dc = DockerController.getInstance(1);
    await dc.pruneSystem('containers', 'com.example=true');

    expect(mockDocker.pruneContainers).toHaveBeenCalledWith({
      filters: { label: ['com.example=true'] },
    });
  });

  it('prunes every unused volume one by one, never the recovery repository', async () => {
    mockDfSections({ volume: { Volumes: [{ Name: 'app_data', UsageData: { RefCount: 0, Size: 4096 } }] } });
    mockDocker.listVolumes.mockResolvedValue({
      Volumes: [
        { Name: 'app_data', Labels: {}, Driver: 'local', Options: null },
        { Name: 'sencho-recovery-repo', Labels: { 'dev.sencho.recovery.repository': '1' }, Driver: 'local', Options: null },
      ],
    });
    const removed: string[] = [];
    mockDocker.getVolume.mockImplementation((name: string) => ({
      remove: vi.fn().mockImplementation(async () => { removed.push(name); }),
    }));

    const dc = DockerController.getInstance(1);
    const result = await dc.pruneSystem('volumes');

    // `dangling` lists named volumes too, as the daemon prune's `all` would.
    // The recovery repository is Sencho's own: no container mounts it, so it
    // reads as unused, and it is skipped by its label.
    expect(mockDocker.listVolumes).toHaveBeenCalledWith({ filters: { dangling: ['true'] } });
    expect(mockDocker.pruneVolumes).not.toHaveBeenCalled();
    expect(removed).toEqual(['app_data']);
    expect(result).toEqual({ success: true, reclaimedBytes: 4096 });
  });
});

// ── pruneDanglingImages ────────────────────────────────────────────────

describe('DockerController - pruneDanglingImages', () => {
  it('prunes dangling images when the engine reports Containers: -1', async () => {
    // The post-self-update cleanup runs through this path. On Engine 28.2 and
    // older it used to remove nothing and log success.
    mockDocker.listImages.mockResolvedValue([
      { Id: 'img-dangling', RepoTags: [], Containers: -1, SharedSize: 0, Size: 2000 },
    ]);
    const removeFn = vi.fn().mockResolvedValue(undefined);
    mockDocker.getImage.mockReturnValue({ remove: removeFn });

    const result = await DockerController.getInstance(1).pruneDanglingImages();

    expect(removeFn).toHaveBeenCalledWith({ force: false, noprune: true });
    expect(result).toMatchObject({ success: true, reclaimedBytes: 2000 });
  });

  it('enumerates only dangling images and returns evidenced reclaimed bytes', async () => {
    mockDocker.listImages.mockResolvedValue([
      { Id: 'img-dangling', RepoTags: [], Containers: 0, SharedSize: 0, Size: 2000 },
      { Id: 'img-tagged', RepoTags: ['app:1'], Containers: 0, SharedSize: 0, Size: 500 },
    ]);
    const removeFn = vi.fn().mockResolvedValue(undefined);
    mockDocker.getImage.mockReturnValue({ remove: removeFn });

    const dc = DockerController.getInstance(1);
    const result = await dc.pruneDanglingImages();

    // The bulk API cannot consult SelfIdentityService or holds, so every
    // dangling-image prune enumerates instead and skips Sencho's own images.
    expect(mockDocker.pruneImages).not.toHaveBeenCalled();
    expect(removeFn).toHaveBeenCalledTimes(1);
    expect(mockDocker.getImage).toHaveBeenCalledWith('img-dangling');
    // A candidate that gained a tag after the listing must not lose it.
    expect(removeFn).toHaveBeenCalledWith({ force: false, noprune: true });
    expect(result).toEqual({
      success: true,
      reclaimedBytes: 2000,
      reclaimedBytesUnknown: false,
      reclaimedBytesEstimated: true,
      failures: [],
    });
  });

  it('reports only attributable bytes when a layer is shared with a retained image', async () => {
    mockDocker.listImages.mockResolvedValue([
      { Id: 'img-dangling', RepoTags: [], Containers: 0, Size: 1000, SharedSize: 400 },
      { Id: 'img-retained', RepoTags: ['app:1'], Containers: 1, Size: 800, SharedSize: 300 },
    ]);
    mockDocker.getImage.mockReturnValue({ remove: vi.fn().mockResolvedValue(undefined) });

    const result = await DockerController.getInstance(1).pruneDanglingImages();

    // Size - SharedSize, not the full 1000-byte image size.
    expect(result).toMatchObject({
      success: true,
      reclaimedBytes: 600,
      reclaimedBytesUnknown: false,
      reclaimedBytesEstimated: true,
    });
  });

  it('reports a failed enumerated prune instead of success', async () => {
    mockDocker.listImages.mockResolvedValue([
      { Id: 'img-rejected', RepoTags: [], Containers: 0, SharedSize: 0, Size: 100 },
    ]);
    const removeFn = vi.fn().mockRejectedValue(new Error('removal refused'));
    mockDocker.getImage.mockReturnValue({ remove: removeFn });

    const dc = DockerController.getInstance(1);
    const result = await dc.pruneDanglingImages();

    expect(result.success).toBe(false);
  });
});

// ── Prune holds (): images held for a pending service-update
// recovery must never be deleted by any image-prune path. ──────────────

describe('DockerController - prune holds (isImageHeld)', () => {
  it('pruneSystem("images") enumerates and skips a held image', async () => {
    mockDocker.listImages.mockResolvedValue([
      { Id: 'img-held', RepoTags: ['app:1'], Containers: 0, SharedSize: 0, Size: 2000 },
      { Id: 'img-free', RepoTags: ['app:2'], Containers: 0, SharedSize: 0, Size: 2000 },
    ]);
    const removeFn = vi.fn().mockResolvedValue(undefined);
    mockDocker.getImage.mockImplementation(() => ({
      inspect: vi.fn().mockResolvedValue({ Id: 'img-free' }),
      remove: removeFn,
    }));

    const dc = DockerController.getInstance(1);
    const result = await dc.pruneSystem('images', undefined, (id: string) => id === 'img-held');

    expect(mockDocker.pruneImages).not.toHaveBeenCalled();
    expect(removeFn).toHaveBeenCalledTimes(1);
    expect(mockDocker.getImage).toHaveBeenCalledWith('img-free');
    expect(removeFn).toHaveBeenCalledWith({ force: false, noprune: true });
    expect(result).toMatchObject({ success: true, reclaimedBytes: 2000 });
  });

  it('pruneDanglingImages skips a held dangling image', async () => {
    mockDocker.listImages.mockResolvedValue([
      { Id: 'img-held', RepoTags: [], Containers: 0, SharedSize: 0, Size: 1000 },
      { Id: 'img-free', RepoTags: ['<none>:<none>'], Containers: 0, SharedSize: 0, Size: 1000 },
      { Id: 'img-tagged', RepoTags: ['app:1'], Containers: 0, SharedSize: 0, Size: 1000 }, // not dangling; excluded regardless of hold
    ]);
    const removeFn = vi.fn().mockResolvedValue(undefined);
    mockDocker.getImage.mockReturnValue({ remove: removeFn });

    const dc = DockerController.getInstance(1);
    const result = await dc.pruneDanglingImages((id: string) => id === 'img-held');

    expect(mockDocker.pruneImages).not.toHaveBeenCalled();
    expect(removeFn).toHaveBeenCalledTimes(1);
    expect(mockDocker.getImage).toHaveBeenCalledWith('img-free');
    expect(removeFn).toHaveBeenCalledWith({ force: false, noprune: true });
    expect(result).toMatchObject({ success: true, reclaimedBytes: 1000 });
  });

  it('passes noprune so a held untagged parent survives a child removal', async () => {
    holdStackImages(['sha256:parent']);
    let images = [
      { Id: 'sha256:parent', RepoTags: [], Containers: 0, Size: 1000, SharedSize: 0 },
      { Id: 'sha256:child', RepoTags: [], Containers: 0, Size: 500, SharedSize: 0 },
    ];
    mockDocker.listImages.mockImplementation(async () => structuredClone(images));
    const removed: string[] = [];
    mockDocker.getImage.mockImplementation((id: string) => ({
      remove: vi.fn().mockImplementation(async (opts?: { force?: boolean; noprune?: boolean }) => {
        removed.push(id);
        // A real daemon can implicitly delete an untagged parent. noprune is
        // what keeps a held parent outside the reviewed set alive.
        images = opts?.noprune
          ? images.filter((img) => img.Id !== id)
          : images.filter((img) => img.Id === 'sha256:parent');
      }),
    }));

    const result = await DockerController.getInstance(1).pruneDanglingImages();

    expect(removed).toEqual(['sha256:child']);
    expect(images.map((img) => img.Id)).toEqual(['sha256:parent']);
    expect(result.success).toBe(true);
  });

  it('holds the old provider image while an endpoint replacement is unresolved', async () => {
    const previousDataDir = process.env.DATA_DIR;
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sencho-provider-prune-'));
    process.env.DATA_DIR = dataDir;
    try {
      const operationDir = path.join(dataDir, 'endpoint-provider', 'op-1');
      await fs.mkdir(operationDir, { recursive: true });
      await fs.writeFile(
        path.join(operationDir, 'rollback.json'),
        JSON.stringify({ Image: 'sha256:old-provider' }),
        { mode: 0o600 },
      );
      mockDocker.listImages.mockResolvedValue([
        { Id: 'sha256:old-provider', RepoTags: [], Containers: 0, Size: 100, SharedSize: 0 },
        { Id: 'img-free', RepoTags: [], Containers: 0, Size: 200, SharedSize: 0 },
      ]);
      const removed: string[] = [];
      mockDocker.getImage.mockImplementation((id: string) => ({
        remove: vi.fn().mockImplementation(async () => { removed.push(id); }),
      }));

      const result = await DockerController.getInstance(1).pruneDanglingImages();

      expect(removed).toEqual(['img-free']);
      expect(result.success).toBe(true);
    } finally {
      if (previousDataDir === undefined) delete process.env.DATA_DIR;
      else process.env.DATA_DIR = previousDataDir;
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  it('pruneManagedOnly("images") re-checks isImageHeld immediately before each delete', async () => {
    mockDocker.listImages.mockResolvedValue([
      { Id: 'img-held', Containers: 0, SharedSize: 0, Size: 1000, Labels: { 'com.docker.compose.project': 'any-stack' } },
      { Id: 'img-free', Containers: 0, SharedSize: 0, Size: 1000, Labels: { 'com.docker.compose.project': 'any-stack' } },
    ]);
    mockDocker.listContainers.mockResolvedValue([]);
    const removeFn = vi.fn().mockResolvedValue(undefined);
    mockDocker.getImage.mockReturnValue({ remove: removeFn });

    const dc = DockerController.getInstance(1);
    const result = await dc.pruneManagedOnly('images', ['any-stack'], (id: string) => id === 'img-held');

    expect(removeFn).toHaveBeenCalledTimes(1);
    expect(mockDocker.getImage).toHaveBeenCalledWith('img-free');
    expect(removeFn).toHaveBeenCalledWith({ force: false, noprune: true });
    expect(result.success).toBe(true);
  });

  it('pruneSystem("images") still enumerates when no isImageHeld predicate is given', async () => {
    mockDocker.listImages.mockResolvedValue([
      { Id: 'img-free', RepoTags: ['app:1'], Containers: 0, SharedSize: 0, Size: 999 },
    ]);
    mockDocker.getImage.mockImplementation(() => ({
      inspect: vi.fn().mockResolvedValue({ Id: 'img-free' }),
      remove: vi.fn().mockResolvedValue(undefined),
    }));

    const dc = DockerController.getInstance(1);
    const result = await dc.pruneSystem('images');

    // The bulk API cannot see holds or Sencho's own images, so it is never used.
    expect(mockDocker.pruneImages).not.toHaveBeenCalled();
    expect(mockDocker.listImages).toHaveBeenCalled();
    expect(result).toMatchObject({ success: true, reclaimedBytes: 999 });
  });
});

// ── Verified image-prune races ─────────────────────────────────────────

describe('DockerController - verified image prune races', () => {
  afterEach(() => {
    // These tests install per-call implementations; clear them so later
    // suites in this file do not inherit a stale listing sequence.
    mockDocker.listImages.mockReset();
    mockDocker.getImage.mockReset();
    mockDocker.listImages.mockResolvedValue([]);
    vi.restoreAllMocks();
    vi.spyOn(StackUpdateRecoveryService.getInstance(), 'getHeldImageIds').mockReturnValue(new Set());
    vi.spyOn(ServiceUpdateRecoveryService.getInstance(), 'getHeldImageIds').mockReturnValue(new Set());
  });

  it('pruneSystem("images") refuses a candidate retagged between review and removal', async () => {
    const reviewed = { Id: 'img-retag', RepoTags: ['app:1'], Containers: 0, SharedSize: 0, Size: 1000 };
    let listings = 0;
    mockDocker.listImages.mockImplementation(async () => {
      listings += 1;
      return [listings === 1 ? reviewed : { ...reviewed, RepoTags: ['app:1', 'extra:keep'] }];
    });
    const removeFn = vi.fn().mockResolvedValue(undefined);
    mockDocker.getImage.mockReturnValue({ remove: removeFn });

    const result = await DockerController.getInstance(1).pruneSystem('images');

    // The delete is by full ID, and the changed reviewed reference set means
    // the candidate is refused rather than deleted under its new tag.
    expect(removeFn).not.toHaveBeenCalled();
    expect(result.success).toBe(false);
    expect(result.failures?.join(' ')).toMatch(/references changed/i);
  });

  it('pruneDanglingImages leaves a newly dangling image that was not reviewed', async () => {
    const reviewed = { Id: 'img-reviewed', RepoTags: [], Containers: 0, SharedSize: 0, Size: 500 };
    const late = { Id: 'img-late', RepoTags: [], Containers: 0, SharedSize: 0, Size: 900 };
    let listings = 0;
    mockDocker.listImages.mockImplementation(async () => {
      listings += 1;
      return listings === 1 ? [reviewed] : [reviewed, late];
    });
    const removed: string[] = [];
    mockDocker.getImage.mockImplementation((id: string) => ({
      remove: vi.fn().mockImplementation(async () => { removed.push(id); }),
    }));

    const result = await DockerController.getInstance(1).pruneDanglingImages();

    expect(removed).toEqual(['img-reviewed']);
    expect(result).toMatchObject({
      success: true,
      reclaimedBytes: 500,
      reclaimedBytesUnknown: false,
    });
  });

  it('pruneManagedOnly refuses a candidate that gains a rollback hold after review', async () => {
    const image = {
      Id: 'img-late-hold',
      Containers: 0,
      Size: 300,
      Labels: { 'com.docker.compose.project': 'any-stack' },
    };
    mockDocker.listImages.mockImplementation(async () => {
      // The hold is captured after the review listing and before the
      // per-candidate hold read that precedes removal.
      holdStackImages(['img-late-hold']);
      return [image];
    });
    const removeFn = vi.fn().mockResolvedValue(undefined);
    mockDocker.getImage.mockReturnValue({ remove: removeFn });

    const result = await DockerController.getInstance(1).pruneManagedOnly('images', ['any-stack']);

    expect(removeFn).not.toHaveBeenCalled();
    expect(result.success).toBe(false);
    expect(result.failures?.join(' ')).toMatch(/protected or held/i);
  });

  it('does not remove any image when the held state becomes unreadable', async () => {
    mockDocker.listImages.mockResolvedValue([
      { Id: 'img-a', RepoTags: [], Containers: 0, SharedSize: 0, Size: 100 },
    ]);
    vi.spyOn(StackUpdateRecoveryService.getInstance(), 'getHeldImageIds').mockReturnValue(null);
    const removeFn = vi.fn().mockResolvedValue(undefined);
    mockDocker.getImage.mockReturnValue({ remove: removeFn });

    const result = await DockerController.getInstance(1).pruneDanglingImages();

    expect(removeFn).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      success: false,
      reclaimedBytes: 0,
      reclaimedBytesUnknown: true,
    });
  });
});

// ── getClassifiedResources ─────────────────────────────────────────────

describe('DockerController - getClassifiedResources', () => {
  beforeEach(() => {
    CacheService.getInstance().invalidateNamespace('project-name-map');
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('classifies managed and unmanaged images', async () => {
    mockDocker.listImages.mockResolvedValue([
      { Id: 'img1', RepoTags: ['nginx:latest'], Size: 100, Containers: 1 },
      { Id: 'img2', RepoTags: ['redis:latest'], Size: 200, Containers: 1 },
      { Id: 'img3', RepoTags: ['old:v1'], Size: 50, Containers: 0 },
    ]);
    mockDocker.listContainers.mockResolvedValue([
      { ImageID: 'img1', Labels: { 'com.docker.compose.project': 'my-stack' } },
      { ImageID: 'img2', Labels: { 'com.docker.compose.project': 'unknown-stack' } },
    ]);
    mockDocker.listVolumes.mockResolvedValue({ Volumes: [] });
    mockDocker.listNetworks.mockResolvedValue([]);

    const dc = DockerController.getInstance(1);
    const result = await dc.getClassifiedResources(['my-stack']);

    const managed = result.images.find(i => i.Id === 'img1');
    expect(managed!.managedStatus).toBe('managed');
    expect(managed!.managedBy).toBe('my-stack');
    expect(managed!.usedByStacks).toEqual(['my-stack']);

    const unmanaged = result.images.find(i => i.Id === 'img2');
    expect(unmanaged!.managedStatus).toBe('unmanaged');
    expect(unmanaged!.usedByStacks).toEqual([]);

    const unused = result.images.find(i => i.Id === 'img3');
    expect(unused!.managedStatus).toBe('unused');
    expect(unused!.usedByStacks).toEqual([]);
  });

  it('uses the container list when the image count is unavailable', async () => {
    mockDocker.listImages.mockResolvedValue([
      { Id: 'img-used', RepoTags: ['app:1', 'app:latest'], Size: 100, Containers: -1 },
      { Id: 'img-free', RepoTags: ['old:v1'], Size: 50, Containers: -1 },
    ]);
    mockDocker.listContainers.mockResolvedValue([
      { ImageID: 'img-used', Labels: { 'com.docker.compose.project': 'my-stack' } },
    ]);
    mockDocker.listVolumes.mockResolvedValue({ Volumes: [] });
    mockDocker.listNetworks.mockResolvedValue([]);

    const result = await DockerController.getInstance(1).getClassifiedResources(['my-stack']);

    const used = result.images.find(i => i.Id === 'img-used');
    expect(used!.managedStatus).toBe('managed');
    expect(used!.Containers).toBe(1);
    const free = result.images.find(i => i.Id === 'img-free');
    expect(free!.managedStatus).toBe('unused');
    expect(free!.Containers).toBe(0);
  });

  it('aggregates multi-stack usedByStacks with stable sort and managedBy first entry', async () => {
    mockDocker.listImages.mockResolvedValue([
      { Id: 'img-shared', RepoTags: ['postgres:16'], Size: 100, Containers: 2 },
    ]);
    mockDocker.listContainers.mockResolvedValue([
      { ImageID: 'img-shared', Labels: { 'com.docker.compose.project': 'zeta' } },
      { ImageID: 'img-shared', Labels: { 'com.docker.compose.project': 'alpha' } },
      { ImageID: 'img-shared', Labels: { 'com.docker.compose.project': 'alpha' } },
    ]);
    mockDocker.listVolumes.mockResolvedValue({ Volumes: [] });
    mockDocker.listNetworks.mockResolvedValue([]);

    const dc = DockerController.getInstance(1);
    const result = await dc.getClassifiedResources(['alpha', 'zeta']);
    const img = result.images.find(i => i.Id === 'img-shared');

    expect(img!.usedByStacks).toEqual(['alpha', 'zeta']);
    expect(img!.managedBy).toBe('alpha');
    expect(img!.managedStatus).toBe('managed');
  });

  it('classifies system networks', async () => {
    mockDocker.listImages.mockResolvedValue([]);
    mockDocker.listContainers.mockResolvedValue([]);
    mockDocker.listVolumes.mockResolvedValue({ Volumes: [] });
    mockDocker.listNetworks.mockResolvedValue([
      { Id: 'n1', Name: 'bridge', Driver: 'bridge', Scope: 'local' },
      { Id: 'n2', Name: 'host', Driver: 'host', Scope: 'local' },
      { Id: 'n3', Name: 'none', Driver: 'null', Scope: 'local' },
      { Id: 'n4', Name: 'my-stack_default', Driver: 'bridge', Scope: 'local', Labels: { 'com.docker.compose.project': 'my-stack' } },
    ]);

    const dc = DockerController.getInstance(1);
    const result = await dc.getClassifiedResources(['my-stack']);

    expect(result.networks.filter(n => n.managedStatus === 'system')).toHaveLength(3);
    expect(result.networks.find(n => n.Name === 'my-stack_default')!.managedStatus).toBe('managed');
  });

  it('classifies managed and unmanaged volumes', async () => {
    mockDocker.listImages.mockResolvedValue([]);
    mockDocker.listContainers.mockResolvedValue([]);
    mockDocker.listNetworks.mockResolvedValue([]);
    mockDocker.listVolumes.mockResolvedValue({
      Volumes: [
        { Name: 'my-stack_data', Driver: 'local', Mountpoint: '/var/lib/docker/volumes/my-stack_data', Labels: { 'com.docker.compose.project': 'my-stack' } },
        { Name: 'random_vol', Driver: 'local', Mountpoint: '/var/lib/docker/volumes/random', Labels: {} },
      ],
    });

    const dc = DockerController.getInstance(1);
    const result = await dc.getClassifiedResources(['my-stack']);

    expect(result.volumes.find(v => v.Name === 'my-stack_data')!.managedStatus).toBe('managed');
    expect(result.volumes.find(v => v.Name === 'random_vol')!.managedStatus).toBe('unmanaged');
  });

  it('excludes an image whose only tag is a synthetic sencho-rb rollback hold', async () => {
    mockDocker.listImages.mockResolvedValue([
      { Id: 'img-hold-only', RepoTags: ['sencho-rb/abc123456789/web:hold'], Size: 50, Containers: 0 },
      { Id: 'img-normal', RepoTags: ['nginx:latest'], Size: 100, Containers: 0 },
    ]);
    mockDocker.listContainers.mockResolvedValue([]);
    mockDocker.listVolumes.mockResolvedValue({ Volumes: [] });
    mockDocker.listNetworks.mockResolvedValue([]);

    const dc = DockerController.getInstance(1);
    const result = await dc.getClassifiedResources(['my-stack']);

    expect(result.images.find(i => i.Id === 'img-hold-only')).toBeUndefined();
    expect(result.images.find(i => i.Id === 'img-normal')).toBeDefined();
  });

  it('keeps an image visible when it carries both a normal tag and a sencho-rb hold tag', async () => {
    mockDocker.listImages.mockResolvedValue([
      { Id: 'img-multi-tag', RepoTags: ['myregistry/app:1.4', 'sencho-rb/abc123456789/app:hold'], Size: 100, Containers: 0 },
    ]);
    mockDocker.listContainers.mockResolvedValue([]);
    mockDocker.listVolumes.mockResolvedValue({ Volumes: [] });
    mockDocker.listNetworks.mockResolvedValue([]);

    const dc = DockerController.getInstance(1);
    const result = await dc.getClassifiedResources(['my-stack']);

    const img = result.images.find(i => i.Id === 'img-multi-tag');
    expect(img).toBeDefined();
    expect(img!.RepoTags).toEqual(['myregistry/app:1.4', 'sencho-rb/abc123456789/app:hold']);
  });

  it('marks an image rollbackProtected with kind "stack" when StackUpdateRecoveryService holds it', async () => {
    mockDocker.listImages.mockResolvedValue([
      { Id: 'img-stack-held', RepoTags: ['myregistry/app:1.4', 'sencho-rb/abc123456789/app:hold'], Size: 100, Containers: 0 },
    ]);
    mockDocker.listContainers.mockResolvedValue([]);
    mockDocker.listVolumes.mockResolvedValue({ Volumes: [] });
    mockDocker.listNetworks.mockResolvedValue([]);
    vi.spyOn(StackUpdateRecoveryService.getInstance(), 'getHeldImageIds').mockReturnValue(new Set(['img-stack-held']));
    vi.spyOn(ServiceUpdateRecoveryService.getInstance(), 'getHeldImageIds').mockReturnValue(new Set());

    const dc = DockerController.getInstance(1);
    const result = await dc.getClassifiedResources(['my-stack']);

    const img = result.images.find(i => i.Id === 'img-stack-held');
    expect(img?.rollbackProtected).toBe(true);
    expect(img?.rollbackProtectionKind).toBe('stack');
  });

  it('marks an image rollbackProtected with kind "service" when only ServiceUpdateRecoveryService holds it', async () => {
    mockDocker.listImages.mockResolvedValue([
      { Id: 'img-service-held', RepoTags: ['myregistry/app:1.4'], Size: 100, Containers: 0 },
    ]);
    mockDocker.listContainers.mockResolvedValue([]);
    mockDocker.listVolumes.mockResolvedValue({ Volumes: [] });
    mockDocker.listNetworks.mockResolvedValue([]);
    vi.spyOn(StackUpdateRecoveryService.getInstance(), 'getHeldImageIds').mockReturnValue(new Set());
    vi.spyOn(ServiceUpdateRecoveryService.getInstance(), 'getHeldImageIds').mockReturnValue(new Set(['img-service-held']));

    const dc = DockerController.getInstance(1);
    const result = await dc.getClassifiedResources(['my-stack']);

    const img = result.images.find(i => i.Id === 'img-service-held');
    expect(img?.rollbackProtected).toBe(true);
    expect(img?.rollbackProtectionKind).toBe('service');
  });

  it('fails closed (marks every image rollbackProtected) when a held-image lookup fails', async () => {
    mockDocker.listImages.mockResolvedValue([
      { Id: 'img-unrelated', RepoTags: ['myregistry/app:1.4'], Size: 100, Containers: 0 },
    ]);
    mockDocker.listContainers.mockResolvedValue([]);
    mockDocker.listVolumes.mockResolvedValue({ Volumes: [] });
    mockDocker.listNetworks.mockResolvedValue([]);
    // getHeldImageIds returns null when its own DB lookup fails (already logs
    // internally); the badge must fail the same direction as the delete guard
    // (recoveryHeldImages.ts), not the opposite.
    vi.spyOn(StackUpdateRecoveryService.getInstance(), 'getHeldImageIds').mockReturnValue(null);
    vi.spyOn(ServiceUpdateRecoveryService.getInstance(), 'getHeldImageIds').mockReturnValue(new Set());

    const dc = DockerController.getInstance(1);
    const result = await dc.getClassifiedResources(['my-stack']);

    const img = result.images.find(i => i.Id === 'img-unrelated');
    expect(img?.rollbackProtected).toBe(true);
  });

  it('getDiskUsageClassified excludes held bytes from the reclaimable figure but keeps inventory totals', async () => {
    // The actual producer of the hero and treemap figures (GET /system/docker-df):
    // the held image's bytes and count leave reclaimableImages, while the
    // managed/unmanaged inventory totals are untouched.
    holdStackImages(['img-held']);
    mockDocker.listImages.mockResolvedValue([
      { Id: 'img-held', RepoTags: ['sencho-rb/abc123456789/web:hold'], Size: 1_000, SharedSize: 0, Containers: 0 },
      { Id: 'img-free', RepoTags: ['myregistry/app:1.4'], Size: 500, SharedSize: 0, Containers: 0 },
      { Id: 'img-used', RepoTags: ['myregistry/app:2.0'], Size: 2_000, SharedSize: 0, Containers: 1 },
      { Id: 'img-unmanaged', RepoTags: ['other/container:1'], Size: 300, SharedSize: 0, Containers: 1 },
    ]);
    mockDfSections({
      container: {
        Containers: [
          { Id: 'c1', ImageID: 'img-used', State: 'running', Labels: { 'com.docker.compose.project': 'my-stack' } },
          { Id: 'c2', ImageID: 'img-unmanaged', State: 'running', Labels: { 'com.docker.compose.project': 'other' } },
        ],
      },
    });

    const dc = DockerController.getInstance(1);
    const result = await dc.getDiskUsageClassified(['my-stack']);

    expect(result.reclaimableImages).toBe(500);
    expect(result.reclaimableImageCount).toBe(1);
    expect(result.managedImageBytes).toBe(2_000);
    expect(result.unmanagedImageBytes).toBe(300);
  });

  it('getDiskUsageClassified stays internally consistent when the held lookup fails', async () => {
    // Split-read state: the reclaimable figure and the rollback badges run
    // independent held lookups. A null stack lookup fails both sides closed,
    // so the response claims 0 reclaimable images while every classified
    // image is badged protected, never the reverse.
    vi.spyOn(StackUpdateRecoveryService.getInstance(), 'getHeldImageIds').mockReturnValue(null);
    mockDocker.listImages.mockResolvedValue([
      { Id: 'img-free', RepoTags: ['myregistry/app:1.4'], Size: 1_500, SharedSize: 0, Containers: 0 },
    ]);
    mockDfSections({});
    mockDocker.listContainers.mockResolvedValue([]);
    mockDocker.listVolumes.mockResolvedValue({ Volumes: [] });
    mockDocker.listNetworks.mockResolvedValue([]);

    const dc = DockerController.getInstance(1);
    const result = await dc.getDiskUsageClassified(['my-stack']);

    expect(result.reclaimableImages).toBe(0);
    expect(result.reclaimableImageCount).toBe(0);
    // The badge side (a separate /system/resources response) fails closed the
    // same way under the same null lookup, so the two surfaces never disagree
    // in direction.
    const classified = await dc.getClassifiedResources(['my-stack']);
    const img = classified.images.find(i => i.Id === 'img-free');
    expect(img?.rollbackProtected).toBe(true);
  });

  it('getDiskUsageClassified counts only the bytes an unused image does not share with another image', async () => {
    mockDocker.listImages.mockResolvedValue([
      { Id: 'old-a', RepoTags: ['app:1'], Size: 1_000, SharedSize: 900, Containers: 0 },
      { Id: 'old-b', RepoTags: ['app:2'], Size: 1_000, SharedSize: 800, Containers: 0 },
      { Id: 'current', RepoTags: ['app:3'], Size: 1_000, SharedSize: 900, Containers: 1 },
    ]);
    // The container section is authoritative; the summary count is not read.
    mockDfSections({ container: { Containers: [{ Id: 'c1', ImageID: 'current' }] } });

    const dc = DockerController.getInstance(1);
    const result = await dc.getDiskUsageClassified(['my-stack']);

    expect(result.reclaimableImages).toBe(100 + 200);
    expect(result.reclaimableImageCount).toBe(2);
  });

  it('getDiskUsageClassified uses the container section when the image count is unavailable', async () => {
    mockDocker.listImages.mockResolvedValue([
      { Id: 'img-used', RepoTags: ['app:1'], Size: 1_000, SharedSize: 0, Containers: -1 },
      { Id: 'img-free', RepoTags: ['app:2'], Size: 500, SharedSize: 0, Containers: -1 },
    ]);
    mockDfSections({
      container: { Containers: [{
        ImageID: 'img-used',
        Labels: { 'com.docker.compose.project': 'my-stack' },
      }] },
    });

    const result = await DockerController.getInstance(1).getDiskUsageClassified(['my-stack']);

    expect(result.reclaimableImages).toBe(500);
    expect(result.reclaimableImageCount).toBe(1);
    expect(result.managedImageBytes).toBe(1_000);
    expect(result.unmanagedImageBytes).toBe(0);
  });

  it('getDiskUsageClassified never reads the slow image section of docker df', async () => {
    mockDocker.listImages.mockResolvedValue([
      { Id: 'img-free', RepoTags: ['app:1'], Size: 100, SharedSize: 0, Containers: 0 },
    ]);
    mockDfSections({});

    const dc = DockerController.getInstance(1);
    await dc.getDiskUsageClassified(['my-stack']);

    expect(mockDocker.df).not.toHaveBeenCalled();
    const types = mockDocker.modem.dial.mock.calls.map((call) => (call[0] as { options: { type: string } }).options.type).sort();
    expect(types).toEqual(['container', 'volume']);
    expect(mockDocker.listImages).toHaveBeenCalledWith(expect.objectContaining({ 'shared-size': true }));
    expect(mockDocker.listVolumes).not.toHaveBeenCalled();
    expect(mockDocker.listContainers).not.toHaveBeenCalled();
  });

  it('getDiskUsageClassified falls back to the exact df figure when the daemon leaves shared sizes unknown', async () => {
    mockDocker.listImages.mockResolvedValue([
      { Id: 'img-free', RepoTags: ['app:1'], Size: 700, SharedSize: -1, Containers: 0 },
    ]);
    mockDocker.df.mockResolvedValue({
      ImageUsage: { Reclaimable: 650 },
      Images: [{ Id: 'img-free', Containers: 0, Size: 700, VirtualSize: 700, SharedSize: 50 }],
    });
    mockDfSections({});

    const dc = DockerController.getInstance(1);
    const result = await dc.getDiskUsageClassified(['my-stack']);

    expect(mockDocker.df).toHaveBeenCalledTimes(1);
    expect(result.reclaimableImages).toBe(650);
    expect(result.reclaimableImageCount).toBe(1);
  });

  it('getDiskUsageClassified keeps rollback-held images out of the exact fallback figure too', async () => {
    holdStackImages(['img-held']);
    mockDocker.listImages.mockResolvedValue([
      { Id: 'img-free', RepoTags: ['app:1'], Size: 700, SharedSize: -1, Containers: 0 },
      { Id: 'img-held', RepoTags: ['sencho-rb/abc123456789/web:hold'], Size: 300, SharedSize: -1, Containers: 0 },
    ]);
    mockDocker.df.mockResolvedValue({
      ImageUsage: { Reclaimable: 1_000 },
      Images: [
        { Id: 'img-free', Containers: 0, Size: 700, VirtualSize: 700, SharedSize: 0 },
        { Id: 'img-held', Containers: 0, Size: 300, VirtualSize: 300, SharedSize: 0 },
      ],
    });
    mockDfSections({});

    const dc = DockerController.getInstance(1);
    const result = await dc.getDiskUsageClassified(['my-stack']);

    expect(result.reclaimableImages).toBe(700);
    expect(result.reclaimableImageCount).toBe(1);
  });

  it('getDiskUsageClassified takes volume bytes from df usage and splits them by compose project', async () => {
    // listVolumes returns UsageData: null on real daemons, so the figure has to
    // come from df. A volume with no usage data, or -1 (not computed), counts 0.
    mockDocker.listImages.mockResolvedValue([]);
    mockDfSections({
      volume: {
        Volumes: [
          { Name: 'mine', Labels: { 'com.docker.compose.project': 'my-stack' }, UsageData: { RefCount: 1, Size: 4_000 } },
          { Name: 'theirs', Labels: { 'com.docker.compose.project': 'other' }, UsageData: { RefCount: 0, Size: 700 } },
          { Name: 'unlabelled', UsageData: { RefCount: 0, Size: 50 } },
          { Name: 'unmeasured', UsageData: { RefCount: 0, Size: -1 } },
          { Name: 'no-usage', UsageData: null },
        ],
      },
    });

    const dc = DockerController.getInstance(1);
    const result = await dc.getDiskUsageClassified(['my-stack']);

    expect(result.managedVolumeBytes).toBe(4_000);
    expect(result.unmanagedVolumeBytes).toBe(750);
    expect(result.reclaimableVolumes).toBe(750);
    expect(result.reclaimableVolumeCount).toBe(3);
  });
});

// ── buildPrunePlan Docker call budget ──────────────────────────────────

describe('DockerController - buildPrunePlan call budget', () => {
  const idleNetwork = { Id: 'net-idle', Name: 'idle_net', Driver: 'bridge', Scope: 'local', Labels: { 'com.docker.compose.project': 'my-stack' } };

  beforeEach(() => {
    mockDocker.listContainers.mockResolvedValue([]);
    mockDocker.listNetworks.mockResolvedValue([idleNetwork]);
    mockDocker.getNetwork.mockReturnValue({ inspect: vi.fn().mockResolvedValue({ Containers: {} }) });
    mockDocker.listImages.mockResolvedValue([]);
    mockDocker.listVolumes.mockResolvedValue({ Volumes: [] });
    mockDfSections({});
  });

  it('a networks-only plan skips the sized container listing and every df call', async () => {
    const dc = DockerController.getInstance(1);
    const plan = await dc.buildPrunePlan(['networks'], 'managed', ['my-stack'], 1);

    expect(plan.items.map((i) => i.id)).toEqual(['net-idle']);
    expect(mockDocker.df).not.toHaveBeenCalled();
    expect(mockDocker.modem.dial).not.toHaveBeenCalled();
    expect(mockDocker.listContainers).toHaveBeenCalledWith({ all: true, size: false });
  });

  it('a containers plan still asks the daemon for container sizes', async () => {
    mockDocker.listContainers.mockResolvedValue([
      { Id: 'c-stopped', Names: ['/old'], State: 'exited', SizeRw: 2_048, Labels: { 'com.docker.compose.project': 'my-stack' } },
    ]);

    const dc = DockerController.getInstance(1);
    const plan = await dc.buildPrunePlan(['containers'], 'managed', ['my-stack'], 1);

    expect(mockDocker.listContainers).toHaveBeenCalledWith({ all: true, size: true });
    expect(plan.items).toEqual([expect.objectContaining({ id: 'c-stopped', sizeBytes: 2_048 })]);
    expect(mockDocker.df).not.toHaveBeenCalled();
    expect(mockDocker.modem.dial).not.toHaveBeenCalled();
  });

  it('a volumes plan reads only the volume section of df, never the full snapshot', async () => {
    mockDocker.listVolumes.mockResolvedValue({ Volumes: [{
      Name: 'old-data',
      Driver: 'local',
      CreatedAt: '2026-01-01T00:00:00Z',
      Labels: { 'com.docker.compose.project': 'my-stack' },
    }] });
    mockDfSections({ volume: { Volumes: [{ Name: 'old-data', UsageData: { RefCount: 0, Size: 900 } }] } });

    const dc = DockerController.getInstance(1);
    const plan = await dc.buildPrunePlan(['volumes'], 'managed', ['my-stack'], 1);

    expect(mockDocker.df).not.toHaveBeenCalled();
    expect(mockDocker.modem.dial).toHaveBeenCalledTimes(1);
    expect(mockDocker.modem.dial.mock.calls[0][0]).toMatchObject({ path: '/system/df?', options: { type: 'volume' } });
    expect(plan.items).toEqual([expect.objectContaining({ id: 'old-data', sizeBytes: 900 })]);
  });

  it('an images plan takes shared sizes from the listing and skips df', async () => {
    mockDocker.listImages.mockResolvedValue([
      { Id: 'img-old', RepoTags: ['app:1'], Size: 1_000, SharedSize: 700, Containers: 0, Labels: { 'com.docker.compose.project': 'my-stack' } },
    ]);

    const dc = DockerController.getInstance(1);
    const plan = await dc.buildPrunePlan(['images'], 'all', ['my-stack'], 1);

    expect(mockDocker.df).not.toHaveBeenCalled();
    expect(mockDocker.listImages).toHaveBeenCalledWith(expect.objectContaining({ 'shared-size': true }));
    expect(plan.items).toEqual([expect.objectContaining({ id: 'img-old', sizeBytes: 300 })]);
  });

  it('an images plan falls back to df shared sizes when the listing leaves them unknown', async () => {
    mockDocker.listImages.mockResolvedValue([
      { Id: 'img-old', RepoTags: ['app:1'], Size: 1_000, SharedSize: -1, Containers: 0, Labels: { 'com.docker.compose.project': 'my-stack' } },
    ]);
    mockDocker.df.mockResolvedValue({ Images: [{ Id: 'img-old', SharedSize: 600 }] });

    const dc = DockerController.getInstance(1);
    const plan = await dc.buildPrunePlan(['images'], 'all', ['my-stack'], 1);

    expect(plan.items).toEqual([expect.objectContaining({ id: 'img-old', sizeBytes: 400 })]);
  });

  it('starts every idle-network inspect before any finishes, and keeps plan order and failures out', async () => {
    const nets = ['net-c', 'net-a', 'net-b', 'net-broken'];
    mockDocker.listNetworks.mockResolvedValue(
      nets.map((id) => ({ ...idleNetwork, Id: id, Name: `${id}_name` })),
    );
    const started: string[] = [];
    const finish: Record<string, () => void> = {};
    mockDocker.getNetwork.mockImplementation((id: string) => ({
      inspect: () => new Promise((resolve, reject) => {
        started.push(id);
        finish[id] = () => (id === 'net-broken' ? reject(new Error('daemon busy')) : resolve({ Containers: {} }));
      }),
    }));
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    const dc = DockerController.getInstance(1);
    const planned = dc.buildPrunePlan(['networks'], 'managed', ['my-stack'], 1);
    await vi.waitFor(() => expect(started).toHaveLength(4));
    // Resolve in reverse order: the plan must still list networks in a stable order.
    for (const id of [...nets].reverse()) finish[id]();
    const plan = await planned;

    expect(plan.items.map((i) => i.id)).toEqual(['net-a', 'net-b', 'net-c']);
  });
});

// ── pruneManagedOnly / estimateManagedReclaim (images) ─────────────────

describe('DockerController - managed image prune accounting', () => {
  // Two unused images each report a 1000-byte rolled-up Size, but 400 of those
  // bytes live in a layer shared with a third (in-use) image, so removing
  // the unused pair only frees the 600 unique bytes from each. The buggy
  // sum-of-Size accounting would have reported 2000; the fix should report
  // 1200 (600 × 2).
  const sharedLayerDfMock = {
    Images: [
      { Id: 'img-a', SharedSize: 400 },
      { Id: 'img-b', SharedSize: 400 },
      { Id: 'img-c', SharedSize: 400 },
    ],
  };
  const unusedManagedListMock = [
    { Id: 'img-a', Containers: 0, SharedSize: 0, Size: 1000, Labels: { 'com.docker.compose.project': 'any-stack' } },
    { Id: 'img-b', Containers: 0, SharedSize: 0, Size: 1000, Labels: { 'com.docker.compose.project': 'any-stack' } },
    { Id: 'img-c', Containers: 1, SharedSize: 0, Size: 800 },  // in-use; filtered by Containers===0
  ];

  it('estimateManagedReclaim counts an unavailable Containers count as unused', async () => {
    mockDocker.df.mockResolvedValue({ Images: [{ Id: 'img-a', SharedSize: 0 }] });
    mockDocker.listImages.mockResolvedValue([
      { Id: 'img-a', Containers: -1, SharedSize: 0, Size: 1000, Labels: { 'com.docker.compose.project': 'any-stack' } },
    ]);
    mockDocker.listContainers.mockResolvedValue([]);

    const dc = DockerController.getInstance(1);
    const result = await dc.estimateManagedReclaim('images', ['any-stack']);

    expect(result.reclaimableBytes).toBe(1000);
  });

  it('estimateManagedReclaim excludes an image a container references when the count is unavailable', async () => {
    mockDocker.df.mockResolvedValue({ Images: [{ Id: 'img-a', SharedSize: 0 }] });
    mockDocker.listImages.mockResolvedValue([
      { Id: 'img-a', Containers: -1, SharedSize: 0, Size: 1000, Labels: { 'com.docker.compose.project': 'any-stack' } },
    ]);
    mockDocker.listContainers.mockResolvedValue([{ ImageID: 'img-a' }]);

    const result = await DockerController.getInstance(1).estimateManagedReclaim('images', ['any-stack']);

    expect(result.reclaimableBytes).toBe(0);
  });

  it('estimateManagedReclaim subtracts SharedSize per prunable image', async () => {
    mockDocker.df.mockResolvedValue(sharedLayerDfMock);
    mockDocker.listImages.mockResolvedValue(unusedManagedListMock);
    mockDocker.listContainers.mockResolvedValue([]);

    const dc = DockerController.getInstance(1);
    const result = await dc.estimateManagedReclaim('images', ['any-stack']);

    expect(result.reclaimableBytes).toBe(1200);
  });

  it('estimateManagedReclaim skips a held image even when its compose labels match', async () => {
    // docker tag preserves labels, so a held image can carry the stack's
    // com.docker.compose.project label and would otherwise pass the
    // repo/label classifier. The held check runs before classification so
    // the estimate matches the destructive path (pruneManagedOnly).
    holdStackImages(['img-held']);
    mockDocker.df.mockResolvedValue({
      Images: [
        { Id: 'img-held', SharedSize: 0 },
        { Id: 'img-free', SharedSize: 0 },
      ],
    });
    mockDocker.listImages.mockResolvedValue([
      { Id: 'img-held', Containers: 0, SharedSize: 0, Size: 1000, Labels: { 'com.docker.compose.project': 'any-stack' } },
      { Id: 'img-free', Containers: 0, SharedSize: 0, Size: 600, Labels: { 'com.docker.compose.project': 'any-stack' } },
    ]);
    mockDocker.listContainers.mockResolvedValue([]);

    const dc = DockerController.getInstance(1);
    const result = await dc.estimateManagedReclaim('images', ['any-stack']);

    expect(result.reclaimableBytes).toBe(600);
  });

  it('estimateManagedReclaim fails closed to zero when the held lookup fails', async () => {
    vi.spyOn(StackUpdateRecoveryService.getInstance(), 'getHeldImageIds').mockReturnValue(null);
    mockDocker.df.mockResolvedValue(sharedLayerDfMock);
    mockDocker.listImages.mockResolvedValue(unusedManagedListMock);
    mockDocker.listContainers.mockResolvedValue([]);

    const dc = DockerController.getInstance(1);
    const result = await dc.estimateManagedReclaim('images', ['any-stack']);

    expect(result.reclaimableBytes).toBe(0);
  });

  it('pruneManagedOnly sums the sizes of images it actually removed', async () => {
    // A df delta can include unrelated churn, so the verified primitive only
    // counts the images whose removal it evidenced.
    mockDocker.df.mockResolvedValue({ LayersSize: 5000, Images: [] });
    mockDocker.listImages.mockResolvedValue([
      { Id: 'img-a', Containers: 0, SharedSize: 0, Size: 700, Labels: { 'com.docker.compose.project': 'any-stack' } },
      { Id: 'img-b', Containers: 0, SharedSize: 0, Size: 900, Labels: { 'com.docker.compose.project': 'any-stack' } },
    ]);
    const removeFn = vi.fn().mockResolvedValue(undefined);
    mockDocker.getImage.mockReturnValue({ remove: removeFn });

    const dc = DockerController.getInstance(1);
    const result = await dc.pruneManagedOnly('images', ['any-stack']);

    expect(result).toEqual({
      success: true,
      reclaimedBytes: 1600,
      reclaimedBytesUnknown: false,
      reclaimedBytesEstimated: true,
      failures: [],
    });
    expect(removeFn).toHaveBeenCalledTimes(2);
  });

  it('pruneManagedOnly reports unknown bytes instead of a df delta when a removed size is unavailable', async () => {
    mockDocker.listImages.mockResolvedValue([
      { Id: 'img-a', Containers: 0, SharedSize: 0, Size: 1000, Labels: { 'com.docker.compose.project': 'any-stack' } },
      { Id: 'img-b', Containers: 0, Labels: { 'com.docker.compose.project': 'any-stack' } },
    ]);
    const removeFn = vi.fn().mockResolvedValue(undefined);
    mockDocker.getImage.mockReturnValue({ remove: removeFn });

    const dc = DockerController.getInstance(1);
    const result = await dc.pruneManagedOnly('images', ['any-stack']);

    // The known image's 1000 bytes are evidenced; the missing size makes the
    // total unknown rather than claiming the 4000-byte df delta.
    expect(result).toMatchObject({
      success: true,
      reclaimedBytes: 1000,
      reclaimedBytesUnknown: true,
    });
    expect(removeFn).toHaveBeenCalledTimes(2);
  });

  it('estimateManagedReclaim under-reports when layers are shared exclusively between prunable images', async () => {
    // Two prunable images that share a 400-byte layer with no retained
    // image. Docker would free that layer once on prune (1600 bytes total:
    // each image's unique 600 plus the shared 400). The estimate formula
    // subtracts 400 from each image and reports 1200, a conservative
    // lower bound documented in the JSDoc.
    mockDocker.df.mockResolvedValue({
      Images: [
        { Id: 'img-a', SharedSize: 400 },
        { Id: 'img-b', SharedSize: 400 },
      ],
    });
    mockDocker.listImages.mockResolvedValue([
      { Id: 'img-a', Containers: 0, SharedSize: 0, Size: 1000, Labels: { 'com.docker.compose.project': 'any-stack' } },
      { Id: 'img-b', Containers: 0, SharedSize: 0, Size: 1000, Labels: { 'com.docker.compose.project': 'any-stack' } },
    ]);
    mockDocker.listContainers.mockResolvedValue([]);

    const dc = DockerController.getInstance(1);
    const result = await dc.estimateManagedReclaim('images', ['any-stack']);

    expect(result.reclaimableBytes).toBe(1200);
  });

  it('invariant: pruneManagedOnly reports >= estimateManagedReclaim on the same inputs', async () => {
    // The estimate is a conservative lower bound; the destructive path
    // reports the truth (df-delta). On any input, destructive >= estimate.
    // This locks the contract so future changes to either formula cannot
    // accidentally flip the direction.
    const dfBefore = {
      LayersSize: 5000,
      Images: [
        { Id: 'img-a', SharedSize: 400 },
        { Id: 'img-b', SharedSize: 400 },
      ],
    };
    const listImages = [
      { Id: 'img-a', Containers: 0, SharedSize: 0, Size: 1000, Labels: { 'com.docker.compose.project': 'any-stack' } },
      { Id: 'img-b', Containers: 0, SharedSize: 0, Size: 1000, Labels: { 'com.docker.compose.project': 'any-stack' } },
    ];

    // Estimate path: df called once.
    mockDocker.df.mockResolvedValueOnce(dfBefore);
    mockDocker.listImages.mockResolvedValue(listImages);
    mockDocker.listContainers.mockResolvedValue([]);
    const dc = DockerController.getInstance(1);
    const estimate = await dc.estimateManagedReclaim('images', ['any-stack']);

    // The verified destructive path does not read df at all.
    mockDocker.df.mockReset();
    mockDocker.getImage.mockReturnValue({ remove: vi.fn().mockResolvedValue(undefined) });
    const prune = await dc.pruneManagedOnly('images', ['any-stack']);

    expect(prune.reclaimedBytes).toBeGreaterThanOrEqual(estimate.reclaimableBytes);
  });

  it('treats images missing from the df map as having no shared layers', async () => {
    // df reports only img-a; img-b is omitted (stale / race / older daemon).
    // The accounting should still process img-b, defaulting its SharedSize to 0.
    mockDocker.df.mockResolvedValue({ Images: [{ Id: 'img-a', SharedSize: 400 }] });
    mockDocker.listImages.mockResolvedValue([
      { Id: 'img-a', Containers: 0, SharedSize: 0, Size: 1000, Labels: { 'com.docker.compose.project': 'any-stack' } },
      { Id: 'img-b', Containers: 0, SharedSize: 0, Size: 1000, Labels: { 'com.docker.compose.project': 'any-stack' } },
    ]);
    mockDocker.listContainers.mockResolvedValue([]);

    const dc = DockerController.getInstance(1);
    const result = await dc.estimateManagedReclaim('images', ['any-stack']);

    // img-a: 1000-400=600; img-b: 1000-0=1000; total 1600
    expect(result.reclaimableBytes).toBe(1600);
  });

  it('degrades to no-sharing assumption when df fails', async () => {
    // If df throws, the helper returns an empty map and the accounting falls
    // back to full per-image Size. This preserves prior behavior (over-report)
    // rather than failing the prune.
    mockDocker.df.mockRejectedValue(new Error('daemon df failed'));
    mockDocker.listImages.mockResolvedValue([
      { Id: 'img-a', Containers: 0, SharedSize: 0, Size: 1000, Labels: { 'com.docker.compose.project': 'any-stack' } },
      { Id: 'img-b', Containers: 0, SharedSize: 0, Size: 1000, Labels: { 'com.docker.compose.project': 'any-stack' } },
    ]);
    mockDocker.listContainers.mockResolvedValue([]);

    const dc = DockerController.getInstance(1);
    const result = await dc.estimateManagedReclaim('images', ['any-stack']);

    expect(result.reclaimableBytes).toBe(2000);
  });

  it('returns the same free image ID set from plan, estimate, and pruneManagedOnly including working-dir ownership', async () => {
    CacheService.getInstance().invalidateNamespace('project-name-map');
    const listImages = [
      {
        Id: 'img-label',
        Containers: 0,
        Size: 100,
        RepoTags: ['svc:1'],
        Labels: { 'com.docker.compose.project': 'any-stack' },
      },
      {
        Id: 'img-workdir',
        Containers: 0,
        Size: 100,
        RepoTags: ['svc2:1'],
        Labels: { 'com.docker.compose.project.working_dir': '/test/compose/any-stack' },
      },
      {
        Id: 'img-repo',
        Containers: 0,
        Size: 100,
        RepoTags: ['running-app:1'],
      },
      {
        Id: 'img-current',
        Containers: 1,
        Size: 100,
        RepoTags: ['running-app:2'],
      },
      {
        Id: 'img-foreign',
        Containers: 0,
        Size: 100,
        RepoTags: ['running-app:0'],
        Labels: { 'com.docker.compose.project': 'other-project' },
      },
    ];
    mockDocker.listImages.mockResolvedValue(listImages);
    mockDocker.listContainers.mockResolvedValue([
      {
        Id: 'c-run',
        Image: 'running-app:2',
        ImageID: 'img-current',
        Labels: { 'com.docker.compose.project': 'any-stack' },
      },
    ]);
    mockDocker.df
      .mockResolvedValue({
        Volumes: [],
        Images: listImages.map((img) => ({ Id: img.Id, SharedSize: 0, Size: img.Size })),
        LayersSize: 500,
      });
    mockDocker.getImage.mockImplementation((ref: string) => ({
      inspect: vi.fn().mockResolvedValue({ Id: ref === 'svc:1' ? 'img-label' : ref }),
      remove: vi.fn().mockResolvedValue(undefined),
    }));

    const dc = DockerController.getInstance(1);
    const plan = await dc.buildPrunePlan(['images'], 'managed', ['any-stack'], 1);
    const estimate = await dc.estimateManagedReclaim('images', ['any-stack']);
    await dc.pruneManagedOnly('images', ['any-stack']);

    const planIds = plan.items.map((i) => i.id).sort();
    // Only the image's own project label proves ownership. A repository-name
    // match and a path-only label are not ownership evidence.
    expect(planIds).toEqual(['img-label']);
    expect(estimate.reclaimableBytes).toBe(100);
    // The one owned image is deleted by ID; no other image is touched. A single
    // tag is left for the ID delete instead of being untagged.
    const removeCalls = mockDocker.getImage.mock.calls.map((c: unknown[]) => c[0]).sort();
    expect(removeCalls).toEqual(planIds);
  });
});

// ── getOrphanContainers ────────────────────────────────────────────────

describe('DockerController - managed image execution ownership refresh', () => {
  const imageId = `sha256:${'3'.repeat(64)}`;
  let dir: string;

  beforeEach(async () => {
    CacheService.getInstance().invalidateNamespace('project-name-map');
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sencho-image-owner-'));
    composeDirRef.current = dir;
    allStacksRef.current = ['requested', 'other'];
    for (const stack of allStacksRef.current) {
      await fs.mkdir(path.join(dir, stack), { recursive: true });
      await fs.writeFile(
        path.join(dir, stack, 'compose.yaml'),
        `name: ${stack}\nservices:\n  web:\n    image: alpine\n`,
      );
    }
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(dir, { recursive: true, force: true });
  });

  function managedImage(repoTags = ['app:one']) {
    return {
      Id: imageId,
      RepoTags: repoTags,
      Labels: { 'com.docker.compose.project': 'requested' },
      Containers: 0,
      Size: 50,
      SharedSize: 0,
    };
  }

  async function reviewedPlan() {
    const dc = DockerController.getInstance(1);
    const plan = await dc.buildPrunePlan(['images'], 'managed', ['requested'], 1);
    vi.spyOn(dc, 'assertPlanFresh').mockResolvedValue(plan);
    return { dc, plan };
  }

  it('removes the reviewed image by full ID and reports evidenced bytes', async () => {
    let images = [managedImage()];
    mockDocker.listImages.mockImplementation(async () => structuredClone(images));
    const removes: Array<{ name: string; force?: boolean; noprune?: boolean }> = [];
    mockDocker.getImage.mockImplementation((id: string) => ({
      remove: vi.fn().mockImplementation(async (opts?: { force?: boolean; noprune?: boolean }) => {
        removes.push({ name: id, force: opts?.force, noprune: opts?.noprune });
        images = [];
      }),
    }));

    const { dc, plan } = await reviewedPlan();
    const result = await dc.executePrunePlan(plan, ['requested']);

    // No tag is ever deleted. A multi-reference image is left for the daemon's
    // non-forced ID removal to refuse.
    expect(removes).toEqual([{ name: imageId, force: false, noprune: true }]);
    expect(result.outcomes[0]).toMatchObject({
      id: imageId,
      target: 'images',
      status: 'removed',
      sizeBytes: 50,
      sizeBytesSource: 'evidenced',
      sizeBytesEstimated: true,
    });
    expect(result.reclaimedBytes).toBe(50);
    expect(result.plannedBytes).toBe(0);
    expect(result.success).toBe(true);
    expect(result.mutated).toBe(true);
  });

  it('refuses when ownership changes before the shared live re-read', async () => {
    const images = [managedImage()];
    let listings = 0;
    mockDocker.listImages.mockImplementation(async () => {
      listings += 1;
      if (listings === 2) {
        await fs.writeFile(
          path.join(dir, 'other', 'compose.yaml'),
          'name: requested\nservices:\n  web:\n    image: alpine\n',
        );
      }
      return structuredClone(images);
    });
    const remove = vi.fn().mockResolvedValue(undefined);
    mockDocker.getImage.mockReturnValue({ remove });

    const { dc, plan } = await reviewedPlan();
    const result = await dc.executePrunePlan(plan, ['requested']);

    expect(remove).not.toHaveBeenCalled();
    expect(result.outcomes[0]).toMatchObject({
      id: imageId,
      status: 'failed',
      error: expect.stringMatching(/ownership could not be verified/i),
    });
    expect(result.success).toBe(false);
  });

  it('refuses a tag moved to a foreign image after review and never deletes the foreign image', async () => {
    const foreignId = `sha256:${'5'.repeat(64)}`;
    let images: Array<Record<string, unknown>> = [managedImage()];
    let listings = 0;
    mockDocker.listImages.mockImplementation(async () => {
      listings += 1;
      if (listings === 3) {
        images = [
          { ...managedImage([]) },
          { ...managedImage(['app:one']), Id: foreignId, Labels: { 'com.docker.compose.project': 'foreign' } },
        ];
      }
      return structuredClone(images);
    });
    const remove = vi.fn().mockResolvedValue(undefined);
    mockDocker.getImage.mockReturnValue({ remove });

    const { dc, plan } = await reviewedPlan();
    const result = await dc.executePrunePlan(plan, ['requested']);

    expect(remove).not.toHaveBeenCalled();
    expect(result.outcomes[0]).toMatchObject({
      id: imageId,
      status: 'failed',
      error: expect.stringMatching(/references changed before removal/i),
    });
    // The foreign image that received the tag is untouched.
    expect(images.some((img) => img.Id === foreignId)).toBe(true);
    expect(result.success).toBe(false);
  });

  it('refuses an image that gains a second reference after the plan', async () => {
    let images = [managedImage()];
    let listings = 0;
    mockDocker.listImages.mockImplementation(async () => {
      listings += 1;
      if (listings === 3) images = [managedImage(['app:one', 'app:late'])];
      return structuredClone(images);
    });
    const remove = vi.fn().mockResolvedValue(undefined);
    mockDocker.getImage.mockReturnValue({ remove });

    const { dc, plan } = await reviewedPlan();
    const result = await dc.executePrunePlan(plan, ['requested']);

    expect(remove).not.toHaveBeenCalled();
    expect(result.outcomes[0]).toMatchObject({
      id: imageId,
      status: 'failed',
      error: expect.stringMatching(/references changed before removal/i),
    });
    expect(result.success).toBe(false);
  });
});

describe('DockerController - getOrphanContainers', () => {
  it('returns containers whose project label is not in known stacks', async () => {
    mockDocker.listContainers.mockResolvedValue([
      { Id: 'c1', Names: ['/c1'], State: 'running', Status: 'Up', Image: 'nginx', Labels: { 'com.docker.compose.project': 'orphan-stack' } },
      { Id: 'c2', Names: ['/c2'], State: 'running', Status: 'Up', Image: 'redis', Labels: { 'com.docker.compose.project': 'known-stack' } },
    ]);

    const dc = DockerController.getInstance(1);
    const result = await dc.getOrphanContainers(['known-stack']);

    expect(result['orphan-stack']).toHaveLength(1);
    expect(result['orphan-stack'][0].Id).toBe('c1');
    expect(result['known-stack']).toBeUndefined();
  });

  it('returns empty when all containers belong to known stacks', async () => {
    mockDocker.listContainers.mockResolvedValue([
      { Id: 'c1', Names: ['/c1'], State: 'running', Status: 'Up', Image: 'nginx', Labels: { 'com.docker.compose.project': 'my-stack' } },
    ]);

    const dc = DockerController.getInstance(1);
    const result = await dc.getOrphanContainers(['my-stack']);

    expect(Object.keys(result)).toHaveLength(0);
  });
});

// ── Docker daemon unreachable ──────────────────────────────────────────

describe('DockerController - error paths', () => {
  it('propagates connection errors from Docker daemon', async () => {
    mockDocker.listContainers.mockRejectedValue(
      new Error('connect ECONNREFUSED /var/run/docker.sock')
    );

    const dc = DockerController.getInstance(1);
    await expect(dc.getOrphanContainers(['x'])).rejects.toThrow('ECONNREFUSED');
  });

  it('propagates errors from df() call', async () => {
    mockDocker.df.mockRejectedValue(new Error('daemon not running'));

    const dc = DockerController.getInstance(1);
    await expect(dc.getDiskUsage()).rejects.toThrow('daemon not running');
  });
});

// ── inspectNetwork ────────────────────────────────────────────────────

describe('DockerController - inspectNetwork', () => {
  it('returns full network details from Docker API', async () => {
    const inspectData = {
      Id: 'abc123',
      Name: 'my-network',
      Driver: 'bridge',
      Scope: 'local',
      IPAM: { Config: [{ Subnet: '172.20.0.0/16', Gateway: '172.20.0.1' }] },
      Containers: {
        'ctr1': { Name: 'web', IPv4Address: '172.20.0.2/16', MacAddress: '02:42:ac:14:00:02' },
      },
    };
    mockDocker.getNetwork.mockReturnValue({ inspect: vi.fn().mockResolvedValue(inspectData) });

    const dc = DockerController.getInstance(1);
    const result = await dc.inspectNetwork('abc123');

    expect(result).toEqual(inspectData);
    expect(mockDocker.getNetwork).toHaveBeenCalledWith('abc123');
  });

  it('propagates errors when network not found', async () => {
    mockDocker.getNetwork.mockReturnValue({
      inspect: vi.fn().mockRejectedValue(new Error('network not found')),
    });

    const dc = DockerController.getInstance(1);
    await expect(dc.inspectNetwork('nonexistent')).rejects.toThrow('network not found');
  });
});

// ── createNetwork ─────────────────────────────────────────────────────

describe('DockerController - createNetwork', () => {
  it('creates a network with valid options', async () => {
    mockDocker.createNetwork.mockResolvedValue({ id: 'new-net-123' });

    const dc = DockerController.getInstance(1);
    const result = await dc.createNetwork({ Name: 'test-network', Driver: 'bridge' });

    expect(result).toEqual({ id: 'new-net-123' });
    expect(mockDocker.createNetwork).toHaveBeenCalledWith({ Name: 'test-network', Driver: 'bridge' });
  });

  it('rejects empty network name', async () => {
    const dc = DockerController.getInstance(1);
    await expect(dc.createNetwork({ Name: '' })).rejects.toThrow('Invalid network name');
  });

  it('rejects network name with invalid characters', async () => {
    const dc = DockerController.getInstance(1);
    await expect(dc.createNetwork({ Name: '../escape' })).rejects.toThrow('Invalid network name');
  });

  it('accepts names with hyphens, underscores, and dots', async () => {
    mockDocker.createNetwork.mockResolvedValue({ id: 'ok-123' });

    const dc = DockerController.getInstance(1);
    await dc.createNetwork({ Name: 'my-net_v2.0' });

    expect(mockDocker.createNetwork).toHaveBeenCalledWith({ Name: 'my-net_v2.0' });
  });

  it('propagates Docker daemon errors', async () => {
    mockDocker.createNetwork.mockRejectedValue(new Error('network with name test already exists'));

    const dc = DockerController.getInstance(1);
    await expect(dc.createNetwork({ Name: 'test' })).rejects.toThrow('already exists');
  });

  it('rejects names starting with a dot', async () => {
    const dc = DockerController.getInstance(1);
    await expect(dc.createNetwork({ Name: '.hidden' })).rejects.toThrow('Invalid network name');
  });

  it('rejects names starting with a hyphen', async () => {
    const dc = DockerController.getInstance(1);
    await expect(dc.createNetwork({ Name: '-leading-dash' })).rejects.toThrow('Invalid network name');
  });

  it('rejects names with spaces', async () => {
    const dc = DockerController.getInstance(1);
    await expect(dc.createNetwork({ Name: 'has spaces' })).rejects.toThrow('Invalid network name');
  });

  it('rejects names with slashes (path traversal)', async () => {
    const dc = DockerController.getInstance(1);
    await expect(dc.createNetwork({ Name: 'foo/bar' })).rejects.toThrow('Invalid network name');
  });

  it('passes IPAM config through to Docker', async () => {
    mockDocker.createNetwork.mockResolvedValue({ id: 'ipam-net' });

    const dc = DockerController.getInstance(1);
    const options = {
      Name: 'ipam-test',
      Driver: 'bridge' as const,
      IPAM: { Config: [{ Subnet: '10.0.0.0/24', Gateway: '10.0.0.1' }] },
      Internal: true,
      Attachable: true,
    };
    await dc.createNetwork(options);

    expect(mockDocker.createNetwork).toHaveBeenCalledWith(options);
  });

  it('passes labels through to Docker', async () => {
    mockDocker.createNetwork.mockResolvedValue({ id: 'labeled-net' });

    const dc = DockerController.getInstance(1);
    const options = {
      Name: 'labeled',
      Labels: { env: 'test', team: 'infra' },
    };
    await dc.createNetwork(options);

    expect(mockDocker.createNetwork).toHaveBeenCalledWith(options);
  });

  it('accepts single-character name', async () => {
    mockDocker.createNetwork.mockResolvedValue({ id: 'single' });

    const dc = DockerController.getInstance(1);
    await dc.createNetwork({ Name: 'a' });

    expect(mockDocker.createNetwork).toHaveBeenCalledWith({ Name: 'a' });
  });
});

// ── inspectNetwork edge cases ─────────────────────────────────────────

describe('DockerController - inspectNetwork edge cases', () => {
  it('returns network with empty containers map', async () => {
    const inspectData = {
      Id: 'empty-net',
      Name: 'isolated',
      Driver: 'bridge',
      Containers: {},
    };
    mockDocker.getNetwork.mockReturnValue({ inspect: vi.fn().mockResolvedValue(inspectData) });

    const dc = DockerController.getInstance(1);
    const result = await dc.inspectNetwork('empty-net');

    expect(result.Containers).toEqual({});
  });

  it('returns network with multiple containers', async () => {
    const inspectData = {
      Id: 'multi-net',
      Name: 'busy-network',
      Driver: 'bridge',
      Containers: {
        'c1': { Name: 'web', IPv4Address: '172.20.0.2/16' },
        'c2': { Name: 'db', IPv4Address: '172.20.0.3/16' },
        'c3': { Name: 'cache', IPv4Address: '172.20.0.4/16' },
      },
    };
    mockDocker.getNetwork.mockReturnValue({ inspect: vi.fn().mockResolvedValue(inspectData) });

    const dc = DockerController.getInstance(1);
    const result = await dc.inspectNetwork('multi-net');

    expect(Object.keys(result.Containers ?? {})).toHaveLength(3);
  });

  it('propagates Docker daemon connection errors', async () => {
    mockDocker.getNetwork.mockReturnValue({
      inspect: vi.fn().mockRejectedValue(new Error('Cannot connect to Docker daemon')),
    });

    const dc = DockerController.getInstance(1);
    await expect(dc.inspectNetwork('any-id')).rejects.toThrow('Cannot connect to Docker daemon');
  });
});

// --- inspectImage --------------------------------------------------------------

describe('DockerController - inspectImage', () => {
  it('returns combined inspect + history payload', async () => {
    const inspectData = {
      Id: 'sha256:abc12345',
      RepoTags: ['nginx:1.27'],
      Size: 187_000_000,
      Architecture: 'amd64',
      Os: 'linux',
      Config: { Cmd: ['nginx', '-g', 'daemon off;'] },
    };
    const historyData = [
      { Id: 'layer1', Created: 1700000000, CreatedBy: '/bin/sh -c #(nop) ADD file:abc', Size: 72_000_000, Tags: null, Comment: '' },
      { Id: 'layer2', Created: 1700000010, CreatedBy: 'ENV NGINX_VERSION=1.27', Size: 0, Tags: null, Comment: '' },
    ];
    mockDocker.getImage.mockReturnValue({
      inspect: vi.fn().mockResolvedValue(inspectData),
      history: vi.fn().mockResolvedValue(historyData),
    });

    const dc = DockerController.getInstance(1);
    const result = await dc.inspectImage('sha256:abc12345');

    expect(result.inspect).toEqual(inspectData);
    expect(result.history).toEqual(historyData);
    expect(mockDocker.getImage).toHaveBeenCalledWith('sha256:abc12345');
  });

  // Docker's router decodes the path before parsing the reference, so the
  // client must not pre-encode it. Pin both requests the controller issues.
  it('sends a percent-encoded image reference unchanged on both request paths', async () => {
    const image = 'user:Ab%2fSuperSecret:x@registry.example.com/app:latest';
    const client = new Docker({ socketPath: '/nonexistent/docker.sock' });
    const paths: string[] = [];
    const dial = vi.spyOn(client.modem, 'dial').mockImplementation(((
      opts: { path: string },
      callback: (err: Error | null, data?: unknown) => void,
    ) => {
      paths.push(opts.path);
      callback(null, opts.path.endsWith('/history') ? [] : { Id: 'sha256:abc' });
    }) as unknown as typeof client.modem.dial);
    mockDocker.getImage.mockImplementationOnce((id: string) => client.getImage(id));

    const dc = DockerController.getInstance(1);
    await dc.inspectImage(image);

    expect(mockDocker.getImage).toHaveBeenCalledWith(image);
    expect(paths).toEqual([`/images/${image}/json`, `/images/${image}/history`]);
    dial.mockRestore();
  });

  it('propagates a history failure to the same caller as an inspect failure', async () => {
    const image = 'user:Ab%2fSuperSecret:x@registry.example.com/app:latest';
    const client = new Docker({ socketPath: '/nonexistent/docker.sock' });
    const dial = vi.spyOn(client.modem, 'dial').mockImplementation(((
      opts: { path: string },
      callback: (err: Error | null, data?: unknown) => void,
    ) => {
      if (opts.path.endsWith('/history')) callback(new Error('history failed'));
      else callback(null, { Id: 'sha256:abc' });
    }) as unknown as typeof client.modem.dial);
    mockDocker.getImage.mockImplementationOnce((id: string) => client.getImage(id));

    const dc = DockerController.getInstance(1);
    await expect(dc.inspectImage(image)).rejects.toThrow('history failed');
    dial.mockRestore();
  });

  // Docker's daemon can echo a credential that contains the redaction marker.
  // Both requests in the shared Promise.all reach the collector's warning, so
  // either rejection has to format to a credential-free message.
  it.each([
    {
      name: 'inspect with a known suffix',
      failSuffix: '/json',
      body: '(HTTP code 400) unexpected - invalid reference format: repository name ([redacted]SuperSecret) must be lowercase ',
      keepsReason: true,
    },
    {
      name: 'history with a known suffix',
      failSuffix: '/history',
      body: '(HTTP code 400) unexpected - invalid reference format: repository name ([redacted]SuperSecret) must be lowercase ',
      keepsReason: true,
    },
    {
      name: 'inspect with no suffix',
      failSuffix: '/json',
      body: 'invalid reference format: repository name ([redacted])SuperSecret)',
      keepsReason: false,
    },
    {
      name: 'history with no suffix',
      failSuffix: '/history',
      body: 'invalid reference format: repository name ([redacted])SuperSecret)',
      keepsReason: false,
    },
  ])('propagates a marker-bearing %s failure for the formatter to redact', async ({ failSuffix, body, keepsReason }) => {
    const image = 'user:Ab/[redacted])SuperSecret:x@registry.example.com/app:latest';
    const client = new Docker({ socketPath: '/nonexistent/docker.sock' });
    const dial = vi.spyOn(client.modem, 'dial').mockImplementation(((
      opts: { path: string },
      callback: (err: Error | null, data?: unknown) => void,
    ) => {
      if (opts.path.endsWith(failSuffix)) {
        callback(new Error(body));
      } else {
        callback(null, opts.path.endsWith('/history') ? [] : { Id: 'sha256:abc' });
      }
    }) as unknown as typeof client.modem.dial);
    mockDocker.getImage.mockImplementationOnce((id: string) => client.getImage(id));

    const dc = DockerController.getInstance(1);
    const failure = await dc.inspectImage(image).then(() => null, (error: unknown) => error);
    expect(failure).toBeInstanceOf(Error);
    const logged = errorMessageForLog(failure, { imageRef: image });

    expect(logged).not.toContain('SuperSecret');
    expect(logged).toContain('repository name ([redacted])');
    if (keepsReason) expect(logged).toContain('must be lowercase');
    dial.mockRestore();
  });

  it('propagates 404 from Dockerode when image is missing', async () => {
    mockDocker.getImage.mockReturnValue({
      inspect: vi.fn().mockRejectedValue(Object.assign(new Error('No such image: missing'), { statusCode: 404 })),
      history: vi.fn().mockResolvedValue([]),
    });

    const dc = DockerController.getInstance(1);
    await expect(dc.inspectImage('missing')).rejects.toThrow('No such image');
  });

  it('returns empty history when an image has none', async () => {
    mockDocker.getImage.mockReturnValue({
      inspect: vi.fn().mockResolvedValue({ Id: 'sha256:empty', Size: 0 }),
      history: vi.fn().mockResolvedValue([]),
    });

    const dc = DockerController.getInstance(1);
    const result = await dc.inspectImage('sha256:empty');

    expect(result.history).toEqual([]);
    expect(result.inspect.Id).toBe('sha256:empty');
  });
});

// --- resolveImageId --------------------------------------------------------------

describe('DockerController - resolveImageId', () => {
  it('returns the canonical full Id from docker.getImage(id).inspect()', async () => {
    mockDocker.getImage.mockReturnValue({
      inspect: vi.fn().mockResolvedValue({ Id: 'sha256:' + 'a'.repeat(64) }),
    });

    const dc = DockerController.getInstance(1);
    const result = await dc.resolveImageId('a'.repeat(12));

    expect(result).toBe('sha256:' + 'a'.repeat(64));
    expect(mockDocker.getImage).toHaveBeenCalledWith('a'.repeat(12));
  });

  it('returns null on a 404 from Docker', async () => {
    mockDocker.getImage.mockReturnValue({
      inspect: vi.fn().mockRejectedValue(Object.assign(new Error('No such image'), { statusCode: 404 })),
    });

    const dc = DockerController.getInstance(1);
    expect(await dc.resolveImageId('missing')).toBeNull();
  });

  it('rethrows a non-404 Docker error', async () => {
    mockDocker.getImage.mockReturnValue({
      inspect: vi.fn().mockRejectedValue(Object.assign(new Error('docker daemon unreachable'), { statusCode: 500 })),
    });

    const dc = DockerController.getInstance(1);
    await expect(dc.resolveImageId('sha256:abc')).rejects.toThrow('docker daemon unreachable');
  });
});

// --- label / image inspection for the label inventory --------------------------

describe('DockerController - inspectImageLabels', () => {
  it('returns the image label map', async () => {
    mockDocker.getImage.mockReturnValue({
      inspect: vi.fn().mockResolvedValue({ Config: { Labels: { 'org.opencontainers.image.title': 'Plex' } } }),
    });
    const dc = DockerController.getInstance(1);
    const result = await dc.inspectImageLabels('sha256:img');
    expect(result).toEqual({ labels: { 'org.opencontainers.image.title': 'Plex' } });
    expect(mockDocker.getImage).toHaveBeenCalledWith('sha256:img');
  });

  it('returns null (not a silent empty map) and logs when the image inspect fails', async () => {
    mockDocker.getImage.mockReturnValue({
      inspect: vi.fn().mockRejectedValue(new Error('No such image')),
    });
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const dc = DockerController.getInstance(1);
    expect(await dc.inspectImageLabels('missing')).toBeNull();
    expect(errSpy).toHaveBeenCalled();
    errSpy.mockRestore();
  });

  it('short-circuits an empty image id without inspecting', async () => {
    const dc = DockerController.getInstance(1);
    expect(await dc.inspectImageLabels('')).toBeNull();
    expect(mockDocker.getImage).not.toHaveBeenCalled();
  });
});

describe('DockerController - inspectContainerLabelsAndImage', () => {
  it('returns labels and the image ref from container inspect', async () => {
    mockDocker.getContainer.mockReturnValue({
      inspect: vi.fn().mockResolvedValue({ Config: { Labels: { 'traefik.enable': 'true' } }, Image: 'sha256:imgref' }),
    });
    const dc = DockerController.getInstance(1);
    const result = await dc.inspectContainerLabelsAndImage('c1');
    expect(result).toEqual({ labels: { 'traefik.enable': 'true' }, imageId: 'sha256:imgref' });
  });

  it('returns null and logs when the container inspect fails', async () => {
    mockDocker.getContainer.mockReturnValue({
      inspect: vi.fn().mockRejectedValue(new Error('no such container')),
    });
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const dc = DockerController.getInstance(1);
    expect(await dc.inspectContainerLabelsAndImage('gone')).toBeNull();
    expect(errSpy).toHaveBeenCalled();
    errSpy.mockRestore();
  });
});

describe('DockerController - listContainersForLabelInventory', () => {
  it('builds a large inventory from the container list without inspecting every container', async () => {
    // At 458 containers the old path issued one inspect per container, which
    // left the hub's own label read cut at the then 18 s local deadline, inside the tab's client timeout. The list response already carries the same
    // labels and image ID.
    mockDocker.listContainers.mockResolvedValue(Array.from({ length: 458 }, (_, i) => ({
      Id: `container-${i}`,
      Names: [`/container-${i}`],
      State: 'running',
      Labels: { 'com.docker.compose.project': 'demo', 'com.docker.compose.service': 'web', 'traefik.enable': 'true' },
      ImageID: 'sha256:image',
    })));
    const dc = DockerController.getInstance(1);

    const rows = await dc.listContainersForLabelInventory();

    expect(rows).toHaveLength(458);
    expect(rows[0]).toMatchObject({
      id: 'container-0',
      name: 'container-0',
      state: 'running',
      service: 'web',
      imageId: 'sha256:image',
      inspectFailed: false,
    });
    expect(rows[0].labels['traefik.enable']).toBe('true');
    expect(mockDocker.getContainer).not.toHaveBeenCalled();
  });

  it('falls back to an inspect only when the list omits the label field', async () => {
    mockDocker.listContainers.mockResolvedValue([
      { Id: 'c1', Names: ['/c1'], State: 'running', ImageID: 'sha256:listed' },
    ]);
    mockDocker.getContainer.mockReturnValue({
      inspect: vi.fn().mockResolvedValue({ Config: { Labels: { 'traefik.enable': 'true' } }, Image: 'sha256:inspected' }),
    });
    const dc = DockerController.getInstance(1);

    const rows = await dc.listContainersForLabelInventory();

    expect(mockDocker.getContainer).toHaveBeenCalledWith('c1');
    expect(rows[0]).toMatchObject({ labels: { 'traefik.enable': 'true' }, imageId: 'sha256:inspected', inspectFailed: false });
  });

  it('inspects for the image digest when the list has labels but no image ID', async () => {
    // A tag in `Image` is not an image ID: `inspectImageLabels` would resolve
    // whatever the tag points at now, not the digest the container runs.
    mockDocker.listContainers.mockResolvedValue([
      { Id: 'c1', Names: ['/c1'], State: 'running', Labels: { 'traefik.enable': 'true' }, Image: 'nginx:latest' },
    ]);
    mockDocker.getContainer.mockReturnValue({
      inspect: vi.fn().mockResolvedValue({ Config: { Labels: { 'traefik.enable': 'true' } }, Image: 'sha256:digest' }),
    });
    const dc = DockerController.getInstance(1);

    const rows = await dc.listContainersForLabelInventory();

    expect(mockDocker.getContainer).toHaveBeenCalledWith('c1');
    expect(rows[0]).toMatchObject({ imageId: 'sha256:digest', inspectFailed: false });
  });

  it('treats a null label map as an empty map, not a reason to inspect', async () => {
    mockDocker.listContainers.mockResolvedValue([
      { Id: 'c1', Names: ['/c1'], State: 'running', Labels: null, ImageID: 'sha256:image' },
    ]);
    const dc = DockerController.getInstance(1);

    const rows = await dc.listContainersForLabelInventory();

    expect(rows[0]).toMatchObject({ labels: {}, imageId: 'sha256:image', inspectFailed: false });
    expect(mockDocker.getContainer).not.toHaveBeenCalled();
  });
});

// --- createNetwork validation --------------------------------------------------

describe('createNetwork', () => {
  it('rejects empty network name', async () => {
    const dc = DockerController.getInstance(1);
    await expect(dc.createNetwork({ Name: '' })).rejects.toThrow('Invalid network name');
  });

  it('rejects names with invalid characters', async () => {
    const dc = DockerController.getInstance(1);
    await expect(dc.createNetwork({ Name: 'net work' })).rejects.toThrow('Invalid network name');
    await expect(dc.createNetwork({ Name: '../escape' })).rejects.toThrow('Invalid network name');
    await expect(dc.createNetwork({ Name: 'net;rm' })).rejects.toThrow('Invalid network name');
  });

  it('accepts valid network names and passes through to Docker', async () => {
    mockDocker.createNetwork.mockResolvedValue({ id: 'new-net-id' });
    const dc = DockerController.getInstance(1);
    const result = await dc.createNetwork({ Name: 'my-network_v2' });
    expect(result.id).toBe('new-net-id');
    expect(mockDocker.createNetwork).toHaveBeenCalledWith({ Name: 'my-network_v2' });
  });
});

// --- removeContainers mixed results -------------------------------------------

describe('removeContainers', () => {
  it('returns mixed results when some removals fail', async () => {
    mockDocker.getContainer.mockImplementation((id: string) => {
      if (id === 'fail-id') {
        return { remove: vi.fn().mockRejectedValue(new Error('no such container')) };
      }
      return { remove: vi.fn().mockResolvedValue(undefined) };
    });

    const dc = DockerController.getInstance(1);
    const results = await dc.removeContainers(['ok-id-000000', 'fail-id']);
    expect(results).toHaveLength(2);
    expect(results[0]).toEqual({ id: 'ok-id-000000', success: true });
    expect(results[1]).toMatchObject({ id: 'fail-id', success: false });
  });

  it('returns empty array for empty input', async () => {
    const dc = DockerController.getInstance(1);
    const results = await dc.removeContainers([]);
    expect(results).toEqual([]);
  });
});

// ── Network connect / disconnect helpers ───────────────────────────────

describe('DockerController - connectContainerToNetwork', () => {
  it('attaches a container to a network with no static IP', async () => {
    const connect = vi.fn().mockResolvedValue(undefined);
    mockDocker.getNetwork.mockReturnValue({ connect });

    const dc = DockerController.getInstance(1);
    await dc.connectContainerToNetwork('sencho_mesh', 'sencho-host-1234');

    expect(mockDocker.getNetwork).toHaveBeenCalledWith('sencho_mesh');
    expect(connect).toHaveBeenCalledWith({ Container: 'sencho-host-1234' });
  });

  it('attaches with a static IPv4 address when provided', async () => {
    const connect = vi.fn().mockResolvedValue(undefined);
    mockDocker.getNetwork.mockReturnValue({ connect });

    const dc = DockerController.getInstance(1);
    await dc.connectContainerToNetwork('sencho_mesh', 'sencho-host-1234', { ipv4Address: '172.30.0.2' });

    expect(connect).toHaveBeenCalledWith({
      Container: 'sencho-host-1234',
      EndpointConfig: { IPAMConfig: { IPv4Address: '172.30.0.2' } },
    });
  });

  it('treats 403 already-connected as success (idempotent)', async () => {
    const connect = vi.fn().mockRejectedValue({ statusCode: 403, message: 'endpoint already exists' });
    mockDocker.getNetwork.mockReturnValue({ connect });

    const dc = DockerController.getInstance(1);
    await expect(dc.connectContainerToNetwork('sencho_mesh', 'sencho-host-1234')).resolves.toBeUndefined();
  });

  it('rethrows non-idempotent errors', async () => {
    const connect = vi.fn().mockRejectedValue({ statusCode: 500, message: 'server error' });
    mockDocker.getNetwork.mockReturnValue({ connect });

    const dc = DockerController.getInstance(1);
    await expect(dc.connectContainerToNetwork('sencho_mesh', 'sencho-host-1234')).rejects.toMatchObject({
      statusCode: 500,
    });
  });

  it('rethrows a 403 whose message is unrelated to already-attached', async () => {
    const connect = vi.fn().mockRejectedValue({ statusCode: 403, message: 'host-mode container cannot join network' });
    mockDocker.getNetwork.mockReturnValue({ connect });

    const dc = DockerController.getInstance(1);
    await expect(dc.connectContainerToNetwork('sencho_mesh', 'sencho-host-1234')).rejects.toMatchObject({
      statusCode: 403,
    });
  });
});

describe('DockerController - disconnectContainerFromNetwork', () => {
  it('detaches a container from a network with force=true', async () => {
    const disconnect = vi.fn().mockResolvedValue(undefined);
    mockDocker.getNetwork.mockReturnValue({ disconnect });

    const dc = DockerController.getInstance(1);
    await dc.disconnectContainerFromNetwork('sencho_mesh', 'sencho-host-1234');

    expect(mockDocker.getNetwork).toHaveBeenCalledWith('sencho_mesh');
    expect(disconnect).toHaveBeenCalledWith({ Container: 'sencho-host-1234', Force: true });
  });

  it('treats 404 not-connected as success (idempotent)', async () => {
    const disconnect = vi.fn().mockRejectedValue({ statusCode: 404, message: 'no such network endpoint' });
    mockDocker.getNetwork.mockReturnValue({ disconnect });

    const dc = DockerController.getInstance(1);
    await expect(dc.disconnectContainerFromNetwork('sencho_mesh', 'sencho-host-1234')).resolves.toBeUndefined();
  });

  it('rethrows non-idempotent errors', async () => {
    const disconnect = vi.fn().mockRejectedValue({ statusCode: 500, message: 'server error' });
    mockDocker.getNetwork.mockReturnValue({ disconnect });

    const dc = DockerController.getInstance(1);
    await expect(dc.disconnectContainerFromNetwork('sencho_mesh', 'sencho-host-1234')).rejects.toMatchObject({
      statusCode: 500,
    });
  });
});

// ── getDependencySnapshot ──────────────────────────────────────────────

describe('DockerController - getDependencySnapshot', () => {
  beforeEach(() => {
    // resolveProjectNameMap caches per stack-list key; clear every entry so
    // each test resolves stack ownership from its own mocked compose set.
    CacheService.getInstance().invalidateNamespace('project-name-map');
  });

  it('maps service identity, networks, volume mounts, and published ports', async () => {
    mockDocker.listContainers.mockResolvedValue([
      {
        Id: 'abc123def456',
        Names: ['/web-1'],
        Image: 'nginx:alpine',
        State: 'running',
        Labels: { 'com.docker.compose.project': 'web', 'com.docker.compose.service': 'api' },
        NetworkSettings: { Networks: { web_frontend: { NetworkID: 'net1', IPAddress: '172.18.0.2' } } },
        Mounts: [
          { Type: 'volume', Name: 'web_data', Destination: '/data' },
          { Type: 'bind', Source: '/host/path', Destination: '/app' },
        ],
        Ports: [
          { IP: '0.0.0.0', PrivatePort: 80, PublicPort: 8080, Type: 'tcp' },
          { PrivatePort: 9090, Type: 'tcp' },
        ],
      },
    ]);
    mockDocker.listNetworks.mockResolvedValue([
      { Id: 'b', Name: 'bridge' },
      { Id: 'net1', Name: 'web_frontend', Driver: 'bridge', Scope: 'local', Labels: { 'com.docker.compose.project': 'web' } },
    ]);
    mockDocker.listVolumes.mockResolvedValue({ Volumes: [{ Name: 'web_data', Driver: 'local', Labels: { 'com.docker.compose.project': 'web' } }] });

    const dc = DockerController.getInstance(1);
    const snap = await dc.getDependencySnapshot(['web']);

    const c = snap.containers[0];
    expect(c.service).toBe('api');
    expect(c.stack).toBe('web');
    expect(c.networks).toEqual([{ name: 'web_frontend', id: 'net1', ip: '172.18.0.2' }]);
    expect(c.volumes).toEqual(['web_data']); // bind mount dropped
    expect(c.ports).toEqual([{ ip: '0.0.0.0', publishedPort: 8080, privatePort: 80, protocol: 'tcp' }]); // unpublished 9090 dropped
    expect(c.exitCode).toBeNull();

    expect(snap.networks.find((n) => n.name === 'bridge')?.isSystem).toBe(true);
    const frontend = snap.networks.find((n) => n.name === 'web_frontend');
    expect(frontend?.isSystem).toBe(false);
    expect(frontend?.stack).toBe('web');

    expect(snap.volumes[0]).toMatchObject({ name: 'web_data', stack: 'web', composeProject: 'web' });
  });

  it('classifies a non-compose container as having no service or stack', async () => {
    mockDocker.listContainers.mockResolvedValue([
      { Id: 'x', Names: ['/manual'], Image: 'redis', State: 'running', Labels: {}, NetworkSettings: { Networks: {} }, Mounts: [], Ports: [] },
    ]);
    mockDocker.listNetworks.mockResolvedValue([]);
    mockDocker.listVolumes.mockResolvedValue({ Volumes: [] });

    const dc = DockerController.getInstance(1);
    const snap = await dc.getDependencySnapshot([]);
    expect(snap.containers[0].service).toBeNull();
    expect(snap.containers[0].stack).toBeNull();
    expect(snap.containers[0].composeProject).toBeNull();
  });

  it('parses exitCode from list Status for exited containers', async () => {
    mockDocker.listContainers.mockResolvedValue([
      { Id: 'a', Names: ['/job-0'], Image: 'busybox', State: 'exited', Status: 'Exited (0) 5 minutes ago', Labels: {}, NetworkSettings: { Networks: {} }, Mounts: [], Ports: [] },
      { Id: 'b', Names: ['/crash-0'], Image: 'busybox', State: 'exited', Status: 'Exited (137) 1 minute ago', Labels: {}, NetworkSettings: { Networks: {} }, Mounts: [], Ports: [] },
      { Id: 'c', Names: ['/up-0'], Image: 'busybox', State: 'running', Status: 'Up 3 hours', Labels: {}, NetworkSettings: { Networks: {} }, Mounts: [], Ports: [] },
      { Id: 'd', Names: ['/odd-0'], Image: 'busybox', State: 'exited', Status: 'Exited', Labels: {}, NetworkSettings: { Networks: {} }, Mounts: [], Ports: [] },
    ]);
    mockDocker.listNetworks.mockResolvedValue([]);
    mockDocker.listVolumes.mockResolvedValue({ Volumes: [] });

    const snap = await DockerController.getInstance(1).getDependencySnapshot([]);
    expect(snap.containers.find(c => c.id === 'a')?.exitCode).toBe(0);
    expect(snap.containers.find(c => c.id === 'b')?.exitCode).toBe(137);
    expect(snap.containers.find(c => c.id === 'c')?.exitCode).toBeNull();
    expect(snap.containers.find(c => c.id === 'd')?.exitCode).toBeNull();
  });
});

// --- getBulkStackStatuses uptime (runningSince from StartedAt) -----------------

describe('DockerController - getBulkStackStatuses uptime', () => {
  beforeEach(() => {
    // resolveProjectNameMap caches under a single key; flush so each test's
    // stack names map cleanly to themselves (compose files do not exist here).
    CacheService.getInstance().flush();
  });

  const runningContainer = (id: string, project: string, created: number) => ({
    Id: id,
    Names: [`/${id}`],
    State: 'running',
    Status: 'Up',
    Image: 'nginx',
    Created: created,
    Labels: { 'com.docker.compose.project': project },
  });

  it('uses StartedAt (not Created) for runningSince', async () => {
    const created = 1000; // ancient creation time
    const startedIso = '2026-06-09T12:00:00.000Z';
    const startedUnix = Math.floor(Date.parse(startedIso) / 1000);

    mockDocker.listContainers.mockResolvedValue([runningContainer('sa-c1', 'sa-stack', created)]);
    mockDocker.getContainer.mockReturnValue({
      inspect: vi.fn().mockResolvedValue({ State: { StartedAt: startedIso } }),
    });

    const dc = DockerController.getInstance(1);
    const result = await dc.getBulkStackStatuses(['sa-stack']);

    expect(result['sa-stack'].status).toBe('running');
    expect(result['sa-stack'].runningSince).toBe(startedUnix);
    expect(result['sa-stack'].runningSince).not.toBe(created);
  });

  it('picks the oldest StartedAt across running containers in a stack', async () => {
    const olderIso = '2026-06-09T10:00:00.000Z';
    const newerIso = '2026-06-09T11:30:00.000Z';
    const olderUnix = Math.floor(Date.parse(olderIso) / 1000);

    mockDocker.listContainers.mockResolvedValue([
      runningContainer('ow-c1', 'ow-stack', 5000),
      runningContainer('ow-c2', 'ow-stack', 6000),
    ]);
    const byId: Record<string, string> = { 'ow-c1': newerIso, 'ow-c2': olderIso };
    mockDocker.getContainer.mockImplementation((id: string) => ({
      inspect: vi.fn().mockResolvedValue({ State: { StartedAt: byId[id] } }),
    }));

    const dc = DockerController.getInstance(1);
    const result = await dc.getBulkStackStatuses(['ow-stack']);

    expect(result['ow-stack'].runningSince).toBe(olderUnix);
  });

  it('falls back to Created when inspect fails', async () => {
    const created = 1234;
    mockDocker.listContainers.mockResolvedValue([runningContainer('fb-c1', 'fb-stack', created)]);
    mockDocker.getContainer.mockReturnValue({
      inspect: vi.fn().mockRejectedValue(new Error('inspect boom')),
    });

    const dc = DockerController.getInstance(1);
    const result = await dc.getBulkStackStatuses(['fb-stack']);

    expect(result['fb-stack'].status).toBe('running');
    expect(result['fb-stack'].runningSince).toBe(created);
  });

  it('falls back to Created when StartedAt is the Docker zero-time', async () => {
    const created = 4321;
    mockDocker.listContainers.mockResolvedValue([runningContainer('zt-c1', 'zt-stack', created)]);
    mockDocker.getContainer.mockReturnValue({
      inspect: vi.fn().mockResolvedValue({ State: { StartedAt: '0001-01-01T00:00:00Z' } }),
    });

    const dc = DockerController.getInstance(1);
    const result = await dc.getBulkStackStatuses(['zt-stack']);

    expect(result['zt-stack'].runningSince).toBe(created);
  });

  it('derives uptime only from running containers, ignoring exited ones in the stack', async () => {
    const startedIso = '2026-06-09T08:00:00.000Z';
    const startedUnix = Math.floor(Date.parse(startedIso) / 1000);
    mockDocker.listContainers.mockResolvedValue([
      { ...runningContainer('me-run', 'me-stack', 7000) },
      { Id: 'me-exit', Names: ['/me-exit'], State: 'exited', Status: 'Exited (0)', Image: 'nginx', Created: 100, Labels: { 'com.docker.compose.project': 'me-stack' } },
    ]);
    mockDocker.getContainer.mockReturnValue({
      inspect: vi.fn().mockResolvedValue({ State: { StartedAt: startedIso } }),
    });

    const dc = DockerController.getInstance(1);
    const result = await dc.getBulkStackStatuses(['me-stack']);

    expect(result['me-stack'].status).toBe('running');
    // The exited container's ancient Created (100) must not drag uptime down.
    expect(result['me-stack'].runningSince).toBe(startedUnix);
  });

  it('caches StartedAt so repeated calls do not re-inspect within the TTL', async () => {
    const startedIso = '2026-06-09T09:00:00.000Z';
    mockDocker.listContainers.mockResolvedValue([runningContainer('ca-c1', 'ca-stack', 1000)]);
    const inspect = vi.fn().mockResolvedValue({ State: { StartedAt: startedIso } });
    mockDocker.getContainer.mockReturnValue({ inspect });

    // getInstance() hands out fresh instances per request, so a shared (static)
    // cache is what must dedupe the inspect across separate calls.
    const startedUnix = Math.floor(Date.parse(startedIso) / 1000);
    await DockerController.getInstance(1).getBulkStackStatuses(['ca-stack']);
    const second = await DockerController.getInstance(1).getBulkStackStatuses(['ca-stack']);

    expect(inspect).toHaveBeenCalledTimes(1);
    // The cache must be read, not merely populated: the second call still
    // resolves the real StartedAt rather than falling back to Created.
    expect(second['ca-stack'].runningSince).toBe(startedUnix);
  });
});

describe('DockerController - getBulkStackStatuses mainPort', () => {
  beforeEach(() => {
    CacheService.getInstance().flush();
  });

  const withPorts = (project: string, ports: { PrivatePort: number; PublicPort: number; Type?: string }[], service?: string) => ({
    Id: `${project}-c1`, Names: [`/${project}-c1`], State: 'running', Status: 'Up',
    Image: 'nginx', Created: 1000,
    Labels: {
      'com.docker.compose.project': project,
      ...(service === undefined ? {} : { 'com.docker.compose.service': service }),
    },
    Ports: ports,
  });

  it('does not set mainPort for a UDP-only published port', async () => {
    mockDocker.listContainers.mockResolvedValue([withPorts('udp-stack', [{ PrivatePort: 53, PublicPort: 5353, Type: 'udp' }])]);
    mockDocker.getContainer.mockReturnValue({ inspect: vi.fn().mockResolvedValue({ State: { StartedAt: '2026-06-09T12:00:00.000Z' } }) });

    const result = await DockerController.getInstance(1).getBulkStackStatuses(['udp-stack']);
    expect(result['udp-stack'].status).toBe('running');
    expect(result['udp-stack'].mainPort).toBeUndefined();
  });

  it('selects a TCP web port as mainPort', async () => {
    mockDocker.listContainers.mockResolvedValue([withPorts('tcp-stack', [
      { PrivatePort: 53, PublicPort: 5353, Type: 'udp' },
      { PrivatePort: 80, PublicPort: 8080, Type: 'tcp' },
    ], 'app')]);
    mockDocker.getContainer.mockReturnValue({ inspect: vi.fn().mockResolvedValue({ State: { StartedAt: '2026-06-09T12:00:00.000Z' } }) });

    const result = await DockerController.getInstance(1).getBulkStackStatuses(['tcp-stack']);
    expect(result['tcp-stack'].mainPort).toBe(8080);
    // The runtime owner travels with the port so Open App can use it.
    expect(result['tcp-stack'].mainPortService).toBe('app');
  });

  it('leaves mainPortService unset when the container has no compose service label', async () => {
    mockDocker.listContainers.mockResolvedValue([withPorts('bare-stack', [{ PrivatePort: 80, PublicPort: 8080, Type: 'tcp' }])]);
    mockDocker.getContainer.mockReturnValue({ inspect: vi.fn().mockResolvedValue({ State: { StartedAt: '2026-06-09T12:00:00.000Z' } }) });

    const result = await DockerController.getInstance(1).getBulkStackStatuses(['bare-stack']);
    expect(result['bare-stack'].mainPort).toBe(8080);
    expect(result['bare-stack'].mainPortService).toBeUndefined();
  });
});

describe('selectMainWebPort', () => {
  it('prefers a known web-UI container port', () => {
    expect(selectMainWebPort([
      { PrivatePort: 5432, PublicPort: 5432, Type: 'tcp' },
      { PrivatePort: 8080, PublicPort: 18080, Type: 'tcp' },
    ])).toBe(18080);
  });

  it('skips UDP ports and picks the TCP one', () => {
    expect(selectMainWebPort([
      { PrivatePort: 53, PublicPort: 5353, Type: 'udp' },
      { PrivatePort: 80, PublicPort: 8080, Type: 'tcp' },
    ])).toBe(8080);
  });

  it('returns undefined for a UDP-only published port', () => {
    expect(selectMainWebPort([{ PrivatePort: 53, PublicPort: 5353, Type: 'udp' }])).toBeUndefined();
  });

  it('treats a missing protocol as TCP', () => {
    expect(selectMainWebPort([{ PrivatePort: 80, PublicPort: 8080 }])).toBe(8080);
  });

  it('falls back to the first TCP port when none match the web-UI list', () => {
    expect(selectMainWebPort([{ PrivatePort: 12000, PublicPort: 12000, Type: 'tcp' }])).toBe(12000);
  });

  it('returns undefined when there are no ports', () => {
    expect(selectMainWebPort([])).toBeUndefined();
  });
});

describe('parseExitCode', () => {
  it('extracts the code from an exited Status string', () => {
    expect(parseExitCode('Exited (0) 5 minutes ago')).toBe(0);
    expect(parseExitCode('Exited (137) 2 minutes ago')).toBe(137);
  });

  it('reads the code from a restarting Status string', () => {
    expect(parseExitCode('Restarting (1) 3 seconds ago')).toBe(1);
  });

  it('returns null when no parenthesized code is present', () => {
    expect(parseExitCode('Up 3 hours')).toBeNull();
    expect(parseExitCode('Up 2 hours (healthy)')).toBeNull();
    expect(parseExitCode('Created')).toBeNull();
    expect(parseExitCode(undefined)).toBeNull();
  });
});

describe('isContainerFailed', () => {
  it('treats a dead container as failed', () => {
    expect(isContainerFailed('dead', 'Dead')).toBe(true);
  });

  it('treats a crash-looping restart as failed but a clean restart as not', () => {
    expect(isContainerFailed('restarting', 'Restarting (1) 5 seconds ago')).toBe(true);
    expect(isContainerFailed('restarting', 'Restarting (0) 2 seconds ago')).toBe(false);
  });

  it('treats a non-zero exit as failed and a clean exit as not failed', () => {
    expect(isContainerFailed('exited', 'Exited (137) 2 minutes ago')).toBe(true);
    expect(isContainerFailed('exited', 'Exited (0) 5 minutes ago')).toBe(false);
  });

  it('treats an exited container with an unreadable code as failed', () => {
    expect(isContainerFailed('exited', 'Exited')).toBe(true);
  });

  it('does not treat running, created, or paused containers as failed', () => {
    expect(isContainerFailed('running', 'Up 2 hours')).toBe(false);
    expect(isContainerFailed('created', 'Created')).toBe(false);
    expect(isContainerFailed('paused', 'Up 2 hours (Paused)')).toBe(false);
  });
});

describe('DockerController - getBulkStackStatuses partial status', () => {
  beforeEach(() => {
    CacheService.getInstance().flush();
  });

  const container = (id: string, project: string, state: string, status: string) => ({
    Id: id, Names: [`/${id}`], State: state, Status: status,
    Image: 'nginx', Created: 1000, Labels: { 'com.docker.compose.project': project },
  });

  // Any running container triggers an inspect for uptime; stub a valid StartedAt.
  const stubInspect = () => {
    mockDocker.getContainer.mockReturnValue({
      inspect: vi.fn().mockResolvedValue({ State: { StartedAt: '2026-06-09T12:00:00.000Z' } }),
    });
  };

  it('keeps a stack UP when a one-shot container exits cleanly', async () => {
    stubInspect();
    mockDocker.listContainers.mockResolvedValue([
      container('clean-run', 'clean-stack', 'running', 'Up 2 hours'),
      container('clean-init', 'clean-stack', 'exited', 'Exited (0) 5 minutes ago'),
    ]);

    const result = await DockerController.getInstance(1).getBulkStackStatuses(['clean-stack']);
    expect(result['clean-stack'].status).toBe('running');
    expect(result['clean-stack'].running).toBe(1);
    expect(result['clean-stack'].total).toBe(2);
  });

  it('marks a stack partial when a container crashes alongside a running one', async () => {
    stubInspect();
    mockDocker.listContainers.mockResolvedValue([
      container('crash-run', 'crash-stack', 'running', 'Up 2 hours'),
      container('crash-exit', 'crash-stack', 'exited', 'Exited (137) 1 minute ago'),
    ]);

    const result = await DockerController.getInstance(1).getBulkStackStatuses(['crash-stack']);
    expect(result['crash-stack'].status).toBe('partial');
    expect(result['crash-stack'].running).toBe(1);
    expect(result['crash-stack'].total).toBe(2);
  });

  it('marks a stack partial for a dead or restart-looping container', async () => {
    stubInspect();
    mockDocker.listContainers.mockResolvedValue([
      container('d-run', 'dead-stack', 'running', 'Up 2 hours'),
      container('d-dead', 'dead-stack', 'dead', 'Dead'),
      container('r-run', 'restart-stack', 'running', 'Up 2 hours'),
      container('r-loop', 'restart-stack', 'restarting', 'Restarting (1) 5 seconds ago'),
    ]);

    const result = await DockerController.getInstance(1).getBulkStackStatuses(['dead-stack', 'restart-stack']);
    expect(result['dead-stack'].status).toBe('partial');
    expect(result['restart-stack'].status).toBe('partial');
  });

  it('keeps a stack running when a sibling is paused rather than crashed', async () => {
    stubInspect();
    mockDocker.listContainers.mockResolvedValue([
      container('p-run', 'paused-stack', 'running', 'Up 2 hours'),
      container('p-paused', 'paused-stack', 'paused', 'Up 2 hours (Paused)'),
    ]);

    const result = await DockerController.getInstance(1).getBulkStackStatuses(['paused-stack']);
    expect(result['paused-stack'].status).toBe('running');
    expect(result['paused-stack'].running).toBe(1);
    expect(result['paused-stack'].total).toBe(2);
  });

  it('reports running when every container is up', async () => {
    stubInspect();
    mockDocker.listContainers.mockResolvedValue([
      container('all-1', 'all-stack', 'running', 'Up 2 hours'),
      container('all-2', 'all-stack', 'running', 'Up 1 hour'),
    ]);

    const result = await DockerController.getInstance(1).getBulkStackStatuses(['all-stack']);
    expect(result['all-stack'].status).toBe('running');
    expect(result['all-stack'].running).toBe(2);
    expect(result['all-stack'].total).toBe(2);
  });

  it('reports exited when no container is running, even if some crashed', async () => {
    mockDocker.listContainers.mockResolvedValue([
      container('down-1', 'down-stack', 'exited', 'Exited (1) 3 minutes ago'),
      container('down-2', 'down-stack', 'exited', 'Exited (0) 3 minutes ago'),
    ]);

    const result = await DockerController.getInstance(1).getBulkStackStatuses(['down-stack']);
    expect(result['down-stack'].status).toBe('exited');
    expect(result['down-stack'].running).toBe(0);
    expect(result['down-stack'].total).toBe(2);
  });

  it('reports unknown for a stack with no containers', async () => {
    mockDocker.listContainers.mockResolvedValue([]);

    const result = await DockerController.getInstance(1).getBulkStackStatuses(['empty-stack']);
    expect(result['empty-stack'].status).toBe('unknown');
    expect(result['empty-stack'].running).toBeUndefined();
    expect(result['empty-stack'].total).toBeUndefined();
  });

  it('counts a stack that is only restart-looping as exited with restarting 1', async () => {
    mockDocker.listContainers.mockResolvedValue([
      container('loop-1', 'loop-stack', 'restarting', 'Restarting (1) 5 seconds ago'),
    ]);

    const result = await DockerController.getInstance(1).getBulkStackStatuses(['loop-stack']);
    expect(result['loop-stack'].status).toBe('exited');
    expect(result['loop-stack'].running).toBe(0);
    expect(result['loop-stack'].restarting).toBe(1);
  });

  it('counts a restarting sibling beside a running container', async () => {
    stubInspect();
    mockDocker.listContainers.mockResolvedValue([
      container('mix-run', 'mix-stack', 'running', 'Up 2 hours'),
      container('mix-loop', 'mix-stack', 'restarting', 'Restarting (1) 5 seconds ago'),
    ]);

    const result = await DockerController.getInstance(1).getBulkStackStatuses(['mix-stack']);
    expect(result['mix-stack'].status).toBe('partial');
    expect(result['mix-stack'].restarting).toBe(1);
  });

  it('counts a restart loop that keeps exiting cleanly', async () => {
    mockDocker.listContainers.mockResolvedValue([
      container('zero-loop', 'zero-stack', 'restarting', 'Restarting (0) 2 seconds ago'),
    ]);

    const result = await DockerController.getInstance(1).getBulkStackStatuses(['zero-stack']);
    // A clean exit is not a crash, so the stack status stays exited either way,
    // but the loop itself must still be visible to the sidebar.
    expect(result['zero-stack'].restarting).toBe(1);
  });

  it('reports restarting 0 when nothing is looping', async () => {
    stubInspect();
    mockDocker.listContainers.mockResolvedValue([
      container('nr-run', 'nr-stack', 'running', 'Up 2 hours'),
    ]);

    const result = await DockerController.getInstance(1).getBulkStackStatuses(['nr-stack']);
    expect(result['nr-stack'].restarting).toBe(0);
  });
});

describe('DockerController - getBulkStackStatuses networks', () => {
  beforeEach(() => {
    CacheService.getInstance().flush();
    mockDocker.getContainer.mockReturnValue({
      inspect: vi.fn().mockResolvedValue({ State: { StartedAt: '2026-06-09T12:00:00.000Z' } }),
    });
  });

  const withNets = (
    id: string,
    project: string,
    networks: Record<string, { NetworkID?: string }> | undefined,
    state = 'running',
  ) => ({
    Id: id,
    Names: [`/${id}`],
    State: state,
    Status: state === 'running' ? 'Up' : 'Exited (0)',
    Image: 'nginx',
    Created: 1000,
    Labels: { 'com.docker.compose.project': project },
    NetworkSettings: networks === undefined ? undefined : { Networks: networks },
  });

  it('merges, dedupes, and sorts network names across a stack\'s containers', async () => {
    mockDocker.listContainers.mockResolvedValue([
      withNets('net-a', 'net-stack', { zebra: { NetworkID: '1' }, arr_default: { NetworkID: '2' } }),
      withNets('net-b', 'net-stack', { arr_default: { NetworkID: '2' }, bridge: { NetworkID: '3' } }, 'exited'),
    ]);

    const result = await DockerController.getInstance(1).getBulkStackStatuses(['net-stack']);
    expect(result['net-stack'].networks).toEqual(['arr_default', 'bridge', 'zebra']);
    expect(mockDocker.listContainers).toHaveBeenCalledTimes(1);
    expect(mockDocker.listNetworks).not.toHaveBeenCalled();
    // Uptime inspect still runs for the running container.
    expect(mockDocker.getContainer).toHaveBeenCalled();
  });

  it('omits networks when the stack has no containers', async () => {
    mockDocker.listContainers.mockResolvedValue([]);
    const empty = await DockerController.getInstance(1).getBulkStackStatuses(['ghost']);
    expect(empty['ghost'].status).toBe('unknown');
    expect(empty['ghost'].networks).toBeUndefined();
    expect(mockDocker.listNetworks).not.toHaveBeenCalled();
  });

  it('omits networks when containers have no NetworkSettings', async () => {
    mockDocker.listContainers.mockResolvedValue([
      withNets('bare', 'bare-stack', undefined),
    ]);
    const bare = await DockerController.getInstance(1).getBulkStackStatuses(['bare-stack']);
    expect(bare['bare-stack'].status).toBe('running');
    expect(bare['bare-stack'].networks).toBeUndefined();
    expect(mockDocker.listNetworks).not.toHaveBeenCalled();
  });
});

// ── getLegacyOrphanContainersByStack (#1565) ───────────────────────────

type OrphanDcSpies = {
  fetchComposePsContainers: (...a: unknown[]) => Promise<unknown[]>;
  smartFallback: (...a: unknown[]) => Promise<unknown[]>;
};

function spyOrphanDc(
  dc: ReturnType<typeof DockerController.getInstance>,
  method: keyof OrphanDcSpies,
) {
  return vi.spyOn(dc as unknown as OrphanDcSpies, method);
}

const ownLegacy = (id: string) => ({
  Id: id,
  Labels: {
    'com.docker.compose.project.working_dir': '/test/compose/my-stack',
    'com.docker.compose.project.config_files': '/test/compose/my-stack/compose.yaml',
  },
});

describe('DockerController - getLegacyOrphanContainersByStack', () => {
  it('returns [] when compose ps already manages containers', async () => {
    const dc = DockerController.getInstance(1);
    const fetchSpy = spyOrphanDc(dc, 'fetchComposePsContainers').mockResolvedValue([{ ID: 'managed-c1', Name: 'web-1' }]);
    const fallbackSpy = spyOrphanDc(dc, 'smartFallback').mockResolvedValue([{ Id: 'legacy-c1' }]);

    await expect(dc.getLegacyOrphanContainersByStack('my-stack')).resolves.toEqual([]);
    expect(fallbackSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
    fallbackSpy.mockRestore();
  });

  it('looks for legacy orphans when the project has only what a rollback kept', async () => {
    const dc = DockerController.getInstance(1);
    const kept = { ID: 'kept-1', Name: 'shop-web-1-replaced-abcdef012345', State: 'exited' };
    const fetchSpy = spyOrphanDc(dc, 'fetchComposePsContainers').mockResolvedValue([kept]);
    const fallbackSpy = spyOrphanDc(dc, 'smartFallback').mockResolvedValue([ownLegacy('legacy-c1')]);

    await expect(dc.getLegacyOrphanContainersByStack('my-stack')).resolves.toEqual([{ Id: 'legacy-c1' }]);
    await expect(dc.classifyLegacyOrphansForUpdate('my-stack')).resolves.toEqual({ status: 'orphans', ids: ['legacy-c1'] });
    // Started again, it is a container like any other.
    fetchSpy.mockResolvedValue([{ ...kept, State: 'running' }]);
    await expect(dc.getLegacyOrphanContainersByStack('my-stack')).resolves.toEqual([]);
    fetchSpy.mockRestore();
    fallbackSpy.mockRestore();
  });

  it('returns legacy orphan IDs when compose ps is empty', async () => {
    const dc = DockerController.getInstance(1);
    const fetchSpy = spyOrphanDc(dc, 'fetchComposePsContainers').mockResolvedValue([]);
    const fallbackSpy = spyOrphanDc(dc, 'smartFallback').mockResolvedValue([ownLegacy('legacy-c1'), ownLegacy(''), {}]);

    await expect(dc.getLegacyOrphanContainersByStack('my-stack')).resolves.toEqual([{ Id: 'legacy-c1' }]);
    fetchSpy.mockRestore();
    fallbackSpy.mockRestore();
  });

  it('returns [] when compose ps throws, even if fallback would match containers', async () => {
    const dc = DockerController.getInstance(1);
    const fetchSpy = spyOrphanDc(dc, 'fetchComposePsContainers').mockRejectedValue(new Error('compose ps failed'));
    const fallbackSpy = spyOrphanDc(dc, 'smartFallback').mockResolvedValue([{ Id: 'running-compose-c2' }]);

    await expect(dc.getLegacyOrphanContainersByStack('my-stack')).resolves.toEqual([]);
    // Must not consult name-matching fallback: those IDs may be healthy Compose runtimes.
    expect(fallbackSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
    fallbackSpy.mockRestore();
  });

  it('returns [] and skips fallback when compose ps stdout is unparseable', async () => {
    mockExecFileAsync.mockResolvedValue({
      stdout: 'this is not json at all just random text { broken [',
      stderr: '',
    });
    const dc = DockerController.getInstance(1);
    const fallbackSpy = spyOrphanDc(dc, 'smartFallback').mockResolvedValue([{ Id: 'running-c1' }]);

    await expect(dc.getLegacyOrphanContainersByStack('my-stack')).resolves.toEqual([]);
    expect(fallbackSpy).not.toHaveBeenCalled();
    fallbackSpy.mockRestore();
  });
});

describe('DockerController - resolveProjectNameMap', () => {
  beforeEach(() => {
    CacheService.getInstance().invalidateNamespace('project-name-map');
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('reads a top-level name from a YAML 1.1 compose file', async () => {
    vi.spyOn(fs, 'readFile').mockImplementation(async (filePath) => {
      if (String(filePath).endsWith('/.env')) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
      return `%YAML 1.1
---
name: custom-project
services:
  web:
    image: alpine
`;
    });

    const map = await DockerController.resolveProjectNameMap(['my-stack']);

    expect(map.get('custom-project')).toBe('my-stack');
  });

  it('reads a project name with an inline comment as Compose does', async () => {
    vi.spyOn(fs, 'readFile').mockImplementation(async (filePath) => {
      if (String(filePath).endsWith('/.env')) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
      return 'name: resolved-project # operator comment\nservices:\n  web:\n    image: alpine\n';
    });

    const map = await DockerController.resolveProjectNameMap(['my-stack']);

    expect(map.get('resolved-project')).toBe('my-stack');
    expect(map.get('resolved-projectoperatorcomment')).toBeUndefined();
  });

  it('treats an empty variable with "-" as unknown, like Compose', async () => {
    vi.spyOn(fs, 'readFile').mockImplementation(async (filePath) => {
      if (String(filePath).endsWith('/.env')) return 'EMPTY=\n';
      return 'name: ${EMPTY-operatorcomment}\nservices:\n  web:\n    image: alpine\n';
    });

    const map = await DockerController.resolveProjectNameMap(['my-stack']);

    expect(map.size).toBe(0);
  });

  it('treats an empty variable with ":-" as its fallback, like Compose', async () => {
    vi.spyOn(fs, 'readFile').mockImplementation(async (filePath) => {
      if (String(filePath).endsWith('/.env')) return 'EMPTY=\n';
      return 'name: ${EMPTY:-operatorcomment}\nservices:\n  web:\n    image: alpine\n';
    });

    const map = await DockerController.resolveProjectNameMap(['my-stack']);

    expect(map.get('operatorcomment')).toBe('my-stack');
  });

  it('uses the selected project env file for interpolation', async () => {
    mockAuthoredEnvArgs.mockResolvedValue(['--env-file', '/tmp/selected.env']);
    vi.spyOn(fs, 'readFile').mockImplementation(async (filePath) => {
      if (String(filePath) === '/tmp/selected.env') return 'COMPOSE_PROJECT_NAME=selected-project\n';
      if (String(filePath).endsWith('/.env')) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
      return 'name: root-project\nservices:\n  web:\n    image: alpine\n';
    });

    const map = await DockerController.resolveProjectNameMap(['my-stack']);

    expect(map.get('selected-project')).toBe('my-stack');
    expect(map.get('root-project')).toBeUndefined();
  });

  it('uses the authored project pin above every file name', async () => {
    mockAuthoredFileArgs.mockReturnValue(['-f', 'compose.yaml', '-p', 'Pinned.Project']);
    vi.spyOn(fs, 'readFile').mockImplementation(async () => {
      throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    });

    const map = await DockerController.resolveProjectNameMap(['my-stack']);

    expect(map.get('pinnedproject')).toBe('my-stack');
  });

  it('adds the project directory .env COMPOSE_FILE selects below the stack .env', async () => {
    vi.spyOn(fs, 'readFile').mockImplementation(async (filePath) => {
      const file = String(filePath);
      if (file === '/test/compose/my-stack/.env') return 'COMPOSE_FILE=sub/compose.yaml\n';
      if (file === '/test/compose/my-stack/sub/.env') return 'COMPOSE_PROJECT_NAME=sub-project\n';
      if (file.endsWith('/.env')) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
      return 'name: root-project\nservices:\n  web:\n    image: alpine\n';
    });

    const map = await DockerController.resolveProjectNameMap(['my-stack'], '/test/compose');

    expect(map.get('sub-project')).toBe('my-stack');
    expect(map.get('root-project')).toBeUndefined();
  });

  it('normalizes a directory project name as Compose does', async () => {
    vi.spyOn(fs, 'readFile').mockRejectedValue(Object.assign(new Error('missing'), { code: 'ENOENT' }));

    const map = await DockerController.resolveProjectNameMap(['My.App']);

    expect(map.get('My.App')).toBeUndefined();
    expect(map.get('myapp')).toBe('My.App');
  });

  it('resolves project names through the supplied compose base directory', async () => {
    vi.spyOn(fs, 'readFile').mockImplementation(async (filePath) => {
      if (String(filePath).startsWith('/elsewhere/compose/Alt/')) {
        return 'name: alt-project\nservices:\n  web:\n    image: alpine\n';
      }
      throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    });

    const map = await DockerController.resolveProjectNameMap(['Alt'], '/elsewhere/compose');

    expect(map.get('alt-project')).toBe('Alt');
    expect(map.get('alt')).toBeUndefined();
  });

  it('keeps concurrent lookups for different stack lists separate', async () => {
    vi.spyOn(fs, 'readFile').mockImplementation(async (filePath) => {
      const file = String(filePath);
      if (file.includes('/alpha/')) return 'name: alpha-project\nservices:\n  web:\n    image: alpine\n';
      if (file.includes('/beta/')) return 'name: beta-project\nservices:\n  web:\n    image: alpine\n';
      throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    });

    const [alpha, beta] = await Promise.all([
      DockerController.resolveProjectNameMap(['alpha']),
      DockerController.resolveProjectNameMap(['beta']),
    ]);

    expect(alpha.get('alpha-project')).toBe('alpha');
    expect(alpha.get('beta-project')).toBeUndefined();
    expect(beta.get('beta-project')).toBe('beta');
    expect(beta.get('alpha-project')).toBeUndefined();
  });

  it('does not return a map superseded by an invalidation during its read', async () => {
    let releaseOldRead!: (content: string) => void;
    const oldRead = new Promise<string>((resolve) => { releaseOldRead = resolve; });
    let calls = 0;
    vi.spyOn(fs, 'readFile').mockImplementation(async () => {
      calls += 1;
      if (calls === 1) return oldRead;
      return 'name: changed-project\nservices:\n  web:\n    image: alpine\n';
    });

    const pending = DockerController.resolveProjectNameMap(['alpha']);
    await new Promise((resolve) => setImmediate(resolve));
    CacheService.getInstance().invalidateNamespace('project-name-map');
    releaseOldRead('services:\n  web:\n    image: alpine\n');
    const map = await pending;

    expect(map.get('alpha')).toBeUndefined();
    expect(map.get('changed-project')).toBe('alpha');
  });
});

describe('DockerController - classifyLegacyOrphansForUpdate', () => {
  async function classifyDc() {
    const { default: DockerController } = await import('../services/DockerController');
    return DockerController.getInstance(1);
  }

  it('returns none when compose ps already manages containers', async () => {
    const dc = await classifyDc();
    spyOrphanDc(dc, 'fetchComposePsContainers').mockResolvedValue([{ ID: 'c1' }]);
    await expect(dc.classifyLegacyOrphansForUpdate('my-stack')).resolves.toEqual({ status: 'none' });
  });

  it('returns orphans when compose ps is empty and fallback finds legacy containers', async () => {
    const dc = await classifyDc();
    spyOrphanDc(dc, 'fetchComposePsContainers').mockResolvedValue([]);
    spyOrphanDc(dc, 'smartFallback').mockResolvedValue([ownLegacy('legacy-c1'), ownLegacy('legacy-c2')]);
    await expect(dc.classifyLegacyOrphansForUpdate('my-stack')).resolves.toEqual({
      status: 'orphans',
      ids: ['legacy-c1', 'legacy-c2'],
    });
  });

  it('returns classification_failed when compose ps throws, even if fallback would match containers', async () => {
    const dc = await classifyDc();
    spyOrphanDc(dc, 'fetchComposePsContainers').mockRejectedValue(new Error('compose boom'));
    const fallbackSpy = spyOrphanDc(dc, 'smartFallback').mockResolvedValue([{ Id: 'running-compose-c1' }]);
    const result = await dc.classifyLegacyOrphansForUpdate('my-stack');
    expect(result).toEqual({ status: 'classification_failed', error: 'compose boom' });
    // Must not consult name-matching fallback: those IDs may be healthy Compose runtimes.
    expect(fallbackSpy).not.toHaveBeenCalled();
  });

  it('returns classification_failed when compose ps is empty and fallback throws', async () => {
    const dc = await classifyDc();
    spyOrphanDc(dc, 'fetchComposePsContainers').mockResolvedValue([]);
    spyOrphanDc(dc, 'smartFallback').mockRejectedValue(new Error('fallback boom'));
    const result = await dc.classifyLegacyOrphansForUpdate('my-stack');
    expect(result).toEqual({ status: 'classification_failed', error: 'fallback boom' });
  });

  it('returns classification_failed when compose ps stdout is unparseable', async () => {
    mockExecFileAsync.mockResolvedValue({
      stdout: 'this is not json at all just random text { broken [',
      stderr: '',
    });
    const dc = await classifyDc();
    const fallbackSpy = spyOrphanDc(dc, 'smartFallback').mockResolvedValue([{ Id: 'running-c1' }]);
    const result = await dc.classifyLegacyOrphansForUpdate('my-stack');
    expect(result.status).toBe('classification_failed');
    expect(String((result as { error?: string }).error ?? '')).toMatch(/unparseable JSON/i);
    expect(fallbackSpy).not.toHaveBeenCalled();
  });
});

describe('DockerController - smartFallback stack-dir evidence', () => {
  const composeYaml = `services:\n  web:\n    image: nginx:alpine\n`;
  let stackDir: string;
  let tmpRoot: string;

  function runningContainer(id: string, name: string, labels: Record<string, string> = {}) {
    return { Id: id, Names: [name], Labels: labels, State: 'running', Status: 'Up', Ports: [] };
  }

  const startedHere = () => ({
    'com.docker.compose.project.working_dir': stackDir,
    'com.docker.compose.project.config_files': path.join(stackDir, 'docker-compose.yml'),
  });

  async function orphansWithEmptyPs() {
    const dc = DockerController.getInstance(1);
    spyOrphanDc(dc, 'fetchComposePsContainers').mockResolvedValue([]);
    return dc.getLegacyOrphanContainersByStack('my-stack');
  }

  beforeEach(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'sencho-orphan-'));
    composeDirRef.current = tmpRoot;
    stackDir = path.join(tmpRoot, 'my-stack');
    await fs.mkdir(stackDir);
    await fs.writeFile(path.join(stackDir, 'docker-compose.yml'), composeYaml);
  });

  afterEach(async () => {
    composeDirRef.current = '/test/compose';
    await fs.rm(tmpRoot, { recursive: true, force: true });
  });

  it.each([
    ['another stack\'s folder after this stack\'s file', (own: string, other: string) => ({ dir: own, files: `${own}/docker-compose.yml,${other}/compose.yaml` }), []],
    ['another stack\'s folder and this stack\'s file', (own: string, other: string) => ({ dir: other, files: `${own}/docker-compose.yml` }), []],
    ['this stack\'s file and an unknown folder', (own: string) => ({ dir: '/srv/gone', files: `${own}/docker-compose.yml` }), ['legacy-web']],
  ] as Array<[string, (own: string, other: string) => { dir: string; files: string }, string[]]>)('judges a name match that records %s', async (_label, record, expected) => {
    const other = path.join(tmpRoot, 'other');
    await fs.mkdir(other);
    await fs.writeFile(path.join(other, 'compose.yaml'), composeYaml);
    const { dir, files } = record(stackDir, other);
    mockDocker.listContainers.mockResolvedValue([
      runningContainer('legacy-web', '/compose-web-1', {
        'com.docker.compose.project': 'other',
        'com.docker.compose.project.working_dir': dir,
        'com.docker.compose.project.config_files': files,
      }),
    ]);
    allStacksRef.current = ['my-stack', 'other'];
    await expect(orphansWithEmptyPs()).resolves.toEqual(expected.map((Id) => ({ Id })));
    await expect(DockerController.getInstance(1).classifyLegacyOrphansForUpdate('my-stack'))
      .resolves.toEqual(expected.length > 0 ? { status: 'orphans', ids: expected } : { status: 'none' });
  });

  it('excludes name-matched containers without stack-dir evidence', async () => {
    mockDocker.listContainers.mockResolvedValue([
      runningContainer('unrelated-web', '/web'),
    ]);
    await expect(orphansWithEmptyPs()).resolves.toEqual([]);
  });

  it('reads an alias-heavy compose file with the finite alias budget', async () => {
    let compose = 'x-r: &r unless-stopped\n';
    for (let i = 1; i <= 101; i++) compose += `x-a${i}: *r\n`;
    compose += 'services:\n  web:\n    image: nginx:alpine\n    restart: *r\n';
    await fs.writeFile(path.join(stackDir, 'docker-compose.yml'), compose);
    mockDocker.listContainers.mockResolvedValue([
      runningContainer('legacy-web', '/web', {
        ...startedHere(),
      }),
    ]);
    await expect(orphansWithEmptyPs()).resolves.toEqual([{ Id: 'legacy-web' }]);
  });

  it('reads a YAML 1.1 compose file in the legacy orphan scan', async () => {
    await fs.writeFile(path.join(stackDir, 'docker-compose.yml'), `%YAML 1.1
---
services:
  web:
    image: nginx:alpine
`);
    mockDocker.listContainers.mockResolvedValue([
      runningContainer('legacy-web', '/web', {
        ...startedHere(),
      }),
    ]);
    await expect(orphansWithEmptyPs()).resolves.toEqual([{ Id: 'legacy-web' }]);
  });

  it('classifies a YAML 1.1 stack through smartFallback when compose ps is empty', async () => {
    await fs.writeFile(path.join(stackDir, 'docker-compose.yml'), `%YAML 1.1
---
services:
  web:
    image: nginx:alpine
`);
    const dc = DockerController.getInstance(1);
    spyOrphanDc(dc, 'fetchComposePsContainers').mockResolvedValue([]);
    mockDocker.listContainers.mockResolvedValue([
      runningContainer('legacy-web', '/web', {
        ...startedHere(),
      }),
    ]);
    await expect(dc.classifyLegacyOrphansForUpdate('my-stack')).resolves.toEqual({
      status: 'orphans',
      ids: ['legacy-web'],
    });
  });

  it('keeps distinct numeric-looking service keys in the legacy scan', async () => {
    await fs.writeFile(path.join(stackDir, 'docker-compose.yml'), [
      'services:',
      '  1e999:',
      '    image: nginx:alpine',
      '    container_name: legacy-special',
      '  Infinity:',
      '    image: nginx:alpine',
      '',
    ].join('\n'));
    mockDocker.listContainers.mockResolvedValue([
      runningContainer('legacy-special', '/legacy-special', {
        ...startedHere(),
      }),
    ]);
    await expect(orphansWithEmptyPs()).resolves.toEqual([{ Id: 'legacy-special' }]);
  });

  it('classifies an alias-heavy stack through smartFallback when compose ps is empty', async () => {
    let compose = 'x-r: &r unless-stopped\n';
    for (let i = 1; i <= 101; i++) compose += `x-a${i}: *r\n`;
    compose += 'services:\n  web:\n    image: nginx:alpine\n    restart: *r\n';
    await fs.writeFile(path.join(stackDir, 'docker-compose.yml'), compose);
    const dc = DockerController.getInstance(1);
    spyOrphanDc(dc, 'fetchComposePsContainers').mockResolvedValue([]);
    mockDocker.listContainers.mockResolvedValue([
      runningContainer('legacy-web', '/web', {
        ...startedHere(),
      }),
    ]);
    await expect(dc.classifyLegacyOrphansForUpdate('my-stack')).resolves.toEqual({
      status: 'orphans',
      ids: ['legacy-web'],
    });
  });

  it('includes name-matched containers whose working_dir equals the stack dir', async () => {
    mockDocker.listContainers.mockResolvedValue([
      runningContainer('legacy-web', '/web', {
        ...startedHere(),
      }),
    ]);
    await expect(orphansWithEmptyPs()).resolves.toEqual([{ Id: 'legacy-web' }]);
  });

  it.each([
    ['no Compose file', {}],
    ['a name relative to an unknown folder', { 'com.docker.compose.project.config_files': 'docker-compose.yml' }],
  ])('leaves a name match alone that records %s', async (_label, files) => {
    mockDocker.listContainers.mockResolvedValue([
      runningContainer('legacy-web', '/web', { 'com.docker.compose.project.working_dir': stackDir, ...files }),
    ]);
    await expect(orphansWithEmptyPs()).resolves.toEqual([]);
  });

  it('lists a name match without its labels', async () => {
    const dc = DockerController.getInstance(1);
    mockDocker.listContainers.mockResolvedValue([
      runningContainer('legacy-web', '/web', { 'com.docker.compose.project.working_dir': stackDir, 'from.a.file': 'text' }),
    ]);
    const listed = await (dc as unknown as { listViaSoftSmartFallback: (name: string, dir: string) => Promise<unknown[]> })
      .listViaSoftSmartFallback('my-stack', stackDir);
    expect(listed).toEqual([expect.objectContaining({ Id: 'legacy-web', Service: 'web' })]);
    expect(JSON.stringify(listed)).not.toContain('from.a.file');
  });

  it('matches working_dir case-insensitively on win32', async () => {
    if (process.platform !== 'win32') return;
    mockDocker.listContainers.mockResolvedValue([
      runningContainer('legacy-web-case', '/web', {
        'com.docker.compose.project.working_dir': stackDir.toUpperCase(),
      }),
    ]);
    await expect(orphansWithEmptyPs()).resolves.toEqual([{ Id: 'legacy-web-case' }]);
  });

  it('excludes name-matched containers whose working_dir points elsewhere', async () => {
    mockDocker.listContainers.mockResolvedValue([
      runningContainer('other-stack-web', '/web', {
        'com.docker.compose.project.working_dir': path.join(tmpRoot, 'other-stack'),
      }),
    ]);
    await expect(orphansWithEmptyPs()).resolves.toEqual([]);
  });

  it('excludes name-matched containers that record no folder, whatever their config_files say', async () => {
    mockDocker.listContainers.mockResolvedValue([
      runningContainer('legacy-cfg', '/my-stack-web-1', {
        'com.docker.compose.project.config_files': path.join(stackDir, 'docker-compose.yml'),
      }),
    ]);
    await expect(orphansWithEmptyPs()).resolves.toEqual([]);
  });

  it('surfaces listContainers failure as classification_failed on update', async () => {
    mockDocker.listContainers.mockRejectedValue(new Error('daemon unavailable'));

    const { default: DockerController } = await import('../services/DockerController');
    const dc = DockerController.getInstance(1);
    spyOrphanDc(dc, 'fetchComposePsContainers').mockResolvedValue([]);
    const result = await dc.classifyLegacyOrphansForUpdate('my-stack');
    expect(result).toEqual({ status: 'classification_failed', error: 'daemon unavailable' });
  });
});

describe('DockerController - missing stack directory', () => {
  const enoent = () => Object.assign(new Error('ENOENT: no such file or directory'), { code: 'ENOENT' });

  beforeEach(() => {
    vi.spyOn(fs, 'stat').mockRejectedValue(enoent());
  });

  it('getContainersByStack returns [] without spawning compose', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const dc = DockerController.getInstance(1);
    const fetchSpy = spyOrphanDc(dc, 'fetchComposePsContainers');

    await expect(dc.getContainersByStack('gone-stack')).resolves.toEqual([]);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(mockExecFileAsync).not.toHaveBeenCalled();
    expect(errSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
    errSpy.mockRestore();
  });

  it('getLegacyOrphanContainersByStack returns [] without spawning compose', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const dc = DockerController.getInstance(1);
    const fetchSpy = spyOrphanDc(dc, 'fetchComposePsContainers');
    const fallbackSpy = spyOrphanDc(dc, 'smartFallback');

    await expect(dc.getLegacyOrphanContainersByStack('gone-stack')).resolves.toEqual([]);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(fallbackSpy).not.toHaveBeenCalled();
    expect(mockExecFileAsync).not.toHaveBeenCalled();
    expect(errSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
    fallbackSpy.mockRestore();
    errSpy.mockRestore();
  });

  it('classifyLegacyOrphansForUpdate returns classification_failed without spawning compose', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const dc = DockerController.getInstance(1);
    const fetchSpy = spyOrphanDc(dc, 'fetchComposePsContainers');

    await expect(dc.classifyLegacyOrphansForUpdate('gone-stack')).resolves.toEqual({
      status: 'classification_failed',
      error: 'Stack directory is gone',
    });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(mockExecFileAsync).not.toHaveBeenCalled();
    expect(errSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
    errSpy.mockRestore();
  });

  it('still logs Docker CLI unavailable when the stack dir exists and compose ENOENT fires', async () => {
    vi.spyOn(fs, 'stat').mockResolvedValue({ isDirectory: () => true } as Awaited<ReturnType<typeof fs.stat>>);
    vi.spyOn(os, 'freemem').mockReturnValue(2 * 1024 * 1024 * 1024);
    vi.spyOn(os, 'totalmem').mockReturnValue(8 * 1024 * 1024 * 1024);
    mockExecFileAsync.mockRejectedValue(Object.assign(new Error('spawn docker ENOENT'), { code: 'ENOENT' }));
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const dc = DockerController.getInstance(1);
    await dc.getContainersByStack('my-stack');

    expect(mockExecFileAsync).toHaveBeenCalled();
    const logged = errSpy.mock.calls.map((c) => c.map(String).join(' ')).join('\n');
    expect(logged).toMatch(/Docker Compose Error for/);
    expect(logged).toContain('Docker CLI unavailable on this node');
    errSpy.mockRestore();
  });

  it('does not run compose ps when the stack inputs expand past the alias budget', async () => {
    mockAuthoredFileArgs.mockReturnValue(['-f', 'compose.yaml']);
    mockAuthoredEnvArgs.mockResolvedValue(['--env-file', '.env']);
    vi.spyOn(fs, 'stat').mockResolvedValue({ isDirectory: () => true } as Awaited<ReturnType<typeof fs.stat>>);
    mockAssertComposeInputs.mockRejectedValueOnce(new MockComposeExpansionRefusal('Compose file "compose.yaml" was refused.'));
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const dc = DockerController.getInstance(1);
    // A refusal is not an empty stack: it reaches the caller instead of falling
    // back to a name-matched listing that reads as "no containers".
    await expect(dc.getContainersByStack('my-stack')).rejects.toBeInstanceOf(MockComposeExpansionRefusal);

    expect(mockAssertComposeInputs).toHaveBeenCalledWith({
      cwd: expect.any(String),
      invocation: ['-f', 'compose.yaml', '--env-file', '.env'],
    });
    expect(mockExecFileAsync).not.toHaveBeenCalled();
    expect(mockDocker.listContainers).not.toHaveBeenCalled();
    const logged = errSpy.mock.calls.map((call) => call.map(String).join(' ')).join('\n');
    expect(logged).toContain('Compose file "compose.yaml" was refused.');
    errSpy.mockRestore();
  });
});


// ── Managed volume prune and estimate read only the volume df section ─────

describe('DockerController - managed volume prune and estimate', () => {
  const volumes = [
    { Name: 'idle', CreatedAt: '2026-01-01T00:00:00Z', Labels: { 'com.docker.compose.project': 'my-stack' } },
    { Name: 'busy', CreatedAt: '2026-01-01T00:00:00Z', Labels: { 'com.docker.compose.project': 'my-stack' } },
    { Name: 'unmeasured', CreatedAt: '2026-01-01T00:00:00Z', Labels: { 'com.docker.compose.project': 'my-stack' } },
    { Name: 'external', CreatedAt: '2026-01-01T00:00:00Z', Labels: { 'com.docker.compose.project': 'other' } },
  ];
  const volumeSection = {
    Volumes: [
      { Name: 'idle', UsageData: { RefCount: 0, Size: 400 } },
      { Name: 'busy', UsageData: { RefCount: 1, Size: 900 } },
      { Name: 'external', UsageData: { RefCount: 0, Size: 50 } },
      // 'unmeasured' is absent from df: its usage is unknown.
    ],
  };

  beforeEach(() => {
    mockDocker.listVolumes.mockResolvedValue({ Volumes: volumes });
    mockDfSections({ volume: volumeSection });
  });

  it('pruneManagedOnly removes only idle managed volumes and never calls the full df', async () => {
    const removed: string[] = [];
    mockDocker.getVolume.mockImplementation((name: string) => ({
      remove: vi.fn().mockImplementation(async () => { removed.push(name); }),
    }));

    const dc = DockerController.getInstance(1);
    const result = await dc.pruneManagedOnly('volumes', ['my-stack']);

    expect(removed).toEqual(['idle']);
    expect(result.reclaimedBytes).toBe(400);
    expect(mockDocker.df).not.toHaveBeenCalled();
  });

  it('estimateManagedReclaim sizes only idle managed volumes and never calls the full df', async () => {
    const dc = DockerController.getInstance(1);
    const estimate = await dc.estimateManagedReclaim('volumes', ['my-stack']);

    expect(estimate.reclaimableBytes).toBe(400);
    expect(mockDocker.df).not.toHaveBeenCalled();
  });

  it('fails visibly, removing nothing, when the volume usage cannot be read', async () => {
    mockDocker.modem.dial.mockImplementation((_o: unknown, cb: (err: Error | null) => void) => cb(new Error('daemon busy')));
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const remove = vi.fn().mockResolvedValue(undefined);
    mockDocker.getVolume.mockReturnValue({ remove });

    const dc = DockerController.getInstance(1);
    await expect(dc.pruneManagedOnly('volumes', ['my-stack'])).rejects.toThrow(/Volume usage is unavailable/);
    await expect(dc.estimateManagedReclaim('volumes', ['my-stack'])).rejects.toThrow(/Volume usage is unavailable/);

    expect(remove).not.toHaveBeenCalled();
  });
});

// ── A prune acts only on stacks in the list it was asked about ────────────

describe('DockerController - prune eligibility follows the requested stack list', () => {
  const volumes = [
    { Name: 'alpha-project_data', CreatedAt: '2026-01-01T00:00:00Z', Labels: { 'com.docker.compose.project': 'alpha-project' } },
    { Name: 'beta-project_data', CreatedAt: '2026-01-01T00:00:00Z', Labels: { 'com.docker.compose.project': 'beta-project' } },
  ];
  const volumeSection = {
    Volumes: volumes.map((volume) => ({ Name: volume.Name, UsageData: { RefCount: 0, Size: 10 } })),
  };
  let removed: string[];

  beforeEach(() => {
    CacheService.getInstance().invalidateNamespace('project-name-map');
    removed = [];
    mockDocker.listVolumes.mockResolvedValue({ Volumes: volumes });
    mockDocker.listContainers.mockResolvedValue([]);
    mockDocker.listImages.mockResolvedValue([]);
    mockDocker.listNetworks.mockResolvedValue([]);
    mockDfSections({ volume: volumeSection });
    mockDocker.getVolume.mockImplementation((name: string) => ({
      remove: vi.fn().mockImplementation(async () => { removed.push(name); }),
    }));
    vi.spyOn(fs, 'readFile').mockImplementation(async (filePath) => {
      const file = String(filePath);
      if (file.includes('/alpha/')) return 'name: alpha-project\nservices:\n  web:\n    image: alpine\n';
      if (file.includes('/beta/')) return 'name: beta-project\nservices:\n  web:\n    image: alpine\n';
      throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('does not remove another stack\'s volume when the cache was warmed from all stacks', async () => {
    await DockerController.resolveProjectNameMap(['alpha', 'beta']);

    await DockerController.getInstance(1).pruneManagedOnly('volumes', ['alpha']);

    expect(removed).toEqual(['alpha-project_data']);
  });

  it('refuses a relocated project env that would claim the requested stack\'s project', async () => {
    allStacksRef.current = ['requested', 'other'];
    vi.spyOn(fs, 'readFile').mockImplementation(async (filePath) => {
      const file = String(filePath);
      if (file === '/test/compose/other/.env') return 'COMPOSE_FILE=sub/compose.yaml\n';
      if (file === '/test/compose/other/sub/.env') return 'COMPOSE_PROJECT_NAME=shared-project\n';
      if (file.endsWith('/.env')) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
      if (file.startsWith('/test/compose/other/')) {
        return 'name: fallback-other\nservices:\n  web:\n    image: alpine\n';
      }
      return 'name: shared-project\nservices:\n  web:\n    image: alpine\n';
    });
    mockDocker.listVolumes.mockResolvedValue({ Volumes: [
      {
        Name: 'shared-project_data',
        CreatedAt: '2026-01-01T00:00:00Z',
        Labels: { 'com.docker.compose.project': 'shared-project' },
      },
    ] });
    mockDfSections({ volume: { Volumes: [
      { Name: 'shared-project_data', UsageData: { RefCount: 0, Size: 10 } },
    ] } });

    await DockerController.getInstance(1).pruneManagedOnly('volumes', ['requested']);

    expect(removed).toEqual([]);
  });

  it('removes the requested stack\'s own volume when the cache was warmed from a different list', async () => {
    await DockerController.resolveProjectNameMap(['beta']);

    await DockerController.getInstance(1).pruneManagedOnly('volumes', ['alpha']);

    expect(removed).toEqual(['alpha-project_data']);
  });

  it('refuses and removes nothing when a stack\'s ownership cannot be read', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(fs, 'readFile').mockRejectedValue(Object.assign(new Error('denied'), { code: 'EACCES' }));
    // The directory project would be eligible if the failed read were treated as
    // an implicit directory name. Unknown ownership must refuse, not delete.
    mockDocker.listVolumes.mockResolvedValue({ Volumes: [
      { Name: 'alpha_data', CreatedAt: '2026-01-01T00:00:00Z', Labels: { 'com.docker.compose.project': 'alpha' } },
    ] });
    mockDfSections({ volume: { Volumes: [{ Name: 'alpha_data', UsageData: { RefCount: 0, Size: 10 } }] } });

    await expect(DockerController.getInstance(1).pruneManagedOnly('volumes', ['alpha']))
      .rejects.toThrow(/Stack ownership cannot be established/);

    expect(removed).toEqual([]);
  });

  it('does not treat a directory alias as ownership when the stack declares another project', async () => {
    vi.spyOn(fs, 'readFile').mockImplementation(async (filePath) => {
      if (String(filePath).includes('/MyApp/')) return 'name: staging\nservices:\n  web:\n    image: alpine\n';
      throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    });
    mockDocker.listVolumes.mockResolvedValue({ Volumes: [
      { Name: 'myapp_data', Labels: { 'com.docker.compose.project': 'myapp' } },
    ] });
    mockDfSections({ volume: { Volumes: [{ Name: 'myapp_data', UsageData: { RefCount: 0, Size: 10 } }] } });

    await DockerController.getInstance(1).pruneManagedOnly('volumes', ['MyApp']);

    expect(removed).toEqual([]);
  });

  it('does not resolve a project claimed by more than one requested stack', async () => {
    vi.spyOn(fs, 'readFile').mockImplementation(async (filePath) => {
      if (String(filePath).includes('/stack-a/') || String(filePath).includes('/stack-b/')) {
        return 'name: shared-project\nservices:\n  web:\n    image: alpine\n';
      }
      throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    });
    mockDocker.listVolumes.mockResolvedValue({ Volumes: [
      { Name: 'shared_data', Labels: { 'com.docker.compose.project': 'shared-project' } },
    ] });
    mockDfSections({ volume: { Volumes: [{ Name: 'shared_data', UsageData: { RefCount: 0, Size: 10 } }] } });

    await DockerController.getInstance(1).pruneManagedOnly('volumes', ['stack-a', 'stack-b']);

    expect(removed).toEqual([]);
  });

  it('does not attribute a volume by service name without project or path evidence', async () => {
    mockDocker.listVolumes.mockResolvedValue({ Volumes: [
      { Name: 'service_data', Labels: { 'com.docker.compose.service': 'alpha' } },
    ] });
    mockDfSections({ volume: { Volumes: [{ Name: 'service_data', UsageData: { RefCount: 0, Size: 10 } }] } });

    const plan = await DockerController.getInstance(1).buildPrunePlan(['volumes'], 'managed', ['alpha'], 1);

    expect(plan.items).toEqual([]);
  });

  it('reads ownership fresh instead of trusting a cache entry after a compose edit', async () => {
    mockDocker.listVolumes.mockResolvedValue({ Volumes: [
      { Name: 'alpha_data', Labels: { 'com.docker.compose.project': 'alpha' } },
    ] });
    mockDfSections({ volume: { Volumes: [{ Name: 'alpha_data', UsageData: { RefCount: 0, Size: 10 } }] } });
    vi.spyOn(fs, 'readFile').mockImplementation(async () => 'services:\n  web:\n    image: alpine\n');
    await DockerController.resolveProjectNameMap(['alpha']);

    // A direct edit changes the project without going through a Sencho write.
    vi.spyOn(fs, 'readFile').mockImplementation(async () =>
      'name: beta-project\nservices:\n  web:\n    image: alpine\n');

    await DockerController.getInstance(1).pruneManagedOnly('volumes', ['alpha']);

    expect(removed).toEqual([]);
  });

  it('estimates only the requested stack\'s volumes after an all-stack lookup', async () => {
    await DockerController.resolveProjectNameMap(['alpha', 'beta']);

    const estimate = await DockerController.getInstance(1).estimateManagedReclaim('volumes', ['alpha']);

    expect(estimate.reclaimableBytes).toBe(10);
  });

  it('keeps a plan and its execution scoped to the requested list when the cache changes in between', async () => {
    const dc = DockerController.getInstance(1);
    const plan = await dc.buildPrunePlan(['volumes'], 'managed', ['alpha'], 1);
    expect(plan.items.map((item) => item.id)).toEqual(['alpha-project_data']);

    // Another request resolves a different list between the preview and execute.
    await DockerController.resolveProjectNameMap(['alpha', 'beta']);
    await dc.executePrunePlan(plan, ['alpha']);

    expect(removed).toEqual(['alpha-project_data']);
  });

  it('refuses a plan whose ownership changed before execution, even after invalidation', async () => {
    const dc = DockerController.getInstance(1);
    const plan = await dc.buildPrunePlan(['volumes'], 'managed', ['alpha'], 1);
    expect(plan.items.map((item) => item.id)).toEqual(['alpha-project_data']);

    // The stack is saved under a different project and the cache is dropped.
    vi.spyOn(fs, 'readFile').mockImplementation(async (filePath) => {
      if (String(filePath).includes('/alpha/')) return 'name: beta-project\nservices:\n  web:\n    image: alpine\n';
      throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    });
    CacheService.getInstance().invalidateNamespace('project-name-map');

    await expect(dc.executePrunePlan(plan, ['alpha'])).rejects.toBeInstanceOf(PrunePlanStaleError);
    expect(removed).toEqual([]);
  });

  it('skips a volume whose owner changed between freshness check and removal', async () => {
    const alpha = {
      Name: 'alpha-project_data',
      CreatedAt: '2026-01-01T00:00:00Z',
      Labels: { 'com.docker.compose.project': 'alpha-project' },
    };
    const beta = { ...alpha, Labels: { 'com.docker.compose.project': 'beta-project' } };
    mockDocker.listVolumes
      .mockResolvedValueOnce({ Volumes: [alpha] })
      .mockResolvedValueOnce({ Volumes: [alpha] })
      .mockResolvedValue({ Volumes: [beta] });
    mockDfSections({ volume: { Volumes: [{ Name: 'alpha-project_data', UsageData: { RefCount: 0, Size: 10 } }] } });
    const dc = DockerController.getInstance(1);
    const plan = await dc.buildPrunePlan(['volumes'], 'managed', ['alpha', 'beta'], 1);

    const result = await dc.executePrunePlan(plan, ['alpha', 'beta']);

    expect(result.outcomes).toEqual([
      expect.objectContaining({ status: 'skipped', reason: 'Volume ownership changed since the plan was built' }),
    ]);
    expect(removed).toEqual([]);
  });

  it('skips a volume that was replaced under the same name after the plan', async () => {
    const older = {
      Name: 'alpha-project_data',
      CreatedAt: '2026-01-01T00:00:00Z',
      Labels: { 'com.docker.compose.project': 'alpha-project' },
    };
    const replaced = { ...older, CreatedAt: '2026-01-02T00:00:00Z' };
    mockDocker.listVolumes
      .mockResolvedValueOnce({ Volumes: [older] })
      .mockResolvedValueOnce({ Volumes: [older] })
      .mockResolvedValue({ Volumes: [replaced] });
    mockDfSections({ volume: { Volumes: [{ Name: 'alpha-project_data', UsageData: { RefCount: 0, Size: 10 } }] } });
    const dc = DockerController.getInstance(1);
    const plan = await dc.buildPrunePlan(['volumes'], 'managed', ['alpha'], 1);

    const result = await dc.executePrunePlan(plan, ['alpha']);

    expect(result.outcomes).toEqual([
      expect.objectContaining({ status: 'skipped', reason: 'Volume was replaced since the plan was built' }),
    ]);
    expect(removed).toEqual([]);
  });

  it('uses the node compose directory for prune and estimate', async () => {
    composeDirRef.current = '/node/compose';
    vi.spyOn(fs, 'readFile').mockImplementation(async (filePath) => {
      if (String(filePath).startsWith('/node/compose/alpha/')) {
        return 'name: node-project\nservices:\n  web:\n    image: alpine\n';
      }
      throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    });
    mockDocker.listVolumes.mockResolvedValue({ Volumes: [
      { Name: 'node-project_data', CreatedAt: '2026-01-01T00:00:00Z', Labels: { 'com.docker.compose.project': 'node-project' } },
    ] });
    mockDfSections({ volume: { Volumes: [{ Name: 'node-project_data', UsageData: { RefCount: 0, Size: 10 } }] } });
    const dc = DockerController.getInstance(1);

    const estimate = await dc.estimateManagedReclaim('volumes', ['alpha']);
    await dc.pruneManagedOnly('volumes', ['alpha']);

    expect(estimate.reclaimableBytes).toBe(10);
    expect(removed).toEqual(['node-project_data']);
  });

  it('uses the node compose directory for plan and execute', async () => {
    composeDirRef.current = '/node/compose';
    vi.spyOn(fs, 'readFile').mockImplementation(async (filePath) => {
      if (String(filePath).startsWith('/node/compose/alpha/')) {
        return 'name: node-project\nservices:\n  web:\n    image: alpine\n';
      }
      throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    });
    mockDocker.listVolumes.mockResolvedValue({ Volumes: [
      { Name: 'node-project_data', CreatedAt: '2026-01-01T00:00:00Z', Labels: { 'com.docker.compose.project': 'node-project' } },
    ] });
    mockDfSections({ volume: { Volumes: [{ Name: 'node-project_data', UsageData: { RefCount: 0, Size: 10 } }] } });
    const dc = DockerController.getInstance(1);

    const plan = await dc.buildPrunePlan(['volumes'], 'managed', ['alpha'], 1);
    await dc.executePrunePlan(plan, ['alpha']);

    expect(plan.items.map((item) => item.id)).toEqual(['node-project_data']);
    expect(removed).toEqual(['node-project_data']);
  });

  it('rejects a project label contradicted by a path outside the requested list', async () => {
    vi.spyOn(fs, 'readFile').mockImplementation(async (filePath) => {
      const file = String(filePath);
      if (file.includes('/requested/') || file.includes('/other/')) {
        return 'services:\n  web:\n    image: alpine\n';
      }
      throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    });
    mockDocker.listVolumes.mockResolvedValue({ Volumes: [{
      Name: 'requested_data',
      Labels: {
        'com.docker.compose.project': 'requested',
        'com.docker.compose.project.working_dir': '/test/compose/other',
        'com.docker.compose.project.config_files': '/test/compose/other/compose.yaml',
      },
    }] });
    mockDfSections({ volume: { Volumes: [{ Name: 'requested_data', UsageData: { RefCount: 0, Size: 10 } }] } });

    await DockerController.getInstance(1).pruneManagedOnly('volumes', ['requested']);

    expect(removed).toEqual([]);
  });

  it('does not attribute a path-only resource to a stack outside the requested list', async () => {
    vi.spyOn(fs, 'readFile').mockImplementation(async (filePath) => {
      const file = String(filePath);
      if (file.includes('/requested/') || file.includes('/other/')) {
        return 'services:\n  web:\n    image: alpine\n';
      }
      throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    });
    mockDocker.listVolumes.mockResolvedValue({ Volumes: [{
      Name: 'other_data',
      Labels: { 'com.docker.compose.project.working_dir': '/test/compose/other' },
    }] });
    mockDfSections({ volume: { Volumes: [{ Name: 'other_data', UsageData: { RefCount: 0, Size: 10 } }] } });

    await DockerController.getInstance(1).pruneManagedOnly('volumes', ['requested']);

    expect(removed).toEqual([]);
  });

  it('attributes a container whose extra Compose file is outside the stack catalog', async () => {
    // Sencho itself starts stacks with overlays the stack folder does not hold:
    // a mesh override under the data directory, or a digest-pin or decrypt
    // overlay in a temporary directory. The project label still names the stack.
    mockDocker.listContainers.mockResolvedValue([{
      Id: 'mesh-c1',
      Names: ['/requested-web-1'],
      State: 'exited',
      ImageID: 'img-mesh',
      Labels: {
        'com.docker.compose.project': 'requested',
        'com.docker.compose.project.working_dir': '/test/compose/requested',
        'com.docker.compose.project.config_files':
          '/test/compose/requested/compose.yaml,/var/lib/sencho/mesh/overrides/requested.yaml',
      },
    }]);

    const plan = await DockerController.getInstance(1).buildPrunePlan(
      ['containers'], 'managed', ['requested'], 1,
    );

    expect(plan.items).toEqual([
      expect.objectContaining({ id: 'mesh-c1', stackName: 'requested' }),
    ]);
  });

  it('attributes a container first started from a host path outside the compose root', async () => {
    mockDocker.listContainers.mockResolvedValue([{
      Id: 'host-c1',
      Names: ['/host-c1'],
      State: 'exited',
      ImageID: 'img-host',
      Labels: {
        'com.docker.compose.project': 'requested',
        'com.docker.compose.project.working_dir': '/srv/host/requested',
        'com.docker.compose.project.config_files': '/srv/host/requested/docker-compose.yml',
      },
    }]);

    const plan = await DockerController.getInstance(1).buildPrunePlan(
      ['containers'], 'managed', ['requested'], 1,
    );

    expect(plan.items).toEqual([
      expect.objectContaining({ id: 'host-c1', stackName: 'requested' }),
    ]);
  });

  it('reports a running stack with an external override as running, not unknown', async () => {
    CacheService.getInstance().flush();
    mockDocker.listContainers.mockResolvedValue([{
      Id: 'mesh-live',
      Names: ['/requested-web-1'],
      State: 'running',
      Status: 'Up 2 days',
      Image: 'nginx',
      Created: 1000,
      Labels: {
        'com.docker.compose.project': 'requested',
        'com.docker.compose.project.working_dir': '/test/compose/requested',
        'com.docker.compose.project.config_files':
          '/test/compose/requested/compose.yaml,/var/lib/sencho/mesh/overrides/requested.yaml',
      },
    }]);
    mockDocker.getContainer.mockReturnValue({
      inspect: vi.fn().mockResolvedValue({ State: { StartedAt: '2026-06-09T12:00:00.000Z' } }),
    });

    const result = await DockerController.getInstance(1).getBulkStackStatuses(['requested']);

    expect(result['requested'].status).toBe('running');
    expect(result['requested'].running).toBe(1);
  });

  it('does not attribute a container whose paths name another stack', async () => {
    mockDocker.listContainers.mockResolvedValue([{
      Id: 'other-c1',
      Names: ['/other'],
      State: 'exited',
      ImageID: 'img-other',
      Labels: {
        'com.docker.compose.project': 'requested',
        'com.docker.compose.project.working_dir': '/test/compose/other',
        'com.docker.compose.project.config_files': '/test/compose/other/compose.yaml',
      },
    }]);

    const plan = await DockerController.getInstance(1).buildPrunePlan(
      ['containers'], 'managed', ['requested'], 1,
    );

    expect(plan.items).toEqual([]);
  });

  it('does not attribute a path-only or service-only container', async () => {
    mockDocker.listContainers.mockResolvedValue([
      {
        Id: 'path-c1', Names: ['/path'], State: 'exited', ImageID: 'img-path',
        Labels: { 'com.docker.compose.project.working_dir': '/test/compose/requested' },
      },
      {
        Id: 'service-c1', Names: ['/service'], State: 'exited', ImageID: 'img-service',
        Labels: { 'com.docker.compose.service': 'requested' },
      },
    ]);

    const plan = await DockerController.getInstance(1).buildPrunePlan(
      ['containers'], 'managed', ['requested'], 1,
    );

    expect(plan.items).toEqual([]);
  });

  it('excludes a zero-date or same-second volume from the plan', async () => {
    const fixed = Date.parse('2026-06-01T12:00:00.000Z');
    vi.spyOn(Date, 'now').mockReturnValue(fixed);
    mockDocker.listVolumes.mockResolvedValue({ Volumes: [
      { Name: 'zero_data', CreatedAt: '0001-01-01T00:00:00Z', Labels: { 'com.docker.compose.project': 'requested' } },
      { Name: 'same_second_data', CreatedAt: '2026-06-01T12:00:00Z', Labels: { 'com.docker.compose.project': 'requested' } },
      { Name: 'old_data', CreatedAt: '2026-06-01T11:59:59Z', Labels: { 'com.docker.compose.project': 'requested' } },
    ] });
    mockDfSections({ volume: { Volumes: [
      { Name: 'zero_data', UsageData: { RefCount: 0, Size: 10 } },
      { Name: 'same_second_data', UsageData: { RefCount: 0, Size: 10 } },
      { Name: 'old_data', UsageData: { RefCount: 0, Size: 10 } },
    ] } });

    const plan = await DockerController.getInstance(1).buildPrunePlan(
      ['volumes'], 'managed', ['requested'], 1,
    );

    expect(plan.items.map((item) => item.id)).toEqual(['old_data']);
  });

  it('skips a zero-date volume in immediate prune', async () => {
    mockDocker.listVolumes.mockResolvedValue({ Volumes: [
      { Name: 'zero_data', CreatedAt: '0001-01-01T00:00:00Z', Labels: { 'com.docker.compose.project': 'requested' } },
      { Name: 'old_data', CreatedAt: '2026-01-01T00:00:00Z', Labels: { 'com.docker.compose.project': 'requested' } },
    ] });
    mockDfSections({ volume: { Volumes: [
      { Name: 'zero_data', UsageData: { RefCount: 0, Size: 10 } },
      { Name: 'old_data', UsageData: { RefCount: 0, Size: 10 } },
    ] } });

    await DockerController.getInstance(1).pruneManagedOnly('volumes', ['requested']);

    expect(removed).toEqual(['old_data']);
  });

  it('re-resolves managed image ownership immediately before the delete', async () => {
    vi.restoreAllMocks();
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sencho-image-owner-'));
    const composeFile = path.join(dir, 'img-stack', 'compose.yaml');
    composeDirRef.current = dir;
    allStacksRef.current = ['img-stack'];
    try {
      await fs.mkdir(path.join(dir, 'img-stack'), { recursive: true });
      await fs.writeFile(composeFile, 'name: img-project\nservices:\n  web:\n    image: alpine\n');
      mockDocker.listContainers.mockResolvedValue([]);
      // The project edit lands after the candidate review listing and before
      // the per-candidate live read that precedes the delete.
      let listings = 0;
      mockDocker.listImages.mockImplementation(async () => {
        listings += 1;
        if (listings > 1) {
          await fs.writeFile(composeFile, 'name: other-project\nservices:\n  web:\n    image: alpine\n');
        }
        return [
          { Id: 'img1', RepoTags: ['app:1'], Containers: 0, SharedSize: 0, Size: 100, Labels: { 'com.docker.compose.project': 'img-project' } },
        ];
      });
      const remove = vi.fn().mockResolvedValue(undefined);
      mockDocker.getImage.mockReturnValue({ remove });

      await DockerController.getInstance(1).pruneManagedOnly('images', ['img-stack']);

      expect(remove).not.toHaveBeenCalled();
    } finally {
      composeDirRef.current = '/test/compose';
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('skips a planned image whose ownership changed before execution', async () => {
    vi.restoreAllMocks();
    // Keep the hold sets readable after restoring the other spies; an
    // unreadable hold set now fails closed and would mask the ownership check.
    vi.spyOn(StackUpdateRecoveryService.getInstance(), 'getHeldImageIds').mockReturnValue(new Set());
    vi.spyOn(ServiceUpdateRecoveryService.getInstance(), 'getHeldImageIds').mockReturnValue(new Set());
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sencho-image-plan-owner-'));
    const composeFile = path.join(dir, 'img-stack', 'compose.yaml');
    composeDirRef.current = dir;
    allStacksRef.current = ['img-stack'];
    try {
      await fs.mkdir(path.join(dir, 'img-stack'), { recursive: true });
      await fs.writeFile(composeFile, 'name: img-project\nservices:\n  web:\n    image: alpine\n');
      mockDocker.listContainers.mockResolvedValue([]);
      mockDocker.listImages.mockResolvedValue([
        { Id: 'img1', RepoTags: ['app:1'], Size: 100, Containers: 0, Labels: { 'com.docker.compose.project': 'img-project' } },
      ]);
      const remove = vi.fn().mockResolvedValue(undefined);
      mockDocker.getImage.mockReturnValue({ remove });
      const dc = DockerController.getInstance(1);
      const plan = await dc.buildPrunePlan(['images'], 'managed', ['img-stack'], 1);
      expect(plan.items.map((item) => item.id)).toEqual(['img1']);

      await fs.writeFile(composeFile, 'name: other-project\nservices:\n  web:\n    image: alpine\n');
      vi.spyOn(dc, 'assertPlanFresh').mockResolvedValue(plan);
      const result = await dc.executePrunePlan(plan, ['img-stack']);

      expect(result.outcomes).toEqual([
        expect.objectContaining({
          status: 'failed',
          error: expect.stringMatching(/ownership could not be verified/i),
        }),
      ]);
      expect(result.success).toBe(false);
      expect(remove).not.toHaveBeenCalled();
    } finally {
      composeDirRef.current = '/test/compose';
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('refuses when a selected project env file cannot be read', async () => {
    mockAuthoredEnvArgs.mockResolvedValue(['--env-file', '/srv/env/missing.env']);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    mockDocker.listVolumes.mockResolvedValue({ Volumes: [
      { Name: 'requested_data', CreatedAt: '2026-01-01T00:00:00Z', Labels: { 'com.docker.compose.project': 'requested' } },
    ] });
    mockDfSections({ volume: { Volumes: [{ Name: 'requested_data', UsageData: { RefCount: 0, Size: 10 } }] } });

    await expect(DockerController.getInstance(1).pruneManagedOnly('volumes', ['requested']))
      .rejects.toThrow(/Stack ownership cannot be established/);

    expect(removed).toEqual([]);
  });

  it('resolves an interpolated project name from the stack environment', async () => {
    vi.restoreAllMocks();
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sencho-project-env-'));
    composeDirRef.current = dir;
    try {
      await fs.mkdir(path.join(dir, 'app'), { recursive: true });
      await fs.writeFile(path.join(dir, 'app', 'compose.yaml'), 'name: ${PROJECT_NAME}\nservices:\n  web:\n    image: alpine\n');
      await fs.writeFile(path.join(dir, 'app', '.env'), 'PROJECT_NAME=resolved-project\n');
      mockDocker.listVolumes.mockResolvedValue({ Volumes: [
        { Name: 'resolved-project_data', CreatedAt: '2026-01-01T00:00:00Z', Labels: { 'com.docker.compose.project': 'resolved-project' } },
      ] });
      mockDfSections({ volume: { Volumes: [{ Name: 'resolved-project_data', UsageData: { RefCount: 0, Size: 10 } }] } });

      await DockerController.getInstance(1).pruneManagedOnly('volumes', ['app']);

      expect(removed).toEqual(['resolved-project_data']);
    } finally {
      composeDirRef.current = '/test/compose';
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('uses an override project name instead of the root file name', async () => {
    vi.restoreAllMocks();
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sencho-project-override-'));
    composeDirRef.current = dir;
    try {
      await fs.mkdir(path.join(dir, 'app'), { recursive: true });
      await fs.writeFile(path.join(dir, 'app', 'compose.yaml'), 'name: root-project\nservices:\n  web:\n    image: alpine\n');
      await fs.writeFile(path.join(dir, 'app', 'compose.override.yaml'), 'name: override-project\n');
      mockDocker.listVolumes.mockResolvedValue({ Volumes: [
        { Name: 'override-project_data', CreatedAt: '2026-01-01T00:00:00Z', Labels: { 'com.docker.compose.project': 'override-project' } },
      ] });
      mockDfSections({ volume: { Volumes: [{ Name: 'override-project_data', UsageData: { RefCount: 0, Size: 10 } }] } });

      await DockerController.getInstance(1).pruneManagedOnly('volumes', ['app']);

      expect(removed).toEqual(['override-project_data']);
    } finally {
      composeDirRef.current = '/test/compose';
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('refuses a volume replaced before the plan freshness rebuild', async () => {
    const older = {
      Name: 'alpha-project_data',
      CreatedAt: '2026-01-01T00:00:00Z',
      Labels: { 'com.docker.compose.project': 'alpha-project' },
    };
    const replaced = { ...older, CreatedAt: '2026-01-02T00:00:00Z' };
    mockDocker.listVolumes
      .mockResolvedValueOnce({ Volumes: [older] })
      .mockResolvedValueOnce({ Volumes: [replaced] })
      .mockResolvedValue({ Volumes: [replaced] });
    mockDfSections({ volume: { Volumes: [{ Name: 'alpha-project_data', UsageData: { RefCount: 0, Size: 10 } }] } });
    const dc = DockerController.getInstance(1);
    const plan = await dc.buildPrunePlan(['volumes'], 'managed', ['alpha'], 1);

    await expect(dc.executePrunePlan(plan, ['alpha'])).rejects.toBeInstanceOf(PrunePlanStaleError);
    expect(removed).toEqual([]);
  });

  it('refuses a volume reassigned before the plan freshness rebuild', async () => {
    const alpha = {
      Name: 'alpha-project_data',
      CreatedAt: '2026-01-01T00:00:00Z',
      Labels: { 'com.docker.compose.project': 'alpha-project' },
    };
    const beta = { ...alpha, Labels: { 'com.docker.compose.project': 'beta-project' } };
    mockDocker.listVolumes
      .mockResolvedValueOnce({ Volumes: [alpha] })
      .mockResolvedValueOnce({ Volumes: [beta] })
      .mockResolvedValue({ Volumes: [beta] });
    mockDfSections({ volume: { Volumes: [{ Name: 'alpha-project_data', UsageData: { RefCount: 0, Size: 10 } }] } });
    const dc = DockerController.getInstance(1);
    const plan = await dc.buildPrunePlan(['volumes'], 'managed', ['alpha', 'beta'], 1);

    await expect(dc.executePrunePlan(plan, ['alpha', 'beta'])).rejects.toBeInstanceOf(PrunePlanStaleError);
    expect(removed).toEqual([]);
  });

  it('excludes a volume with no creation time from the plan', async () => {
    mockDocker.listVolumes.mockResolvedValue({ Volumes: [
      { Name: 'alpha-project_data', Labels: { 'com.docker.compose.project': 'alpha-project' } },
    ] });
    mockDfSections({ volume: { Volumes: [{ Name: 'alpha-project_data', UsageData: { RefCount: 0, Size: 10 } }] } });
    const dc = DockerController.getInstance(1);
    const plan = await dc.buildPrunePlan(['volumes'], 'managed', ['alpha'], 1);

    expect(plan.items).toEqual([]);
    const result = await dc.executePrunePlan(plan, ['alpha']);
    expect(result.outcomes).toEqual([]);
    expect(removed).toEqual([]);
  });

  it('revalidates immediate prune ownership after the usage read', async () => {
    let compose = 'services:\n  web:\n    image: alpine\n';
    mockDocker.listVolumes.mockResolvedValue({ Volumes: [
      { Name: 'alpha_data', Labels: { 'com.docker.compose.project': 'alpha' } },
    ] });
    vi.spyOn(fs, 'readFile').mockImplementation(async () => compose);
    mockDocker.modem.dial.mockImplementation(
      (_opts: unknown, cb: (err: Error | null, data?: unknown) => void) => {
        compose = 'name: beta-project\nservices:\n  web:\n    image: alpine\n';
        cb(null, { Volumes: [{ Name: 'alpha_data', UsageData: { RefCount: 0, Size: 10 } }] });
      },
    );

    await DockerController.getInstance(1).pruneManagedOnly('volumes', ['alpha']);

    expect(removed).toEqual([]);
  });

  it('revalidates plan ownership after the usage read', async () => {
    const alpha = {
      Name: 'alpha-project_data',
      CreatedAt: '2026-01-01T00:00:00Z',
      Labels: { 'com.docker.compose.project': 'alpha-project' },
    };
    let compose = 'name: alpha-project\nservices:\n  web:\n    image: alpine\n';
    mockDocker.listVolumes.mockResolvedValue({ Volumes: [alpha] });
    vi.spyOn(fs, 'readFile').mockImplementation(async (filePath) => {
      if (String(filePath).includes('/alpha/')) return compose;
      throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    });
    mockDfSections({ volume: { Volumes: [{ Name: 'alpha-project_data', UsageData: { RefCount: 0, Size: 10 } }] } });
    const dc = DockerController.getInstance(1);
    const plan = await dc.buildPrunePlan(['volumes'], 'managed', ['alpha'], 1);
    let usageReads = 0;
    mockDocker.modem.dial.mockImplementation(
      (_opts: unknown, cb: (err: Error | null, data?: unknown) => void) => {
        usageReads += 1;
        // The first read belongs to the freshness rebuild; edit after its usage.
        if (usageReads > 1) compose = 'name: beta-project\nservices:\n  web:\n    image: alpine\n';
        cb(null, { Volumes: [{ Name: 'alpha-project_data', UsageData: { RefCount: 0, Size: 10 } }] });
      },
    );

    const result = await dc.executePrunePlan(plan, ['alpha']);

    expect(result.outcomes).toEqual([
      expect.objectContaining({ status: 'skipped', reason: 'No longer a managed volume' }),
    ]);
    expect(removed).toEqual([]);
  });
});

describe('DockerController - prune plan with an unreadable stack', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function stubStackFiles() {
    allStacksRef.current = [...allStacksRef.current, 'broken'];
    vi.spyOn(fs, 'readFile').mockImplementation(async (filePath) => {
      const file = String(filePath);
      if (file.includes('/requested/')) {
        return 'name: requested\nservices:\n  web:\n    image: alpine\n';
      }
      if (file.includes('/broken/')) {
        // Invalid YAML: the stack's Compose identity cannot be read.
        return 'services: [';
      }
      throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    });
  }

  it('refuses a managed-scope plan and names the unreadable stack', async () => {
    stubStackFiles();

    const error = await DockerController.getInstance(1)
      .buildPrunePlan(['volumes'], 'managed', ['requested', 'broken'], 1)
      .catch((err: unknown) => err);

    expect(error).toBeInstanceOf(PruneOwnershipUnknownError);
    expect((error as PruneOwnershipUnknownError).stacks).toEqual(['broken']);
    expect((error as Error).message).toContain('broken');
  });

  it('builds the all-scope plan even when another stack cannot be read', async () => {
    stubStackFiles();
    mockDocker.listVolumes.mockResolvedValue({ Volumes: [{
      Name: 'requested_data',
      CreatedAt: '2026-01-01T00:00:00Z',
      Labels: { 'com.docker.compose.project': 'requested' },
    }] });
    mockDfSections({ volume: { Volumes: [
      { Name: 'requested_data', UsageData: { RefCount: 0, Size: 10 } },
    ] } });

    const plan = await DockerController.getInstance(1)
      .buildPrunePlan(['volumes'], 'all', ['requested', 'broken'], 1);

    expect(plan.items.map((item) => item.id)).toEqual(['requested_data']);
  });
});

describe('DockerController - relative and symlinked Compose paths', () => {
  let root = '';

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'sencho-relative-paths-'));
    for (const stack of ['relative-stack', 'victim-stack', 'symlink-stack']) {
      await fs.mkdir(path.join(root, stack), { recursive: true });
      await fs.writeFile(
        path.join(root, stack, 'compose.yaml'),
        'services:\n  web:\n    image: alpine\n',
        'utf8',
      );
    }
    composeDirRef.current = root;
    allStacksRef.current = ['relative-stack', 'victim-stack', 'symlink-stack'];
    CacheService.getInstance().flush();
  });

  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  const container = (id: string, project: string, configFiles: string) => ({
    Id: id,
    Names: [`/${id}`],
    State: 'exited',
    ImageID: `img-${id}`,
    Labels: {
      'com.docker.compose.project': project,
      'com.docker.compose.project.working_dir': path.join(root, project),
      'com.docker.compose.project.config_files': configFiles,
    },
  });

  it('resolves a relative config file against working_dir and refuses another stack', async () => {
    mockDocker.listContainers.mockResolvedValue([
      container('collide', 'relative-stack', 'compose.yaml,../victim-stack/compose.yaml'),
    ]);

    const plan = await DockerController.getInstance(1)
      .buildPrunePlan(['containers'], 'managed', ['relative-stack', 'victim-stack', 'symlink-stack'], 1);

    expect(plan.items).toEqual([]);
  });

  it('accepts a relative config file that stays inside the stack', async () => {
    mockDocker.listContainers.mockResolvedValue([
      container('inside', 'relative-stack', 'compose.yaml'),
    ]);

    const plan = await DockerController.getInstance(1)
      .buildPrunePlan(['containers'], 'managed', ['relative-stack', 'victim-stack', 'symlink-stack'], 1);

    expect(plan.items).toEqual([
      expect.objectContaining({ id: 'inside', stackName: 'relative-stack' }),
    ]);
  });

  it('refuses a symlinked config file that resolves into another stack', async () => {
    await fs.mkdir(path.join(root, 'link-dir'), { recursive: true });
    await fs.symlink(path.join(root, 'victim-stack'), path.join(root, 'link-dir', 'victim-link'));
    mockDocker.listContainers.mockResolvedValue([
      container(
        'symlink',
        'symlink-stack',
        `${path.join(root, 'symlink-stack', 'compose.yaml')},${path.join(root, 'link-dir', 'victim-link', 'compose.yaml')}`,
      ),
    ]);

    const plan = await DockerController.getInstance(1)
      .buildPrunePlan(['containers'], 'managed', ['relative-stack', 'victim-stack', 'symlink-stack'], 1);

    expect(plan.items).toEqual([]);
  });

  it('keeps a file inside one stack that symlinks into another with that stack', async () => {
    const longDir = path.join(root, 'long-stack-name');
    const shortDir = path.join(root, 'a');
    await fs.mkdir(longDir, { recursive: true });
    await fs.mkdir(shortDir, { recursive: true });
    for (const dir of [longDir, shortDir]) {
      await fs.writeFile(path.join(dir, 'compose.yaml'), 'services:\n  web:\n    image: alpine\n', 'utf8');
    }
    allStacksRef.current = ['long-stack-name', 'a'];
    CacheService.getInstance().flush();

    // The lexical path is inside the stack's own folder, so the file belongs to
    // that stack even when its target is a shared file in another stack. A stack
    // whose own compose file is a symlink must still be manageable.
    const longLink = path.join(longDir, 'link.yaml');
    await fs.symlink(path.join(shortDir, 'compose.yaml'), longLink);
    mockDocker.listContainers.mockResolvedValue([
      container('long-links-short', 'long-stack-name', `${path.join(longDir, 'compose.yaml')},${longLink}`),
    ]);
    const first = await DockerController.getInstance(1)
      .buildPrunePlan(['containers'], 'managed', ['long-stack-name', 'a'], 1);
    expect(first.items).toEqual([
      expect.objectContaining({ id: 'long-links-short', stackName: 'long-stack-name' }),
    ]);

    // The reverse direction: a file in the shorter stack name symlinks into the
    // longer one.
    const shortLink = path.join(shortDir, 'link.yaml');
    await fs.symlink(path.join(longDir, 'compose.yaml'), shortLink);
    mockDocker.listContainers.mockResolvedValue([
      container('short-links-long', 'a', `${path.join(shortDir, 'compose.yaml')},${shortLink}`),
    ]);
    const second = await DockerController.getInstance(1)
      .buildPrunePlan(['containers'], 'managed', ['long-stack-name', 'a'], 1);
    expect(second.items).toEqual([
      expect.objectContaining({ id: 'short-links-long', stackName: 'a' }),
    ]);
  });

  it('accepts a symlinked config file that resolves inside the stack', async () => {
    await fs.mkdir(path.join(root, 'link-dir'), { recursive: true });
    await fs.symlink(path.join(root, 'symlink-stack'), path.join(root, 'link-dir', 'self-link'));
    mockDocker.listContainers.mockResolvedValue([
      container(
        'self-symlink',
        'symlink-stack',
        `${path.join(root, 'symlink-stack', 'compose.yaml')},${path.join(root, 'link-dir', 'self-link', 'compose.yaml')}`,
      ),
    ]);

    const plan = await DockerController.getInstance(1)
      .buildPrunePlan(['containers'], 'managed', ['relative-stack', 'victim-stack', 'symlink-stack'], 1);

    expect(plan.items).toEqual([
      expect.objectContaining({ id: 'self-symlink', stackName: 'symlink-stack' }),
    ]);
  });
});

describe('DockerController - Stack Detail follows ownership', () => {
  beforeEach(() => {
    vi.spyOn(fs, 'stat').mockResolvedValue({ isDirectory: () => true } as Awaited<ReturnType<typeof fs.stat>>);
    CacheService.getInstance().flush();
  });

  it('drops a compose-ps container started from another stack\'s folder', async () => {
    allStacksRef.current = ['collide', 'victim'];
    const dc = DockerController.getInstance(1);
    spyOrphanDc(dc, 'fetchComposePsContainers').mockResolvedValue([{
      ID: 'collide-c1',
      Name: 'collide-web-1',
      Service: 'web',
      State: 'running',
      Status: 'Up',
      Publishers: [],
    }]);
    mockDocker.listContainers.mockResolvedValue([{
      Id: 'collide-c1',
      Names: ['/collide-web-1'],
      State: 'running',
      Status: 'Up',
      Labels: {
        'com.docker.compose.project': 'collide',
        'com.docker.compose.project.working_dir': '/test/compose/victim',
        'com.docker.compose.project.config_files':
          '/test/compose/collide/compose.yaml,/test/compose/victim/compose.yaml',
      },
    }]);

    await expect(dc.getContainersByStack('collide')).resolves.toEqual([]);
  });

  it.each([
    ['are a path of another system', { 'com.docker.compose.project.working_dir': 'C:\\Users\\me\\shop', 'com.docker.compose.project.config_files': 'C:\\Users\\me\\shop\\compose.yaml' }],
    ['are missing', {}],
    ['name two stacks', { 'com.docker.compose.project.working_dir': '/test/compose/collide', 'com.docker.compose.project.config_files': '/test/compose/victim/compose.yaml' }],
  ])('reaches a container of the project whose folder labels %s, for Stop and for the status', async (_label, labels) => {
    allStacksRef.current = ['collide', 'victim'];
    const dc = DockerController.getInstance(1);
    spyOrphanDc(dc, 'fetchComposePsContainers').mockResolvedValue([]);
    mockDocker.listContainers.mockResolvedValue([{
      Id: 'odd', Names: ['/odd'], State: 'running', Status: 'Up', Created: 1000,
      Labels: { 'com.docker.compose.project': 'collide', ...labels },
    }]);

    expect((await dc.getContainersByStack('collide')).map((c) => c.Id)).toEqual(['odd']);
    expect(await dc.getContainersByStack('victim')).toEqual([]);
    const statuses = await dc.getBulkStackStatuses(['collide', 'victim']);
    expect(statuses.collide).toMatchObject({ status: 'running', running: 1 });
    expect(statuses.victim.status).toBe('unknown');
  });

  it('lists an owned container Compose ps missed', async () => {
    allStacksRef.current = ['mesh'];
    const dc = DockerController.getInstance(1);
    spyOrphanDc(dc, 'fetchComposePsContainers').mockResolvedValue([]);
    mockDocker.listContainers.mockResolvedValue([{
      Id: 'mesh-c1',
      Names: ['/mesh-web-1'],
      State: 'running',
      Status: 'Up 2 hours',
      Ports: [{ PrivatePort: 80, PublicPort: 18080, Type: 'tcp' }],
      Labels: {
        'com.docker.compose.project': 'mesh',
        'com.docker.compose.project.working_dir': '/test/compose/mesh',
        'com.docker.compose.project.config_files':
          '/test/compose/mesh/compose.yaml,/tmp/mesh-override.yaml',
        'com.docker.compose.service': 'web',
      },
    }]);

    const result = await dc.getContainersByStack('mesh');

    expect(result).toEqual([
      expect.objectContaining({
        Id: 'mesh-c1',
        Names: ['/mesh-web-1'],
        Service: 'web',
        State: 'running',
        Ports: [{ PrivatePort: 80, PublicPort: 18080, Type: 'tcp' }],
      }),
    ]);
  });
});

describe('DockerController - Stack Detail with unestablished project identity', () => {
  let root = '';

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'sencho-unknown-identity-'));
    vi.spyOn(fs, 'stat').mockResolvedValue({ isDirectory: () => true } as Awaited<ReturnType<typeof fs.stat>>);
    composeDirRef.current = root;
    CacheService.getInstance().flush();
  });

  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  async function stack(name: string, projectName?: string) {
    const dir = path.join(root, name);
    await fs.mkdir(dir, { recursive: true });
    const header = projectName === undefined ? '' : `name: ${projectName}\n`;
    await fs.writeFile(path.join(dir, 'compose.yaml'), `${header}services:\n  web:\n    image: alpine\n`, 'utf8');
    return dir;
  }

  const labelsFor = (project: string, dir: string) => ({
    ...(project ? { 'com.docker.compose.project': project } : {}),
    'com.docker.compose.project.working_dir': dir,
    'com.docker.compose.project.config_files': path.join(dir, 'compose.yaml'),
    'com.docker.compose.service': 'web',
  });

  const psRow = (id: string) => ({
    ID: id,
    Name: `${id}-web-1`,
    Service: 'web',
    State: 'running',
    Status: 'Up',
    Publishers: [],
  });

  it('lists and acts on a stack whose project name collides with another stack', async () => {
    const alpha = await stack('shop-a', 'shop');
    await stack('shop-b', 'shop');
    allStacksRef.current = ['shop-a', 'shop-b'];
    CacheService.getInstance().flush();

    const dc = DockerController.getInstance(1);
    spyOrphanDc(dc, 'fetchComposePsContainers').mockResolvedValue([psRow('shop-a')]);
    mockDocker.listContainers.mockResolvedValue([{
      Id: 'shop-a',
      Names: ['/shop-a-web-1'],
      State: 'running',
      Status: 'Up',
      Labels: labelsFor('shop', alpha),
    }]);

    await expect(dc.getContainersByStack('shop-a')).resolves.toEqual([
      expect.objectContaining({ Id: 'shop-a', Service: 'web', State: 'running' }),
    ]);
    await expect(dc.getContainersByStack('shop-b')).resolves.toEqual([]);
  });

  it('lists and acts on a stack whose project label is empty', async () => {
    const dir = await stack('empty-env');
    await fs.writeFile(path.join(dir, '.env'), 'COMPOSE_PROJECT_NAME=\n', 'utf8');
    allStacksRef.current = ['empty-env'];
    CacheService.getInstance().flush();

    const dc = DockerController.getInstance(1);
    spyOrphanDc(dc, 'fetchComposePsContainers').mockResolvedValue([psRow('empty')]);
    mockDocker.listContainers.mockResolvedValue([{
      Id: 'empty',
      Names: ['/empty-env-web-1'],
      State: 'running',
      Status: 'Up',
      Labels: labelsFor('', dir),
    }]);

    await expect(dc.getContainersByStack('empty-env')).resolves.toEqual([
      expect.objectContaining({ Id: 'empty', Service: 'web' }),
    ]);
  });

  it('does not list a container whose project label names another stack', async () => {
    await stack('alpha');
    const beta = await stack('beta');
    allStacksRef.current = ['alpha', 'beta'];
    CacheService.getInstance().flush();

    const dc = DockerController.getInstance(1);
    spyOrphanDc(dc, 'fetchComposePsContainers').mockResolvedValue([psRow('cross')]);
    mockDocker.listContainers.mockResolvedValue([{
      Id: 'cross',
      Names: ['/alpha-web-1'],
      State: 'running',
      Status: 'Up',
      Labels: labelsFor('alpha', beta),
    }]);

    await expect(dc.getContainersByStack('beta')).resolves.toEqual([]);
    await expect(dc.getContainersByStack('alpha')).resolves.toEqual([]);
  });

  it('does not reach a container started under another project from this stack folder', async () => {
    const eta = await stack('eta', 'eta');
    allStacksRef.current = ['eta'];
    CacheService.getInstance().flush();

    const dc = DockerController.getInstance(1);
    spyOrphanDc(dc, 'fetchComposePsContainers').mockResolvedValue([{
      ID: 'etaweb123456',
      Name: 'eta-web-1',
      Service: 'web',
      State: 'running',
      Status: 'Up',
      Publishers: [],
    }]);
    mockDocker.listContainers.mockResolvedValue([
      {
        Id: 'etaweb1234567890abcdef',
        Names: ['/eta-web-1'],
        State: 'running',
        Status: 'Up',
        Labels: labelsFor('eta', eta),
      },
      {
        Id: 'etastaging1234567890',
        Names: ['/eta-staging-web-1'],
        State: 'running',
        Status: 'Up',
        Labels: labelsFor('eta-staging', eta),
      },
    ]);

    const result = await dc.getContainersByStack('eta');

    expect(result.map((c) => c.Id)).toEqual(['etaweb1234567890abcdef']);
  });

  it('matches a 12-character compose ps ID to the full engine ID', async () => {
    const eta = await stack('eta', 'eta');
    allStacksRef.current = ['eta'];
    CacheService.getInstance().flush();

    const dc = DockerController.getInstance(1);
    spyOrphanDc(dc, 'fetchComposePsContainers').mockResolvedValue([{
      ID: 'etaweb123456',
      Name: 'eta-web-1',
      Service: 'service-from-compose-ps',
      State: 'running',
      Status: 'Up',
      Publishers: [],
    }]);
    mockDocker.listContainers.mockResolvedValue([{
      Id: 'etaweb1234567890abcdef',
      Names: ['/eta-web-1'],
      State: 'running',
      Status: 'Up',
      Labels: labelsFor('eta', eta),
    }]);

    const result = await dc.getContainersByStack('eta');

    expect(result).toEqual([
      expect.objectContaining({ Id: 'etaweb1234567890abcdef', Service: 'service-from-compose-ps' }),
    ]);
  });

  it('lists a stack whose own compose file is a symlink to a shared file', async () => {
    const src = await stack('src');
    const linked = await stack('linked');
    await fs.rm(path.join(linked, 'compose.yaml'));
    await fs.symlink(path.join(src, 'compose.yaml'), path.join(linked, 'compose.yaml'));
    allStacksRef.current = ['src', 'linked'];
    CacheService.getInstance().flush();

    const dc = DockerController.getInstance(1);
    spyOrphanDc(dc, 'fetchComposePsContainers').mockResolvedValue([{
      ID: 'linked123456',
      Name: 'linked-web-1',
      Service: 'web',
      State: 'running',
      Status: 'Up',
      Publishers: [],
    }]);
    mockDocker.listContainers.mockResolvedValue([{
      Id: 'linked1234567890abcdef',
      Names: ['/linked-web-1'],
      State: 'running',
      Status: 'Up',
      Labels: labelsFor('linked', linked),
    }]);

    const result = await dc.getContainersByStack('linked');

    expect(result.map((c) => c.Id)).toEqual(['linked1234567890abcdef']);
  });
});

describe('DockerController - deleted stack volume cleanup', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('removes the deleted stack own volumes when every stack is readable', async () => {
    allStacksRef.current = ['healthy', 'other'];
    CacheService.getInstance().flush();
    vi.spyOn(fs, 'readFile').mockImplementation(async (filePath) => {
      const file = String(filePath);
      if (file.includes('/healthy/')) return 'name: healthy\nservices:\n  web:\n    image: alpine\n';
      if (file.includes('/other/')) return 'name: other\nservices:\n  web:\n    image: alpine\n';
      throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    });
    mockDocker.listVolumes.mockResolvedValue({ Volumes: [
      { Name: 'healthy_old', Labels: { 'com.docker.compose.project': 'healthy' } },
      { Name: 'other_data', Labels: { 'com.docker.compose.project': 'other' } },
    ] });
    mockDfSections({ volume: { Volumes: [
      { Name: 'healthy_old', UsageData: { RefCount: 0, Size: 10 } },
      { Name: 'other_data', UsageData: { RefCount: 0, Size: 10 } },
    ] } });
    const removed: string[] = [];
    mockDocker.getVolume.mockImplementation((name: string) => ({
      remove: vi.fn().mockImplementation(async () => { removed.push(name); }),
    }));

    const result = await DockerController.getInstance(1).pruneVolumesForDeletedStack('healthy', new Set(['healthy_old']));

    expect(result).toEqual({ removed: 1, remaining: [], kept: [] });
    expect(removed).toEqual(['healthy_old']);
  });

  it('keeps the deleted stack volumes while another stack is unreadable, whatever its text says', async () => {
    allStacksRef.current = ['healthy', 'badyaml'];
    CacheService.getInstance().flush();
    vi.spyOn(fs, 'readFile').mockImplementation(async (filePath) => {
      const file = String(filePath);
      if (file.includes('/healthy/')) return 'name: healthy\nservices:\n  web:\n    image: alpine\n';
      // The broken file even names the project in several forms; none is read.
      if (file.includes('/badyaml/')) return '"name": healthy\nservices: [\n';
      throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    });
    mockDocker.listVolumes.mockResolvedValue({ Volumes: [
      { Name: 'healthy_old', Labels: { 'com.docker.compose.project': 'healthy' } },
      { Name: 'badyaml_vol', Labels: { 'com.docker.compose.project': 'badyaml' } },
    ] });
    mockDfSections({ volume: { Volumes: [
      { Name: 'healthy_old', UsageData: { RefCount: 0, Size: 10 } },
      { Name: 'badyaml_vol', UsageData: { RefCount: 0, Size: 10 } },
    ] } });
    const removed: string[] = [];
    mockDocker.getVolume.mockImplementation((name: string) => ({
      remove: vi.fn().mockImplementation(async () => { removed.push(name); }),
    }));

    const result = await DockerController.getInstance(1).pruneVolumesForDeletedStack('healthy', new Set(['healthy_old']));

    expect(result).toEqual({
      removed: 0,
      remaining: ['healthy_old'], kept: [],
      reason: 'unreadable-stack',
      unreadableStack: 'badyaml',
    });
    expect(removed).toEqual([]);
  });

  it.each(['running', 'exited'])('keeps the volume claimed by a %s container from a removed original folder', async (state) => {
    allStacksRef.current = ['copy'];
    CacheService.getInstance().flush();
    vi.spyOn(fs, 'readFile').mockImplementation(async (filePath) => {
      if (String(filePath).includes('/copy/')) return 'name: shared\nservices:\n  web:\n    image: alpine\n';
      throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    });
    mockDocker.listVolumes.mockResolvedValue({ Volumes: [
      { Name: 'shared_data', Labels: { 'com.docker.compose.project': 'shared' } },
    ] });
    mockDfSections({ volume: { Volumes: [
      { Name: 'shared_data', UsageData: { RefCount: 0, Size: 10 } },
    ] } });
    mockDocker.listContainers.mockResolvedValue([{
      Id: 'c1',
      State: state,
      Labels: {
        'com.docker.compose.project': 'shared',
        'com.docker.compose.project.working_dir': '/test/compose/original',
        'com.docker.compose.project.config_files': '/test/compose/original/compose.yaml',
      },
    }]);
    vi.spyOn(fs, 'stat').mockRejectedValue(Object.assign(new Error('missing'), { code: 'ENOENT' }));
    const removed: string[] = [];
    mockDocker.getVolume.mockImplementation((name: string) => ({
      remove: vi.fn().mockImplementation(async () => { removed.push(name); }),
    }));

    const result = await DockerController.getInstance(1).pruneVolumesForDeletedStack('copy', new Set(['shared_data']));

    expect(result).toEqual({
      removed: 0,
      remaining: ['shared_data'], kept: [],
      reason: 'container-outside-stack',
      detail: `the Compose project has a ${state === 'running' ? 'running' : 'stopped'} container (c1) from a folder Sencho cannot find (original); ${REMOVED_FOLDER_REMEDY}`,
    });
    expect(removed).toEqual([]);
  });

  it('reports no remaining volume when the identity is unknown but down already cleared it', async () => {
    allStacksRef.current = ['empty-env'];
    CacheService.getInstance().flush();
    vi.spyOn(fs, 'readFile').mockImplementation(async (filePath) => {
      const file = String(filePath);
      if (file.endsWith('/empty-env/.env')) return 'COMPOSE_PROJECT_NAME=\n';
      if (file.includes('/empty-env/compose.yaml')) return 'services:\n  web:\n    image: alpine\n';
      throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    });
    mockDocker.listVolumes.mockResolvedValue({ Volumes: [] });

    const result = await DockerController.getInstance(1).pruneVolumesForDeletedStack('empty-env', new Set(['empty-env_data']));

    expect(result).toEqual({ removed: 0, remaining: [], kept: [] });
  });

  it('refuses to remove a volume when the deleted stack project is ambiguous', async () => {
    allStacksRef.current = ['shop-a', 'shop-b'];
    CacheService.getInstance().flush();
    vi.spyOn(fs, 'readFile').mockImplementation(async (filePath) => {
      const file = String(filePath);
      if (file.includes('/shop-a/') || file.includes('/shop-b/')) {
        return 'name: shop\nservices:\n  web:\n    image: alpine\n';
      }
      throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    });

    mockDocker.listVolumes.mockResolvedValue({ Volumes: [
      { Name: 'shop_data', Labels: { 'com.docker.compose.project': 'shop' } },
    ] });

    const result = await DockerController.getInstance(1).pruneVolumesForDeletedStack('shop-a', new Set(['shop_data']));

    expect(result).toEqual({
      removed: 0,
      remaining: ['shop_data'], kept: [],
      reason: 'ambiguous-project',
    });
  });
});

describe('DockerController - teardown project claim', () => {
  beforeEach(() => {
    mockDocker.listContainers.mockReset();
    mockDocker.listContainers.mockResolvedValue([]);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('refuses a project claimed by more than one stack', async () => {
    allStacksRef.current = ['shop-a', 'shop-b'];
    CacheService.getInstance().flush();
    vi.spyOn(fs, 'readFile').mockImplementation(async (filePath) => {
      const file = String(filePath);
      if (file.includes('/shop-a/') || file.includes('/shop-b/')) {
        return 'name: shop\nservices:\n  web:\n    image: alpine\n';
      }
      throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    });

    const result = await DockerController.getInstance(1).teardownProjectClaim('shop-a', 'shop');

    expect(result).toEqual({
      safe: false,
      reason: 'the Compose project is claimed by more than one stack',
      remedy: renameRemedy('shop'),
    });
  });

  it('refuses a project a broken stack declares', async () => {
    allStacksRef.current = ['shop', 'broken'];
    CacheService.getInstance().flush();
    vi.spyOn(fs, 'readFile').mockImplementation(async (filePath) => {
      const file = String(filePath);
      if (file.includes('/shop/compose.yaml')) {
        return 'name: shop\nservices:\n  web:\n    image: alpine\n';
      }
      if (file.includes('/broken/compose.yaml')) {
        return 'name: shop\nservices: [\n';
      }
      throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    });

    const result = await DockerController.getInstance(1).teardownProjectClaim('shop', 'shop');

    expect(result).toEqual({
      safe: false,
      reason: 'an unreadable stack (broken) may claim the Compose project',
    });
  });

  for (const [shape, text] of [
    ['a quoted key', '"name": shop\nservices: [\n'],
    ['a space before the colon', 'name : shop\nservices: [\n'],
    ['a UTF-8 byte order mark', '\uFEFFname: shop\nservices: [\n'],
  ] as const) {
    it(`refuses a project a broken stack declares with ${shape}`, async () => {
      allStacksRef.current = ['shop', 'broken'];
      CacheService.getInstance().flush();
      vi.spyOn(fs, 'readFile').mockImplementation(async (filePath) => {
        const file = String(filePath);
        if (file.includes('/shop/compose.yaml')) {
          return 'name: shop\nservices:\n  web:\n    image: alpine\n';
        }
        if (file.includes('/broken/compose.yaml')) return text;
        throw Object.assign(new Error('missing'), { code: 'ENOENT' });
      });

      const result = await DockerController.getInstance(1).teardownProjectClaim('shop', 'shop');

      expect(result).toEqual({
        safe: false,
        reason: 'an unreadable stack (broken) may claim the Compose project',
      });
    });
  }

  it('still reads the compose name when the broken stack .env is unreadable', async () => {
    allStacksRef.current = ['shop', 'broken'];
    CacheService.getInstance().flush();
    vi.spyOn(fs, 'readFile').mockImplementation(async (filePath) => {
      const file = String(filePath);
      if (file.includes('/shop/compose.yaml')) {
        return 'name: shop\nservices:\n  web:\n    image: alpine\n';
      }
      if (file.includes('/broken/compose.yaml')) {
        return 'name: shop\nservices: [\n';
      }
      if (file.endsWith('/broken/.env')) {
        throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
      }
      throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    });

    const result = await DockerController.getInstance(1).teardownProjectClaim('shop', 'shop');

    expect(result).toEqual({
      safe: false,
      reason: 'an unreadable stack (broken) may claim the Compose project',
    });
  });

  it('resolves the no-colon default form in a broken stack name', async () => {
    allStacksRef.current = ['shop', 'broken'];
    CacheService.getInstance().flush();
    vi.spyOn(fs, 'readFile').mockImplementation(async (filePath) => {
      const file = String(filePath);
      if (file.includes('/shop/compose.yaml')) {
        return 'name: shop\nservices:\n  web:\n    image: alpine\n';
      }
      if (file.includes('/broken/compose.yaml')) {
        return 'name: ${P-shop}\nservices: [\n';
      }
      throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    });

    const result = await DockerController.getInstance(1).teardownProjectClaim('shop', 'shop');

    expect(result).toEqual({
      safe: false,
      reason: 'an unreadable stack (broken) may claim the Compose project',
    });
  });

  it('applies a colon default when the variable is set but empty', async () => {
    allStacksRef.current = ['shop', 'broken'];
    CacheService.getInstance().flush();
    vi.spyOn(fs, 'readFile').mockImplementation(async (filePath) => {
      const file = String(filePath);
      if (file.includes('/shop/compose.yaml')) {
        return 'name: shop\nservices:\n  web:\n    image: alpine\n';
      }
      if (file.includes('/broken/compose.yaml')) {
        return 'name: ${P:-shop}\nservices: [\n';
      }
      if (file.includes('/broken/.env')) return 'P=\n';
      throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    });

    const result = await DockerController.getInstance(1).teardownProjectClaim('shop', 'shop');

    expect(result).toEqual({
      safe: false,
      reason: 'an unreadable stack (broken) may claim the Compose project',
    });
  });

  it('keeps an empty value for the no-colon default form', async () => {
    allStacksRef.current = ['shop', 'broken'];
    CacheService.getInstance().flush();
    vi.spyOn(fs, 'readFile').mockImplementation(async (filePath) => {
      const file = String(filePath);
      if (file.includes('/shop/compose.yaml')) {
        return 'name: shop\nservices:\n  web:\n    image: alpine\n';
      }
      if (file.includes('/broken/compose.yaml')) {
        return 'name: ${P-shop}\nservices: [\n';
      }
      if (file.includes('/broken/.env')) return 'P=\n';
      throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    });

    const result = await DockerController.getInstance(1).teardownProjectClaim('shop', 'shop');

    expect(result).toEqual({ safe: true });
  });

  it('resolves the required and nested interpolation forms', async () => {
    allStacksRef.current = ['shop', 'broken'];
    CacheService.getInstance().flush();
    const cases = [
      { compose: 'name: ${P:?required}', env: 'P=shop' },
      { compose: 'name: ${P?msg}', env: 'P=shop' },
      { compose: 'name: ${P:-${Q:-shop}}', env: '' },
    ];
    for (const shape of cases) {
      vi.restoreAllMocks();
      vi.spyOn(fs, 'readFile').mockImplementation(async (filePath) => {
        const file = String(filePath);
        if (file.includes('/shop/compose.yaml')) {
          return 'name: shop\nservices:\n  web:\n    image: alpine\n';
        }
        if (file.includes('/broken/compose.yaml')) {
          return `${shape.compose}\nservices: [\n`;
        }
        if (file.includes('/broken/.env')) return `${shape.env}\n`;
        throw Object.assign(new Error('missing'), { code: 'ENOENT' });
      });

      const result = await DockerController.getInstance(1).teardownProjectClaim('shop', 'shop');

      expect(result).toEqual({
        safe: false,
        reason: 'an unreadable stack (broken) may claim the Compose project',
      });
    }
  });

  it('refuses when a container of the project runs in another stack folder', async () => {
    allStacksRef.current = ['shop', 'broken', 'original'];
    CacheService.getInstance().flush();
    vi.spyOn(fs, 'readFile').mockImplementation(async (filePath) => {
      const file = String(filePath);
      if (file.includes('/shop/compose.yaml')) {
        return 'name: shop\nservices:\n  web:\n    image: alpine\n';
      }
      if (file.includes('/broken/compose.yaml')) return 'services: [\n';
      if (file.includes('/original/compose.yaml')) return 'services:\n  web:\n    image: alpine\n';
      throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    });
    mockDocker.listContainers.mockResolvedValue([{
      Labels: {
        'com.docker.compose.project': 'shop',
        'com.docker.compose.project.working_dir': '/test/compose/original',
        'com.docker.compose.project.config_files': '/test/compose/original/compose.yaml',
      },
    }]);

    const result = await DockerController.getInstance(1).teardownProjectClaim('shop', 'shop');

    expect(result).toEqual({
      safe: false,
      reason: 'the Compose project has containers in another stack folder (original)',
      remedy: leftoverRemedy('shop', 'original'),
    });
  });

  describe('with containers of another project in the stack folder', () => {
    const bound = (id: string, name: string, state: string) => ({
      Id: id.padEnd(64, '0'),
      State: state,
      Names: [`/${name}`],
      Labels: {
        'com.docker.compose.project': 'shop-next',
        'com.docker.compose.project.working_dir': '/test/compose/shop',
        'com.docker.compose.project.config_files': '/test/compose/shop/compose.yaml',
      },
    });
    const claimWith = async (containers: unknown[], options?: { forDelete?: boolean; requireVolumeAttribution?: boolean }) => {
      allStacksRef.current = ['shop'];
      CacheService.getInstance().flush();
      vi.spyOn(fs, 'readFile').mockImplementation(async (filePath) => {
        if (String(filePath).includes('/shop/compose.yaml')) return 'name: shop\nservices:\n  web:\n    image: alpine\n';
        throw Object.assign(new Error('missing'), { code: 'ENOENT' });
      });
      mockDocker.listContainers.mockResolvedValue(containers);
      return DockerController.getInstance(1).teardownProjectClaim('shop', 'shop', options);
    };
    const kept = bound('abc', 'shop-next-web-1-replaced-abcdef012345', 'exited');

    it('lets a stop, a restart and a plain take down go past those a rollback kept', async () => {
      expect(await claimWith([kept])).toEqual({ safe: true });
    });

    it.each([{ forDelete: true }, { requireVolumeAttribution: true }])('refuses with their ids for %o', async (options) => {
      expect(await claimWith([kept], options)).toEqual({
        safe: false,
        reason: 'a rollback kept stopped containers of the version it replaced',
        remedy: 'remove them on the host if nobody needs them',
        containerIds: ['abc000000000'],
      });
    });

    it.each([
      ['one of them was started again', { ...kept, State: 'running' }],
      ['another container is there too', bound('def', 'shop-next-web-1', 'exited')],
    ])('still refuses all of it when %s', async (_what, container) => {
      expect(await claimWith([kept, container])).toMatchObject({ safe: false, reason: expect.stringContaining('would orphan') });
    });
  });

  it.each(['created', 'exited', 'dead'] as const)(
    'asks about a %s one-off of the project that was started from another stack folder',
    async (state) => {
      allStacksRef.current = ['shop', 'original'];
      CacheService.getInstance().flush();
      vi.spyOn(fs, 'readFile').mockImplementation(async (filePath) => {
        const file = String(filePath);
        if (file.includes('/shop/compose.yaml')) {
          return 'name: shop\nservices:\n  web:\n    image: alpine\n';
        }
        if (file.includes('/original/compose.yaml')) return 'services:\n  web:\n    image: alpine\n';
        throw Object.assign(new Error('missing'), { code: 'ENOENT' });
      });
      mockDocker.listContainers.mockResolvedValue([{
        Id: 'job',
        State: state,
        Names: ['/shop_web_run_1a2b'],
        Labels: {
          'com.docker.compose.project': 'shop',
          'com.docker.compose.oneoff': 'True',
          'com.docker.compose.project.working_dir': '/test/compose/original',
          'com.docker.compose.project.config_files': '/test/compose/original/compose.yaml',
        },
      }]);

      const controller = DockerController.getInstance(1);
      const refusal = {
        safe: false,
        reason: 'the Compose project has a stopped one-off container (shop_web_run_1a2b) started from another stack folder (original)',
        remedy: `check that nobody needs it any more. If so, ${TAKE_DOWN_ONCE}`,
        containerIds: ['job'],
      };
      const confirmed = new Set(['job']);

      for (const options of [{ forDelete: true }, { requireVolumeAttribution: true }]) {
        expect(await controller.teardownProjectClaim('shop', 'shop', options)).toEqual(refusal);
        expect(await controller.teardownProjectClaim('shop', 'shop', { ...options, confirmed })).toEqual(refusal);
      }
      expect(await controller.teardownProjectClaim('shop', 'shop')).toEqual({
        ...refusal,
        confirm: [{ id: 'job', name: 'shop_web_run_1a2b', service: null, folder: '/test/compose/original', oneOff: true }],
      });
      expect(await controller.teardownProjectClaim('shop', 'shop', { confirmed })).toEqual({ safe: true, accepted: ['job'] });

      // Another container's id confirms nothing, and one answer has to cover them all.
      expect(await controller.teardownProjectClaim('shop', 'shop', { confirmed: new Set(['other']) }))
        .toMatchObject({ safe: false, containerIds: ['job'], confirm: [{ id: 'job' }] });
      const [job] = await mockDocker.listContainers();
      mockDocker.listContainers.mockResolvedValue([job, { ...job, Id: 'other', Names: ['/shop_web_run_3c4d'] }]);
      const partial = await controller.teardownProjectClaim('shop', 'shop', { confirmed });
      expect(partial).toMatchObject({ safe: false, containerIds: ['other'], confirm: [{ id: 'job' }, { id: 'other' }] });
      expect(partial).not.toHaveProperty('accepted');
    },
  );

  it.each(['running', 'paused', 'restarting', 'removing'] as const)(
    'refuses and names a %s one-off of the project started from another stack folder',
    async (state) => {
      allStacksRef.current = ['shop', 'original'];
      CacheService.getInstance().flush();
      vi.spyOn(fs, 'readFile').mockImplementation(async (filePath) => {
        const file = String(filePath);
        if (file.includes('/shop/compose.yaml')) {
          return 'name: shop\nservices:\n  web:\n    image: alpine\n';
        }
        if (file.includes('/original/compose.yaml')) return 'services:\n  web:\n    image: alpine\n';
        throw Object.assign(new Error('missing'), { code: 'ENOENT' });
      });
      mockDocker.listContainers.mockResolvedValue([{
        State: state,
        Names: ['/shop_web_run_1a2b'],
        Labels: {
          'com.docker.compose.project': 'shop',
          'com.docker.compose.oneoff': 'True',
          'com.docker.compose.project.working_dir': '/test/compose/original',
          'com.docker.compose.project.config_files': '/test/compose/original/compose.yaml',
        },
      }]);

      const result = await DockerController.getInstance(1).teardownProjectClaim('shop', 'shop');

      expect(result).toEqual({
        safe: false,
        reason: `the Compose project has a ${state} one-off container (shop_web_run_1a2b) started from another stack folder (original)`,
        remedy: 'remove that one-off container',
      });
    },
  );

  it.each([
    ['missing', undefined],
    ['unknown', 'unknown'],
  ] as const)(
    'refuses fail-closed when a foreign one-off has a %s state',
    async (_label, state) => {
      allStacksRef.current = ['shop', 'original'];
      CacheService.getInstance().flush();
      vi.spyOn(fs, 'readFile').mockImplementation(async (filePath) => {
        const file = String(filePath);
        if (file.includes('/shop/compose.yaml')) {
          return 'name: shop\nservices:\n  web:\n    image: alpine\n';
        }
        if (file.includes('/original/compose.yaml')) return 'services:\n  web:\n    image: alpine\n';
        throw Object.assign(new Error('missing'), { code: 'ENOENT' });
      });
      mockDocker.listContainers.mockResolvedValue([{
        ...(state === undefined ? {} : { State: state }),
        Names: ['/shop_web_run_1a2b'],
        Labels: {
          'com.docker.compose.project': 'shop',
          'com.docker.compose.oneoff': 'True',
          'com.docker.compose.project.working_dir': '/test/compose/original',
          'com.docker.compose.project.config_files': '/test/compose/original/compose.yaml',
        },
      }]);

      const result = await DockerController.getInstance(1).teardownProjectClaim('shop', 'shop');

      expect(result).toEqual({
        safe: false,
        reason: 'the Compose project has a one-off container (shop_web_run_1a2b) whose state could not be confirmed, started from another stack folder (original)',
        remedy: 'remove that one-off container',
      });
    },
  );

  it('still allows a delete when the one-off belongs to the folder being deleted', async () => {
    allStacksRef.current = ['shop'];
    CacheService.getInstance().flush();
    vi.spyOn(fs, 'readFile').mockImplementation(async (filePath) => {
      if (String(filePath).includes('/shop/compose.yaml')) {
        return 'name: shop\nservices:\n  web:\n    image: alpine\n';
      }
      throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    });
    mockDocker.listContainers.mockResolvedValue([{
      State: 'exited',
      Names: ['/shop_web_run_1a2b'],
      Labels: {
        'com.docker.compose.project': 'shop',
        'com.docker.compose.oneoff': 'True',
        'com.docker.compose.project.working_dir': '/test/compose/shop',
        'com.docker.compose.project.config_files': '/test/compose/shop/compose.yaml',
      },
    }]);

    const result = await DockerController.getInstance(1).teardownProjectClaim('shop', 'shop');

    expect(result).toEqual({ safe: true });
  });

  it('sees a stack folder through a symlinked compose root', async () => {
    // COMPOSE_DIR is a symlink; Compose records the resolved path in the labels.
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'sencho-symlink-claim-'));
    const realRoot = path.join(root, 'real');
    await fs.mkdir(path.join(realRoot, 'orig'), { recursive: true });
    const linkRoot = path.join(root, 'link');
    await fs.symlink(realRoot, linkRoot);
    composeDirRef.current = linkRoot;
    allStacksRef.current = ['orig', 'copy'];
    CacheService.getInstance().flush();
    vi.spyOn(fs, 'readFile').mockImplementation(async (filePath) => {
      const file = String(filePath);
      if (file.includes('/orig/compose.yaml')) return 'services:\n  web:\n    image: alpine\n';
      if (file.includes('/copy/compose.yaml')) return 'name: shop\nservices:\n  web:\n    image: alpine\n';
      throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    });
    // The original's container still runs under the old project, bound to the
    // resolved folder. Deleting orig must see it through the symlink.
    mockDocker.listContainers.mockResolvedValue([{
      Labels: {
        'com.docker.compose.project': 'shop',
        'com.docker.compose.project.working_dir': path.join(realRoot, 'orig'),
        'com.docker.compose.project.config_files': path.join(realRoot, 'orig', 'compose.yaml'),
      },
    }]);

    const result = await DockerController.getInstance(1).teardownProjectClaim('orig', 'orig');

    await fs.rm(root, { recursive: true, force: true });
    expect(result).toEqual({
      safe: false,
      reason: 'the stack folder still holds a container of Compose project "shop", which this delete would orphan',
    });
  });

  it('refuses a stack folder that still holds a container of another project', async () => {
    allStacksRef.current = ['shop', 'orig'];
    CacheService.getInstance().flush();
    vi.spyOn(fs, 'readFile').mockImplementation(async (filePath) => {
      const file = String(filePath);
      if (file.includes('/shop/')) return 'name: shop\nservices:\n  web:\n    image: alpine\n';
      if (file.includes('/orig/')) return 'services:\n  web:\n    image: alpine\n';
      throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    });
    // The original had its project name removed, so its own delete would
    // render another project and leave this shop container behind.
    mockDocker.listContainers.mockResolvedValue([{
      Labels: {
        'com.docker.compose.project': 'shop',
        'com.docker.compose.project.working_dir': '/test/compose/orig',
        'com.docker.compose.project.config_files': '/test/compose/orig/compose.yaml',
      },
    }]);

    const result = await DockerController.getInstance(1).teardownProjectClaim('orig', 'orig');

    expect(result).toEqual({
      safe: false,
      reason: 'the stack folder still holds a container of Compose project "shop", which this delete would orphan',
    });
  });

  it('takes a stopped container from a removed folder down only while its volumes stay', async () => {
    allStacksRef.current = ['shop'];
    CacheService.getInstance().flush();
    vi.spyOn(fs, 'readFile').mockImplementation(async (filePath) => {
      if (String(filePath).includes('/shop/compose.yaml')) {
        return 'name: shop\nservices:\n  web:\n    image: alpine\n';
      }
      throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    });
    mockDocker.listContainers.mockResolvedValue([{
      Id: 'c1',
      State: 'exited',
      Labels: {
        'com.docker.compose.project': 'shop',
        'com.docker.compose.project.working_dir': '/srv/old/shop',
        'com.docker.compose.project.config_files': '/srv/old/shop/compose.yaml',
      },
    }]);
    // A moved or renamed stack and another project in a folder Sencho cannot
    // see leave the same labels. A take down that keeps the volumes is the way
    // on for the first once the operator confirms it; a delete is not.
    vi.spyOn(fs, 'stat').mockRejectedValue(Object.assign(new Error('missing'), { code: 'ENOENT' }));
    const controller = DockerController.getInstance(1);
    const refusal = {
      safe: false,
      reason: 'the Compose project has a stopped container (c1) from a folder Sencho cannot find (shop)',
      remedy: REMOVED_FOLDER_REMEDY,
      containerIds: ['c1'],
    };

    expect(await controller.teardownProjectClaim('shop', 'shop')).toEqual({
      ...refusal,
      confirm: [{ id: 'c1', name: 'c1', service: null, folder: '/srv/old/shop', oneOff: false }],
    });
    const confirmed = new Set(['c1']);
    expect(await controller.teardownProjectClaim('shop', 'shop', { confirmed })).toEqual({ safe: true, accepted: ['c1'] });
    expect(await controller.teardownProjectClaim('shop', 'shop', { requireVolumeAttribution: true, confirmed })).toEqual(refusal);
    expect(await controller.teardownProjectClaim('shop', 'shop', { forDelete: true, confirmed })).toEqual(refusal);
  });

  describe('with several containers nothing ties to the stack', () => {
    const from = (id: string, over: { State?: string; dir?: string; labels?: Record<string, string> } = {}) => ({
      Id: id,
      State: over.State ?? 'exited',
      Names: [`/${id}`],
      Labels: {
        'com.docker.compose.project': 'shop',
        'com.docker.compose.project.working_dir': over.dir ?? '/srv/old/shop',
        'com.docker.compose.project.config_files': `${over.dir ?? '/srv/old/shop'}/compose.yaml`,
        ...over.labels,
      },
    });
    const ONE_OFF = { 'com.docker.compose.oneoff': 'True', 'com.docker.compose.service': 'web' };

    beforeEach(() => {
      allStacksRef.current = ['shop'];
      CacheService.getInstance().flush();
      vi.spyOn(fs, 'readFile').mockImplementation(async (filePath) => {
        if (String(filePath).includes('/shop/compose.yaml')) return 'name: shop\nservices:\n  web:\n    image: alpine\n';
        throw Object.assign(new Error('missing'), { code: 'ENOENT' });
      });
      vi.spyOn(fs, 'stat').mockImplementation(async (target) => {
        if (String(target) === '/srv/live') return {} as never;
        throw Object.assign(new Error('missing'), { code: 'ENOENT' });
      });
    });

    it('asks about all of them, one-off containers included, and accepts only a full answer', async () => {
      mockDocker.listContainers.mockResolvedValue([from('renamed'), from('job', { labels: ONE_OFF })]);
      const controller = DockerController.getInstance(1);

      expect((await controller.teardownProjectClaim('shop', 'shop')).confirm).toEqual([
        expect.objectContaining({ id: 'renamed', oneOff: false }),
        expect.objectContaining({ id: 'job', oneOff: true, service: 'web' }),
      ]);
      const partial = await controller.teardownProjectClaim('shop', 'shop', { confirmed: new Set(['renamed']) });
      expect(partial).toMatchObject({ safe: false, reason: expect.stringContaining('(job)') });
      expect(partial.confirm?.map((entry) => entry.id)).toEqual(['renamed', 'job']);
      expect(await controller.teardownProjectClaim('shop', 'shop', { confirmed: new Set(['renamed', 'job', 'gone']) }))
        .toEqual({ safe: true, accepted: ['renamed', 'job'] });
    });

    it.each([
      ['runs', from('live', { State: 'running' }), 'a running container (live) from a folder Sencho cannot find (shop)'],
      ['has a folder on disk', from('live', { dir: '/srv/live' }), 'a stopped container (live) from another folder (/srv/live)'],
    ])('does not offer a confirmation while one of them %s, and names that one', async (_label, blocker, reason) => {
      mockDocker.listContainers.mockResolvedValue([from('old'), blocker]);
      const controller = DockerController.getInstance(1);

      const refused = await controller.teardownProjectClaim('shop', 'shop', { confirmed: new Set(['old', 'live']) });
      expect(refused).toMatchObject({ safe: false, reason: `the Compose project has ${reason}` });
      expect(refused.confirm).toBeUndefined();
      expect(await controller.upProjectClaim('shop', 'shop'))
        .toMatchObject({ safe: false, reason: `the Compose project has ${reason}`, containerIds: ['old', 'live'] });
    });

    it('repeats at most twenty ids in a refusal and still asks about every container', async () => {
      const many = Array.from({ length: 23 }, (_, n) => from(`c${n}`));
      mockDocker.listContainers.mockResolvedValue(many);

      const refused = await DockerController.getInstance(1).teardownProjectClaim('shop', 'shop');
      expect(refused.containerIds).toHaveLength(21);
      expect(refused.containerIds?.at(-1)).toBe('and 3 more');
      expect(refused.confirm).toHaveLength(23);
    });
  });

  describe('with a container whose folder labels cannot say where it came from', () => {
    const WORKING_DIR = 'com.docker.compose.project.working_dir';
    const CONFIG_FILES = 'com.docker.compose.project.config_files';
    const own = '/test/compose/shop';
    const odd = (id: string, state: string, labels: Record<string, string>) => ({
      Id: id, State: state, Names: [`/${id}`], Labels: { 'com.docker.compose.project': 'shop', ...labels },
    });

    beforeEach(() => {
      allStacksRef.current = ['shop', 'other', 'third'];
      composeDirRef.current = '/test/compose';
      CacheService.getInstance().flush();
      vi.spyOn(fs, 'readFile').mockImplementation(async (filePath) => {
        const stack = /\/(shop|other|third)\/compose\.yaml$/.exec(String(filePath))?.[1];
        if (stack) return `name: ${stack}\nservices:\n  web:\n    image: alpine\n`;
        throw Object.assign(new Error('missing'), { code: 'ENOENT' });
      });
      vi.spyOn(fs, 'stat').mockImplementation(async (target) => {
        if (String(target).startsWith('/test/compose/')) return { isDirectory: () => true } as never;
        throw Object.assign(new Error('missing'), { code: 'ENOENT' });
      });
    });

    describe.each([
      ['a folder of another system', { [WORKING_DIR]: 'C:\\Users\\me\\shop', [CONFIG_FILES]: 'C:\\Users\\me\\shop\\compose.yaml' }, 'whose recorded Compose folder is not a path on this host (C:\\Users\\me\\shop)'],
      ['no folder', {}, 'that records no Compose folder'],
      ['no folder and a config file of this stack', { [CONFIG_FILES]: `${own}/compose.yaml` }, 'that records no Compose folder'],
      ['this stack\'s folder and another stack\'s config file', { [WORKING_DIR]: own, [CONFIG_FILES]: '/test/compose/other/compose.yaml' }, 'whose Compose labels name the folders of more than one stack'],
      ['an unknown folder and the config files of two stacks', { [WORKING_DIR]: '/srv/gone', [CONFIG_FILES]: `${own}/compose.yaml,/test/compose/other/compose.yaml` }, 'from a folder Sencho cannot find (gone)'],
    ] as Array<[string, Record<string, string>, string]>)('%s', (_label, labels, reason) => {
      it.each(['running', 'exited'])('is refused by every action while %s', async (state) => {
        mockDocker.listContainers.mockResolvedValue([odd('odd', state, labels)]);
        const controller = DockerController.getInstance(1);
        const refusal = {
          safe: false,
          reason: `the Compose project has a ${state === 'running' ? 'running' : 'stopped'} container (odd) ${reason}`,
          remedy: REMOVED_FOLDER_REMEDY,
          containerIds: ['odd'],
        };

        expect(await controller.upProjectClaim('shop', 'shop')).toEqual(refusal);
        expect(await controller.teardownProjectClaim('shop', 'shop', { forDelete: true })).toEqual(refusal);
        expect(await controller.teardownProjectClaim('shop', 'shop', { requireVolumeAttribution: true })).toEqual(refusal);
        expect(await (controller as unknown as { volumeCleanupClaim: (stack: string, project: string) => Promise<unknown> })
          .volumeCleanupClaim('shop', 'shop')).toMatchObject({ safe: false, reason: 'container-outside-stack', container: { reason: refusal.reason } });

        const down = await controller.teardownProjectClaim('shop', 'shop');
        const confirmed = await controller.teardownProjectClaim('shop', 'shop', { confirmed: new Set(['odd']) });
        if (state === 'running') {
          expect(down).toEqual(refusal);
          expect(confirmed).toEqual(refusal);
        } else {
          expect(down).toEqual({
            ...refusal,
            confirm: [{ id: 'odd', name: 'odd', service: null, folder: labels[WORKING_DIR] ?? '', oneOff: false }],
          });
          expect(confirmed).toEqual({ safe: true, accepted: ['odd'] });
        }
      });

      it.each(['running', 'exited'])('keeps a confirmation of another container from going ahead while %s and unlisted', async (state) => {
        const moved = odd('moved', 'exited', { [WORKING_DIR]: '/srv/old/shop', [CONFIG_FILES]: '/srv/old/shop/compose.yaml' });
        mockDocker.listContainers.mockResolvedValue([moved, odd('odd', state, labels)]);

        const result = await DockerController.getInstance(1).teardownProjectClaim('shop', 'shop', { confirmed: new Set(['moved']) });

        expect(result).toMatchObject({ safe: false, reason: expect.stringContaining('(odd)') });
        expect(result.accepted).toBeUndefined();
        expect(result.confirm?.map((entry) => entry.id)).toEqual(state === 'running' ? undefined : ['moved', 'odd']);
      });
    });

    it.each([
      ['running', 'two other stacks', '/test/compose/third/compose.yaml'],
      ['exited', 'two other stacks', '/test/compose/third/compose.yaml'],
      ['running', 'another stack and this stack\'s config file', `${own}/compose.yaml`],
      ['exited', 'another stack and this stack\'s config file', `${own}/compose.yaml`],
    ])('names the folder of a %s container whose labels name %s', async (state, _label, configFiles) => {
      mockDocker.listContainers.mockResolvedValue([odd('odd', state, {
        [WORKING_DIR]: '/test/compose/other', [CONFIG_FILES]: configFiles,
      })]);
      const controller = DockerController.getInstance(1);
      const refusal = {
        safe: false,
        reason: `the Compose project has a ${state === 'running' ? 'running' : 'stopped'} container (odd) from another folder (/test/compose/other)`,
        remedy: foreignFolderRemedy('shop', '/test/compose/other'),
        containerIds: ['odd'],
      };
      expect(await controller.upProjectClaim('shop', 'shop')).toEqual(refusal);
      expect(await controller.teardownProjectClaim('shop', 'shop', { confirmed: new Set(['odd']) })).toEqual(refusal);
    });
  });

  // Compose records no folder on the container of a `pre_start` hook. The runs
  // against a real engine are in docker-integration/failed-pre-start-hook.test.ts.
  describe('with the container of a pre_start hook', () => {
    const OWN = '/test/compose/shop';
    const service = (id: string, dir: string, labels: Record<string, string> = {}) => ({
      Id: id, State: 'created', Names: [`/${id}`], Mounts: [{ Type: 'volume', Name: `${id}_data` }],
      Labels: {
        'com.docker.compose.project': 'shop',
        'com.docker.compose.service': 'web',
        'com.docker.compose.project.working_dir': dir,
        'com.docker.compose.project.config_files': `${dir}/compose.yaml`,
        ...labels,
      },
    });
    const hook = (state: string, labels: Record<string, string> = {}) => ({
      Id: 'hook', State: state, Names: ['/hook'], Mounts: [{ Type: 'volume', Name: 'hook_data' }],
      Labels: { 'com.docker.compose.project': 'shop', 'com.docker.compose.service': 'web', 'com.docker.compose.hook': 'pre_start', ...labels },
    });
    const containers = (volumesFrom: string[] | null, ...listed: unknown[]) => {
      mockDocker.listContainers.mockResolvedValue(listed as never);
      mockDocker.getContainer.mockReturnValue({ inspect: vi.fn().mockResolvedValue({ HostConfig: { VolumesFrom: volumesFrom } }) } as never);
      return DockerController.getInstance(1);
    };
    /** Whether each action goes ahead, with `confirmed` as the answer of a take down that keeps volumes. */
    const claims = async (controller: ReturnType<typeof containers>, confirmed?: string[]) => ({
      deploy: (await controller.upProjectClaim('shop', 'shop')).safe,
      rollback: (await controller.upProjectClaim('shop', 'shop', { rollback: true })).safe,
      delete: (await controller.teardownProjectClaim('shop', 'shop', { forDelete: true })).safe,
      withVolumes: (await controller.teardownProjectClaim('shop', 'shop', { requireVolumeAttribution: true })).safe,
      down: (await controller.teardownProjectClaim('shop', 'shop', { confirmed: new Set(confirmed) })).safe,
    });
    const ALL = { deploy: true, rollback: true, delete: true, withVolumes: true, down: true };
    const NONE = { deploy: false, rollback: false, delete: false, withVolumes: false, down: false };

    beforeEach(() => {
      allStacksRef.current = ['shop'];
      composeDirRef.current = '/test/compose';
      CacheService.getInstance().flush();
      mockDocker.listVolumes.mockResolvedValue({ Volumes: [] });
      vi.spyOn(fs, 'readFile').mockImplementation(async (filePath) => {
        if (String(filePath).endsWith('/shop/compose.yaml')) return 'name: shop\nservices:\n  web:\n    image: alpine\n';
        throw Object.assign(new Error('missing'), { code: 'ENOENT' });
      });
      vi.spyOn(fs, 'stat').mockImplementation(async (target) => {
        if (String(target).startsWith('/test/compose/')) return { isDirectory: () => true } as never;
        throw Object.assign(new Error('missing'), { code: 'ENOENT' });
      });
    });

    describe.each(['exited', 'running'])('that is %s', (state) => {
      it('goes ahead when its service container is this stack\'s own', async () => {
        const controller = containers(['side', 'web'], hook(state), service('web', OWN), service('side', '/srv/gone'));
        // Only the container of another folder is left to refuse for.
        expect((await controller.upProjectClaim('shop', 'shop')).containerIds).toEqual(['side']);

        const own = containers(['side', 'web:rw'], hook(state), service('web', OWN));
        expect(await claims(own)).toEqual(ALL);
        expect((await own.listProjectMembers('shop')).map(({ id, own: isOwn }) => [id, isOwn])).toEqual([['hook', true], ['web', true]]);
        expect([...await own.stackVolumeNames('shop', [])]).toEqual(['hook_data', 'web_data']);
      });

      it.each([
        ['belongs to another folder', ['web'], service('web', '/srv/gone')],
        ['belongs to another folder that takes its volumes from this stack too', ['web', 'theirs'], service('web', OWN)],
        ['is of another service', ['web'], service('web', OWN, { 'com.docker.compose.service': 'db' })],
        ['is of another project', ['web'], service('web', OWN, { 'com.docker.compose.project': 'blog' })],
        ['is not recorded', null, service('web', OWN)],
      ] as const)('is refused when its service container %s', async (_label, volumesFrom, listed) => {
        const controller = containers(volumesFrom && [...volumesFrom], hook(state), listed);
        expect(await claims(controller)).toEqual(NONE);
        expect((await controller.upProjectClaim('shop', 'shop')).containerIds).toContain('hook');
        expect((await controller.listProjectMembers('shop')).find(({ id }) => id === 'hook')?.own).toBe(false);
        expect([...await controller.stackVolumeNames('shop', [])]).not.toContain('hook_data');
      });

      it('is refused when it cannot be inspected, or records the folder of another project itself', async () => {
        const controller = containers(['web'], hook(state), service('web', OWN));
        mockDocker.getContainer.mockReturnValue({ inspect: vi.fn().mockRejectedValue(new Error('timeout')) } as never);
        expect(await claims(controller)).toEqual(NONE);
        expect(await claims(containers(['web'], hook(state, { 'com.docker.compose.project.working_dir': '/srv/gone' }), service('web', OWN)))).toEqual(NONE);
      });
    });

    it.each([['exited', undefined], ['running', true]] as const)('needs a confirmation once its service container is gone, also when it is %s', async (state, runs) => {
      const controller = containers(['web'], hook(state));
      expect(await claims(controller)).toEqual(NONE);
      expect(await claims(controller, ['hook'])).toEqual({ ...NONE, down: true });
      const { confirm } = await controller.teardownProjectClaim('shop', 'shop');
      expect(confirm?.map(({ id, running }) => [id, running])).toEqual([['hook', runs]]);
      // Any other container of an unknown folder that runs needs the host.
      expect((await claims(containers(null, { ...service('web', '/srv/gone'), State: 'running' }), ['web'])).down).toBe(false);
    });

    describe('that is removed before an up', () => {
      const remove = vi.fn();
      const removed = async (scope: { project: string; service?: string; madeFor?: string[] }, ...others: unknown[]) => {
        const controller = containers(null, ...others);
        const made: Record<string, string> = { hook: 'web', 'hook-side': 'side', 'hook-old': 'old', 'hook-gone': 'gone' };
        const ids: string[] = [];
        mockDocker.getContainer.mockImplementation(((id: string) => ({
          inspect: vi.fn().mockResolvedValue({ HostConfig: { VolumesFrom: ['side', made[id]] } }),
          remove: async (options: unknown) => { ids.push(id); await remove(options); },
        })) as never);
        await controller.removeOwnHooks('shop', scope);
        return ids;
      };
      const side = service('side', OWN, { 'com.docker.compose.service': 'side' });
      const ofSide = { ...hook('running', { 'com.docker.compose.service': 'side' }), Id: 'hook-side' };
      beforeEach(() => { remove.mockReset().mockResolvedValue(undefined); });

      it('goes with its volumes kept, when it is proven and in scope', async () => {
        const old = service('old', OWN, { 'com.docker.compose.project': 'earlier' });
        const ofOld = { ...hook('exited', { 'com.docker.compose.project': 'earlier' }), Id: 'hook-old' };
        const all = [hook('exited'), service('web', OWN), ofSide, side, ofOld, old, { ...hook('exited'), Id: 'hook-gone' }];
        expect(await removed({ project: 'shop' }, ...all)).toEqual(['hook', 'hook-side']);
        expect(remove).toHaveBeenCalledWith({ force: true, v: false });
        expect(await removed({ project: 'shop', service: 'web' }, ...all)).toEqual(['hook']);
        expect(await removed({ project: 'shop', madeFor: ['old'] }, ...all)).toEqual(['hook', 'hook-side', 'hook-old']);
        expect(await removed({ project: 'shop' }, hook('running'), service('web', '/srv/gone'))).toEqual([]);
        expect(await removed({ project: 'shop' }, service('web', OWN))).toEqual([]);
      });

      it('goes on when it is already gone, and otherwise fails without the name of the container', async () => {
        const all = [hook('exited'), service('web', OWN), ofSide, side];
        for (const statusCode of [404, 409]) {
          remove.mockRejectedValueOnce(Object.assign(new Error('gone'), { statusCode }));
          expect(await removed({ project: 'shop' }, ...all)).toEqual(['hook', 'hook-side']);
        }
        remove.mockRejectedValue(Object.assign(new Error('cannot remove secret-web-1'), { statusCode: 500 }));
        const failed = await removed({ project: 'shop' }, ...all).catch((error: Error) => error) as Error;
        expect(failed.message).toContain('(hook, status 500)');
        expect(failed.message).not.toContain('secret');
      });
    });

    it('is listed for a stop while it runs, when it is proven to be this stack\'s', async () => {
      const side = { ...service('side', OWN, { 'com.docker.compose.service': 'side' }), State: 'running' };
      const listed = async (options: { withRunningHooks?: boolean } | undefined, state: string, ...others: unknown[]) => {
        const controller = containers(['web'], hook(state), side, ...others);
        spyOrphanDc(controller, 'fetchComposePsContainers').mockResolvedValue([{ ID: 'side', Name: 'side', Service: 'side', State: 'running' }]);
        return (await controller.getContainersByStack('shop', options)).map(({ Id }) => Id);
      };
      const stop = { withRunningHooks: true };
      expect(await listed(stop, 'running', service('web', OWN))).toEqual(['side', 'hook']);
      expect(await listed(stop, 'running')).toEqual(['side']);
      expect(await listed(stop, 'running', service('web', '/srv/gone'))).toEqual(['side']);
      expect(await listed(stop, 'exited', service('web', OWN))).toEqual(['side']);
      expect(await listed(undefined, 'running', service('web', OWN))).toEqual(['side']);
    });

    // Without a listing from Compose, the containers come from their labels.
    it.each([
      ['lists nothing', (spy: ReturnType<typeof spyOrphanDc>) => spy.mockResolvedValue([])],
      ['fails', (spy: ReturnType<typeof spyOrphanDc>) => spy.mockRejectedValue(new Error('compose ps failed'))],
    ] as const)('is held to the same rule for a stop when Compose %s', async (_label, answer) => {
      const listed = async (options: { withRunningHooks?: boolean } | undefined, dir: string) => {
        const controller = containers(['web'], hook('running'), { ...service('web', dir), State: 'created' });
        answer(spyOrphanDc(controller, 'fetchComposePsContainers'));
        return (await controller.getContainersByStack('shop', options)).map(({ Id }) => Id);
      };
      const stop = { withRunningHooks: true };
      expect(await listed(stop, OWN)).toContain('hook');
      expect(await listed(stop, '/test/compose/other')).not.toContain('hook');
      expect(await listed(undefined, OWN)).toContain('hook');
    });
  });

  it('removes confirmed containers without their volumes, and only a hook by force', async () => {
    const remove = vi.fn().mockResolvedValue(undefined);
    const inspect = vi.fn().mockResolvedValue({ Config: { Labels: {} } });
    mockDocker.getContainer.mockReturnValue({ remove, inspect } as never);
    vi.spyOn(DockerController.prototype as unknown as { assertNotDockerEndpointContainer: () => Promise<void> }, 'assertNotDockerEndpointContainer')
      .mockResolvedValue(undefined);
    await DockerController.getInstance(1).removeConfirmedContainers(['a']);
    expect(remove).toHaveBeenLastCalledWith({ force: false, v: false });
    inspect.mockResolvedValueOnce({ Config: { Labels: { 'com.docker.compose.hook': 'pre_start' } } });
    await DockerController.getInstance(1).removeConfirmedContainers(['a']);
    expect(remove).toHaveBeenLastCalledWith({ force: true, v: false });

    // Already gone is done; started again since the confirmation is not.
    remove.mockRejectedValueOnce(Object.assign(new Error('gone'), { statusCode: 404 }));
    await DockerController.getInstance(1).removeConfirmedContainers(['a']);
    remove.mockRejectedValueOnce(Object.assign(new Error('container is running'), { statusCode: 409 }));
    await expect(DockerController.getInstance(1).removeConfirmedContainers(['a'])).rejects.toThrow('container is running');
  });

  it('does not remove a confirmed container that carries the Docker connection', async () => {
    const remove = vi.fn().mockResolvedValue(undefined);
    mockDocker.getContainer.mockReturnValue({ remove } as never);
    const guard = vi.spyOn(DockerController.prototype as unknown as { assertNotDockerEndpointContainer: (id: string) => Promise<void> }, 'assertNotDockerEndpointContainer')
      .mockImplementation(async (id) => { if (id === 'proxy') throw new Error('carries the Docker connection'); });

    await expect(DockerController.getInstance(1).removeConfirmedContainers(['proxy', 'b'])).rejects.toThrow('carries the Docker connection');

    expect(guard).toHaveBeenCalledWith('proxy', 'stop');
    expect(remove).not.toHaveBeenCalled();
    guard.mockRestore();
  });

  it.each(['running', 'paused', 'exited'])('keeps the volumes of a project with a %s one-off container that is not the stack\'s own', async (state) => {
    allStacksRef.current = ['shop'];
    CacheService.getInstance().flush();
    vi.spyOn(fs, 'readFile').mockImplementation(async (filePath) => {
      if (String(filePath).endsWith('/shop/compose.yaml')) return 'name: shop\nservices:\n  web:\n    image: alpine\n';
      throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    });
    vi.spyOn(fs, 'stat').mockRejectedValue(Object.assign(new Error('missing'), { code: 'ENOENT' }));
    mockDocker.listVolumes.mockResolvedValue({ Volumes: [] });
    mockDocker.listContainers.mockResolvedValue([{
      Id: 'job', State: state, Names: ['/job'],
      Labels: {
        'com.docker.compose.project': 'shop', 'com.docker.compose.oneoff': 'True',
        'com.docker.compose.project.working_dir': '/srv/gone/shop',
      },
    }]);

    const claim = await (DockerController.getInstance(1) as unknown as { volumeCleanupClaim: (stack: string, project: string) => Promise<unknown> })
      .volumeCleanupClaim('shop', 'shop');

    expect(claim).toMatchObject({ safe: false, reason: 'container-outside-stack' });
  });

  it('refuses a container whose recorded folder still exists and is not this stack', async () => {
    allStacksRef.current = ['shop'];
    CacheService.getInstance().flush();
    vi.spyOn(fs, 'readFile').mockImplementation(async (filePath) => {
      if (String(filePath).includes('/shop/compose.yaml')) {
        return 'name: shop\nservices:\n  web:\n    image: alpine\n';
      }
      throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    });
    // An original whose Compose file was renamed or deleted keeps its folder
    // and its running container; a project started outside the compose root
    // also keeps a live folder. Both still compete for the project name.
    for (const folder of ['/test/compose/original', '/srv/outside/shop']) {
      mockDocker.listContainers.mockResolvedValue([{
        Labels: {
          'com.docker.compose.project': 'shop',
          'com.docker.compose.project.working_dir': folder,
          'com.docker.compose.project.config_files': `${folder}/compose.yaml`,
        },
      }]);
      vi.spyOn(fs, 'stat').mockImplementation(async (target) => {
        if (String(target) === folder) {
          return { isDirectory: () => true } as Awaited<ReturnType<typeof fs.stat>>;
        }
        throw Object.assign(new Error('missing'), { code: 'ENOENT' });
      });

      const result = await DockerController.getInstance(1).teardownProjectClaim('shop', 'shop');

      expect(result).toEqual({
        safe: false,
        reason: `the Compose project has a running container (unknown) from another folder (${folder})`,
        remedy: foreignFolderRemedy('shop', folder),
      });
    }
  });

  it('refuses a copy delete when the removed original still runs a container of the project', async () => {
    allStacksRef.current = ['copy'];
    CacheService.getInstance().flush();
    vi.spyOn(fs, 'readFile').mockImplementation(async (filePath) => {
      if (String(filePath).includes('/copy/compose.yaml')) {
        return 'name: shared\nservices:\n  web:\n    image: alpine\n';
      }
      throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    });
    // The original folder was removed outside Sencho, but its container still
    // runs and carries the project evidence. Nothing on the roster names it.
    mockDocker.listContainers.mockResolvedValue([{
      Id: 'c1',
      State: 'running',
      Labels: {
        'com.docker.compose.project': 'shared',
        'com.docker.compose.project.working_dir': '/test/compose/original',
        'com.docker.compose.project.config_files': '/test/compose/original/compose.yaml',
      },
    }]);
    vi.spyOn(fs, 'stat').mockRejectedValue(Object.assign(new Error('missing'), { code: 'ENOENT' }));

    const result = await DockerController.getInstance(1).teardownProjectClaim('copy', 'shared');

    expect(result).toEqual({
      safe: false,
      reason: 'the Compose project has a running container (c1) from a folder Sencho cannot find (original)',
      remedy: REMOVED_FOLDER_REMEDY,
      containerIds: ['c1'],
    });
  });

  it('tells a volume-removing teardown refused for a running container of a removed folder how to clear it', async () => {
    allStacksRef.current = ['copy'];
    CacheService.getInstance().flush();
    vi.spyOn(fs, 'readFile').mockImplementation(async (filePath) => {
      if (String(filePath).includes('/copy/compose.yaml')) {
        return 'name: shared\nservices:\n  web:\n    image: alpine\n';
      }
      throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    });
    mockDocker.listContainers.mockResolvedValue([{
      Id: 'c1',
      State: 'running',
      Labels: {
        'com.docker.compose.project': 'shared',
        'com.docker.compose.project.working_dir': '/test/compose/original',
        'com.docker.compose.project.config_files': '/test/compose/original/compose.yaml',
      },
    }]);
    vi.spyOn(fs, 'stat').mockRejectedValue(Object.assign(new Error('missing'), { code: 'ENOENT' }));

    const result = await DockerController.getInstance(1)
      .teardownProjectClaim('copy', 'shared', { requireVolumeAttribution: true });

    expect(result).toEqual({
      safe: false,
      reason: 'the Compose project has a running container (c1) from a folder Sencho cannot find (original)',
      remedy: REMOVED_FOLDER_REMEDY,
      containerIds: ['c1'],
    });
  });

  it('allows a stack whose project directory is outside its folder but whose config file is its own', async () => {
    allStacksRef.current = ['shop'];
    CacheService.getInstance().flush();
    vi.spyOn(fs, 'readFile').mockImplementation(async (filePath) => {
      if (String(filePath).includes('/shop/compose.yaml')) {
        return 'name: shop\nservices:\n  web:\n    image: alpine\n';
      }
      throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    });
    // `docker compose --project-directory /srv/project-dir -p shop
    // -f /test/compose/shop/compose.yaml up -d` records the outside project
    // directory, but the file that defines the project is the stack's own.
    mockDocker.listContainers.mockResolvedValue([{
      Labels: {
        'com.docker.compose.project': 'shop',
        'com.docker.compose.project.working_dir': '/srv/project-dir',
        'com.docker.compose.project.config_files': '/test/compose/shop/compose.yaml',
      },
    }]);
    vi.spyOn(fs, 'stat').mockImplementation(async (target) => {
      if (String(target) === '/srv/project-dir') {
        return { isDirectory: () => true } as Awaited<ReturnType<typeof fs.stat>>;
      }
      throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    });

    const result = await DockerController.getInstance(1).teardownProjectClaim('shop', 'shop');

    expect(result).toEqual({ safe: true });
  });

  it('still refuses a project directory outside the stack when its config file is not the stack\'s own', async () => {
    allStacksRef.current = ['shop'];
    CacheService.getInstance().flush();
    vi.spyOn(fs, 'readFile').mockImplementation(async (filePath) => {
      if (String(filePath).includes('/shop/compose.yaml')) {
        return 'name: shop\nservices:\n  web:\n    image: alpine\n';
      }
      throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    });
    mockDocker.listContainers.mockResolvedValue([{
      Labels: {
        'com.docker.compose.project': 'shop',
        'com.docker.compose.project.working_dir': '/srv/project-dir',
        'com.docker.compose.project.config_files': '/srv/project-dir/compose.yaml',
      },
    }]);
    vi.spyOn(fs, 'stat').mockImplementation(async (target) => {
      if (String(target) === '/srv/project-dir') {
        return { isDirectory: () => true } as Awaited<ReturnType<typeof fs.stat>>;
      }
      throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    });

    const result = await DockerController.getInstance(1).teardownProjectClaim('shop', 'shop');

    expect(result).toEqual({
      safe: false,
      reason: 'the Compose project has a running container (unknown) from another folder (/srv/project-dir)',
      remedy: foreignFolderRemedy('shop', '/srv/project-dir'),
    });
  });

  it('ignores an unreadable non-stack folder that names no claim', async () => {
    allStacksRef.current = ['shop'];
    unreadableRef.current = ['lost+found'];
    CacheService.getInstance().flush();
    vi.spyOn(fs, 'readFile').mockImplementation(async (filePath) => {
      if (String(filePath).includes('/shop/compose.yaml')) {
        return 'name: shop\nservices:\n  web:\n    image: alpine\n';
      }
      throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    });

    const result = await DockerController.getInstance(1).teardownProjectClaim('shop', 'shop');

    expect(result).toEqual({ safe: true });
  });

  it('names an unreadable folder whose own name is the project', async () => {
    allStacksRef.current = ['app'];
    unreadableRef.current = ['shop'];
    CacheService.getInstance().flush();
    vi.spyOn(fs, 'readFile').mockImplementation(async (filePath) => {
      if (String(filePath).includes('/app/compose.yaml')) {
        return 'name: app\nservices:\n  web:\n    image: alpine\n';
      }
      throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    });

    const result = await DockerController.getInstance(1).teardownProjectClaim('app', 'shop');

    expect(result).toEqual({
      safe: false,
      reason: 'the stack folder "shop" cannot be read and may claim the Compose project',
    });
  });

  it('names an unreadable folder that holds a container of the project', async () => {
    allStacksRef.current = ['shop'];
    unreadableRef.current = ['data-drive'];
    CacheService.getInstance().flush();
    vi.spyOn(fs, 'readFile').mockImplementation(async (filePath) => {
      if (String(filePath).includes('/shop/compose.yaml')) {
        return 'name: shop\nservices:\n  web:\n    image: alpine\n';
      }
      throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    });
    mockDocker.listContainers.mockResolvedValue([{
      Labels: {
        'com.docker.compose.project': 'shop',
        'com.docker.compose.project.working_dir': '/test/compose/data-drive',
        'com.docker.compose.project.config_files': '/test/compose/data-drive/compose.yaml',
      },
    }]);

    const result = await DockerController.getInstance(1).teardownProjectClaim('shop', 'shop');

    expect(result).toEqual({
      safe: false,
      reason: 'the stack folder "data-drive" cannot be read and may own this project\'s containers',
    });
  });

  it('does not block a project for an unrelated interpolated broken name', async () => {
    allStacksRef.current = ['shop', 'broken'];
    CacheService.getInstance().flush();
    vi.spyOn(fs, 'readFile').mockImplementation(async (filePath) => {
      const file = String(filePath);
      if (file.includes('/shop/compose.yaml')) {
        return 'name: shop\nservices:\n  web:\n    image: alpine\n';
      }
      if (file.includes('/broken/compose.yaml')) {
        return 'name: ${TEAM}-app\nservices: [\n';
      }
      if (file.includes('/broken/.env')) return 'TEAM=other\n';
      throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    });

    const result = await DockerController.getInstance(1).teardownProjectClaim('shop', 'shop');

    expect(result).toEqual({ safe: true });
  });

  it('blocks when a broken stack interpolation resolves to the project', async () => {
    allStacksRef.current = ['shop', 'broken'];
    CacheService.getInstance().flush();
    vi.spyOn(fs, 'readFile').mockImplementation(async (filePath) => {
      const file = String(filePath);
      if (file.includes('/shop/compose.yaml')) {
        return 'name: shop\nservices:\n  web:\n    image: alpine\n';
      }
      if (file.includes('/broken/compose.yaml')) {
        return 'name: ${PREFIX}\nservices: [\n';
      }
      if (file.includes('/broken/.env')) return 'PREFIX=shop\n';
      throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    });

    const result = await DockerController.getInstance(1).teardownProjectClaim('shop', 'shop');

    expect(result).toEqual({
      safe: false,
      reason: 'an unreadable stack (broken) may claim the Compose project',
    });
  });

  it('allows a project only this stack claims', async () => {
    allStacksRef.current = ['shop'];
    CacheService.getInstance().flush();
    vi.spyOn(fs, 'readFile').mockImplementation(async (filePath) => {
      if (String(filePath).includes('/shop/')) return 'name: shop\nservices:\n  web:\n    image: alpine\n';
      throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    });

    const result = await DockerController.getInstance(1).teardownProjectClaim('shop', 'shop');

    expect(result).toEqual({ safe: true });
  });

  it('refuses a project owned by another stack', async () => {
    allStacksRef.current = ['shop', 'other'];
    CacheService.getInstance().flush();
    vi.spyOn(fs, 'readFile').mockImplementation(async (filePath) => {
      const file = String(filePath);
      if (file.includes('/shop/')) return 'services:\n  web:\n    image: alpine\n';
      if (file.includes('/other/')) return 'name: shop\nservices:\n  web:\n    image: alpine\n';
      throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    });

    const result = await DockerController.getInstance(1).teardownProjectClaim('shop', 'shop');

    expect(result.safe).toBe(false);
    expect(result.reason).toMatch(/claimed|belongs/);
  });
});

describe('DockerController - up project claim', () => {
  beforeEach(() => {
    mockDocker.listContainers.mockReset();
    mockDocker.listContainers.mockResolvedValue([]);
    composeDirRef.current = '/test/compose';
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const containerFrom = (id: string, project: string, dir: string) => ({
    Id: id,
    Names: [`/${id}`],
    State: 'running',
    Status: 'Up',
    Labels: {
      'com.docker.compose.project': project,
      'com.docker.compose.project.working_dir': dir,
      'com.docker.compose.project.config_files': `${dir}/compose.yaml`,
    },
  });

  it('refuses an up when the project runs from another stack folder', async () => {
    allStacksRef.current = ['shop', 'copy'];
    vi.spyOn(fs, 'readFile').mockImplementation(async (filePath) => {
      const file = String(filePath);
      if (file.endsWith('/shop/compose.yaml')) return 'name: shop\nservices:\n  web:\n    image: alpine\n';
      if (file.endsWith('/copy/compose.yaml')) return 'name: copy\nservices:\n  web:\n    image: alpine\n';
      throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    });
    // The copy was started outside Sencho with its own -p, so its container
    // carries the authored project name of the stack being updated.
    mockDocker.listContainers.mockResolvedValue([
      containerFrom('c1', 'shop', '/test/compose/copy'),
    ]);

    const result = await DockerController.getInstance(1).upProjectClaim('shop', 'shop');

    expect(result).toEqual({
      safe: false,
      reason: 'the Compose project has a container started from another stack folder (copy)',
      remedy: leftoverRemedy('shop', 'copy'),
    });
  });

  it.each(['running', 'exited', 'created'] as const)(
    'tells an up refused for a %s one-off from another stack folder to remove that one-off',
    async (state) => {
      allStacksRef.current = ['shop', 'copy'];
      vi.spyOn(fs, 'readFile').mockImplementation(async (filePath) => {
        const file = String(filePath);
        if (file.endsWith('/shop/compose.yaml')) return 'name: shop\nservices:\n  web:\n    image: alpine\n';
        if (file.endsWith('/copy/compose.yaml')) return 'name: copy\nservices:\n  web:\n    image: alpine\n';
        throw Object.assign(new Error('missing'), { code: 'ENOENT' });
      });
      const base = containerFrom('shop_web_run_1a2b', 'shop', '/test/compose/copy');
      mockDocker.listContainers.mockResolvedValue([{
        ...base,
        State: state,
        Labels: { ...base.Labels, 'com.docker.compose.oneoff': 'True' },
      }]);

      const result = await DockerController.getInstance(1).upProjectClaim('shop', 'shop');

      expect(result).toEqual({
        safe: false,
        reason: 'the Compose project has a one-off container (shop_web_run_1a2b) started from another stack folder (copy)',
        remedy: 'remove that one-off container',
      });
    },
  );

  it('refuses an up when a same-named project still runs from an outside folder', async () => {
    allStacksRef.current = ['shop'];
    vi.spyOn(fs, 'readFile').mockImplementation(async (filePath) => {
      if (String(filePath).endsWith('/shop/compose.yaml')) return 'name: shop\nservices:\n  web:\n    image: alpine\n';
      throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    });
    vi.spyOn(fs, 'stat').mockResolvedValue({ isDirectory: () => true } as never);
    mockDocker.listContainers.mockResolvedValue([
      containerFrom('c1', 'shop', '/srv/hand-made-shop'),
    ]);

    const result = await DockerController.getInstance(1).upProjectClaim('shop', 'shop');

    expect(result).toEqual({
      safe: false,
      reason: 'the Compose project has a running container (c1) from another folder (/srv/hand-made-shop)',
      remedy: foreignFolderRemedy('shop', '/srv/hand-made-shop'),
      containerIds: ['c1'],
    });
  });

  it('refuses an up when a running container still claims a removed folder', async () => {
    allStacksRef.current = ['shop'];
    vi.spyOn(fs, 'readFile').mockImplementation(async (filePath) => {
      if (String(filePath).endsWith('/shop/compose.yaml')) return 'name: shop\nservices:\n  web:\n    image: alpine\n';
      throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    });
    // The original folder was removed outside Sencho, but its container still
    // runs under the project name this stack is about to use.
    vi.spyOn(fs, 'stat').mockRejectedValue(Object.assign(new Error('missing'), { code: 'ENOENT' }));
    mockDocker.listContainers.mockResolvedValue([
      containerFrom('c1', 'shop', '/srv/hand-made-shop'),
    ]);

    const result = await DockerController.getInstance(1).upProjectClaim('shop', 'shop');

    expect(result).toEqual({
      safe: false,
      reason: 'the Compose project has a running container (c1) from a folder Sencho cannot find (hand-made-shop)',
      remedy: REMOVED_FOLDER_REMEDY,
      containerIds: ['c1'],
    });
  });

  it.each([
    ['exited', 'stopped'],
    ['created', 'stopped'],
    ['dead', 'stopped'],
    ['paused', 'running'],
  ])('refuses an up when a container from a removed folder is %s', async (state, shown) => {
    allStacksRef.current = ['shop'];
    vi.spyOn(fs, 'readFile').mockImplementation(async (filePath) => {
      if (String(filePath).endsWith('/shop/compose.yaml')) return 'name: shop\nservices:\n  web:\n    image: alpine\n';
      throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    });
    vi.spyOn(fs, 'stat').mockRejectedValue(Object.assign(new Error('missing'), { code: 'ENOENT' }));
    mockDocker.listContainers.mockResolvedValue([
      { ...containerFrom('c1', 'shop', '/srv/hand-made-shop'), State: state },
    ]);

    const result = await DockerController.getInstance(1).upProjectClaim('shop', 'shop');

    expect(result).toEqual({
      safe: false,
      reason: `the Compose project has a ${shown} container (c1) from a folder Sencho cannot find (hand-made-shop)`,
      remedy: REMOVED_FOLDER_REMEDY,
      containerIds: ['c1'],
    });
  });

  it.each(['running', 'exited'])('allows an up on a %s container the stack already owns', async (state) => {
    allStacksRef.current = ['shop'];
    vi.spyOn(fs, 'readFile').mockImplementation(async (filePath) => {
      if (String(filePath).endsWith('/shop/compose.yaml')) return 'name: shop\nservices:\n  web:\n    image: alpine\n';
      throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    });
    mockDocker.listContainers.mockResolvedValue([
      { ...containerFrom('c1', 'shop', '/test/compose/shop'), State: state },
    ]);

    const result = await DockerController.getInstance(1).upProjectClaim('shop', 'shop');

    expect(result).toEqual({ safe: true });
  });

  it('refuses an up on a project two stacks both declare', async () => {
    allStacksRef.current = ['shop', 'copy'];
    vi.spyOn(fs, 'readFile').mockImplementation(async (filePath) => {
      const file = String(filePath);
      if (file.endsWith('/shop/compose.yaml') || file.endsWith('/copy/compose.yaml')) {
        return 'name: shop\nservices:\n  web:\n    image: alpine\n';
      }
      throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    });

    const result = await DockerController.getInstance(1).upProjectClaim('shop', 'shop');

    expect(result).toEqual({
      safe: false,
      reason: 'the Compose project is claimed by more than one stack',
      remedy: renameRemedy('shop'),
    });
  });
});

describe('DockerController - getBulkStackStatuses with an unestablished project', () => {
  beforeEach(() => {
    CacheService.getInstance().flush();
    mockDocker.getContainer.mockReturnValue({
      inspect: vi.fn().mockResolvedValue({ State: { StartedAt: '2026-06-09T12:00:00.000Z' } }),
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const runningContainer = (id: string, project: string, dir: string) => ({
    Id: id,
    Names: [`/${id}`],
    State: 'running',
    Status: 'Up',
    Created: 1000,
    Labels: {
      ...(project ? { 'com.docker.compose.project': project } : {}),
      'com.docker.compose.project.working_dir': dir,
      'com.docker.compose.project.config_files': `${dir}/compose.yaml`,
    },
  });

  it('reports a stack with an empty project name as running', async () => {
    allStacksRef.current = ['empty-stack'];
    composeDirRef.current = '/test/compose';
    vi.spyOn(fs, 'readFile').mockImplementation(async (filePath) => {
      const file = String(filePath);
      if (file.endsWith('/empty-stack/.env')) return 'COMPOSE_PROJECT_NAME=\n';
      if (file.includes('/empty-stack/compose.yaml')) return 'services:\n  web:\n    image: alpine\n';
      throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    });
    mockDocker.listContainers.mockResolvedValue([
      runningContainer('empty-c1', 'empty-stack', '/test/compose/empty-stack'),
    ]);

    const result = await DockerController.getInstance(1).getBulkStackStatuses(['empty-stack']);

    expect(result['empty-stack'].status).toBe('running');
    expect(result['empty-stack'].running).toBe(1);
  });

  it('attributes each folder of a colliding project name to its own stack', async () => {
    allStacksRef.current = ['shop-a', 'shop-b'];
    composeDirRef.current = '/test/compose';
    vi.spyOn(fs, 'readFile').mockImplementation(async (filePath) => {
      const file = String(filePath);
      if (file.includes('/shop-a/') || file.includes('/shop-b/')) {
        return 'name: shop\nservices:\n  web:\n    image: alpine\n';
      }
      throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    });
    mockDocker.listContainers.mockResolvedValue([
      runningContainer('shop-a-c1', 'shop', '/test/compose/shop-a'),
    ]);

    const result = await DockerController.getInstance(1).getBulkStackStatuses(['shop-a', 'shop-b']);

    expect(result['shop-a'].status).toBe('running');
    expect(result['shop-a'].running).toBe(1);
    expect(result['shop-b'].status).toBe('unknown');
  });

  it('does not attribute a container whose project label names another stack', async () => {
    allStacksRef.current = ['broken-stack', 'other-stack'];
    composeDirRef.current = '/test/compose';
    vi.spyOn(fs, 'readFile').mockImplementation(async (filePath) => {
      const file = String(filePath);
      if (file.includes('/broken-stack/compose.yaml')) return 'services: [\n';
      if (file.includes('/other-stack/compose.yaml')) return 'services:\n  web:\n    image: alpine\n';
      throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    });
    mockDocker.listContainers.mockResolvedValue([
      runningContainer('other-c1', 'other-stack', '/test/compose/broken-stack'),
    ]);

    const result = await DockerController.getInstance(1).getBulkStackStatuses(['broken-stack', 'other-stack']);

    expect(result['broken-stack'].status).toBe('unknown');
  });

  it('reports a stack broken after deploy as running from its containers', async () => {
    allStacksRef.current = ['broken-stack'];
    composeDirRef.current = '/test/compose';
    vi.spyOn(fs, 'readFile').mockImplementation(async (filePath) => {
      const file = String(filePath);
      if (file.includes('/broken-stack/compose.yaml')) return 'services: [\n';
      throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    });
    mockDocker.listContainers.mockResolvedValue([
      runningContainer('broken-c1', 'broken-stack', '/test/compose/broken-stack'),
    ]);

    const result = await DockerController.getInstance(1).getBulkStackStatuses(['broken-stack']);

    expect(result['broken-stack'].status).toBe('running');
    expect(result['broken-stack'].running).toBe(1);
  });
});

describe('DockerController - project claim of a stack deployed from its decrypt overlay', () => {
  // A Git deploy with encrypted inputs runs Compose in
  // <DATA_DIR>/git-secrets/<node>/<stack>/<operation uuid> and removes that
  // folder when the deploy ends, so the stack's own running containers record
  // a working folder that no longer exists.
  const DATA_DIR = '/test/sencho-data';
  const OP = '98540e09-f2d1-405b-b383-04de45050184';
  const overlay = (node: string, stack: string, leaf = OP) => `${DATA_DIR}/git-secrets/${node}/${stack}/${leaf}`;
  let previousDataDir: string | undefined;

  const runningFrom = (dir: string, project = 'shop') => ({
    Id: 'c1',
    Names: ['/shop-web-1'],
    State: 'running',
    Labels: {
      'com.docker.compose.project': project,
      'com.docker.compose.project.working_dir': dir,
      'com.docker.compose.project.config_files': `${dir}/compose.yaml,${dir}/.sencho-persistent-binds.yml`,
    },
  });

  beforeEach(() => {
    previousDataDir = process.env.DATA_DIR;
    process.env.DATA_DIR = DATA_DIR;
    recordedOverlaysRef.current = new Set([`1/shop/${OP}`]);
    composeDirRef.current = '/test/compose';
    allStacksRef.current = ['shop', 'copy'];
    CacheService.getInstance().flush();
    mockDocker.listContainers.mockReset();
    vi.spyOn(fs, 'readFile').mockImplementation(async (filePath) => {
      const file = String(filePath);
      if (file.endsWith('/shop/compose.yaml')) return 'name: shop\nservices:\n  web:\n    image: alpine\n';
      if (file.endsWith('/copy/compose.yaml')) return 'name: copy\nservices:\n  web:\n    image: alpine\n';
      throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    });
    vi.spyOn(fs, 'stat').mockRejectedValue(Object.assign(new Error('missing'), { code: 'ENOENT' }));
  });

  afterEach(() => {
    if (previousDataDir === undefined) delete process.env.DATA_DIR;
    else process.env.DATA_DIR = previousDataDir;
    vi.restoreAllMocks();
  });

  it.each(['running', 'exited'])('lets the next deploy run over a %s container from the stack\'s own removed overlay', async (state) => {
    mockDocker.listContainers.mockResolvedValue([{ ...runningFrom(overlay('1', 'shop')), State: state }]);

    expect(await DockerController.getInstance(1).upProjectClaim('shop', 'shop')).toEqual({ safe: true });
  });

  it.each(['running', 'exited'])('lets the stack be deleted with its volumes over a %s container from its own removed overlay', async (state) => {
    mockDocker.listContainers.mockResolvedValue([{ ...runningFrom(overlay('1', 'shop')), State: state }]);

    expect(await DockerController.getInstance(1).teardownProjectClaim('shop', 'shop')).toEqual({ safe: true });
    expect(await DockerController.getInstance(1)
      .teardownProjectClaim('shop', 'shop', { requireVolumeAttribution: true })).toEqual({ safe: true });
  });

  it('accepts the stack\'s own overlay that still exists, and refuses another stack\'s', async () => {
    // A crash can leave an overlay behind; it is still this stack's folder.
    // Both overlays are real folders here, so the guard and the overlay match
    // both see them as present.
    const realFs = await import('fs');
    const dataDir = realFs.realpathSync(realFs.mkdtempSync(path.join(os.tmpdir(), 'claim-overlay-')));
    process.env.DATA_DIR = dataDir;
    const own = `${dataDir}/git-secrets/1/shop/${OP}`;
    const other = `${dataDir}/git-secrets/1/copy/${OP}`;
    realFs.mkdirSync(own, { recursive: true });
    realFs.mkdirSync(other, { recursive: true });
    vi.spyOn(fs, 'stat').mockImplementation(async (target) => {
      const file = String(target);
      if (file.startsWith(dataDir)) return realFs.statSync(file) as Awaited<ReturnType<typeof fs.stat>>;
      throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    });
    try {
      mockDocker.listContainers.mockResolvedValue([runningFrom(own)]);
      expect(await DockerController.getInstance(1).upProjectClaim('shop', 'shop')).toEqual({ safe: true });
      expect(await DockerController.getInstance(1).teardownProjectClaim('shop', 'shop')).toEqual({ safe: true });

      mockDocker.listContainers.mockResolvedValue([runningFrom(other)]);
      expect(await DockerController.getInstance(1).upProjectClaim('shop', 'shop')).toMatchObject({
        safe: false,
        reason: `the Compose project has a running container (shop-web-1) from another folder (${other})`,
      });
    } finally {
      realFs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it.each([
    ['another stack\'s overlay', overlay('1', 'copy')],
    ['another node\'s overlay', overlay('2', 'shop')],
    ['a leaf that is not an operation id', overlay('1', 'shop', 'not-a-uuid')],
    ['a dot segment inside the overlay path', `${DATA_DIR}/git-secrets/1/copy/../shop/${OP}`],
    ['a folder below another stack\'s overlay', `${overlay('1', 'copy')}/app`],
    ['a folder below another node\'s overlay', `${overlay('2', 'shop')}/app`],
    ['a lookalike secrets folder', `${DATA_DIR}/git-secrets-old/1/shop/${OP}`],
    ['a folder outside the data folder', `/srv/elsewhere/1/shop/${OP}`],
  ])('still refuses a running container from %s that no longer exists', async (_label, dir) => {
    mockDocker.listContainers.mockResolvedValue([runningFrom(dir)]);

    const refusal = {
      safe: false,
      reason: `the Compose project has a running container (shop-web-1) from a folder Sencho cannot find (${path.basename(path.resolve(dir))})`,
      remedy: REMOVED_FOLDER_REMEDY,
      containerIds: ['c1'],
    };
    expect(await DockerController.getInstance(1).upProjectClaim('shop', 'shop')).toEqual(refusal);
    expect(await DockerController.getInstance(1).teardownProjectClaim('shop', 'shop')).toEqual(refusal);
  });

  it('still refuses a project that runs from another stack\'s existing folder', async () => {
    mockDocker.listContainers.mockResolvedValue([runningFrom('/test/compose/copy')]);

    expect(await DockerController.getInstance(1).upProjectClaim('shop', 'shop')).toEqual({
      safe: false,
      reason: 'the Compose project has a container started from another stack folder (copy)',
      remedy: expect.any(String),
    });
  });

  // Another installation on the same Docker host can produce this exact path,
  // so the path alone must not let anything proceed.
  describe('with no record of creating the overlay', () => {
    const UNRECORDED = '11111111-2222-4333-8444-555555555555';
    const refusal = {
      safe: false,
      decryptFolder: 'unrecorded',
      reason: `the Compose project has a running container from a decrypt folder this installation has no record of creating (${UNRECORDED})`,
      remedy: 'check that it does not belong to a second Sencho installation on this Docker host with a stack named "shop", and if it is this stack\'s own, ' + TAKE_DOWN_ONCE,
      containerIds: ['c1'],
    };

    // A rollback layers an override from the stack folder on top of the files
    // in the decrypt folder, so the container also names the stack folder.
    const rolledBackFrom = (dir: string) => {
      const container = runningFrom(dir);
      return {
        ...container,
        Labels: {
          ...container.Labels,
          'com.docker.compose.project.config_files': `${dir}/compose.yaml,/test/compose/shop/.sencho-recovery-1.yml`,
        },
      };
    };

    it('refuses a deploy or restore, and a take down or delete', async () => {
      mockDocker.listContainers.mockResolvedValue([runningFrom(overlay('1', 'shop', UNRECORDED))]);
      const controller = DockerController.getInstance(1);

      // Deploys and restores ask through upProjectClaim.
      expect(await controller.upProjectClaim('shop', 'shop')).toEqual(refusal);
      expect(await controller.teardownProjectClaim('shop', 'shop')).toEqual(refusal);
      expect(await controller.teardownProjectClaim('shop', 'shop', { forDelete: true })).toEqual(refusal);
    });

    it('names the operation id, not the context directory, and every such container', async () => {
      const inContext = runningFrom(`${overlay('1', 'shop', UNRECORDED)}/app`);
      mockDocker.listContainers.mockResolvedValue([
        inContext,
        { ...inContext, Id: 'a1b2c3d4e5f6a7b8', State: 'exited' },
        { ...runningFrom(overlay('1', 'shop')), Id: 'recorded-one' },
      ]);

      expect(await DockerController.getInstance(1).upProjectClaim('shop', 'shop'))
        .toEqual({ ...refusal, containerIds: ['c1', 'a1b2c3d4e5f6'] });
    });

    it('keeps the volumes on cleanup and says why', async () => {
      mockDocker.listContainers.mockResolvedValue([runningFrom(overlay('1', 'shop', UNRECORDED))]);
      mockDocker.listVolumes.mockResolvedValue({ Volumes: [{ Name: 'shop_data', Labels: { 'com.docker.compose.project': 'shop' } }] });

      expect(await DockerController.getInstance(1).pruneVolumesForDeletedStack('shop', new Set(['shop_data']))).toEqual({
        removed: 0,
        remaining: ['shop_data'], kept: [],
        reason: 'container-outside-stack',
        detail: `${refusal.reason}; ${refusal.remedy}`,
      });
    });

    it.each([
      ['a deployed', runningFrom(overlay('1', 'shop', UNRECORDED))],
      ['a rolled-back', rolledBackFrom(overlay('1', 'shop', UNRECORDED))],
    ])('takes %s container that is stopped down only while its volumes stay', async (_label, container) => {
      mockDocker.listContainers.mockResolvedValue([{ ...container, State: 'exited' }]);
      const controller = DockerController.getInstance(1);
      const stopped = { ...refusal, reason: refusal.reason.replace('a running container', 'a stopped container') };

      // The confirmation carries no name: it can come from a decrypted value.
      const asked = await controller.teardownProjectClaim('shop', 'shop');
      expect(asked).toMatchObject({ safe: false, reason: stopped.reason });
      expect(asked.confirm).toEqual([{ id: container.Id, name: null, service: null, folder: UNRECORDED, oneOff: false }]);
      const confirmed = new Set([container.Id]);
      expect(await controller.teardownProjectClaim('shop', 'shop', { confirmed })).toEqual({ safe: true, accepted: [container.Id] });
      expect(await controller.upProjectClaim('shop', 'shop')).toEqual(stopped);
      expect(await controller.teardownProjectClaim('shop', 'shop', { forDelete: true, confirmed })).toEqual(stopped);
      expect(await controller.teardownProjectClaim('shop', 'shop', { requireVolumeAttribution: true, confirmed })).toEqual(stopped);
    });

    it('checks the record of a rolled-back container before the files it names', async () => {
      mockDocker.listContainers.mockResolvedValue([rolledBackFrom(overlay('1', 'shop', UNRECORDED))]);
      const controller = DockerController.getInstance(1);

      expect(await controller.upProjectClaim('shop', 'shop')).toEqual(refusal);
      expect(await controller.teardownProjectClaim('shop', 'shop')).toEqual(refusal);
      expect(await controller.teardownProjectClaim('shop', 'shop', { requireVolumeAttribution: true })).toEqual(refusal);
    });

    it('keeps the volumes of a rolled-back container on cleanup', async () => {
      mockDocker.listContainers.mockResolvedValue([rolledBackFrom(overlay('1', 'shop', UNRECORDED))]);
      mockDocker.listVolumes.mockResolvedValue({ Volumes: [{ Name: 'shop_data', Labels: { 'com.docker.compose.project': 'shop' } }] });

      expect(await DockerController.getInstance(1).pruneVolumesForDeletedStack('shop', new Set(['shop_data'])))
        .toMatchObject({ removed: 0, remaining: ['shop_data'], reason: 'container-outside-stack' });
    });

    it.each([
      ['another data folder', `/srv/elsewhere/git-secrets/1/shop/${UNRECORDED}`],
      ['another node id', overlay('2', 'shop', UNRECORDED)],
      ['a context directory in another data folder', `/srv/elsewhere/git-secrets/1/shop/${UNRECORDED}/app`],
      ['a git-secrets area that is a link to a folder of another name', `/mnt/sealed/1/shop/${UNRECORDED}`],
    ])('does not accept a rolled-back container from the decrypt folder of %s', async (_label, dir) => {
      mockDocker.listContainers.mockResolvedValue([rolledBackFrom(dir)]);
      const controller = DockerController.getInstance(1);

      expect(await controller.upProjectClaim('shop', 'shop')).toMatchObject({ safe: false });
      expect(await controller.teardownProjectClaim('shop', 'shop')).toMatchObject({ safe: false });
    });

    it.each(['running', 'exited'])('accepts a rolled-back %s container whose decrypt folder is recorded', async (state) => {
      mockDocker.listContainers.mockResolvedValue([{ ...rolledBackFrom(overlay('1', 'shop')), State: state }]);
      const controller = DockerController.getInstance(1);

      expect(await controller.upProjectClaim('shop', 'shop')).toEqual({ safe: true });
      expect(await controller.teardownProjectClaim('shop', 'shop', { requireVolumeAttribution: true, forDelete: true }))
        .toEqual({ safe: true });
    });

    it('still counts it on delete under another project', async () => {
      mockDocker.listContainers.mockResolvedValue([runningFrom(overlay('1', 'shop', UNRECORDED), 'sealed-name')]);

      expect(await DockerController.getInstance(1)
        .teardownProjectClaim('shop', 'shop', { forDelete: true })).toMatchObject({ safe: false });
    });
  });

  // A delete takes down the project the live files render. In these forms that
  // is not the project the running containers carry, so the down would miss
  // them and the delete would report success.
  it.each([
    ['a commit changed the Compose name', 'shop-v2', overlay('1', 'shop')],
    ['the name is an encrypted variable and there is no context directory', 'encaes256_gcmdataabc', overlay('1', 'shop')],
    ['COMPOSE_PROJECT_NAME is encrypted and there is a context directory', 'encaes256_gcmdataxyz', `${overlay('1', 'shop')}/app`],
  ])('refuses a delete when %s', async (_label, rendered, dir) => {
    mockDocker.listContainers.mockResolvedValue([
      { ...runningFrom(dir, 'sealed-name'), Id: 'a1b2c3d4e5f6a7b8' },
      { ...runningFrom(dir, 'sealed-name'), Id: 'f6e5d4c3b2a1f0e9', State: 'exited' },
    ]);

    const claim = await DockerController.getInstance(1)
      .teardownProjectClaim('shop', rendered, { forDelete: true });

    expect(claim).toEqual({
      safe: false,
      reason: 'containers this stack started from encrypted Git inputs run under another Compose project, which this delete would leave behind (container ids: a1b2c3d4e5f6, f6e5d4c3b2a1)',
      remedy: 'check that they do not belong to a second Sencho installation on this Docker host with a stack named "shop" before removing those containers, and any of their volumes you no longer need',
    });
    // Take down, stop and restart do not ask for this.
    expect(await DockerController.getInstance(1).teardownProjectClaim('shop', rendered)).toEqual({ safe: true });
  });

  it.each([
    ['another stack\'s overlay', overlay('1', 'copy')],
    ['another node\'s overlay', overlay('2', 'shop')],
    ['another data folder', `/srv/elsewhere/git-secrets/1/shop/${OP}`],
    ['a leaf that is not an operation id', overlay('1', 'shop', 'not-a-uuid')],
  ])('does not count a container from %s as this stack\'s on delete', async (_label, dir) => {
    mockDocker.listContainers.mockResolvedValue([runningFrom(dir, 'other-project')]);

    expect(await DockerController.getInstance(1)
      .teardownProjectClaim('shop', 'shop', { forDelete: true })).toEqual({ safe: true });
  });

  // A delete whose stack folder is gone, or whose Compose inputs are refused,
  // asks only which containers are still bound to the stack.
  it('reports containers from the stack\'s own overlay as still bound to it, by id', async () => {
    mockDocker.listContainers.mockResolvedValue([
      { ...runningFrom(overlay('1', 'shop'), 'sealed-name'), Id: 'a1b2c3d4e5f6a7b8', Names: ['/sealed-name-web-1'] },
      { ...runningFrom(overlay('1', 'copy'), 'other'), Id: 'other-stack' },
      { ...runningFrom(overlay('2', 'shop'), 'elsewhere'), Id: 'other-node' },
    ]);

    expect(await DockerController.getInstance(1).listContainersBoundToStackDir('shop'))
      .toEqual([{ Id: 'a1b2c3d4e5f6a7b8', Name: 'a1b2c3d4e5f6', State: 'running', decrypt: 'own' }]);
  });

  // "Could not check" is not "not this stack's" for a delete. The claim guard
  // still treats it as foreign.
  it.skipIf(process.getuid?.() === 0).each([
    ['an unreadable folder', (stackDir: string, realFs: typeof import('fs')) => realFs.chmodSync(stackDir, 0o000)],
    ['a link in the path', (stackDir: string, realFs: typeof import('fs')) => {
      realFs.renameSync(stackDir, `${stackDir}-moved`);
      realFs.symlinkSync(`${stackDir}-moved`, stackDir);
    }],
    ['a file in the path', (stackDir: string, realFs: typeof import('fs')) => {
      realFs.rmSync(stackDir, { recursive: true });
      realFs.writeFileSync(stackDir, 'x');
    }],
  ])('refuses a delete, and still counts the container as bound, with %s', async (_label, damage) => {
    const realFs = await import('fs');
    const dataDir = realFs.realpathSync(realFs.mkdtempSync(path.join(os.tmpdir(), 'claim-unverified-')));
    process.env.DATA_DIR = dataDir;
    const stackDir = `${dataDir}/git-secrets/1/shop`;
    realFs.mkdirSync(stackDir, { recursive: true });
    damage(stackDir, realFs);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    mockDocker.listContainers.mockResolvedValue([
      { ...runningFrom(`${stackDir}/${OP}`, 'sealed-name'), Id: 'a1b2c3d4e5f6a7b8' },
    ]);
    try {
      expect(await DockerController.getInstance(1)
        .teardownProjectClaim('shop', 'shop', { forDelete: true }))
        .toMatchObject({ safe: false, reason: expect.stringContaining('could not inspect that folder (container ids: a1b2c3d4e5f6)') });
      expect(await DockerController.getInstance(1).listContainersBoundToStackDir('shop'))
        .toMatchObject([{ Name: 'a1b2c3d4e5f6', decrypt: 'unverified' }]);
      // Under the same project, the refusal still names the decrypt folder.
      mockDocker.listContainers.mockResolvedValue([runningFrom(`${stackDir}/${OP}`)]);
      expect(await DockerController.getInstance(1).teardownProjectClaim('shop', 'shop')).toMatchObject({
        safe: false,
        reason: expect.stringContaining('decrypt folder, which Sencho could not inspect'),
      });
    } finally {
      if (!realFs.lstatSync(stackDir).isSymbolicLink()) realFs.chmodSync(stackDir, 0o700);
      realFs.rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
