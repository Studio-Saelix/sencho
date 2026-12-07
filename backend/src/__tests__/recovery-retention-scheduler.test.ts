/**
 * The retention scheduler, deterministically: off by default, one run per slot,
 * single-flight, a no-op plan that creates no operation, a missed window
 * reported once (including a single slot observed after the late grace), a
 * restart that does not re-run the claimed slot, alerts on the outcomes that
 * need a person, and a slot-derived idempotency key.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { setupTestDb, cleanupTestDb } from './helpers/setupTestDb';
import type { RecoveryOperation, RecoveryPoint } from '../services/recovery/types';

const HOUR = 60 * 60 * 1000;
const SLOT1 = Date.UTC(2026, 11, 6, 1, 0, 0);
const SLOT2 = Date.UTC(2026, 11, 6, 2, 0, 0);
const SLOT3 = Date.UTC(2026, 11, 6, 3, 0, 0);
const NOW = Date.UTC(2026, 11, 6, 12, 0, 0);
const ENGINE = 'docker-engine:scheduler-test';

let tmpDir: string;
let repoModule: typeof import('../services/recovery/repositories');
let identityModule: typeof import('../services/recovery/storageIdentity');
let pointModule: typeof import('../services/recovery/recoveryPoints');
let operationsModule: typeof import('../services/recovery/operations');
let recoveryDbModule: typeof import('../services/recovery/recoveryDb');
let settingsModule: typeof import('../services/recovery/retentionSettings');
let stateModule: typeof import('../services/recovery/schedulerState');
let schedulerModule: typeof import('../services/recovery/retentionScheduler');
let scheduler: import('../services/recovery/retentionScheduler').RecoveryRetentionScheduler;

let fixture = 0;
let operationSeq = 0;
const operationsById = new Map<string, RecoveryOperation>();

function makeOperation(state: RecoveryOperation['state'], errorClass: RecoveryOperation['errorClass'] = null): RecoveryOperation {
  const id = `sched-op-${++operationSeq}`;
  const operation: RecoveryOperation = {
    id,
    idempotencyKey: `key-${id}`,
    kind: 'retention_prune',
    storageId: null,
    pointId: null,
    actor: 'system:retention-scheduler',
    transport: 'local',
    state,
    errorClass,
    errorDetail: null,
    processEpoch: 'test-epoch',
    createdAt: NOW,
    updatedAt: NOW,
    completedAt: state === 'queued' || state === 'running' ? null : NOW,
  };
  operationsById.set(id, operation);
  return operation;
}

interface FakeEngine {
  admitRetentionExecute: ReturnType<typeof vi.fn>;
}

function makeEngine(state: RecoveryOperation['state'] = 'succeeded', errorClass: RecoveryOperation['errorClass'] = null): FakeEngine {
  return {
    admitRetentionExecute: vi.fn(async () => ({ operation: makeOperation(state, errorClass), replayed: false })),
  };
}

async function createRepository(locator: string) {
  return repoModule.RecoveryRepositoryStore.getInstance().register({
    ownerNodeKey: ENGINE,
    kind: 'local_volume',
    locator,
    failureDomain: 'same_failure_domain',
  });
}

function seedRemovablePoint(): { point: RecoveryPoint; repositoryId: string } {
  const repo = repoModule.RecoveryRepositoryStore.getInstance().register({
    ownerNodeKey: ENGINE,
    kind: 'local_volume',
    locator: `scheduler_repo_${++fixture}`,
    failureDomain: 'same_failure_domain',
  });
  repoModule.RecoveryRepositoryStore.getInstance().setActive(repo.id);
  const storage = identityModule.StorageIdentityStore.getInstance().observe({
    ownerNodeKey: ENGINE,
    kind: 'named_volume',
    locator: `scheduler_data_${++fixture}`,
    generationToken: `token-${fixture}`,
    dependents: [{ stackName: 'web', serviceName: 'db' }],
  }, NOW - 60 * 24 * HOUR);
  const store = pointModule.RecoveryPointStore.getInstance();
  const point = store.begin({
    storageId: storage.id,
    expectedGenerationToken: storage.generationToken,
    repositoryId: repo.id,
    kind: 'path',
    pathScope: 'uploads/scheduler',
    trigger: 'pre_change',
    actor: 'admin',
    sourceOperationId: `scheduler-source-${++fixture}`,
    sourceNodeKey: ENGINE,
    engineId: 'scheduler-engine',
  }, NOW - 40 * 24 * HOUR);
  store.finalize(point.id, {
    status: 'succeeded',
    evidence: {
      snapshotId: `snapshot-${point.id}`,
      capture: { fileCount: 1, byteCount: 1, skippedCount: 0 },
      exclusions: [],
      consistency: 'crash_consistent_live',
    },
  }, NOW - 40 * 24 * HOUR);
  return { point, repositoryId: repo.id };
}

function enableSchedule(cron = '0 * * * *'): void {
  settingsModule.RetentionSettingsStore.getInstance().update({ enabled: true, cron }, 'admin');
}

function claim(slot: number): void {
  stateModule.SchedulerStateStore.getInstance().claimSlot(slot, slot);
}

beforeAll(async () => {
  tmpDir = await setupTestDb();
  repoModule = await import('../services/recovery/repositories');
  identityModule = await import('../services/recovery/storageIdentity');
  pointModule = await import('../services/recovery/recoveryPoints');
  operationsModule = await import('../services/recovery/operations');
  recoveryDbModule = await import('../services/recovery/recoveryDb');
  settingsModule = await import('../services/recovery/retentionSettings');
  stateModule = await import('../services/recovery/schedulerState');
  schedulerModule = await import('../services/recovery/retentionScheduler');
  scheduler = schedulerModule.RecoveryRetentionScheduler.getInstance();
});

afterAll(() => cleanupTestDb(tmpDir));

beforeEach(() => {
  vi.restoreAllMocks();
  scheduler.resetForTests();
  settingsModule.resetRetentionSettingsStoreForTests();
  stateModule.resetSchedulerStateStoreForTests();
  operationsById.clear();
  operationSeq = 0;
  const db = recoveryDbModule.recoveryDb();
  for (const table of [
    'recovery_forgotten_points', 'recovery_maintenance_runs', 'recovery_point_holds',
    'recovery_restore_fence_members', 'recovery_restore_intents', 'recovery_repository_checks',
    'recovery_locks', 'recovery_operations', 'recovery_point_verifications', 'recovery_points',
    'recovery_repositories', 'recovery_storage_dependents', 'recovery_storage_identities',
    'recovery_retention_settings', 'recovery_scheduler_state',
  ]) {
    db.prepare(`DELETE FROM ${table}`).run();
  }
  db.prepare("DELETE FROM system_state WHERE key = 'recovery_active_repository_id'").run();
});

function useEngine(engine: FakeEngine): void {
  scheduler.setEngineForTests(engine as never);
  scheduler.setTerminalWaiterForTests(async (operationId: string) => operationsById.get(operationId) ?? null);
}

function collectAlerts(): Array<{ level: string; message: string }> {
  const alerts: Array<{ level: string; message: string }> = [];
  scheduler.setAlertForTests(async (level, message) => {
    alerts.push({ level, message });
  });
  return alerts;
}

describe('RecoveryRetentionScheduler', () => {
  it('is off by default: no plan, no run, no alert, state kept current', async () => {
    seedRemovablePoint();
    const engine = makeEngine();
    useEngine(engine);
    const alerts = collectAlerts();

    await scheduler.tick(SLOT3 + 5 * 60 * 1000);

    expect(engine.admitRetentionExecute).not.toHaveBeenCalled();
    expect(alerts).toEqual([]);
    expect(stateModule.SchedulerStateStore.getInstance().read().lastSlot).toBe(SLOT3);
  });

  it('runs once for a scheduled slot with a slot-derived key', async () => {
    seedRemovablePoint();
    enableSchedule();
    claim(SLOT1);
    const engine = makeEngine();
    useEngine(engine);
    const alerts = collectAlerts();

    await scheduler.tick(SLOT2 + 5 * 60 * 1000);

    expect(engine.admitRetentionExecute).toHaveBeenCalledTimes(1);
    expect(engine.admitRetentionExecute).toHaveBeenCalledWith(expect.objectContaining({
      actor: 'system:retention-scheduler',
      transport: 'local',
      idempotencyKey: `retention-scheduler:${new Date(SLOT2).toISOString()}`,
    }));
    expect(stateModule.SchedulerStateStore.getInstance().read()).toMatchObject({
      lastSlot: SLOT2,
      lastOutcome: 'succeeded',
    });
    expect(alerts).toEqual([]);

    await scheduler.tick(SLOT2 + 10 * 60 * 1000);
    expect(engine.admitRetentionExecute).toHaveBeenCalledTimes(1);
  });

  it('keeps a single flight: a tick during a run records already_running and starts nothing', async () => {
    seedRemovablePoint();
    enableSchedule();
    claim(SLOT1);
    const engine = makeEngine();
    scheduler.setEngineForTests(engine as never);
    let release: (operation: RecoveryOperation) => void = () => {};
    const inFlight = new Promise<RecoveryOperation>((resolve) => { release = resolve; });
    scheduler.setTerminalWaiterForTests(() => inFlight);

    const first = scheduler.tick(SLOT2 + 5 * 60 * 1000);
    await vi.waitFor(() => expect(engine.admitRetentionExecute).toHaveBeenCalledTimes(1));
    expect(scheduler.isRunningForTests()).toBe(true);

    await scheduler.tick(SLOT3 + 5 * 60 * 1000);
    expect(engine.admitRetentionExecute).toHaveBeenCalledTimes(1);
    expect(stateModule.SchedulerStateStore.getInstance().read()).toMatchObject({
      lastSlot: SLOT3,
      lastOutcome: 'already_running',
    });

    release(makeOperation('succeeded'));
    await first;
    expect(scheduler.isRunningForTests()).toBe(false);
    expect(engine.admitRetentionExecute).toHaveBeenCalledTimes(1);
  });

  it('records nothing_to_do for a plan with no removals and creates no operation', async () => {
    await createRepository(`scheduler_empty_${++fixture}`);
    enableSchedule();
    claim(SLOT1);
    const engine = makeEngine();
    useEngine(engine);
    const alerts = collectAlerts();

    await scheduler.tick(SLOT2 + 5 * 60 * 1000);

    expect(engine.admitRetentionExecute).not.toHaveBeenCalled();
    expect(alerts).toEqual([]);
    expect(stateModule.SchedulerStateStore.getInstance().read()).toMatchObject({
      lastSlot: SLOT2,
      lastOutcome: 'nothing_to_do',
    });
    const operations = recoveryDbModule.recoveryDb()
      .prepare('SELECT COUNT(*) AS n FROM recovery_operations').get() as { n: number };
    expect(operations.n).toBe(0);
  });

  it('reports a missed window once, skips it and does not replay it', async () => {
    seedRemovablePoint();
    enableSchedule();
    claim(SLOT1);
    const engine = makeEngine();
    useEngine(engine);
    const alerts = collectAlerts();

    await scheduler.tick(SLOT3 + 5 * 60 * 1000);

    expect(engine.admitRetentionExecute).not.toHaveBeenCalled();
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({ level: 'warning' });
    expect(alerts[0].message).toMatch(/missed/i);
    expect(stateModule.SchedulerStateStore.getInstance().read()).toMatchObject({
      lastSlot: SLOT3,
      lastOutcome: 'missed_window',
    });

    await scheduler.tick(SLOT3 + 10 * 60 * 1000);
    expect(alerts).toHaveLength(1);
    expect(engine.admitRetentionExecute).not.toHaveBeenCalled();
  });

  it('skips one slot observed after the late grace and starts no operation', async () => {
    seedRemovablePoint();
    enableSchedule('0 3 * * *');
    claim(SLOT3 - 24 * HOUR);
    const engine = makeEngine();
    useEngine(engine);
    const alerts = collectAlerts();

    // The 03:00 slot is observed at noon, with no second window in between.
    await scheduler.tick(NOW);

    expect(engine.admitRetentionExecute).not.toHaveBeenCalled();
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({ level: 'warning' });
    expect(alerts[0].message).toMatch(/missed/i);
    expect(stateModule.SchedulerStateStore.getInstance().read()).toMatchObject({
      lastSlot: SLOT3,
      lastOutcome: 'missed_window',
    });
  });

  it('runs the same slot when observed within the late grace', async () => {
    seedRemovablePoint();
    enableSchedule('0 3 * * *');
    claim(SLOT3 - 24 * HOUR);
    const engine = makeEngine();
    useEngine(engine);
    const alerts = collectAlerts();

    await scheduler.tick(SLOT3 + 2 * 60 * 1000);

    expect(engine.admitRetentionExecute).toHaveBeenCalledTimes(1);
    expect(alerts).toEqual([]);
    expect(stateModule.SchedulerStateStore.getInstance().read()).toMatchObject({
      lastSlot: SLOT3,
      lastOutcome: 'succeeded',
    });
  });

  it('does not replay a slot skipped after the late grace when the process restarts', async () => {
    seedRemovablePoint();
    enableSchedule('0 3 * * *');
    claim(SLOT3 - 24 * HOUR);
    const engine = makeEngine();
    useEngine(engine);
    collectAlerts();

    await scheduler.tick(NOW);
    expect(engine.admitRetentionExecute).not.toHaveBeenCalled();

    // A restart loses in-memory state but keeps the durable slot.
    scheduler.resetForTests();
    useEngine(engine);
    const afterRestart = collectAlerts();
    await scheduler.tick(NOW + 5 * 60 * 1000);

    expect(engine.admitRetentionExecute).not.toHaveBeenCalled();
    expect(afterRestart).toEqual([]);
    expect(stateModule.SchedulerStateStore.getInstance().read()).toMatchObject({
      lastSlot: SLOT3,
      lastOutcome: 'missed_window',
    });
  });

  it('does not re-run a slot a previous process claimed', async () => {
    seedRemovablePoint();
    enableSchedule();
    claim(SLOT2);
    const engine = makeEngine();
    useEngine(engine);
    const alerts = collectAlerts();

    await scheduler.tick(SLOT2 + 5 * 60 * 1000);

    expect(engine.admitRetentionExecute).not.toHaveBeenCalled();
    expect(alerts).toEqual([]);
    expect(stateModule.SchedulerStateStore.getInstance().read().lastSlot).toBe(SLOT2);
  });

  it('alerts an error for a failed run', async () => {
    seedRemovablePoint();
    enableSchedule();
    claim(SLOT1);
    useEngine(makeEngine('failed', 'repository_unavailable'));
    const alerts = collectAlerts();

    await scheduler.tick(SLOT2 + 5 * 60 * 1000);

    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({ level: 'error' });
    expect(alerts[0].message).toMatch(/failed/i);
    expect(stateModule.SchedulerStateStore.getInstance().read().lastOutcome).toBe('failed');
  });

  it('alerts a warning for a partial run', async () => {
    seedRemovablePoint();
    enableSchedule();
    claim(SLOT1);
    useEngine(makeEngine('partial', 'interrupted'));
    const alerts = collectAlerts();

    await scheduler.tick(SLOT2 + 5 * 60 * 1000);

    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({ level: 'warning' });
    expect(alerts[0].message).toMatch(/partial/i);
    expect(stateModule.SchedulerStateStore.getInstance().read().lastOutcome).toBe('partial');
  });

  it('alerts a stale lock once per lock, not every tick', async () => {
    const { repositoryId } = seedRemovablePoint();
    enableSchedule();
    claim(SLOT3);
    useEngine(makeEngine());
    const alerts = collectAlerts();

    const store = operationsModule.RecoveryOperationStore.getInstance();
    const holder = store.start({
      idempotencyKey: `stale-holder-${++fixture}`,
      kind: 'create_point',
      actor: 'admin',
      transport: 'local',
      requestDigest: 'a'.repeat(64),
    }).operation;
    store.acquireLock('repository', repositoryId, holder.id);
    recoveryDbModule.recoveryDb().prepare(`
      UPDATE recovery_locks SET stale_since = ? WHERE scope = 'repository' AND resource_key = ?
    `).run(SLOT3, repositoryId);

    await scheduler.tick(SLOT3 + 5 * 60 * 1000);
    await scheduler.tick(SLOT3 + 10 * 60 * 1000);

    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({ level: 'warning' });
    expect(alerts[0].message).toMatch(/stale/i);
  });

  it('derives the same idempotency key for the same slot across a restart', async () => {
    seedRemovablePoint();
    enableSchedule();
    claim(SLOT1);
    const engine = makeEngine();
    useEngine(engine);

    await scheduler.tick(SLOT2 + 5 * 60 * 1000);
    // A restart loses in-memory state but keeps the durable slot, so simulate
    // the pre-run position and run the same occurrence again.
    claim(SLOT1);
    operationsById.clear();
    await scheduler.tick(SLOT2 + 5 * 60 * 1000);

    expect(engine.admitRetentionExecute).toHaveBeenCalledTimes(2);
    const keys = engine.admitRetentionExecute.mock.calls.map((call) => (call[0] as { idempotencyKey: string }).idempotencyKey);
    expect(keys[0]).toBe(keys[1]);
    expect(keys[0]).toBe(`retention-scheduler:${new Date(SLOT2).toISOString()}`);
  });
});
