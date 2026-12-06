/**
 * No prune path removes a secret volume: the daemon-wide volume prune, the
 * managed-only prune, the prune plan, and the plan executor. A secret volume is
 * one with the reserved name or the `io.sencho.secret` label (any value).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const { mockDocker, allStacksRef } = vi.hoisted(() => {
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
    pruneContainers: vi.fn(),
    pruneImages: vi.fn(),
    pruneNetworks: vi.fn(),
    pruneVolumes: vi.fn(),
    modem: { dial: vi.fn() },
  };
  return { mockDocker, allStacksRef: { current: [] as string[] } };
});

vi.mock('../services/FileSystemService', () => ({
  FileSystemService: {
    getInstance: () => ({
      getStacks: async () => allStacksRef.current,
      getStacksStrict: async () => allStacksRef.current,
      getBaseDir: () => '/test/compose',
    }),
  },
}));

vi.mock('../services/NodeRegistry', () => ({
  NodeRegistry: {
    getInstance: () => ({
      getDocker: () => mockDocker,
      getDefaultNodeId: () => 1,
      getComposeDir: () => '/test/compose',
    }),
  },
}));

vi.mock('../services/SelfIdentityService', () => ({
  default: {
    getInstance: () => ({
      isOwnContainer: () => false,
      isOwnImage: () => false,
      isOwnVolume: () => false,
      isOwnNetwork: () => false,
    }),
  },
}));

vi.mock('child_process', () => ({
  exec: vi.fn(),
  execFile: vi.fn(),
}));
vi.mock('util', () => ({
  promisify: () => vi.fn(),
}));

import DockerController from '../services/DockerController';
import { CacheService } from '../services/CacheService';
import { SecretVolumeProtectedError } from '../helpers/secretVolume';

const PROJECT = { 'com.docker.compose.project': 'my-stack' };
// What `GET /volumes` reports for a plain local volume.
const LOCAL = { Driver: 'local', Options: null, CreatedAt: '2026-01-01T00:00:00Z' };
const SECRET_LABELLED = { Name: 'my-stack_tok', Labels: { ...PROJECT, 'io.sencho.secret': '' }, ...LOCAL };
const SECRET_RESERVED = { Name: 'sencho_edge_secret', Labels: { ...PROJECT }, ...LOCAL };
const ORDINARY = { Name: 'my-stack_data', Labels: { ...PROJECT }, ...LOCAL };
const REPOSITORY = { Name: 'sencho-recovery-repo', Labels: { 'dev.sencho.recovery.repository': '1' }, ...LOCAL };

function unused(...names: string[]) {
  return { Volumes: names.map((Name) => ({ Name, UsageData: { RefCount: 0, Size: 10 } })), Images: [], LayersSize: 0 };
}

beforeEach(() => {
  vi.clearAllMocks();
  allStacksRef.current = ['my-stack'];
  CacheService.getInstance().invalidateNamespace('project-name-map');
  mockDocker.listImages.mockResolvedValue([]);
  mockDocker.listVolumes.mockResolvedValue({ Volumes: [] });
  mockDocker.listNetworks.mockResolvedValue([]);
  mockDocker.listContainers.mockResolvedValue([]);
  mockDocker.df.mockResolvedValue({ Volumes: [], Images: [], LayersSize: 0 });
  mockDocker.modem.dial.mockImplementation(
    (_opts: unknown, cb: (err: Error | null, data?: unknown) => void) => {
      const configured = mockDocker.df.getMockImplementation();
      Promise.resolve(configured ? configured() : {}).then((snapshot: unknown) => cb(null, snapshot), (err: Error) => cb(err));
    },
  );
});

describe('pruneSystem volumes', () => {
  it('never uses the daemon prune, also when the node holds no secret volume yet', async () => {
    // The bulk call could only exclude the recovery repository, so a secret
    // volume a first delivery creates after any earlier listing would go with it.
    const all = [ORDINARY, REPOSITORY];
    mockDocker.listVolumes.mockResolvedValue({ Volumes: all });
    mockDocker.df.mockResolvedValue(unused(...all.map((v) => v.Name)));
    const removed: string[] = [];
    mockDocker.getVolume.mockImplementation((name: string) => ({
      remove: vi.fn().mockImplementation(async () => { removed.push(name); }),
    }));

    const result = await DockerController.getInstance(1).pruneSystem('volumes');

    expect(mockDocker.pruneVolumes).not.toHaveBeenCalled();
    expect(mockDocker.listVolumes).toHaveBeenCalledTimes(1);
    expect(mockDocker.listVolumes).toHaveBeenCalledWith({ filters: { dangling: ['true'] } });
    expect(removed).toEqual(['my-stack_data']);
    expect(result).toEqual({ success: true, reclaimedBytes: 10 });
  });

  it.each([
    ['labelled', SECRET_LABELLED],
    ['reserved name', SECRET_RESERVED],
  ])('removes unused volumes one by one and keeps a %s secret volume', async (_kind, secret) => {
    const all = [secret, ORDINARY, REPOSITORY];
    mockDocker.listVolumes.mockResolvedValue({ Volumes: all });
    mockDocker.df.mockResolvedValue(unused(...all.map((v) => v.Name)));
    const removed: string[] = [];
    mockDocker.getVolume.mockImplementation((name: string) => ({
      remove: vi.fn().mockImplementation(async () => { removed.push(name); }),
    }));

    const result = await DockerController.getInstance(1).pruneSystem('volumes');

    expect(mockDocker.pruneVolumes).not.toHaveBeenCalled();
    expect(mockDocker.listVolumes).toHaveBeenCalledWith({ filters: { dangling: ['true'] } });
    expect(removed).toEqual(['my-stack_data']);
    expect(result).toEqual({ success: true, reclaimedBytes: 10 });
  });

  it('honours a label filter on the per-volume path', async () => {
    const tagged = { Name: 'tagged', Labels: { 'com.example': 'yes' }, ...LOCAL };
    const all = [SECRET_LABELLED, ORDINARY, tagged];
    mockDocker.listVolumes.mockResolvedValue({ Volumes: all });
    const removed: string[] = [];
    mockDocker.getVolume.mockImplementation((name: string) => ({
      remove: vi.fn().mockImplementation(async () => { removed.push(name); }),
    }));

    await DockerController.getInstance(1).pruneSystem('volumes', 'com.example=yes');

    expect(removed).toEqual(['tagged']);
  });

  // The daemon prune only ever considered local volumes without driver
  // options; the per-volume prune must not reach further than it did.
  const PLUGIN = { Name: 'plugin_data', Driver: 'rexray/ebs', Options: null };
  const NFS = { Name: 'nfs_data', Driver: 'local', Options: { type: 'nfs', o: 'addr=10.0.0.5,rw', device: ':/export' } };
  const BIND = { Name: 'bind_data', Driver: 'local', Options: { type: 'none', o: 'bind', device: '/srv/data' } };
  const NO_DRIVER = { Name: 'unknown_driver' };
  const EMPTY_OPTIONS = { Name: 'empty_options', Driver: 'local', Options: {} };

  it.each([
    ['without a label filter', undefined, {}],
    ['with a matching label filter', 'com.example=yes', { 'com.example': 'yes' }],
  ])('keeps plugin and option-backed volumes %s as the daemon prune did, and a volume with no reported driver', async (_case, filter, labels) => {
    const all = [ORDINARY, PLUGIN, NFS, BIND, NO_DRIVER, EMPTY_OPTIONS]
      .map((volume) => ({ ...volume, Labels: { ...(volume as { Labels?: Record<string, string> }).Labels, ...labels } }));
    mockDocker.listVolumes.mockResolvedValue({ Volumes: all });
    mockDocker.df.mockResolvedValue(unused(...all.map((v) => v.Name)));
    const removed: string[] = [];
    mockDocker.getVolume.mockImplementation((name: string) => ({
      remove: vi.fn().mockImplementation(async () => { removed.push(name); }),
    }));

    const result = await DockerController.getInstance(1).pruneSystem('volumes', filter);

    expect(removed).toEqual(['my-stack_data', 'empty_options']);
    expect(result).toEqual({ success: true, reclaimedBytes: 20 });
  });
});

describe('pruneManagedOnly volumes', () => {
  it('re-reads the live volume before each removal and keeps a foreign replacement', async () => {
    const first = { Name: 'my-stack_first', Labels: { ...PROJECT }, ...LOCAL };
    const second = { Name: 'my-stack_second', Labels: { ...PROJECT }, ...LOCAL };
    let listed: Array<{ Name: string; CreatedAt?: string; Labels?: Record<string, string> }> = [first, second];
    allStacksRef.current = ['my-stack', 'other'];
    mockDocker.listVolumes.mockImplementation(async () => ({ Volumes: structuredClone(listed) }));
    mockDocker.df.mockResolvedValue(unused(first.Name, second.Name));
    const removed: string[] = [];
    mockDocker.getVolume.mockImplementation((name: string) => ({
      remove: vi.fn().mockImplementation(async () => {
        removed.push(name);
        // The daemon recreates the second name as a volume owned by another
        // stack while the first removal completes.
        if (name === first.Name) {
          listed = [{
            Name: second.Name,
            CreatedAt: new Date().toISOString(),
            Labels: { 'com.docker.compose.project': 'other' },
          }];
        } else {
          listed = listed.filter((volume) => volume.Name !== name);
        }
      }),
    }));

    await DockerController.getInstance(1).pruneManagedOnly('volumes', ['my-stack']);

    expect(removed).toEqual([first.Name]);
  });

  it('never removes a secret volume of a known stack', async () => {
    const all = [SECRET_LABELLED, SECRET_RESERVED, ORDINARY];
    mockDocker.listVolumes.mockResolvedValue({ Volumes: all });
    mockDocker.df.mockResolvedValue(unused(...all.map((v) => v.Name)));
    const removed: string[] = [];
    mockDocker.getVolume.mockImplementation((name: string) => ({
      remove: vi.fn().mockImplementation(async () => { removed.push(name); }),
    }));

    await DockerController.getInstance(1).pruneManagedOnly('volumes', ['my-stack']);

    expect(removed).toEqual(['my-stack_data']);
  });
});

describe('prune plan', () => {
  it.each(['managed', 'all'] as const)('leaves secret volumes out of a %s plan', async (scope) => {
    const all = [SECRET_LABELLED, SECRET_RESERVED, ORDINARY];
    mockDocker.listVolumes.mockResolvedValue({ Volumes: all });
    mockDocker.df.mockResolvedValue(unused(...all.map((v) => v.Name)));

    const plan = await DockerController.getInstance(1).buildPrunePlan(['volumes'], scope, ['my-stack'], 1);

    expect(plan.items.map((item) => item.id)).toEqual(['my-stack_data']);
  });

  it('skips a planned volume that became a secret volume before it was removed', async () => {
    const plain = { Name: 'my-stack_late', CreatedAt: '2026-01-01T00:00:00Z', Labels: { ...PROJECT } };
    const labelled = { ...plain, Labels: { ...PROJECT, 'io.sencho.secret': 'edge-tunnel-run-token' } };
    mockDocker.df.mockResolvedValue(unused('my-stack_late'));
    // Plan, then the freshness rebuild, see the plain volume; the executor's own
    // read sees the label.
    mockDocker.listVolumes
      .mockResolvedValueOnce({ Volumes: [plain] })
      .mockResolvedValueOnce({ Volumes: [plain] })
      .mockResolvedValue({ Volumes: [labelled] });
    const remove = vi.fn();
    mockDocker.getVolume.mockReturnValue({ remove });

    const dc = DockerController.getInstance(1);
    const plan = await dc.buildPrunePlan(['volumes'], 'managed', ['my-stack'], 1);
    const result = await dc.executePrunePlan(plan, ['my-stack']);

    expect(result.outcomes).toEqual([
      { id: 'my-stack_late', target: 'volumes', status: 'skipped', reason: 'Volume holds a delivered secret' },
    ]);
    expect(remove).not.toHaveBeenCalled();
  });
});

describe('removeVolume', () => {
  it('refuses the reserved secret volume name without asking Docker', async () => {
    await expect(DockerController.getInstance(1).removeVolume('sencho_edge_secret'))
      .rejects.toBeInstanceOf(SecretVolumeProtectedError);
    expect(mockDocker.getVolume).not.toHaveBeenCalled();
  });

  it('refuses a labelled secret volume and never removes it', async () => {
    const remove = vi.fn();
    mockDocker.getVolume.mockReturnValue({
      inspect: vi.fn().mockResolvedValue({ Labels: { 'io.sencho.secret': '' } }),
      remove,
    });
    await expect(DockerController.getInstance(1).removeVolume('my-stack_tok'))
      .rejects.toBeInstanceOf(SecretVolumeProtectedError);
    expect(remove).not.toHaveBeenCalled();
  });

  it('still removes an ordinary volume', async () => {
    const remove = vi.fn().mockResolvedValue(undefined);
    mockDocker.getVolume.mockReturnValue({ inspect: vi.fn().mockResolvedValue({ Labels: {} }), remove });
    await DockerController.getInstance(1).removeVolume('my-stack_data');
    expect(remove).toHaveBeenCalledWith({ force: true });
  });
});
