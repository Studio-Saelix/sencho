/**
 * An operator can make a remote node the default. This instance's recovery
 * engine, its retention schedule and the identity check that keeps Sencho's own
 * volumes out of a capture or a restore all act on this machine's Docker, so
 * they follow the local node and never the default one.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { setupTestDb, cleanupTestDb } from './helpers/setupTestDb';

const HOUR = 60 * 60 * 1000;
const GRACE = 5 * 60 * 1000;
const SLOT1 = Date.UTC(2026, 11, 6, 1, 0, 0);
const SLOT2 = SLOT1 + HOUR;
const OWN_CONTAINER = 'a'.repeat(64);
const HOST_KEY = 'docker-engine:remote-default';

let tmpDir: string;
let localId: number;
let remoteId: number;
let requestedDockerIds: number[];
let savedHostname: string | undefined;

let DatabaseService: typeof import('../services/DatabaseService').DatabaseService;
let NodeRegistry: typeof import('../services/NodeRegistry').NodeRegistry;
let SelfIdentityService: typeof import('../services/SelfIdentityService').default;
let RecoveryEngineService: typeof import('../services/recovery/operationRunner').RecoveryEngineService;
let RecoveryRetentionScheduler: typeof import('../services/recovery/retentionScheduler').RecoveryRetentionScheduler;
let capability: typeof import('../services/recovery/capability');
let startup: typeof import('../bootstrap/startup');
let repositories: typeof import('../services/recovery/repositories');
let identities: typeof import('../services/recovery/storageIdentity');
let points: typeof import('../services/recovery/recoveryPoints');
let settings: typeof import('../services/recovery/retentionSettings');
let schedulerState: typeof import('../services/recovery/schedulerState');

/** This machine's daemon: Sencho's own container, with its data in a named volume. */
function localDocker(): import('dockerode') {
  const notFound = () => Object.assign(new Error('not found'), { statusCode: 404 });
  return {
    info: async () => ({ ID: 'local-engine' }),
    listContainers: async () => [],
    listVolumes: async () => ({ Volumes: [] }),
    getImage: () => ({ inspect: async () => { throw notFound(); } }),
    getContainer: (id: string) => ({
      inspect: async () => {
        if (id !== OWN_CONTAINER) throw notFound();
        return {
          Id: OWN_CONTAINER,
          Name: '/sencho',
          Config: { Labels: {} },
          Mounts: [
            { Type: 'volume', Name: 'sencho_data', Source: '/x', Destination: '/app/data' },
            { Type: 'bind', Source: '/srv/compose', Destination: '/app/compose' },
          ],
        };
      },
    }),
  } as unknown as import('dockerode');
}

function setDefault(nodeId: number): void {
  const db = DatabaseService.getInstance().getDb();
  db.prepare('UPDATE nodes SET is_default = CASE WHEN id = ? THEN 1 ELSE 0 END').run(nodeId);
}

function seedRemovablePoint(): void {
  const repository = repositories.RecoveryRepositoryStore.getInstance().register({
    ownerNodeKey: HOST_KEY, kind: 'local_volume', locator: 'own_repo', failureDomain: 'same_failure_domain',
  });
  repositories.RecoveryRepositoryStore.getInstance().setActive(repository.id);
  const storage = identities.StorageIdentityStore.getInstance().observe({
    ownerNodeKey: HOST_KEY,
    kind: 'named_volume',
    locator: 'web_data',
    generationToken: 'token-1',
    dependents: [{ stackName: 'web', serviceName: 'db' }],
  }, SLOT1 - 60 * 24 * HOUR);
  const store = points.RecoveryPointStore.getInstance();
  const point = store.begin({
    storageId: storage.id,
    expectedGenerationToken: storage.generationToken,
    repositoryId: repository.id,
    kind: 'path',
    pathScope: 'uploads',
    trigger: 'pre_change',
    actor: 'admin',
    sourceOperationId: 'source-op',
    sourceNodeKey: HOST_KEY,
    engineId: 'test-engine',
  }, SLOT1 - 40 * 24 * HOUR);
  store.finalize(point.id, {
    status: 'succeeded',
    evidence: {
      snapshotId: 'snapshot-1',
      capture: { fileCount: 1, byteCount: 1, skippedCount: 0 },
      exclusions: [],
      consistency: 'crash_consistent_live',
    },
  }, SLOT1 - 40 * 24 * HOUR);
}

beforeAll(async () => {
  tmpDir = await setupTestDb();
  ({ DatabaseService } = await import('../services/DatabaseService'));
  ({ NodeRegistry } = await import('../services/NodeRegistry'));
  SelfIdentityService = (await import('../services/SelfIdentityService')).default;
  ({ RecoveryEngineService } = await import('../services/recovery/operationRunner'));
  ({ RecoveryRetentionScheduler } = await import('../services/recovery/retentionScheduler'));
  capability = await import('../services/recovery/capability');
  startup = await import('../bootstrap/startup');
  repositories = await import('../services/recovery/repositories');
  identities = await import('../services/recovery/storageIdentity');
  points = await import('../services/recovery/recoveryPoints');
  settings = await import('../services/recovery/retentionSettings');
  schedulerState = await import('../services/recovery/schedulerState');

  localId = DatabaseService.getInstance().getLocalNodeId()!;
  remoteId = DatabaseService.getInstance().addNode({
    name: 'remote-default',
    type: 'remote',
    compose_dir: '/srv/remote',
    is_default: false,
    api_url: 'https://remote.example.com:1852',
    api_token: 'tok',
  });
  seedRemovablePoint();
});

afterAll(() => cleanupTestDb(tmpDir));

