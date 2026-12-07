/**
 * A stack deletion racing a guarded retention run: the retention run owns the
 * repository and storage locks while the deletion clears only the deleted
 * stack's recorded dependents. The deletion never releases, steals or marks
 * stale a recovery lock, and a failed ready commit leaves the rows for a retry.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { randomUUID } from 'crypto';
import fs from 'fs';
import path from 'path';
import { setupTestDb, cleanupTestDb } from './helpers/setupTestDb';

const ENGINE = 'docker-engine:deletion-retention-race';

let tmpDir: string;
let DatabaseService: typeof import('../services/DatabaseService').DatabaseService;
let recoveryDbModule: typeof import('../services/recovery/recoveryDb');
let operations: typeof import('../services/recovery/operations');
let maintenanceRuns: typeof import('../services/recovery/maintenanceRuns');
let storageIdentity: typeof import('../services/recovery/storageIdentity');
let recoveryPoints: typeof import('../services/recovery/recoveryPoints');
let repositories: typeof import('../services/recovery/repositories');
let retentionPlan: typeof import('../services/recovery/retentionPlan');
let DeployedStackDeletionService: typeof import('../services/DeployedStackDeletionService').DeployedStackDeletionService;

const NODE = 1;

beforeAll(async () => {
  tmpDir = await setupTestDb();
  ({ DatabaseService } = await import('../services/DatabaseService'));
  recoveryDbModule = await import('../services/recovery/recoveryDb');
  operations = await import('../services/recovery/operations');
  maintenanceRuns = await import('../services/recovery/maintenanceRuns');
  storageIdentity = await import('../services/recovery/storageIdentity');
  recoveryPoints = await import('../services/recovery/recoveryPoints');
  repositories = await import('../services/recovery/repositories');
  retentionPlan = await import('../services/recovery/retentionPlan');
  ({ DeployedStackDeletionService } = await import('../services/DeployedStackDeletionService'));
});

afterAll(() => cleanupTestDb(tmpDir));

beforeEach(() => {
  vi.restoreAllMocks();
  const db = recoveryDbModule.recoveryDb();
  for (const table of [
    'recovery_forgotten_points', 'recovery_maintenance_runs', 'recovery_point_holds',
    'recovery_restore_fence_members', 'recovery_restore_intents', 'recovery_repository_checks',
    'recovery_locks', 'recovery_operations', 'recovery_point_verifications', 'recovery_points',
    'recovery_repositories', 'recovery_storage_dependents', 'recovery_storage_identities',
  ]) {
    db.prepare(`DELETE FROM ${table}`).run();
  }
  db.prepare("DELETE FROM system_state WHERE key = 'recovery_active_repository_id'").run();
  db.prepare('DELETE FROM stack_update_cleanup_pending').run();
});

afterEach(() => {
  vi.restoreAllMocks();
});

function seedRepository(): string {
  const repository = repositories.RecoveryRepositoryStore.getInstance().register({
    ownerNodeKey: ENGINE, kind: 'local_volume', locator: 'deletion-race-repo-g1', failureDomain: 'same_failure_domain',
  });
  repositories.RecoveryRepositoryStore.getInstance().setActive(repository.id);
  return repository.id;
}

function seedStorage(key: string, dependents: Array<{ stackName: string; serviceName: string | null }>) {
  return storageIdentity.StorageIdentityStore.getInstance().observe({
    ownerNodeKey: ENGINE,
    kind: 'named_volume',
    locator: key,
    generationToken: 't1',
    dependents,
  });
}

interface SeededPoints {
  held: string;
  lastGood: string;
  ordinary: string;
}

function seedPoints(storageId: string, repositoryId: string, startedAt: number): SeededPoints {
  const points = recoveryPoints.RecoveryPointStore.getInstance();
  const begin = (source: string, at: number) => points.begin({
    kind: 'root', storageId, expectedGenerationToken: 't1', repositoryId,
    trigger: 'manual', actor: 'admin', sourceOperationId: source, sourceNodeKey: ENGINE, engineId: 'restic',
  }, at);
  const evidence = {
    status: 'succeeded' as const,
    evidence: {
      snapshotId: 'a'.repeat(64),
      capture: { fileCount: 1, byteCount: 1, skippedCount: 0 },
      exclusions: [],
      consistency: 'unknown' as const,
    },
  };
  const ordinary = begin('ordinary-op', startedAt);
  const held = begin('held-op', startedAt + 1_000);
  const lastGood = begin('last-good-op', startedAt + 2_000);
  points.finalize(ordinary.id, evidence, startedAt + 3_000);
  points.finalize(held.id, evidence, startedAt + 4_000);
  points.finalize(lastGood.id, evidence, startedAt + 5_000);
  points.addHold({ pointId: held.id, holderKind: 'operator', holderRef: 'keep' });
  points.recordVerification(lastGood.id, 'engine_check_metadata', 'verified', null, startedAt + 6_000);
  return { held: held.id, lastGood: lastGood.id, ordinary: ordinary.id };
}

/** Admit a real retention operation and take the repository and storage locks it holds. */
function lockForRetention(repositoryId: string, storageKey: string): string {
  const started = operations.RecoveryOperationStore.getInstance().admit({
    idempotencyKey: randomUUID(),
    kind: 'retention_prune',
    actor: 'admin',
    transport: 'local',
    requestDigest: 'd'.repeat(64),
  }, [
    { scope: 'repository', resourceKey: repositoryId },
    { scope: 'storage', resourceKey: storageKey },
  ], (operation) => maintenanceRuns.MaintenanceRunStore.getInstance().create({
    operationId: operation.id,
    repositoryId,
    planDigest: 'e'.repeat(64),
    planGeneratedAt: Date.now(),
    policy: {},
    expectedSnapshots: [],
  }));
  return started.operation.id;
}

