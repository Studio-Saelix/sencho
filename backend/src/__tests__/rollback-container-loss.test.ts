/**
 * A rollback that would remove a container which a restored service runs on, or
 * which holds data in a volume without a name, is refused before it changes
 * anything.
 *
 * Real: the recovery up of ComposeService up to the point where it would change
 * something. Given: what Compose renders with and without the layer of the
 * recovery point, and the containers on the node.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs';
import path from 'path';
import {
  CONTAINER_LOSS_UNREADABLE, sharedContainerRefusal, unnamedVolumeRefusal, type ListedContainer, type ReplicaProject,
} from '../helpers/rollbackContainerLoss';
import * as gitComposeOutput from '../helpers/gitComposeOutput';
import { cleanupTestDb, setupTestDb } from './helpers/setupTestDb';

const STACK = 'lossy';
const UNNAMED = 'a'.repeat(64);

let tmpDir: string;
let nodeId: number;
let override: string;
let compose: import('../services/ComposeService').ComposeService;
let docker: typeof import('../services/DockerController').default;
let restored: ReplicaProject | null;
let declared: ReplicaProject | null;
let containers: unknown;
let execute: ReturnType<typeof vi.fn>;
const beforeUp = vi.fn();

beforeAll(async () => {
  tmpDir = await setupTestDb();
  const { ComposeService } = await import('../services/ComposeService');
  const { NodeRegistry } = await import('../services/NodeRegistry');
  docker = (await import('../services/DockerController')).default;
  nodeId = NodeRegistry.getInstance().getDefaultNodeId();
  compose = ComposeService.getInstance(nodeId);
  const dir = path.join(NodeRegistry.getInstance().getComposeDir(nodeId), STACK);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'compose.yaml'), 'services: {}\n');
  override = path.join(dir, '.sencho-recovery-aaaaaaaaaaaa.yml');
  fs.writeFileSync(override, 'services: {}\n');
});
afterAll(() => cleanupTestDb(tmpDir));

beforeEach(() => {
  beforeUp.mockReset();
  containers = [];
  vi.spyOn(docker.getInstance(nodeId).getDocker(), 'listContainers').mockImplementation((async () => {
    if (containers instanceof Error) throw containers;
    return containers;
  }) as never);
  vi.spyOn(docker.prototype, 'removeOwnHooks').mockResolvedValue(undefined as never);
  for (const guard of ['evaluateDockerEndpoint', 'evaluateSecretVolumeUse', 'evaluateHookVolumeCleanup'] as const) {
    vi.spyOn(compose, guard).mockResolvedValue(null);
  }
  const inner = compose as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
  vi.spyOn(inner, 'assertSafePilotBindMapping').mockResolvedValue(undefined);
  vi.spyOn(inner, 'assertRenderedUpProjectClaimSafe').mockResolvedValue(STACK);
  execute = vi.spyOn(inner, 'execute').mockResolvedValue(undefined) as never;
  vi.spyOn(compose, 'renderConfig').mockImplementation(async (_stack, options) => {
    const model = options?.composePrefix?.includes(override) ? restored : declared;
    return { rendered: model && JSON.stringify({ name: STACK, ...model }), stderr: '', code: model ? 0 : 1, timedOut: false };
  });
});
afterEach(() => { vi.restoreAllMocks(); });

const container = (service: string, number = 1, over: Partial<ListedContainer> = {}, volumes: string[] = []): ListedContainer => ({
  Id: `${number}`.repeat(64), State: 'running', Names: [`/${STACK}-${service}-${number}`],
  Labels: { 'com.docker.compose.project': STACK, 'com.docker.compose.service': service, 'com.docker.compose.oneoff': 'False' },
  Mounts: volumes.map((Name) => ({ Type: 'volume', Name, Source: '', Destination: '/data', Mode: '', RW: true, Propagation: '' })),
  ...over,
});
const rollBack = (madeByRun?: ReadonlySet<string>) =>
  compose.composeUpWithRecoveryOverride(STACK, override, undefined, undefined, undefined, beforeUp, madeByRun);

async function expectRefusal(message: string, madeByRun?: ReadonlySet<string>) {
  await expect(rollBack(madeByRun)).rejects.toMatchObject({ code: 'ROLLBACK_PROHIBITED', message });
  expect(beforeUp).not.toHaveBeenCalled();
  expect(execute).not.toHaveBeenCalled();
}
async function expectRun(madeByRun?: ReadonlySet<string>) {
  await rollBack(madeByRun);
  expect(beforeUp).toHaveBeenCalledOnce();
  expect(execute).toHaveBeenCalledOnce();
}

describe('a restored service that runs on the container of another one', () => {
  const USES: Array<[string, Record<string, unknown>]> = [
    ['network_mode', { network_mode: 'service:db' }],
    ['ipc', { ipc: 'service:db' }],
    ['pid', { pid: 'service:db' }],
    ['volumes_from', { volumes_from: ['db'] }],
    ['volumes_from, read only', { volumes_from: ['db:ro'] }],
    ['network_mode, by container name', { network_mode: `container:${STACK}-db-1` }],
    ['volumes_from, by container name', { volumes_from: [`container:${STACK}-db-1:ro`] }],
    ['pid, by container id', { pid: `container:${'1'.repeat(12)}` }],
    ['ipc, by container name with a slash', { ipc: `container:/${STACK}-db-1` }],
  ];
  const project = (uses: Record<string, unknown>, db: object, web: object = {}): ReplicaProject => ({
    services: { web: { ...uses, ...web }, db },
  });

  // `declared` is the same: the number of replicas the files set does not matter here.
  it.each(USES)('refuses when the other one stays stopped: %s', async (_name, uses) => {
    restored = project(uses, { scale: 0, deploy: { replicas: 0 } });
    declared = restored;
    containers = [container('web', 2), container('db')];
    await expectRefusal(sharedContainerRefusal('web', 'db', false));
  });

  it.each(USES)('runs when the other one comes back, or the service itself stays stopped: %s', async (_name, uses) => {
    containers = [container('web', 2), container('db')];
    restored = declared = project(uses, { scale: 1 });
    await expectRun();
    vi.clearAllMocks();
    restored = declared = project(uses, { scale: 0 }, { scale: 0 });
    await expectRun();
  });

  it('knows a fixed container_name, also of a container that is not there', async () => {
    restored = declared = project({ network_mode: 'container:my-db' }, { scale: 0, container_name: 'my-db' });
    await expectRefusal(sharedContainerRefusal('web', 'db', false));
    restored = declared = project({ network_mode: 'container:elsewhere' }, { scale: 0, container_name: 'my-db' });
    await expectRun();
  });

  it('names no service of a stack from Git', async () => {
    vi.spyOn(gitComposeOutput, 'isGitProject').mockResolvedValue(true);
    restored = declared = project({ network_mode: 'service:db' }, { scale: 0 });
    await expectRefusal(sharedContainerRefusal('web', 'db', true));
    expect(sharedContainerRefusal('web', 'db', true)).not.toMatch(/web|db/);
  });
});

describe('a volume without a name', () => {
  const kept = (count: number): ReplicaProject => ({ services: { db: { scale: count, deploy: { replicas: count } } } });
  const files = (db: object): ReplicaProject => ({ services: { db } });
  const two = (volumes: string[]) => [container('db', 1, {}, volumes), container('db', 2, {}, volumes)];

  it.each([['stopped', 0], ['partly running', 1]])('refuses for a service that was %s', async (_name, count) => {
    restored = kept(count);
    declared = files({ deploy: { replicas: 2 } });
    containers = two([UNNAMED]);
    await expectRefusal(unnamedVolumeRefusal('db', false));
  });

  it('refuses when only the container that may stay has one', async () => {
    restored = kept(1);
    declared = files({ deploy: { replicas: 2 } });
    containers = [container('db', 1, {}, [UNNAMED]), container('db', 2, {}, ['named'])];
    await expectRefusal(unnamedVolumeRefusal('db', false));
  });

  it('does not count when the failed run made every container of the service', async () => {
    restored = kept(0);
    declared = files({ deploy: { replicas: 2 } });
    containers = two([UNNAMED]);
    await expectRun(new Set(['db']));
    vi.clearAllMocks();
    await expectRefusal(unnamedVolumeRefusal('db', false), new Set(['web']));
  });

  it('counts for every service once the files set another number for one of them', async () => {
    restored = { services: { ...kept(0).services, web: { scale: 1, deploy: { replicas: 1 } } } };
    declared = { services: { db: {}, web: { deploy: { replicas: 3 } } } };
    containers = [container('db', 1, {}, [UNNAMED])];
    await expectRefusal(unnamedVolumeRefusal('db', false));
  });

  it('names no service of a stack from Git', async () => {
    vi.spyOn(gitComposeOutput, 'isGitProject').mockResolvedValue(true);
    restored = kept(0);
    declared = files({ deploy: { replicas: 2 } });
    containers = two([UNNAMED]);
    await expectRefusal(unnamedVolumeRefusal('db', true));
    expect(unnamedVolumeRefusal('db', true)).not.toContain('db');
  });

  it.each<[string, number, object, () => unknown[]]>([
    ['every volume has a name', 0, { deploy: { replicas: 2 } }, () => two(['lossy_data'])],
    ['the stack was taken down', 0, { deploy: { replicas: 2 } }, () => []],
    ['as many containers stay as there are', 2, { deploy: { replicas: 3 } }, () => two([UNNAMED])],
    ['the files set the captured number', 1, { deploy: { replicas: 1 } }, () => two([UNNAMED])],
    ['the files do not set deploy.replicas', 0, {}, () => two([UNNAMED])],
    ['the files set only scale', 0, { scale: 2 }, () => two([UNNAMED])],
    ['only a one-off run has one', 0, { deploy: { replicas: 2 } }, () => [
      container('db', 1, { Labels: { 'com.docker.compose.service': 'db', 'com.docker.compose.oneoff': 'True' } }, [UNNAMED])]],
    ['only a container that an earlier rollback set aside has one', 0, { deploy: { replicas: 2 } }, () => [
      container('db', 1, { State: 'exited', Names: [`/${STACK}-db-1-replaced-${'1'.repeat(12)}`] }, [UNNAMED])]],
  ])('runs when %s', async (_name, count, db, now) => {
    restored = kept(count);
    declared = files(db);
    containers = now();
    await expectRun();
  });
});

describe('what cannot be read', () => {
  beforeEach(() => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    restored = { services: { db: { scale: 0, deploy: { replicas: 0 } } } };
    declared = { services: { db: { deploy: { replicas: 1 } } } };
    containers = [container('db')];
  });

  it.each<[string, () => void]>([
    ['the containers', () => { containers = new Error('no answer'); }],
    ['the mounts of a container', () => { containers = [container('db', 1, { Mounts: undefined })]; }],
    ['the project without the layer of the recovery point', () => { declared = null; }],
  ])('refuses without %s', async (_name, lose) => {
    lose();
    await expectRefusal(CONTAINER_LOSS_UNREADABLE);
  });
});
