/**
 * A take down of a stack whose Compose project has a one-off container started
 * from another stack folder.
 *
 * Real: the stack files, the project identity read, and the teardown claim.
 * Stand-ins: Docker's container list and the node registry. A stopped one-off
 * is a leftover the take down asks about; a running one is a live command, so
 * the refusal names it.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';

const { mockDocker, mockSpawn, composeDirRef } = vi.hoisted(() => ({
  mockDocker: {
    listVolumes: vi.fn().mockResolvedValue({ Volumes: [] }),
    listContainers: vi.fn().mockResolvedValue([]),
    getVolume: vi.fn(),
    getContainer: vi.fn(),
    modem: { dial: vi.fn() },
  },
  mockSpawn: vi.fn(),
  composeDirRef: { current: '' },
}));

vi.mock('child_process', () => ({ spawn: mockSpawn, execFile: vi.fn() }));

vi.mock('../services/NodeRegistry', () => ({
  NodeRegistry: {
    getInstance: () => ({
      getDocker: () => mockDocker,
      getDefaultNodeId: () => 1,
      getNode: () => ({ id: 1, type: 'local' }),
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

import { ComposeService } from '../services/ComposeService';
import { CacheService } from '../services/CacheService';

let roots: string[] = [];

async function write(stack: string, body: string): Promise<void> {
  const target = path.join(composeDirRef.current, stack, 'compose.yaml');
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(target, body, 'utf8');
}

beforeEach(async () => {
  vi.clearAllMocks();
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'sencho-foreign-oneoff-'));
  roots.push(root);
  composeDirRef.current = root;
  CacheService.getInstance().flush();
  await write('shop', 'name: shop\nservices:\n  web:\n    image: alpine\n');
  await write('original', 'services:\n  web:\n    image: alpine\n');
});

afterEach(async () => {
  await Promise.all(roots.map((root) => fs.rm(root, { recursive: true, force: true })));
  roots = [];
  vi.restoreAllMocks();
});

function foreignOneOff(state: string) {
  return {
    Id: 'a'.repeat(64),
    State: state,
    Names: ['/shop_web_run_1a2b'],
    Labels: {
      'com.docker.compose.project': 'shop',
      'com.docker.compose.oneoff': 'True',
      'com.docker.compose.project.working_dir': path.join(composeDirRef.current, 'original'),
      'com.docker.compose.project.config_files': path.join(composeDirRef.current, 'original', 'compose.yaml'),
    },
  };
}

describe('ComposeService - take down with another folder\'s one-off', () => {
  it('takes the stack down once a stopped one-off is confirmed', async () => {
    mockDocker.listContainers.mockResolvedValue([foreignOneOff('exited')]);
    const id = 'a'.repeat(64);
    const claim = (confirmed?: Set<string>) => ComposeService.getInstance(1)
      .assertStackActionProjectClaimSafe('shop', 'take down', { confirmed });

    await expect(claim()).rejects.toMatchObject({
      code: 'project_claim_conflict',
      message: expect.stringContaining('a stopped one-off container (shop_web_run_1a2b) started from another stack folder (original)'),
      confirmContainers: [expect.objectContaining({ id, oneOff: true })],
    });
    await expect(claim(new Set([id]))).resolves.toEqual([id]);
  });

  it('names the running one-off whose project the take down would stop', async () => {
    mockDocker.listContainers.mockResolvedValue([foreignOneOff('running')]);

    const error = await ComposeService.getInstance(1)
      .assertStackActionProjectClaimSafe('shop', 'take down')
      .then(() => null, (raised: unknown) => raised);

    expect(error).toMatchObject({
      code: 'project_claim_conflict',
      message: expect.stringContaining('shop_web_run_1a2b'),
    });
    expect(error).toMatchObject({ message: expect.stringContaining('remove that one-off container') });
  });

  it.each([
    ['running', 'running', 'remove that one-off container'],
    ['paused', 'paused', 'remove that one-off container'],
    ['exited', 'stopped', 'check that nobody needs it any more'],
  ] as const)(
    'refuses downStack on a foreign one-off that is %s with the container name and remedy',
    async (state, shown, remedy) => {
      mockDocker.listContainers.mockResolvedValue([foreignOneOff(state)]);
      const svc = ComposeService.getInstance(1);
      vi.spyOn(svc, 'evaluateDockerEndpoint').mockResolvedValue(null);
      vi.spyOn(svc, 'renderConfig').mockResolvedValue({
        rendered: JSON.stringify({
          name: 'shop',
          services: { web: { image: 'alpine' } },
        }),
        stderr: '',
        code: 0,
        timedOut: false,
      });

      const error = await svc
        .downStack('shop')
        .then(() => null, (raised: unknown) => raised);

      expect(error).toMatchObject({
        code: 'project_claim_conflict',
        message: expect.stringContaining('shop_web_run_1a2b'),
      });
      expect(error).toMatchObject({
        message: expect.stringContaining(`${shown} one-off container`),
      });
      expect(error).toMatchObject({
        message: expect.stringContaining(remedy),
      });
      expect(mockSpawn).not.toHaveBeenCalled();
    },
  );
});