/** Leave a stale storage lock owned by another operation, which the deletion must not touch either. */
function leaveStaleLock(resourceKey: string): string {
  const started = operations.RecoveryOperationStore.getInstance().admit({
    idempotencyKey: randomUUID(),
    kind: 'restore',
    actor: 'admin',
    transport: 'local',
    requestDigest: 'f'.repeat(64),
  }, [{ scope: 'storage', resourceKey }]);
  operations.RecoveryOperationStore.getInstance().finish(started.operation.id, { state: 'completion_unknown' });
  return started.operation.id;
}

function lockRows(): unknown[] {
  return recoveryDbModule.recoveryDb()
    .prepare('SELECT scope, resource_key, owner_operation_id, stale_since FROM recovery_locks ORDER BY scope, resource_key')
    .all();
}

function seedStackDir(stackName: string): void {
  const dir = path.join(process.env.COMPOSE_DIR!, stackName);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'compose.yaml'), 'services:\n  web:\n    image: nginx\n');
}

async function stubDeletion(): Promise<void> {
  const { ComposeService } = await import('../services/ComposeService');
  const { FileSystemService } = await import('../services/FileSystemService');
  const { MeshService } = await import('../services/MeshService');
  vi.spyOn(ComposeService.prototype, 'downStack').mockResolvedValue(undefined);
  vi.spyOn(FileSystemService.prototype, 'deleteStack').mockResolvedValue(undefined);
  vi.spyOn(MeshService.getInstance(), 'optOutStack').mockResolvedValue(undefined);
}

