/**
 * With Sencho in a container and Docker reached through a socket proxy, the
 * container whose pid or ipc namespace the proxy runs in must not be stopped:
 * the proxy goes down with it. Finding the proxy reads this machine's
 * containers, so a remote default node must not change the answer.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { setupTestDb, cleanupTestDb } from './helpers/setupTestDb';

const SELF_ID = 'a'.repeat(64);
const PROXY_ID = 'b'.repeat(64);
const OWNER_ID = 'c'.repeat(64);
const OTHER_ID = 'd'.repeat(64);

let tmpDir: string;
let localId: number;
let remoteId: number;
let savedEnv: { DOCKER_HOST?: string; HOSTNAME?: string };
let hostConfig: Record<string, string>;
let stopped: string[];

let DatabaseService: typeof import('../services/DatabaseService').DatabaseService;
let NodeRegistry: typeof import('../services/NodeRegistry').NodeRegistry;
let SelfIdentityService: typeof import('../services/SelfIdentityService').default;
let DockerController: typeof import('../services/DockerController').default;
let resetDockerEndpointProviderCache: typeof import('../services/DockerEndpointProvider').resetDockerEndpointProviderCache;

/** This machine's daemon. Only Sencho and the proxy share a network. */
function localDocker(): import('dockerode') {
  const shared = (IPAddress: string) => ({ Networks: { sencho_default: { IPAddress, NetworkID: 'n1' } } });
  const separate = { Networks: { other_default: { IPAddress: '172.30.0.2', NetworkID: 'n2' } } };
  const containers = [
    { Id: SELF_ID, Name: '/sencho', NetworkSettings: shared('172.20.0.2') },
    { Id: PROXY_ID, Name: '/socket-proxy', NetworkSettings: shared('172.20.0.3') },
    { Id: OWNER_ID, Name: '/owner', NetworkSettings: separate },
    { Id: OTHER_ID, Name: '/other', NetworkSettings: separate },
  ];
  return {
    listContainers: async (options?: { filters?: { label?: string[] } }) => (options?.filters?.label
      ? []
      : containers.map(({ Id, Name, NetworkSettings }) => ({ Id, Names: [Name], Labels: {}, State: 'running', NetworkSettings }))),
    getImage: () => ({ inspect: async () => { throw Object.assign(new Error('not found'), { statusCode: 404 }); } }),
    getContainer: (ref: string) => ({
      inspect: async () => {
        const found = containers.find((c) => c.Id === ref || c.Name === `/${ref}`);
        if (!found) throw Object.assign(new Error('not found'), { statusCode: 404 });
        return {
          ...found, Config: { Labels: {} }, State: { Status: 'running' }, Mounts: [],
          HostConfig: found.Id === PROXY_ID ? hostConfig : {},
        };
      },
      stop: async () => { stopped.push(ref); },
    }),
  } as unknown as import('dockerode');
}

function setDefault(nodeId: number): void {
  DatabaseService.getInstance().getDb()
    .prepare('UPDATE nodes SET is_default = CASE WHEN id = ? THEN 1 ELSE 0 END').run(nodeId);
}

beforeAll(async () => {
  tmpDir = await setupTestDb();
  ({ DatabaseService } = await import('../services/DatabaseService'));
  ({ NodeRegistry } = await import('../services/NodeRegistry'));
  SelfIdentityService = (await import('../services/SelfIdentityService')).default;
  DockerController = (await import('../services/DockerController')).default;
  ({ resetDockerEndpointProviderCache } = await import('../services/DockerEndpointProvider'));
  localId = DatabaseService.getInstance().getLocalNodeId()!;
  remoteId = DatabaseService.getInstance().addNode({
    name: 'remote-default', type: 'remote', compose_dir: '/srv/remote', is_default: false,
    api_url: 'https://remote.example.com:1852', api_token: 'tok',
  });
});

afterAll(() => cleanupTestDb(tmpDir));

beforeEach(() => {
  savedEnv = { DOCKER_HOST: process.env.DOCKER_HOST, HOSTNAME: process.env.HOSTNAME };
  process.env.DOCKER_HOST = 'tcp://172.20.0.3:2375';
  process.env.HOSTNAME = SELF_ID;
  stopped = [];
  SelfIdentityService.getInstance().resetForTesting();
  resetDockerEndpointProviderCache();
  // Only the local connection is stubbed: the registry still refuses a remote id.
  (NodeRegistry.getInstance() as unknown as { connections: Map<number, import('dockerode')> })
    .connections.set(localId, localDocker());
});

afterEach(() => {
  vi.restoreAllMocks();
  setDefault(localId);
  for (const key of ['DOCKER_HOST', 'HOSTNAME'] as const) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

describe.each([
  ['a local default node', () => localId],
  ['a remote default node', () => remoteId],
])('stopping a container with %s', (_label, defaultId) => {
  beforeEach(() => setDefault(defaultId()));

  it.each(['PidMode', 'IpcMode'])('is refused when the Docker proxy runs in its namespace (%s)', async (mode) => {
    hostConfig = { [mode]: `container:${OWNER_ID}` };

    await expect(DockerController.getInstance(localId).stopContainer(OWNER_ID)).rejects.toThrow(/namespace/);

    expect(stopped).toEqual([]);
  });

  it('still works for a container the proxy does not depend on', async () => {
    hostConfig = { PidMode: `container:${OWNER_ID}` };

    await DockerController.getInstance(localId).stopContainer(OTHER_ID);

    expect(stopped).toEqual([OTHER_ID]);
  });
});