beforeEach(() => {
  savedHostname = process.env.HOSTNAME;
  process.env.HOSTNAME = OWN_CONTAINER;
  RecoveryEngineService.resetForTests();
  RecoveryRetentionScheduler.getInstance().resetForTests();
  capability.resetBackupEnginesForTests();
  SelfIdentityService.getInstance().resetForTesting();
  schedulerState.SchedulerStateStore.getInstance().claimSlot(SLOT1, SLOT1);
  settings.RetentionSettingsStore.getInstance().update({ enabled: true, cron: '0 * * * *' }, 'admin');

  // Only the local connection is stubbed: the registry's own refusal still
  // answers for a remote id, and every id anything asks for is recorded.
  const registry = NodeRegistry.getInstance();
  (registry as unknown as { connections: Map<number, import('dockerode')> }).connections.set(localId, localDocker());
  requestedDockerIds = [];
  const real = registry.getDocker.bind(registry);
  vi.spyOn(registry, 'getDocker').mockImplementation((id) => {
    requestedDockerIds.push(id);
    return real(id);
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  setDefault(localId);
  if (savedHostname === undefined) delete process.env.HOSTNAME;
  else process.env.HOSTNAME = savedHostname;
});

async function bootEngine(): Promise<import('../services/recovery/operationRunner').RecoveryEngineService> {
  startup.startRecoveryEngine();
  const engine = RecoveryEngineService.getInstance(localId);
  await vi.waitFor(() => expect(engine.isReady()).toBe(true));
  return engine;
}

describe.each([
  ['a local default node', () => localId],
  ['a remote default node', () => remoteId],
])('recovery on this instance with %s', (_label, defaultId) => {
  beforeEach(() => setDefault(defaultId()));

  it('registers and boots the engine on this machine only', async () => {
    await bootEngine();

    expect(capability.getRegisteredEngines()).toHaveLength(1);
    expect(RecoveryEngineService.getInstance(remoteId).getBootState().startedAt).toBeNull();
    expect(requestedDockerIds).toContain(localId);
    expect(requestedDockerIds).not.toContain(remoteId);
  });

  it('knows its own container, so its own data volume is never a recovery target', async () => {
    await bootEngine();

    expect(SelfIdentityService.getInstance().getState()).toBe('resolved');
    expect(SelfIdentityService.getInstance().isOwnVolume('sencho_data')).toBe(true);
    await expect(SelfIdentityService.getInstance().getBindMounts())
      .resolves.toEqual([{ source: '/srv/compose', destination: '/app/compose' }]);
    expect(requestedDockerIds).not.toContain(remoteId);
  });

  it('runs scheduled retention on the local engine, never on the remote node', async () => {
    const local = await bootEngine();
    const remote = RecoveryEngineService.getInstance(remoteId);
    // A remote engine that looked ready must still never be asked.
    remote.markReadyForTests();
    const refused = new Error('stop before the run');
    const admitLocal = vi.spyOn(local, 'admitRetentionExecute').mockRejectedValue(refused);
    const admitRemote = vi.spyOn(remote, 'admitRetentionExecute').mockRejectedValue(refused);
    const alertNodes: number[] = [];
    RecoveryRetentionScheduler.getInstance().setAlertForTests(async (_level, _message, nodeId) => {
      alertNodes.push(nodeId);
    });

    await RecoveryRetentionScheduler.getInstance().tick(SLOT2 + 60_000);

    expect(admitLocal).toHaveBeenCalledTimes(1);
    expect(admitRemote).not.toHaveBeenCalled();
    expect(alertNodes).toEqual([localId]);
    expect(requestedDockerIds).not.toContain(remoteId);
  });

  it('alerts once, for this machine, when the engine is still not ready after the grace period', async () => {
    const scheduler = RecoveryRetentionScheduler.getInstance();
    const alerts: Array<{ level: string; nodeId: number }> = [];
    scheduler.setAlertForTests(async (level, _message, nodeId) => { alerts.push({ level, nodeId }); });
    const lastSlot = () => schedulerState.SchedulerStateStore.getInstance().read().lastSlot;
    expect(RecoveryEngineService.getInstance(localId).isReady()).toBe(false);

    await scheduler.tick(SLOT2 + GRACE);
    expect(alerts).toEqual([]);
    expect(lastSlot()).toBe(SLOT1);

    await scheduler.tick(SLOT2 + GRACE + 1);
    await scheduler.tick(SLOT2 + GRACE + 60_000);
    expect(alerts).toEqual([{ level: 'warning', nodeId: localId }]);
    expect(lastSlot()).toBe(SLOT2);
  });
});

describe('recovery on an instance whose only node is remote', () => {
  it('starts no engine and no retention run', async () => {
    const db = DatabaseService.getInstance().getDb();
    const row = db.prepare('SELECT * FROM nodes WHERE id = ?').get(localId) as Record<string, unknown>;
    db.pragma('foreign_keys = OFF');
    db.prepare('DELETE FROM nodes WHERE id = ?').run(localId);
    try {
      setDefault(remoteId);
      startup.startRecoveryEngine();
      await RecoveryRetentionScheduler.getInstance().tick(SLOT2 + 60_000);

      expect(capability.getRegisteredEngines()).toHaveLength(0);
      expect(requestedDockerIds).toEqual([]);
      expect(schedulerState.SchedulerStateStore.getInstance().read().lastSlot).toBe(SLOT1);
    } finally {
      const columns = Object.keys(row);
      db.prepare(`INSERT INTO nodes (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`)
        .run(...Object.values(row));
      db.pragma('foreign_keys = ON');
    }
  });
});
