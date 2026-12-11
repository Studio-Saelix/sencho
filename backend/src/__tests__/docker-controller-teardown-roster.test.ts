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
    });
    expect(removedRef.current).toEqual([]);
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
});
