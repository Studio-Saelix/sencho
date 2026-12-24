import { describe, expect, it, vi } from 'vitest';
import type { ProviderReplacePlan } from '../helpers/endpointProviderReplace';
import type { HandoffFileSystem } from '../helpers/handoffFile';

const { dockerOptions, containerStart } = vi.hoisted(() => ({ dockerOptions: vi.fn(), containerStart: vi.fn() }));

vi.mock('child_process', async (original) => ({
  ...(await original<typeof import('child_process')>()),
  execFile: (_file: string, _args: string[], _options: unknown, done: (error: Error, stdout: string, stderr: string) => void) => {
    done(new Error('exit 1'), '', 'zorp');
  },
}));
vi.mock('dockerode', () => ({
  default: class {
    constructor(options: unknown) {
      dockerOptions(options);
    }
    getContainer() {
      return { start: containerStart };
    }
  },
}));

import { buildDeps, HELPER_DOCKER_TIMEOUT_MS } from '../helpers/endpointProviderDeps';

const plan: ProviderReplacePlan = {
  schemaVersion: 1,
  operationId: '3f2b8c1e-5a4d-4e7f-9b2a-1c3d5e7f9a0b',
  mode: 'reapply',
  scope: 'provider',
  project: 'stack',
  workingDir: '/srv/stack',
  configFiles: ['/srv/stack/compose.yaml'],
  providerService: 'socket-proxy',
  senchoService: 'sencho',
  providerContainerId: 'proxy-id',
  composeCopy: null,
  pruneOnUpdate: false,
  providerReadySeconds: 60,
  ackSeconds: 180,
};

const handoffFs: HandoffFileSystem = {
  writeFile: vi.fn(),
  chmod: vi.fn(),
  chown: vi.fn(),
  rename: vi.fn(),
};

describe('helper Docker client', () => {
  it('bounds every helper Docker call so a hung socket cannot stall rollback', () => {
    buildDeps(plan, null, handoffFs, 1000);
    expect(HELPER_DOCKER_TIMEOUT_MS).toBeGreaterThan(0);
    expect(dockerOptions).toHaveBeenCalledWith({
      socketPath: '/var/run/docker.sock',
      timeout: HELPER_DOCKER_TIMEOUT_MS,
    });
  });

  it('says what the plan holds when Compose fails, else what Compose wrote', async () => {
    const run = (composeFailureText?: string) => buildDeps({ ...plan, composeFailureText }, null, handoffFs, 1000).compose(['config']);
    expect(await run()).toEqual({ ok: false, output: 'zorp' });
    expect(await run('left out')).toEqual({ ok: false, output: 'left out' });
  });

  it('says what the plan holds when Docker does not start the container, else what Docker said', async () => {
    const start = (composeFailureText?: string) => buildDeps({ ...plan, composeFailureText }, null, handoffFs, 1000).docker.start('id');
    containerStart.mockRejectedValue(new Error('zorp'));
    await expect(start()).rejects.toThrow('zorp');
    await expect(start('left out')).rejects.toThrow(/^left out$/);
  });

  it('exposes no image prune to the provider helper', () => {
    const deps = buildDeps(plan, null, handoffFs, 1000);
    // The helper cannot read Sencho's rollback holds, so it has no prune path
    // at all; a later verified prune in the Sencho process is the only one.
    expect((deps.docker as unknown as { pruneDanglingImages?: unknown }).pruneDanglingImages).toBeUndefined();
  });
});
