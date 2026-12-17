/**
 * The fail-closed teardown roster on a real Compose root.
 *
 * Each case reproduces a data-loss shape: the stack being deleted is readable,
 * but another folder that claims the same Compose project is not in the catalog
 * the ordinary listing returns. Its unused volume must stay, and the delete must
 * name why. A run with every folder readable still removes the deleted stack's
 * own unused volume.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';

const { mockDocker, composeDirRef, removedRef } = vi.hoisted(() => ({
  mockDocker: {
    listVolumes: vi.fn(),
    listContainers: vi.fn().mockResolvedValue([]),
    getVolume: vi.fn(),
    getContainer: vi.fn(),
    modem: { dial: vi.fn() },
  },
  composeDirRef: { current: '' },
  removedRef: { current: [] as string[] },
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

vi.mock('../services/DatabaseService', () => ({
  DatabaseService: {
    getInstance: () => ({
      getGitSource: () => undefined,
      getStackProjectEnvFiles: () => [],
      getRecoverySchemaOutcome: () => ({ kind: 'current' }),
    }),
  },
}));

import DockerController from '../services/DockerController';
import { CacheService } from '../services/CacheService';

const COPY = 'name: shared\nservices:\n  web:\n    image: alpine\n';

let roots: string[] = [];

async function write(stack: string, file: string, body: string): Promise<void> {
  const target = path.join(composeDirRef.current, stack, file);
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(target, body, 'utf8');
}

function volumeUsage(): void {
  mockDocker.modem.dial.mockImplementation(
    (_opts: unknown, callback: (err: Error | null, data?: unknown) => void) => {
      callback(null, { Volumes: [{ Name: 'shared_data', UsageData: { RefCount: 0, Size: 10 } }] });
    },
  );
}

beforeEach(async () => {
  vi.clearAllMocks();
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'sencho-teardown-roster-'));
  roots.push(root);
  composeDirRef.current = root;
  removedRef.current = [];
  mockDocker.listVolumes.mockResolvedValue({ Volumes: [
    { Name: 'shared_data', Labels: { 'com.docker.compose.project': 'shared' } },
  ] });
  volumeUsage();
  mockDocker.getVolume.mockImplementation((name: string) => ({
    remove: vi.fn().mockImplementation(async () => { removedRef.current.push(name); }),
  }));
});

async function makeWritable(dir: string): Promise<void> {
  await fs.chmod(dir, 0o700).catch(() => undefined);
  const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (entry.isDirectory()) await makeWritable(path.join(dir, entry.name));
  }
}

afterEach(async () => {
  await Promise.all(roots.map(async (root) => {
    // A fixture left unreadable must be traversable again before removal.
    await makeWritable(root);
    await fs.rm(root, { recursive: true, force: true });
  }));
  roots = [];
  vi.restoreAllMocks();
});

describe('DockerController - fail-closed teardown roster', () => {
  it('keeps a volume when a folder outside the readable roster cannot be read', async () => {
    await write('copy', 'compose.yaml', COPY);
    await write('original', 'compose.yaml', COPY);
    await fs.chmod(path.join(composeDirRef.current, 'original'), 0o000);

    const result = await DockerController.getInstance(1).pruneVolumesForDeletedStack('copy');

    expect(result).toEqual({
      removed: 0,
      remaining: ['shared_data'],
      reason: 'unreadable-stack',
      unreadableStack: 'original',
    });
    expect(removedRef.current).toEqual([]);
  });

  it('refuses a volume teardown before stopping when another folder cannot be read', async () => {
    await write('copy', 'compose.yaml', COPY);
    await write('original', 'compose.yaml', COPY);
    await fs.chmod(path.join(composeDirRef.current, 'original'), 0o000);

    const result = await DockerController.getInstance(1).teardownProjectClaim(
      'copy',
      'shared',
      { requireVolumeAttribution: true },
    );

    expect(result).toEqual({
      safe: false,
      reason: 'an unreadable stack (original) may claim the Compose project',
    });
  });

  it('keeps the unreadable original leftover volume when its copy is deleted with volumes', async () => {
    await write('original', 'compose.yaml', COPY);
    await write('copy', 'compose.yaml', COPY);
    // The original was taken down before its folder became unreadable, so it
    // has no container; only the leftover named volume ties it to the project.
    await fs.chmod(path.join(composeDirRef.current, 'original'), 0o000);

    const preflight = await DockerController.getInstance(1).teardownProjectClaim(
      'copy',
      'shared',
      { requireVolumeAttribution: true },
    );
    expect(preflight).toEqual({
      safe: false,
      reason: 'an unreadable stack (original) may claim the Compose project',
    });

    const result = await DockerController.getInstance(1).pruneVolumesForDeletedStack('copy');

    expect(result).toEqual({
      removed: 0,
      remaining: ['shared_data'],
      reason: 'unreadable-stack',
      unreadableStack: 'original',
    });
    expect(removedRef.current).toEqual([]);
  });

  it('keeps a leftover volume created before a never-deployed copy whose original folder is gone', async () => {
    await write('copy', 'compose.yaml', COPY);
    // The original was taken down and its folder removed, so no container and
    // no readable identity ties it to the project. Its volume predates the copy
    // folder, which has never been deployed.
    mockDocker.listVolumes.mockResolvedValue({ Volumes: [
      {
        Name: 'shared_data',
        CreatedAt: '2020-01-01T00:00:00Z',
        Labels: { 'com.docker.compose.project': 'shared' },
      },
    ] });

    const preflight = await DockerController.getInstance(1).teardownProjectClaim(
      'copy',
      'shared',
      { requireVolumeAttribution: true },
    );
    expect(preflight).toEqual({
      safe: false,
      reason: 'a volume of the Compose project was created before this stack folder and may belong to another stack',
    });

    const result = await DockerController.getInstance(1).pruneVolumesForDeletedStack('copy');

    expect(result).toEqual({
      removed: 0,
      remaining: ['shared_data'],
      reason: 'volume-before-stack',
    });
    expect(removedRef.current).toEqual([]);
  });

  it('still removes a genuinely unused volume created after the stack folder', async () => {
    await write('copy', 'compose.yaml', COPY);
    mockDocker.listVolumes.mockResolvedValue({ Volumes: [
      {
        Name: 'shared_data',
        CreatedAt: new Date().toISOString(),
        Labels: { 'com.docker.compose.project': 'shared' },
      },
    ] });

    const result = await DockerController.getInstance(1).pruneVolumesForDeletedStack('copy');

    expect(result).toEqual({ removed: 1, remaining: [] });
    expect(removedRef.current).toEqual(['shared_data']);
  });

  it('still allows a plain teardown beside a folder it cannot read', async () => {
    await write('copy', 'compose.yaml', COPY);
    await write('original', 'compose.yaml', COPY);
    await fs.chmod(path.join(composeDirRef.current, 'original'), 0o000);

    const result = await DockerController.getInstance(1).teardownProjectClaim('copy', 'shared');

    expect(result).toEqual({ safe: true });
  });

  it('keeps a COMPOSE_FILE-only holder volume when a catalogued copy is deleted with volumes', async () => {
    await write('copy', 'compose.yaml', COPY);
    await write('holder', '.env', 'COMPOSE_FILE=prod.yml\n');
    await write('holder', 'prod.yml', 'name: shared\nservices: [\n');

    const result = await DockerController.getInstance(1).pruneVolumesForDeletedStack('copy');

    expect(result).toEqual({
      removed: 0,
      remaining: ['shared_data'],
      reason: 'unreadable-stack',
      unreadableStack: 'holder',
    });
    expect(removedRef.current).toEqual([]);
  });

  it('treats a readable COMPOSE_FILE-only holder as a claim on the project', async () => {
    await write('copy', 'compose.yaml', COPY);
    await write('holder', '.env', 'COMPOSE_FILE=prod.yml\n');
    await write('holder', 'prod.yml', COPY);

    const result = await DockerController.getInstance(1).teardownProjectClaim('copy', 'shared');

    expect(result).toEqual({
      safe: false,
      reason: 'the Compose project is claimed by more than one stack',
      remedy: expect.stringContaining('rename the Compose project "shared"'),
    });
  });

  it('still removes a genuinely unused volume when every folder is readable', async () => {
    await write('copy', 'compose.yaml', COPY);
    await write('other', 'compose.yaml', 'name: other\nservices:\n  web:\n    image: alpine\n');
    mockDocker.listVolumes.mockResolvedValue({ Volumes: [
      { Name: 'shared_data', Labels: { 'com.docker.compose.project': 'shared' } },
      { Name: 'other_data', Labels: { 'com.docker.compose.project': 'other' } },
    ] });

    const result = await DockerController.getInstance(1).pruneVolumesForDeletedStack('copy');

    expect(result).toEqual({ removed: 1, remaining: [] });
    expect(removedRef.current).toEqual(['shared_data']);
  });

  it('identifies stacks through a symlinked compose root in the sidebar statuses', async () => {
    const root = composeDirRef.current;
    const realRoot = path.join(root, 'real');
    const linkRoot = path.join(root, 'link');
    const put = async (stack: string, file: string, body: string) => {
      await fs.mkdir(path.join(realRoot, stack), { recursive: true });
      await fs.writeFile(path.join(realRoot, stack, file), body, 'utf8');
    };
    await put('empty-stack', 'compose.yaml', 'services:\n  web:\n    image: alpine\n');
    await put('empty-stack', '.env', 'COMPOSE_PROJECT_NAME=\n');
    await put('shop-a', 'compose.yaml', 'name: shop\nservices:\n  web:\n    image: alpine\n');
    await put('shop-b', 'compose.yaml', 'name: shop\nservices:\n  web:\n    image: alpine\n');
    await put('broken-stack', 'compose.yaml', 'services: [\n');
    await fs.symlink(realRoot, linkRoot);
    composeDirRef.current = linkRoot;
    CacheService.getInstance().flush();

    const running = (id: string, project: string, dir: string) => ({
      Id: id,
      Names: [`/${id}`],
      State: 'running',
      Status: 'Up',
      Created: 1000,
      Labels: {
        'com.docker.compose.project': project,
        'com.docker.compose.project.working_dir': dir,
        'com.docker.compose.project.config_files': `${dir}/compose.yaml`,
      },
    });
    mockDocker.getContainer.mockReturnValue({
      inspect: vi.fn().mockResolvedValue({ State: { StartedAt: '2026-06-09T12:00:00.000Z' } }),
    });
    mockDocker.listContainers.mockResolvedValue([
      running('empty-c1', 'empty-stack', path.join(realRoot, 'empty-stack')),
      running('shop-a-c1', 'shop', path.join(realRoot, 'shop-a')),
      running('broken-c1', 'broken-stack', path.join(realRoot, 'broken-stack')),
    ]);

    const result = await DockerController.getInstance(1).getBulkStackStatuses([
      'empty-stack', 'shop-a', 'shop-b', 'broken-stack',
    ]);

    // Compose records the resolved folder in its labels while the node stores a
    // symlinked compose_dir. The sidebar must still find each running stack.
    expect(result['empty-stack'].status).toBe('running');
    expect(result['shop-a'].status).toBe('running');
    expect(result['shop-b'].status).toBe('unknown');
    expect(result['broken-stack'].status).toBe('running');
  });
});
