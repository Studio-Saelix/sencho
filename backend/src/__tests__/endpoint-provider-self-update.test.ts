/**
 * SelfUpdateService side of the Docker endpoint replacement: when the option
 * is offered, what the staging and replacement helpers are given (the
 * provider's own host socket, never a guessed path), and that every refusal
 * lands before anything stops.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DockerEndpointProvider } from '../services/DockerEndpointProvider';

const { mockExecFile, mockExecFileAsync, mockFromGit, mockQuotable, mockHidesPulls, mockLocalNodeId, mockResolveProvider } = vi.hoisted(() => ({
  mockExecFile: vi.fn(),
  mockExecFileAsync: vi.fn(),
  mockFromGit: vi.fn(),
  mockQuotable: vi.fn(),
  mockHidesPulls: vi.fn(),
  mockLocalNodeId: vi.fn(),
  mockResolveProvider: vi.fn(),
}));


vi.mock('child_process', () => ({ exec: vi.fn(), execFile: mockExecFile }));
vi.mock('util', () => ({ promisify: () => mockExecFileAsync }));
vi.mock('../services/DatabaseService', () => ({
  DatabaseService: { getInstance: () => ({ getGlobalSettings: () => ({ prune_on_update: '1' }) }) },
}));
vi.mock('../services/NodeRegistry', () => ({ NodeRegistry: { getInstance: () => ({ getDefaultNodeId: () => 2, getLocalNodeId: mockLocalNodeId, getComposeDir: () => '/srv' }) } }));
vi.mock('../helpers/gitComposeOutput', async (original) => ({
  ...(await original<typeof import('../helpers/gitComposeOutput')>()),
  isGitProject: mockFromGit,
  namesQuotableFile: mockQuotable,
  hidesPulls: mockHidesPulls,
}));
vi.mock('../services/DockerEndpointProvider', () => ({ resolveDockerEndpointProvider: mockResolveProvider }));

import { OWN_PROJECT_FAILURE, OWN_PROJECT_UNREAD_REFUSAL, PROVIDER_REFUSAL } from '../helpers/gitComposeOutput';
import SelfUpdateService, { buildEndpointProviderHelperArgs, parseStageResult, type EndpointProviderRequest } from '../services/SelfUpdateService';

const OP = '3f2b8c1e-5a4d-4e7f-9b2a-1c3d5e7f9a0b';
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sencho-endpoint-provider-'));
const handoffDir = path.join(tmp, 'endpoint-provider', OP);
const planFile = path.join(handoffDir, 'plan.json');

afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

const context = {
  workingDir: '/srv/stack',
  configFiles: '/srv/stack/compose.yaml',
  serviceName: 'sencho',
  imageName: 'saelix/sencho:0.99.0',
  dataDirHost: '/srv/stack/data',
  hostBindMounts: [
    { source: '/srv/stack/data', destination: '/app/data' },
    { source: '/etc/sencho/env', destination: '/env' },
  ],
  project: 'stack',
  runningImageId: 'sha256:running',
};

function resolved(overrides: Partial<Extract<DockerEndpointProvider, { state: 'resolved' }>['provider']> = {}): DockerEndpointProvider {
  return {
    state: 'resolved',
    provider: {
      containerId: 'proxy-id',
      containerName: 'stack-socket-proxy-1',
      project: 'stack',
      service: 'socket-proxy',
      workingDir: '/srv/stack',
      socketBindSource: '/run/user/1000/docker.sock',
      ...overrides,
    },
  };
}

function service() {
  const instance = SelfUpdateService.getInstance();
  const internals = instance as unknown as { composeContext: typeof context | null; canSelfUpdate: boolean };
  internals.composeContext = { ...context };
  internals.canSelfUpdate = true;
  return instance;
}

beforeEach(() => {
  vi.clearAllMocks();
  fs.rmSync(handoffDir, { recursive: true, force: true });
  mockResolveProvider.mockResolvedValue(resolved());
  mockFromGit.mockResolvedValue(false);
  mockQuotable.mockResolvedValue(false);
  mockHidesPulls.mockResolvedValue(false);
  mockLocalNodeId.mockReturnValue(1);
});

describe('getEndpointProviderOption', () => {
  it('offers the provider of Sencho\'s own project when it mounts the host socket', async () => {
    await expect(service().getEndpointProviderOption()).resolves.toEqual({
      state: 'available', service: 'socket-proxy', containerName: 'stack-socket-proxy-1', providerOnly: true, project: 'stack',
    });
  });

  it('is none when Sencho does not reach Docker through a container', async () => {
    mockResolveProvider.mockResolvedValue({ state: 'none', reason: 'local socket' });
    await expect(service().getEndpointProviderOption()).resolves.toEqual({ state: 'none' });
  });

  it('is unavailable with the guard\'s reason when the provider cannot be identified', async () => {
    mockResolveProvider.mockResolvedValue({ state: 'unresolved', reason: 'host did not resolve' });
    await expect(service().getEndpointProviderOption()).resolves.toEqual({ state: 'unavailable', service: null, reason: 'host did not resolve' });
  });

  it.each([
    ['another Compose project', { project: 'proxy-stack' }, "not a service of Sencho's own Compose project"],
    ['a different working directory', { workingDir: '/srv/other' }, "not a service of Sencho's own Compose project"],
    ['no Compose service label', { service: null }, "not a service of Sencho's own Compose project"],
    ['no host socket bind', { socketBindSource: null }, 'does not bind-mount the host Docker socket'],
    ['a relative socket source', { socketBindSource: 'docker.sock' }, 'does not bind-mount the host Docker socket'],
  ])('refuses a provider with %s', async (_label, overrides, reason) => {
    mockResolveProvider.mockResolvedValue(resolved(overrides));
    const option = await service().getEndpointProviderOption();
    expect(option).toMatchObject({ state: 'unavailable', reason: expect.stringContaining(reason) });
  });

  it('refuses when the data directory is not mounted (no handoff for the outcome)', async () => {
    const instance = service();
    (instance as unknown as { composeContext: typeof context }).composeContext.dataDirHost = null as unknown as string;
    await expect(instance.getEndpointProviderOption()).resolves.toMatchObject({ state: 'unavailable', reason: expect.stringContaining('data directory') });
  });
});

describe('buildEndpointProviderHelperArgs', () => {
  const input = {
    operationId: OP,
    socketSource: '/run/user/1000/docker.sock',
    workingDir: '/srv/stack',
    dataDirHost: '/srv/stack/data',
    hostBindMounts: context.hostBindMounts,
    imageId: 'sha256:running',
    composeWritable: false,
    envKeys: [],
    handoffOwner: null,
  };

  it('mounts the provider\'s own host socket, not /var/run/docker.sock from the host', () => {
    const args = buildEndpointProviderHelperArgs({ ...input, mode: 'stage' });
    expect(args).toContain('/run/user/1000/docker.sock:/var/run/docker.sock');
    expect(args).not.toContain('/var/run/docker.sock:/var/run/docker.sock');
    expect(args).toContain('DOCKER_HOST=unix:///var/run/docker.sock');
  });

  it('disables the image healthcheck, which probes a server the helper never runs', () => {
    expect(buildEndpointProviderHelperArgs({ ...input, mode: 'replace' })).toContain('--no-healthcheck');
  });

  it('labels the helper with its operation so a lost start answer can be classified', () => {
    const args = buildEndpointProviderHelperArgs({ ...input, mode: 'replace' });
    expect(args).toContain('io.sencho.operation=' + OP);
    expect(args[args.indexOf('io.sencho.operation=' + OP) - 1]).toBe('--label');
  });

  it('runs the running image by ID with the helper entry point', () => {
    const args = buildEndpointProviderHelperArgs({ ...input, mode: 'stage' });
    expect(args.slice(-4)).toEqual(['sha256:running', '/app/dist/endpointProviderHelper.js', 'stage', OP]);
    expect(args).toContain('/srv/stack/data:/app/data:rw');
    expect(args).toContain('/etc/sencho/env:/etc/sencho/env:ro');
  });

  it('creates the replace helper without starting it, so a lost create answer is inert', () => {
    const args = buildEndpointProviderHelperArgs({ ...input, mode: 'replace' });
    expect(args.slice(0, 2)).toEqual(['create', '--rm']);
    expect(args).toContain('--name');
    expect(args).toContain(`sencho-endpoint-helper-${OP}`);
    expect(args).not.toContain('-d');
    expect(buildEndpointProviderHelperArgs({ ...input, mode: 'stage' }).slice(0, 2)).toEqual(['run', '--rm']);
  });

  it('mounts the working directory read-write only for a Sencho repin', () => {
    expect(buildEndpointProviderHelperArgs({ ...input, mode: 'replace' })).toContain('/srv/stack:/srv/stack:ro');
    expect(buildEndpointProviderHelperArgs({ ...input, mode: 'replace', composeWritable: true })).toContain('/srv/stack:/srv/stack:rw');
  });

  it('hands the application uid/gid to the root helper so it can publish readable files', () => {
    const args = buildEndpointProviderHelperArgs({
      ...input,
      mode: 'replace',
      handoffOwner: { uid: 1001, gid: 1002 },
    });
    expect(args).toContain('SENCHO_HANDOFF_UID=1001');
    expect(args).toContain('SENCHO_HANDOFF_GID=1002');
  });

  it('omits the owner when the runtime has no process ids', () => {
    const args = buildEndpointProviderHelperArgs({ ...input, mode: 'replace', handoffOwner: null });
    expect(args.some(arg => arg.startsWith('SENCHO_HANDOFF_'))).toBe(false);
  });

  it('passes Compose values by key, never on the command line', () => {
    const args = buildEndpointProviderHelperArgs({ ...input, mode: 'stage', envKeys: ['SENCHO_COMPOSE_TOKEN'] });
    const keyAt = args.indexOf('SENCHO_COMPOSE_TOKEN');
    expect(keyAt).toBeGreaterThan(0);
    expect(args[keyAt - 1]).toBe('-e');
    expect(args.join(' ')).not.toContain('super-secret-value');
  });
});

describe('triggerComposeReapply with the Docker endpoint', () => {
  const request: EndpointProviderRequest = { operationId: OP, service: 'socket-proxy', scope: 'stack', handoffDir, planFile };

  function dockerCalls(): string[][] {
    return mockExecFileAsync.mock.calls.map(call => call[1] as string[]);
  }

  it('validates, stages, writes the plan and spawns the detached helper', async () => {
    mockExecFileAsync.mockImplementation(async (_cmd: string, args: string[]) => {
      if (args.includes('stage')) return { stdout: JSON.stringify({ ok: true, providerImage: 'p:2', previousImageId: 'sha256:old', previousImageRef: 'p:1' }), stderr: '' };
      return { stdout: '', stderr: '' };
    });
    const instance = service();
    await instance.triggerComposeReapply({ endpointProvider: request });

    expect(instance.getLastError()).toBeNull();
    const calls = dockerCalls();
    expect(calls).toHaveLength(4);
    expect(calls[0][calls[0].length - 1]).toMatch(/ config$/);
    expect(calls[1].slice(-2)).toEqual(['stage', OP]);
    expect(calls[2].slice(0, 2)).toEqual(['create', '--rm']);
    expect(calls[2].slice(-2)).toEqual(['replace', OP]);
    expect(calls[3]).toEqual(['start', `sencho-endpoint-helper-${OP}`]);
    // Both helper runs must carry this process's uid/gid, or a non-root Sencho
    // cannot read the marker and outcome the root helper writes.
    if (typeof process.getuid === 'function' && typeof process.getgid === 'function') {
      expect(calls[1]).toContain(`SENCHO_HANDOFF_UID=${process.getuid()}`);
      expect(calls[1]).toContain(`SENCHO_HANDOFF_GID=${process.getgid()}`);
      expect(calls[2]).toContain(`SENCHO_HANDOFF_UID=${process.getuid()}`);
      expect(calls[2]).toContain(`SENCHO_HANDOFF_GID=${process.getgid()}`);
    }
    expect(mockExecFile).not.toHaveBeenCalled();
    const plan = JSON.parse(fs.readFileSync(planFile, 'utf8'));
    expect(plan).toMatchObject({
      operationId: OP, mode: 'reapply', project: 'stack', providerService: 'socket-proxy', senchoService: 'sencho',
      providerContainerId: 'proxy-id', composeCopy: null, pruneOnUpdate: false,
    });
  });

  it('validates with the same authoritative project name staging and replacement use', async () => {
    mockExecFileAsync.mockImplementation(async (_cmd: string, args: string[]) => {
      if (args.includes('stage')) return { stdout: JSON.stringify({ ok: true, providerImage: 'p:2', previousImageId: 'sha256:old', previousImageRef: 'p:1' }), stderr: '' };
      return { stdout: '', stderr: '' };
    });
    const instance = service();
    const internals = instance as unknown as { composeContext: { project: string } };
    internals.composeContext.project = 'operator-project';
    await instance.triggerComposeReapply({ endpointProvider: request });
    const validation = dockerCalls()[0];
    const validationCmd = validation[validation.length - 1];
    // The directory is /srv/stack; only the project flag makes a
    // ${COMPOSE_PROJECT_NAME}-dependent input render as it will at run time.
    expect(validationCmd).toContain("'-p' 'operator-project'");
    expect(validationCmd.indexOf("'-p' 'operator-project'")).toBeLessThan(validationCmd.indexOf('config'));
    expect(validationCmd).not.toContain('srv/stack.env');
  });

  it('hands the process environment to validation, staging and replacement by key, never by value', async () => {
    process.env.SENCHO_ENDPOINT_TEST_TOKEN = 'compose-value';
    const keysByCall: string[][] = [];
    const envs: NodeJS.ProcessEnv[] = [];
    mockExecFileAsync.mockImplementation(async (_cmd: string, args: string[], options?: { env?: NodeJS.ProcessEnv }) => {
      const callKeys: string[] = [];
      for (let index = 0; index < args.length; index += 1) {
        if (args[index] === '-e' && args[index + 1]) callKeys.push(args[index + 1]);
      }
      keysByCall.push(callKeys);
      envs.push(options?.env ?? {});
      if (args.includes('stage')) return { stdout: JSON.stringify({ ok: true, providerImage: 'p:2', previousImageId: 'sha256:old', previousImageRef: null }), stderr: '' };
      return { stdout: '', stderr: '' };
    });
    try {
      await service().triggerComposeReapply({ endpointProvider: request });
      const keys = keysByCall.flat();
      expect(keys).toContain('SENCHO_ENDPOINT_TEST_TOKEN');
      // The preliminary validation render needs the same values as the helpers,
      // or a required variable is refused before anything runs.
      expect(keysByCall[0]).toContain('SENCHO_ENDPOINT_TEST_TOKEN');
      expect(keysByCall[0].every(key => !key.includes('='))).toBe(true);
      expect(keys).not.toContain('DOCKER_HOST');
      expect(keys).not.toContain('PATH');
      expect(keys).not.toContain('SENCHO_HANDOFF_UID');
      expect(envs.some(env => env.SENCHO_ENDPOINT_TEST_TOKEN === 'compose-value')).toBe(true);
      expect(keys.join(' ')).not.toContain('compose-value');
    } finally {
      delete process.env.SENCHO_ENDPOINT_TEST_TOKEN;
    }
  });

  it('forwards the Compose environment to the Sencho-only Reapply validation and recreate helpers', async () => {
    process.env.SENCHO_REAPPLY_TEST_TOKEN = 'compose-value';
    const keysByCall: string[][] = [];
    mockExecFileAsync.mockImplementation(async (_cmd: string, args: string[]) => {
      const callKeys: string[] = [];
      for (let index = 0; index < args.length; index += 1) {
        if (args[index] === '-e' && args[index + 1]) callKeys.push(args[index + 1]);
      }
      keysByCall.push(callKeys);
      return { stdout: '', stderr: '' };
    });
    try {
      await service().triggerComposeReapply();
      expect(keysByCall[0]).toContain('SENCHO_REAPPLY_TEST_TOKEN');
      const recreateArgs = mockExecFile.mock.calls[0][1] as string[];
      expect(recreateArgs).toContain('SENCHO_REAPPLY_TEST_TOKEN');
      expect(recreateArgs.join(' ')).not.toContain('compose-value');
    } finally {
      delete process.env.SENCHO_REAPPLY_TEST_TOKEN;
    }
  });

  it('writes a provider-scoped plan when the operator chose endpoint-only', async () => {
    mockExecFileAsync.mockImplementation(async (_cmd: string, args: string[]) => {
      if (args.includes('stage')) return { stdout: JSON.stringify({ ok: true, providerImage: 'p:2', previousImageId: 'sha256:old', previousImageRef: 'p:1' }), stderr: '' };
      return { stdout: '', stderr: '' };
    });
    const instance = service();
    await instance.triggerComposeReapply({ endpointProvider: { ...request, scope: 'provider' } });
    expect(instance.getLastError()).toBeNull();
    expect(JSON.parse(fs.readFileSync(planFile, 'utf8'))).toMatchObject({ mode: 'reapply', scope: 'provider' });
    expect(dockerCalls()).toHaveLength(4);
  });

  it('refuses an endpoint-only replacement from an image update, which recreates Sencho', async () => {
    mockExecFileAsync.mockResolvedValue({ stdout: '', stderr: '' });
    const instance = service();
    await instance.triggerUpdate({ endpointProvider: { ...request, scope: 'provider' } });
    expect(instance.getLastError()).toContain('cannot replace only the Docker endpoint');
    expect(dockerCalls().some(args => args.includes('stage'))).toBe(false);
  });

  it('stops before anything is recreated when staging refuses', async () => {
    mockExecFileAsync.mockImplementation(async (_cmd: string, args: string[]) => {
      if (args.includes('stage')) {
        throw Object.assign(new Error('exit 1'), { stdout: JSON.stringify({ ok: false, message: 'The host socket the Docker endpoint mounts does not show its container.' }), stderr: '' });
      }
      return { stdout: '', stderr: '' };
    });
    const instance = service();
    await instance.triggerComposeReapply({ endpointProvider: request });
    expect(instance.getLastError()).toBe('Nothing was stopped. The host socket the Docker endpoint mounts does not show its container.');
    expect(instance.getLastErrorCode()).toBe('endpoint_provider_refused');
    expect(dockerCalls().some(args => args.includes('replace'))).toBe(false);
    expect(mockExecFile).not.toHaveBeenCalled();
  });

  it.each(['reapply', 'endpoint'])('leaves out what Compose says of a project from Git that names an env or label file: %s', async (kind) => {
    mockQuotable.mockImplementation(async (stackName: string) => stackName === 'stack');
    mockExecFileAsync.mockRejectedValue(Object.assign(new Error('exit 1'), { stderr: 'zorp <<line-of-the-file>>' }));
    const instance = service();
    await instance.triggerComposeReapply(kind === 'endpoint' ? { endpointProvider: request } : {});
    expect(instance.getLastError()).toContain(OWN_PROJECT_FAILURE);
    expect(instance.getLastError()).not.toContain('line-of-the-file');
  });

  it.each<[string, () => void]>([
    ['is on the local node while a remote node is the default', () => mockQuotable.mockImplementation(async (_stack: string, nodeId: number) => nodeId === 1)],
    ['has no local node to be looked up on', () => mockLocalNodeId.mockReturnValue(null)],
    ['cannot be looked up', () => mockQuotable.mockRejectedValue(new Error('no database'))],
  ])('leaves out what Compose says of the project of Sencho when it %s', async (_label, arrange) => {
    arrange();
    mockExecFileAsync.mockRejectedValue(Object.assign(new Error('exit 1'), { stderr: 'zorp <<line-of-the-file>>' }));
    const instance = service();
    await instance.triggerComposeReapply({});
    expect(instance.getLastError()).toBe(OWN_PROJECT_FAILURE);
  });

  it('hands both helpers the text to say in place of what Compose writes', async () => {
    mockQuotable.mockResolvedValue(true);
    mockExecFileAsync.mockImplementation(async (_cmd: string, args: string[]) => {
      if (args.includes('stage')) return { stdout: JSON.stringify({ ok: true, providerImage: 'p:2', previousImageId: 'sha256:old', previousImageRef: 'p:1' }), stderr: '' };
      return { stdout: '', stderr: '' };
    });
    await service().triggerComposeReapply({ endpointProvider: request });
    expect(JSON.parse(fs.readFileSync(planFile, 'utf8')).composeFailureText).toBe(OWN_PROJECT_FAILURE);
    await service().triggerComposeReapply();
    expect((mockExecFile.mock.calls[0][1] as string[]).join(' ')).toContain(OWN_PROJECT_FAILURE);
  });

  describe('of a project from Git', () => {
    const PROVIDER_MODEL = JSON.stringify({ services: { sencho: { image: 'sencho', provider: { type: 'sh' } } } });
    const PLAIN_MODEL = JSON.stringify({ services: { sencho: { image: 'sencho' } } });
    const command = (args: string[]) => args[args.length - 1];
    /** Answer a render of every profile, and one of the services that the helper recreates. */
    function answer(every: string | Error, own: string | Error = every): void {
      mockExecFileAsync.mockImplementation(async (_cmd: string, args: string[]) => {
        if (args.includes('stage')) return { stdout: JSON.stringify({ ok: true, providerImage: 'p:2', previousImageId: 'sha256:old', previousImageRef: 'p:1' }), stderr: '' };
        if (!command(args).includes("'json'")) return { stdout: '', stderr: '' };
        const model = command(args).includes('--profile') ? every : own;
        if (model instanceof Error) throw model;
        return { stdout: model, stderr: '' };
      });
    }
    const conflict = Object.assign(new Error('exit 1'), { stderr: 'zorp <<line-of-the-file>>' });
    const actions: Array<[string, (instance: ReturnType<typeof service>) => Promise<void>]> = [
      ['an update', (instance) => instance.triggerUpdate()],
      ['a reapply', (instance) => instance.triggerComposeReapply()],
      ['a reapply with the Docker endpoint', (instance) => instance.triggerComposeReapply({ endpointProvider: request })],
      ['an update with the Docker endpoint', (instance) => instance.triggerUpdate({ endpointProvider: request })],
    ];

    beforeEach(() => { mockFromGit.mockResolvedValue(true); });

    it.each(actions)('starts no helper for %s when a service names a program, or the model cannot be read', async (name, run) => {
      const cases: Array<[string | Error, string | Error, string]> = [
        [PROVIDER_MODEL, PLAIN_MODEL, PROVIDER_REFUSAL],
        [conflict, PROVIDER_MODEL, PROVIDER_REFUSAL],
        [conflict, conflict, OWN_PROJECT_UNREAD_REFUSAL],
        ['not a model', '[]', OWN_PROJECT_UNREAD_REFUSAL],
      ];
      for (const [every, own, refusal] of cases) {
        answer(every, own);
        const instance = service();
        await run(instance);
        expect(instance.getLastError()).toBe(name.includes('endpoint') ? `Nothing was stopped. ${refusal}` : refusal);
        if (name.includes('endpoint')) expect(instance.getLastErrorCode()).toBe('endpoint_provider_refused');
      }
      expect(mockExecFile).not.toHaveBeenCalled();
      expect(dockerCalls().some((args) => ['stage', 'replace', 'start'].some((word) => args.includes(word)))).toBe(false);
      expect(fs.existsSync(planFile)).toBe(false);
    });

    it.each(actions)('starts the helper for %s when no service names a program', async (name, run) => {
      for (const every of [PLAIN_MODEL, conflict]) {
        vi.clearAllMocks();
        answer(every, PLAIN_MODEL);
        const instance = service();
        await run(instance);
        expect(instance.getLastError()).toBeNull();
        if (name.includes('endpoint')) expect(dockerCalls().some((args) => args.includes('replace'))).toBe(true);
        else expect(mockExecFile).toHaveBeenCalledTimes(1);
      }
    });

    it('reads the model with the files, the project and the variables of the helper', async () => {
      process.env.SENCHO_ENDPOINT_TEST_TOKEN = 'compose-value';
      try {
        answer(conflict, PLAIN_MODEL);
        await service().triggerComposeReapply({ endpointProvider: request });
        await service().triggerComposeReapply();
        const renders = dockerCalls().filter((args) => command(args).includes("'json'"));
        const files = "'-f' '/srv/stack/compose.yaml'";
        expect(renders.map(command)).toEqual([
          `docker compose '-p' 'stack' ${files} '--profile' '*' config '--format' 'json' '--no-env-resolution'`,
          `docker compose '-p' 'stack' ${files} config '--format' 'json' '--no-env-resolution' 'socket-proxy' 'sencho'`,
          `docker compose ${files} '--profile' '*' config '--format' 'json' '--no-env-resolution'`,
          `docker compose ${files} config '--format' 'json' '--no-env-resolution' 'sencho'`,
        ]);
        for (const args of renders) expect(args).toContain('SENCHO_ENDPOINT_TEST_TOKEN');
      } finally {
        delete process.env.SENCHO_ENDPOINT_TEST_TOKEN;
      }
    });

    it.each<[string, () => void]>([
      ['has the name of a stack from Git', () => mockFromGit.mockImplementation(async (stack: string) => stack === 'stack')],
      ['runs in a folder below the one of a stack from Git', () => mockFromGit.mockImplementation(async (stack: string) => stack === 'outer')],
      ['is on the local node while a remote node is the default', () => mockFromGit.mockImplementation(async (_stack: string, nodeId: number) => nodeId === 1)],
      ['has no local node to be looked up on', () => mockLocalNodeId.mockReturnValue(null)],
      ['cannot be looked up', () => mockFromGit.mockRejectedValue(new Error('no database'))],
    ])('checks the project of Sencho when it %s', async (_label, arrange) => {
      arrange();
      answer(PROVIDER_MODEL);
      const instance = service();
      if (_label.includes('below')) (instance as unknown as { composeContext: typeof context }).composeContext.workingDir = '/srv/outer/deploy';
      await instance.triggerComposeReapply();
      expect(instance.getLastError()).toBe(PROVIDER_REFUSAL);
      expect(mockExecFile).not.toHaveBeenCalled();
    });

    it('leaves out what Compose says when the project runs in a folder below the one of the stack', async () => {
      mockQuotable.mockImplementation(async (stack: string) => stack === 'outer');
      mockExecFileAsync.mockRejectedValue(conflict);
      const instance = service();
      (instance as unknown as { composeContext: typeof context }).composeContext.workingDir = '/srv/outer/deploy';
      await instance.triggerComposeReapply();
      expect(instance.getLastError()).toBe(OWN_PROJECT_FAILURE);
    });

    it('asks for no model of a project that is not from Git', async () => {
      mockFromGit.mockResolvedValue(false);
      answer(PROVIDER_MODEL);
      const instance = service();
      await instance.triggerComposeReapply();
      expect(instance.getLastError()).toBeNull();
      expect(mockExecFile).toHaveBeenCalledTimes(1);
      expect(dockerCalls().some((args) => command(args).includes("'json'"))).toBe(false);
    });
  });

  it('marks a Compose validation refusal before an endpoint reapply as endpoint_provider_refused', async () => {
    mockExecFileAsync.mockImplementation(async (_cmd: string, args: string[]) => {
      if (args.some(arg => typeof arg === 'string' && arg.endsWith(' config'))) {
        throw Object.assign(new Error('exit 1'), { stderr: 'yaml: line 3: bad mapping' });
      }
      return { stdout: '', stderr: '' };
    });
    const instance = service();
    await instance.triggerComposeReapply({ endpointProvider: request });
    expect(instance.getLastError()).toBe('Nothing was stopped. yaml: line 3: bad mapping');
    expect(instance.getLastErrorCode()).toBe('endpoint_provider_refused');
    expect(dockerCalls().some(args => args.includes('stage'))).toBe(false);
  });

  it('refuses when the provider changed since the operator confirmed', async () => {
    mockExecFileAsync.mockResolvedValue({ stdout: '', stderr: '' });
    mockResolveProvider.mockResolvedValue(resolved({ service: 'docker-proxy' }));
    const instance = service();
    await instance.triggerComposeReapply({ endpointProvider: request });
    expect(instance.getLastError()).toContain('changed from "socket-proxy" to "docker-proxy"');
    expect(dockerCalls().some(args => args.includes('stage'))).toBe(false);
  });

  it('refuses when the provider is no longer replaceable at run time', async () => {
    mockExecFileAsync.mockResolvedValue({ stdout: '', stderr: '' });
    mockResolveProvider.mockResolvedValue(resolved({ socketBindSource: null }));
    const instance = service();
    await instance.triggerComposeReapply({ endpointProvider: request });
    expect(instance.getLastError()).toContain('does not bind-mount the host Docker socket');
  });

  it('reports a helper that cannot start as nothing stopped when no helper container exists', async () => {
    mockExecFileAsync.mockImplementation(async (_cmd: string, args: string[]) => {
      if (args.includes('stage')) return { stdout: JSON.stringify({ ok: true, providerImage: 'p', previousImageId: 'sha256:old', previousImageRef: null }), stderr: '' };
      if (args.includes('replace')) throw Object.assign(new Error('exit 125'), { stderr: 'No such image: sha256:running' });
      if (args[0] === 'inspect') throw Object.assign(new Error('inspect failed'), { stderr: 'Error: No such object: helper' });
      return { stdout: '', stderr: '' };
    });
    const instance = service();
    await instance.triggerComposeReapply({ endpointProvider: request });
    expect(instance.getLastError()).toContain('Nothing was stopped. The replacement helper could not start: No such image');
    expect(instance.getLastErrorCode()).toBe('endpoint_provider_refused');
  });

  it('proceeds to start when a lost create answer left a helper behind', async () => {
    mockExecFileAsync.mockImplementation(async (_cmd: string, args: string[]) => {
      if (args.includes('stage')) return { stdout: JSON.stringify({ ok: true, providerImage: 'p', previousImageId: 'sha256:old', previousImageRef: null }), stderr: '' };
      if (args[0] === 'create') throw Object.assign(new Error('timed out'), { killed: true, signal: 'SIGTERM', stderr: '' });
      // The operation's helper exists even though the create answer was lost.
      if (args[0] === 'inspect') return { stdout: 'created\n', stderr: '' };
      return { stdout: '', stderr: '' };
    });
    const instance = service();
    await instance.triggerComposeReapply({ endpointProvider: request });
    expect(instance.getLastError()).toBeNull();
    expect(instance.getLastErrorCode()).toBeNull();
    expect(dockerCalls().some(args => args[0] === 'start')).toBe(true);
  });

  it('does not claim nothing stopped when an actual start answer is lost and the helper runs', async () => {
    mockExecFileAsync.mockImplementation(async (_cmd: string, args: string[]) => {
      if (args.includes('stage')) return { stdout: JSON.stringify({ ok: true, providerImage: 'p', previousImageId: 'sha256:old', previousImageRef: null }), stderr: '' };
      if (args[0] === 'create') return { stdout: 'helper-id\n', stderr: '' };
      if (args[0] === 'start') throw Object.assign(new Error('timed out'), { killed: true, signal: 'SIGTERM', stderr: '' });
      if (args[0] === 'inspect') return { stdout: 'running\n', stderr: '' };
      return { stdout: '', stderr: '' };
    });
    const instance = service();
    await instance.triggerComposeReapply({ endpointProvider: request });
    expect(instance.getLastError()).toBeNull();
    expect(instance.getLastErrorCode()).toBeNull();
  });

  it('does not treat a losing start answer with stderr as a refusal when the helper exists', async () => {
    mockExecFileAsync.mockImplementation(async (_cmd: string, args: string[]) => {
      if (args.includes('stage')) return { stdout: JSON.stringify({ ok: true, providerImage: 'p', previousImageId: 'sha256:old', previousImageRef: null }), stderr: '' };
      if (args[0] === 'create') return { stdout: 'helper-id\n', stderr: '' };
      if (args[0] === 'start') {
        // What a dropped connection looks like: Docker started the helper, then
        // the CLI reported EOF on stderr. Nonempty stderr is not proof of failure.
        throw Object.assign(new Error('exit 125'), { stderr: 'Error response from daemon: EOF' });
      }
      if (args[0] === 'inspect') return { stdout: 'running\n', stderr: '' };
      return { stdout: '', stderr: '' };
    });
    const instance = service();
    await instance.triggerComposeReapply({ endpointProvider: request });
    expect(instance.getLastError()).toBeNull();
    expect(instance.getLastErrorCode()).toBeNull();
  });

  it('does not treat a losing start answer with a Buffer stderr as a refusal when the helper exists', async () => {
    mockExecFileAsync.mockImplementation(async (_cmd: string, args: string[]) => {
      if (args.includes('stage')) return { stdout: JSON.stringify({ ok: true, providerImage: 'p', previousImageId: 'sha256:old', previousImageRef: null }), stderr: '' };
      if (args[0] === 'create') return { stdout: 'helper-id\n', stderr: '' };
      if (args[0] === 'start') throw Object.assign(new Error('exit 125'), { stderr: Buffer.from('daemon said EOF') });
      if (args[0] === 'inspect') return { stdout: 'running\n', stderr: '' };
      return { stdout: '', stderr: '' };
    });
    const instance = service();
    await instance.triggerComposeReapply({ endpointProvider: request });
    expect(instance.getLastError()).toBeNull();
  });

  it.each([
    ['provider-only reapply', (instance: SelfUpdateService, request: EndpointProviderRequest) =>
      instance.triggerComposeReapply({ endpointProvider: { ...request, scope: 'provider' } })],
    ['shared update', (instance: SelfUpdateService, request: EndpointProviderRequest) =>
      instance.triggerUpdate({ endpointProvider: request })],
  ])('keeps ownership for an ambiguous %s start with stderr and a live helper', async (_label, run) => {
    mockExecFileAsync.mockImplementation(async (_cmd: string, args: string[]) => {
      if (args.includes('stage')) return { stdout: JSON.stringify({ ok: true, providerImage: 'p', previousImageId: 'sha256:old', previousImageRef: null }), stderr: '' };
      if (args[0] === 'pull') return { stdout: '', stderr: '' };
      if (args[0] === 'create') return { stdout: 'helper-id\n', stderr: '' };
      if (args[0] === 'start') throw Object.assign(new Error('exit 125'), { stderr: 'Error response from daemon: EOF' });
      if (args[0] === 'inspect') return { stdout: 'running\n', stderr: '' };
      return { stdout: '', stderr: '' };
    });
    const instance = service();
    await run(instance, request);
    expect(instance.getLastError()).toBeNull();
    expect(instance.getLastErrorCode()).toBeNull();
  });

  it('refuses with the launch diagnostic when the helper really was not created', async () => {
    mockExecFileAsync.mockImplementation(async (_cmd: string, args: string[]) => {
      if (args.includes('stage')) return { stdout: JSON.stringify({ ok: true, providerImage: 'p', previousImageId: 'sha256:old', previousImageRef: null }), stderr: '' };
      if (args.includes('replace')) throw Object.assign(new Error('exit 125'), { stderr: 'Error response from daemon: EOF' });
      // No container carries this operation's name, so this is a definitive
      // rejection even though stderr is nonempty.
      if (args[0] === 'inspect') throw Object.assign(new Error('inspect failed'), { stderr: 'Error: No such object: helper' });
      return { stdout: '', stderr: '' };
    });
    const instance = service();
    await instance.triggerComposeReapply({ endpointProvider: request });
    expect(instance.getLastError()).toContain('Nothing was stopped. The replacement helper could not start: Error response from daemon: EOF');
    expect(instance.getLastErrorCode()).toBe('endpoint_provider_refused');
  });

  it('keeps ownership when a failed start leaves a created helper that cannot be removed', async () => {
    mockExecFileAsync.mockImplementation(async (_cmd: string, args: string[]) => {
      if (args.includes('stage')) return { stdout: JSON.stringify({ ok: true, providerImage: 'p', previousImageId: 'sha256:old', previousImageRef: null }), stderr: '' };
      if (args.includes('replace')) return { stdout: 'created-id\n', stderr: '' };
      if (args[0] === 'start') throw Object.assign(new Error('start failed'), { stderr: 'start is stuck' });
      if (args[0] === 'inspect') return { stdout: 'created\n', stderr: '' };
      if (args[0] === 'rm') throw new Error('remove failed');
      return { stdout: '', stderr: '' };
    });
    const instance = service();
    await instance.triggerComposeReapply({ endpointProvider: request });
    expect(instance.getLastError()).toBeNull();
  });

  it('refuses when a failed start leaves a created helper and removal succeeds', async () => {
    mockExecFileAsync.mockImplementation(async (_cmd: string, args: string[]) => {
      if (args.includes('stage')) return { stdout: JSON.stringify({ ok: true, providerImage: 'p', previousImageId: 'sha256:old', previousImageRef: null }), stderr: '' };
      if (args.includes('replace')) return { stdout: 'created-id\n', stderr: '' };
      if (args[0] === 'start') throw Object.assign(new Error('start failed'), { stderr: 'invalid entrypoint' });
      if (args[0] === 'inspect') return { stdout: 'created\n', stderr: '' };
      if (args[0] === 'rm') return { stdout: '', stderr: '' };
      return { stdout: '', stderr: '' };
    });
    const instance = service();
    await instance.triggerComposeReapply({ endpointProvider: request });
    expect(instance.getLastError()).toContain('Nothing was stopped. The replacement helper could not start: invalid entrypoint');
    expect(instance.getLastErrorCode()).toBe('endpoint_provider_refused');
  });

  it('keeps ownership when the helper existence check itself cannot answer', async () => {
    mockExecFileAsync.mockImplementation(async (_cmd: string, args: string[]) => {
      if (args.includes('stage')) return { stdout: JSON.stringify({ ok: true, providerImage: 'p', previousImageId: 'sha256:old', previousImageRef: null }), stderr: '' };
      if (args.includes('replace')) throw Object.assign(new Error('exit 125'), { stderr: 'lost answer' });
      if (args[0] === 'inspect') throw new Error('docker inspect unavailable');
      return { stdout: '', stderr: '' };
    });
    const instance = service();
    await instance.triggerComposeReapply({ endpointProvider: request });
    expect(instance.getLastError()).toBeNull();
  });

  it('keeps the Sencho-only Reapply on the attached helper with --no-deps', async () => {
    mockExecFileAsync.mockResolvedValue({ stdout: '', stderr: '' });
    await service().triggerComposeReapply();
    const args = mockExecFile.mock.calls[0][1] as string[];
    expect(args).toContain('/var/run/docker.sock:/var/run/docker.sock');
    expect(args[args.length - 1]).toContain("up -d --no-deps --force-recreate 'sencho'");
    expect(mockResolveProvider).not.toHaveBeenCalled();
  });
});