describe('a stack deletion racing a guarded retention run', () => {
  it('clears only the deleted stack dependents and leaves the live and stale retention locks alone', async () => {
    const repositoryId = seedRepository();
    const shared = seedStorage('race_shared', [
      { stackName: 'race-deleted', serviceName: null },
      { stackName: 'race-survivor', serviceName: 'db' },
    ]);
    const startedAt = Date.now();
    const seeded = seedPoints(shared.id, repositoryId, startedAt);
    const retentionOperationId = lockForRetention(repositoryId, shared.storageKey);
    const staleStorage = seedStorage('race_stale_storage', []);
    const staleOperationId = leaveStaleLock(staleStorage.storageKey);
    const locksBefore = lockRows();
    expect(operations.RecoveryOperationStore.getInstance().getLock('repository', repositoryId)?.staleSince).toBeNull();
    expect(operations.RecoveryOperationStore.getInstance().getLock('storage', shared.storageKey)?.staleSince).toBeNull();
    expect(operations.RecoveryOperationStore.getInstance().getLock('storage', staleStorage.storageKey)?.staleSince).not.toBeNull();

    seedStackDir('race-deleted');
    await stubDeletion();
    const result = await DeployedStackDeletionService.getInstance().deleteDeployedStack({
      nodeId: NODE, stackName: 'race-deleted', pruneVolumes: false, actor: 'tester',
    });

    expect(result).toMatchObject({ ok: true, status: 'deleted' });
    const identities = storageIdentity.StorageIdentityStore.getInstance();
    expect(identities.listDependents(shared.storageKey)).toEqual([{ stackName: 'race-survivor', serviceName: 'db' }]);

    // Every point stays, including the held one and the last verified good root.
    const points = recoveryPoints.RecoveryPointStore.getInstance();
    expect(points.listForStorageKey(shared.storageKey).map((point) => point.id).sort())
      .toEqual([seeded.held, seeded.lastGood, seeded.ordinary].sort());
    expect(points.listHolds(seeded.held)).toHaveLength(1);
    const evidence = retentionPlan.buildRetentionPlan({ now: startedAt + 40 * 24 * 60 * 60 * 1000 });
    const planned = evidence.storages.find((entry) => entry.storageKey === shared.storageKey)!.points;
    expect(planned.find((point) => point.pointId === seeded.held)?.reasons).toContain('held');
    expect(planned.find((point) => point.pointId === seeded.lastGood)?.reasons).toContain('last_verified_good_root');

    // The deletion never released, stole or staled a recovery lock.
    expect(lockRows()).toEqual(locksBefore);
    const store = operations.RecoveryOperationStore.getInstance();
    expect(store.getLock('repository', repositoryId)).toMatchObject({ ownerOperationId: retentionOperationId, staleSince: null });
    expect(store.getLock('storage', shared.storageKey)).toMatchObject({ ownerOperationId: retentionOperationId, staleSince: null });
    expect(store.getLock('storage', staleStorage.storageKey)).toMatchObject({ ownerOperationId: staleOperationId });
    expect(store.getLock('storage', staleStorage.storageKey)?.staleSince).not.toBeNull();
  });

  it('keeps the rows when a ready commit crashes, and a retry clears them without touching the locks', async () => {    const repositoryId = seedRepository();
    const shared = seedStorage('race_retry', [
      { stackName: 'race-retry-a', serviceName: null },
      { stackName: 'race-retry-b', serviceName: null },
    ]);
    const seeded = seedPoints(shared.id, repositoryId, Date.now());
    const retentionOperationId = lockForRetention(repositoryId, shared.storageKey);
    const locksBefore = lockRows();

    seedStackDir('race-retry-a');
    await stubDeletion();
    const commit = vi.spyOn(DatabaseService.getInstance(), 'commitStackDeletionReadyTransaction')
      .mockReturnValueOnce(false);

    const failed = await DeployedStackDeletionService.getInstance().deleteDeployedStack({
      nodeId: NODE, stackName: 'race-retry-a', pruneVolumes: false, actor: 'tester',
    });
    expect(failed).toMatchObject({ ok: false, code: 'db_failed' });
    // The failed ready commit kept the dependency rows, so a retry still owns it.
    expect(storageIdentity.StorageIdentityStore.getInstance().listDependents(shared.storageKey)).toEqual([
      { stackName: 'race-retry-a', serviceName: null },
      { stackName: 'race-retry-b', serviceName: null },
    ]);
    expect(lockRows()).toEqual(locksBefore);

    commit.mockRestore();
    const retried = await DeployedStackDeletionService.getInstance().deleteDeployedStack({
      nodeId: NODE, stackName: 'race-retry-a', pruneVolumes: false, actor: 'tester',
    });
    expect(retried).toMatchObject({ ok: true, status: 'deleted' });
    expect(storageIdentity.StorageIdentityStore.getInstance().listDependents(shared.storageKey)).toEqual([
      { stackName: 'race-retry-b', serviceName: null },
    ]);
    expect(recoveryPoints.RecoveryPointStore.getInstance().listForStorageKey(shared.storageKey).map((point) => point.id).sort())
      .toEqual([seeded.held, seeded.lastGood, seeded.ordinary].sort());
    expect(lockRows()).toEqual(locksBefore);
    expect(operations.RecoveryOperationStore.getInstance().getLock('repository', repositoryId))
      .toMatchObject({ ownerOperationId: retentionOperationId, staleSince: null });
  });

  it('returns db_failed when the dependent-row delete throws, rolling the transaction back', async () => {
    const repositoryId = seedRepository();
    const shared = seedStorage('race_throwing', [
      { stackName: 'race-throwing-a', serviceName: null },
      { stackName: 'race-throwing-b', serviceName: null },
    ]);
    const seeded = seedPoints(shared.id, repositoryId, Date.now());
    const retentionOperationId = lockForRetention(repositoryId, shared.storageKey);
    const locksBefore = lockRows();
    const identities = storageIdentity.StorageIdentityStore.getInstance();
    const dependentsBefore = identities.listDependents(shared.storageKey);

    seedStackDir('race-throwing-a');
    await stubDeletion();
    const remove = vi.spyOn(identities, 'removeDependentsForStack').mockImplementation(() => {
      throw new Error('dependent store unavailable');
    });
    vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const result = await DeployedStackDeletionService.getInstance().deleteDeployedStack({
      nodeId: NODE, stackName: 'race-throwing-a', pruneVolumes: false, actor: 'tester',
    });

    expect(result).toMatchObject({ ok: false, code: 'db_failed' });
    expect(remove).toHaveBeenCalledWith('race-throwing-a');
    expect(identities.listDependents(shared.storageKey)).toEqual(dependentsBefore);
    expect(recoveryPoints.RecoveryPointStore.getInstance().listForStorageKey(shared.storageKey).map((point) => point.id).sort())
      .toEqual([seeded.held, seeded.lastGood, seeded.ordinary].sort());
    expect(lockRows()).toEqual(locksBefore);
    expect(operations.RecoveryOperationStore.getInstance().getLock('repository', repositoryId))
      .toMatchObject({ ownerOperationId: retentionOperationId, staleSince: null });
  });
});