describe('triggerUpdate with the Docker endpoint', () => {
  it('pulls Sencho first, then stages the provider in update mode with prune enabled', async () => {
    mockExecFileAsync.mockImplementation(async (_cmd: string, args: string[]) => {
      if (args.includes('stage')) return { stdout: JSON.stringify({ ok: true, providerImage: 'p:2', previousImageId: 'sha256:old', previousImageRef: 'p:1' }), stderr: '' };
      return { stdout: '', stderr: '' };
    });
    const instance = service();
    await instance.triggerUpdate({ endpointProvider: { operationId: OP, service: 'socket-proxy', scope: 'stack', handoffDir, planFile } });
    const calls = mockExecFileAsync.mock.calls.map(call => call[1] as string[]);
    expect(calls[0]).toEqual(['pull', 'saelix/sencho:0.99.0']);
    expect(calls[1].slice(-2)).toEqual(['stage', OP]);
    expect(JSON.parse(fs.readFileSync(planFile, 'utf8'))).toMatchObject({ mode: 'update', pruneOnUpdate: true });
  });

  it('does not stage when the Sencho pull fails', async () => {
    mockExecFileAsync.mockImplementation(async (_cmd: string, args: string[]) => {
      if (args[0] === 'pull') throw Object.assign(new Error('pull'), { stderr: 'manifest unknown' });
      return { stdout: '', stderr: '' };
    });
    const instance = service();
    await instance.triggerUpdate({ endpointProvider: { operationId: OP, service: 'socket-proxy', scope: 'stack', handoffDir, planFile } });
    expect(instance.getLastError()).toBe('manifest unknown');
    expect(mockExecFileAsync.mock.calls.some(call => (call[1] as string[]).includes('stage'))).toBe(false);
  });

  it('names the image of a failed pull only when the project of Sencho can be read', async () => {
    const said = 'failed to resolve reference "localhost:5055/sencho:tag_of_the_file": not found';
    mockQuotable.mockResolvedValue(true);
    mockExecFileAsync.mockRejectedValue(Object.assign(new Error(`Command failed: docker pull ${said}`), { stderr: said }));
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const instance = service();
    await instance.triggerUpdate();
    expect(instance.getLastError()).toBe(said);

    logged.mockClear();
    mockHidesPulls.mockImplementation(async (stackName: string, nodeId: number) => stackName === 'stack' && nodeId === 1);
    await instance.triggerUpdate();
    expect(instance.getLastError()).toBe(OWN_PROJECT_FAILURE);
    expect(JSON.stringify(logged.mock.calls)).not.toContain('tag_of_the_file');
    logged.mockRestore();
  });

  it('tells the staging helper what to say of a failed pull when the project of Sencho cannot be read', async () => {
    mockExecFileAsync.mockResolvedValue({ stdout: JSON.stringify({ ok: true, providerImage: 'p:2', previousImageId: 'sha256:old', previousImageRef: 'p:1' }), stderr: '' });
    const endpointProvider = { operationId: OP, service: 'socket-proxy', scope: 'stack' as const, handoffDir, planFile };
    await service().triggerComposeReapply({ endpointProvider });
    expect(JSON.parse(fs.readFileSync(planFile, 'utf8')).pullFailureText).toBeUndefined();
    mockHidesPulls.mockResolvedValue(true);
    await service().triggerComposeReapply({ endpointProvider });
    expect(JSON.parse(fs.readFileSync(planFile, 'utf8')).pullFailureText).toBe(OWN_PROJECT_FAILURE);
  });
});

describe('parseStageResult', () => {
  it('reads the helper JSON and treats anything else as unreadable', () => {
    expect(parseStageResult('{"ok":false,"message":"no socket"}')).toEqual({ ok: false, message: 'no socket' });
    expect(parseStageResult('garbage')).toEqual({ ok: false, message: 'The staging helper returned no readable result.' });
    expect(parseStageResult('{"ok":true}')).toMatchObject({ ok: false });
  });
});
