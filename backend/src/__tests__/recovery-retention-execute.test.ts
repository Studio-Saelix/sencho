/**
 * Guarded retention execution: the plan digest, retired points, admission, the
 * under-lock re-evaluation, forget-then-prune, the restart rule and the route.
 *
 * The restic helper is faked: these tests prove the decisions and the ordering,
 * not restic itself. A run that must not touch the repository asserts that the
 * helper never saw a forget or prune.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import request from 'supertest';
import { randomUUID } from 'crypto';
import { setupTestDb, cleanupTestDb, TEST_JWT_SECRET, TEST_USERNAME } from './helpers/setupTestDb';
import {
  evaluateRetentionPlan,
  retentionPlanDigest,
  type RetentionEvaluationInput,
  type RetentionPointEvidence,
  type RetentionStorageEvidence,
} from '../services/recovery/retention';
import { pointRestoreEligibility } from '../services/recovery/pointEligibility';
import { pointReadEligibility } from '../services/recovery/pointContents';
import { evaluateRootCoverage } from '../services/recovery/coverage';
import { recordRepositoryCheck } from '../services/recovery/localRepository';
import type { IntegrityVerification, RecoveryPoint, RecoveryPointHold } from '../services/recovery/types';
import { signTestSession } from './helpers/sessionToken';

const DAY = 24 * 60 * 60 * 1000;
const ENGINE = 'docker-engine:retention-execute';
const ACTIVE_REPO = 'repo-active';
const OTHER_REPO = 'repo-other';
let nowSeq = 0;

let tmpDir: string;
let app: import('express').Express;
let recoveryDbModule: typeof import('../services/recovery/recoveryDb');
let repositories: typeof import('../services/recovery/repositories');
let identityStore: typeof import('../services/recovery/storageIdentity');
let pointsModule: typeof import('../services/recovery/recoveryPoints');
let operations: typeof import('../services/recovery/operations');
let runnerModule: typeof import('../services/recovery/operationRunner');
let maintenanceRuns: typeof import('../services/recovery/maintenanceRuns');
let retentionPlan: typeof import('../services/recovery/retentionPlan');
let pointContents: typeof import('../services/recovery/pointContents');
let authHeader: string;

beforeAll(async () => {
  tmpDir = await setupTestDb();
  ({ app } = await import('../index'));
  recoveryDbModule = await import('../services/recovery/recoveryDb');
  repositories = await import('../services/recovery/repositories');
  identityStore = await import('../services/recovery/storageIdentity');
  pointsModule = await import('../services/recovery/recoveryPoints');
  operations = await import('../services/recovery/operations');
  runnerModule = await import('../services/recovery/operationRunner');
  maintenanceRuns = await import('../services/recovery/maintenanceRuns');
  retentionPlan = await import('../services/recovery/retentionPlan');
  pointContents = await import('../services/recovery/pointContents');
  authHeader = `Bearer ${signTestSession({ username: TEST_USERNAME }, TEST_JWT_SECRET, { expiresIn: '5m' })}`;
});

afterAll(() => cleanupTestDb(tmpDir));

beforeEach(() => {
  runnerModule.RecoveryEngineService.resetForTests();
  pointContents.resetPointReadSlotsForTests();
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
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

// --- Pure plan and digest ---------------------------------------------------

function makePoint(overrides: Record<string, unknown> = {}): RecoveryPoint {
  const completedAt = overrides.completedAt === undefined ? Date.now() - DAY : overrides.completedAt as number | null;
  return {
    id: `p${++nowSeq}`,
    schemaVersion: 1,
    storageId: 'storage-g1',
    storageGeneration: 1,
    kind: 'root',
    pathScope: null,
    repositoryId: ACTIVE_REPO,
    snapshotId: `snap-${nowSeq}`,
    status: 'succeeded',
    consistency: 'crash_consistent_live',
    capture: { fileCount: 1, byteCount: 1, skippedCount: 0 },
    exclusions: [],
    trigger: 'manual',
    actor: 'admin',
    sourceOperationId: 'op',
    sourceNodeKey: ENGINE,
    engineId: 'restic',
    capabilityVersion: 1,
    startedAt: (completedAt ?? Date.now()) - 1000,
    completedAt,
    failureClass: null,
    ...overrides,
  } as RecoveryPoint;
}

function verified(point: RecoveryPoint, at = Date.now() - 1000): IntegrityVerification {
  return {
    id: `v-${point.id}`, pointId: point.id, method: 'engine_check_metadata', result: 'verified', verifiedAt: at, operationId: null,
  };
}

function evidence(
  point: RecoveryPoint,
  overrides: { holds?: RecoveryPointHold[]; verifications?: IntegrityVerification[]; references?: string[]; retired?: boolean } = {},
): RetentionPointEvidence {
  return {
    point,
    holds: overrides.holds ?? [],
    verifications: overrides.verifications ?? [],
    references: overrides.references ?? [],
    retired: overrides.retired ?? false,
  };
}

function storage(points: RetentionPointEvidence[], overrides: Partial<RetentionStorageEvidence> = {}): RetentionStorageEvidence {
  return {
    storageKey: 'storage-key',
    kind: 'named_volume',
    locator: 'data',
    currentStorageId: 'storage-g1',
    currentGeneration: 1,
    storageIds: ['storage-g1'],
    points,
    ...overrides,
  };
}

function plan(input: Partial<RetentionEvaluationInput> & { storages: RetentionStorageEvidence[] }) {
  return evaluateRetentionPlan({ now: Date.now(), activeRepositoryId: ACTIVE_REPO, ...input });
}

describe('retention plan digest', () => {
  it('is identical for identical evidence even when regenerated later', () => {
    const recent = makePoint({ completedAt: Date.now() - DAY });
    const inputs = { storages: [storage([evidence(recent, { verifications: [verified(recent)] })])] };
    const first = plan(inputs);
    const later = evaluateRetentionPlan({ now: Date.now() + 60_000, activeRepositoryId: ACTIVE_REPO, ...inputs });
    expect(later.generatedAt).not.toBe(first.generatedAt);
    expect(later.digest).toBe(first.digest);
    expect(retentionPlanDigest(first)).toBe(first.digest);
  });

  it('changes when a decision changes, a point is added, the repository changes or the generation changes', () => {
    const kept = makePoint({ completedAt: Date.now() - DAY });
    // A second, newer root so the first is not also the last verified good root
    // when it grows old.
    const companion = makePoint({ completedAt: Date.now() - 2 * 3600_000 });
    const base = plan({
      storages: [storage([
        evidence(kept, { verifications: [verified(kept)] }),
        evidence(companion, { verifications: [verified(companion)] }),
      ])],
    });

    // The same point becomes over the age limit; the companion is now the last good root.
    const old = makePoint({ id: kept.id, snapshotId: kept.snapshotId, completedAt: Date.now() - 40 * DAY });
    const removed = plan({
      storages: [storage([
        evidence(old, { verifications: [verified(old)] }),
        evidence(companion, { verifications: [verified(companion)] }),
      ])],
    });
    expect(removed.digest).not.toBe(base.digest);
    expect(removed.storages[0].points.find((point) => point.pointId === old.id)?.decision).toBe('remove');

    // A new point, even one that is kept.
    const added = makePoint({ completedAt: Date.now() - 3 * DAY });
    const more = plan({
      storages: [storage([
        evidence(kept, { verifications: [verified(kept)] }),
        evidence(companion, { verifications: [verified(companion)] }),
        evidence(added, { verifications: [verified(added)] }),
      ])],
    });
    expect(more.digest).not.toBe(base.digest);

    // A different active repository.
    expect(plan({
      storages: [storage([
        evidence(kept, { verifications: [verified(kept)] }),
        evidence(companion, { verifications: [verified(companion)] }),
      ])],
      activeRepositoryId: OTHER_REPO,
    }).digest).not.toBe(base.digest);

    // A recreated storage generation.
    const nextGeneration = plan({
      storages: [storage([
        evidence(kept, { verifications: [verified(kept)] }),
        evidence(companion, { verifications: [verified(companion)] }),
      ], { currentGeneration: 2, storageIds: ['storage-g1', 'storage-g2'] })],
    });
    expect(nextGeneration.digest).not.toBe(base.digest);
  });
});

describe('retired points', () => {
  it('keeps a forgotten point with already_forgotten and never makes it a removal candidate', () => {
    const old = makePoint({ completedAt: Date.now() - 40 * DAY });
    const evaluated = plan({ storages: [storage([evidence(old, { verifications: [verified(old)], retired: true })])] });
    const point = evaluated.storages[0].points[0];
    expect(point.decision).toBe('keep');
    expect(point.reasons).toContain('already_forgotten');
    expect(point.reasons).not.toContain('over_age_limit');
    expect(point.rank).toBeNull();
    expect(evaluated.summary.remove).toBe(0);
  });

  it('does not cover a volume and cannot be restored or read', () => {
    const old = makePoint({ completedAt: Date.now() - 40 * DAY });
    const retiredIds = new Set([old.id]);
    const kept = [old].filter((point) => !retiredIds.has(point.id));
    expect(evaluateRootCoverage({
      storage: { id: 'storage-g1', storageKey: 'storage-key', generation: 1, state: 'current' } as never,
      access: 'supported',
      points: kept,
      verifications: new Map([[old.id, [verified(old)]]]),
    }, Date.now(), DAY).reason).toBe('no_point');

    expect(pointRestoreEligibility({
      point: old,
      storage: { id: old.storageId },
      repository: { id: ACTIVE_REPO, active: true },
      retired: true,
    })).toEqual({ usable: false, reason: 'forgotten' });
    expect(pointReadEligibility(old, { kind: 'named_volume' }, { id: ACTIVE_REPO, active: true }, true))
      .toEqual({ readable: false, reason: 'point_not_readable' });
  });
});

// --- Stored evidence and a fake helper ---------------------------------------

interface FakeRunner {
  calls: string[];
  present: Set<string>;
  forgetExit: number;
  pruneExit: number;
  listingFails: boolean;
  /** Return an aborted forget, optionally after removing one snapshot first. */
  forgetAborted: boolean;
  /** Return a killed forget/prune, which can leave restic's own lock behind. */
  forgetKilled: boolean;
  pruneKilled: boolean;
  /** Called as each helper starts, so a test can inspect state at that moment. */
  onRun: ((profile: string) => void) | null;
  /** Return an aborted prune. */
  pruneAborted: boolean;
  /** Exit code of the unlock helper (restic unlock). */
  unlockExit: number;
  /** A snapshot the fake forget removes even when the command then fails, for a partial case. */
  removeOnFailure: string | null;
  forgetGate: Promise<void> | null;
  run: (spec: {
    profile: string;
    cmd: readonly string[];
    signal?: AbortSignal;
    onStdoutLine?: (line: string) => void;
    onStdoutChunk?: (chunk: Buffer, control: { pause: () => void; resume: () => void }) => void;
  }) => Promise<{ exitCode: number | null; stderrTail: string; aborted: boolean; killed: boolean }>;
}

function fakeRunner(snapshotIds: string[]): FakeRunner {
  const runner: FakeRunner = {
    calls: [],
    present: new Set(snapshotIds),
    forgetExit: 0,
    pruneExit: 0,
    listingFails: false,
    forgetAborted: false,
    forgetKilled: false,
    pruneKilled: false,
    onRun: null,
    pruneAborted: false,
    unlockExit: 0,
    removeOnFailure: null,
    forgetGate: null,
    async run(spec) {
      runner.calls.push(spec.profile);
      runner.onRun?.(spec.profile);
      if (spec.profile === 'forget') {
        if (runner.forgetGate) await runner.forgetGate;
        if (runner.forgetKilled) return { exitCode: null, stderrTail: '', aborted: false, killed: true };
        if (runner.forgetAborted || spec.signal?.aborted) {
          if (runner.removeOnFailure) runner.present.delete(runner.removeOnFailure);
          return { exitCode: null, stderrTail: '', aborted: true, killed: false };
        }
        if (runner.forgetExit !== 0) {
          if (runner.removeOnFailure) runner.present.delete(runner.removeOnFailure);
          return { exitCode: runner.forgetExit, stderrTail: 'forget failed', aborted: false, killed: false };
        }
        const start = spec.cmd.indexOf('forget');
        const ids = spec.cmd.slice(start + 1).filter((arg) => !arg.startsWith('--'));
        for (const id of ids) runner.present.delete(id);
        return { exitCode: 0, stderrTail: '', aborted: false, killed: false };
      }
      if (spec.profile === 'prune') {
        if (runner.pruneKilled) return { exitCode: null, stderrTail: '', aborted: false, killed: true };
        if (runner.pruneAborted || spec.signal?.aborted) {
          return { exitCode: null, stderrTail: '', aborted: true, killed: false };
        }
        return runner.pruneExit === 0
          ? { exitCode: 0, stderrTail: '', aborted: false, killed: false }
          : { exitCode: runner.pruneExit, stderrTail: 'prune failed', aborted: false, killed: false };
      }
      if (spec.profile === 'read') {
        if (runner.listingFails) return { exitCode: 1, stderrTail: 'listing failed', aborted: false, killed: false };
        const payload = Buffer.from(JSON.stringify(
          [...runner.present].map((id) => ({ id, short_id: id.slice(0, 8) })),
        ));
        spec.onStdoutChunk?.(payload, { pause: () => undefined, resume: () => undefined });
        return { exitCode: 0, stderrTail: '', aborted: false, killed: false };
      }
      if (spec.profile === 'unlock') {
        return runner.unlockExit === 0
          ? { exitCode: 0, stderrTail: '', aborted: false, killed: false }
          : { exitCode: runner.unlockExit, stderrTail: 'unlock failed', aborted: false, killed: false };
      }
      return { exitCode: 0, stderrTail: '', aborted: false, killed: false };
    },
  };
  return runner;
}

function seedRepository() {
  const repository = repositories.RecoveryRepositoryStore.getInstance().register({
    ownerNodeKey: ENGINE, kind: 'local_volume', locator: 'sencho-recovery-retention-g1', failureDomain: 'same_failure_domain',
  });
  repositories.RecoveryRepositoryStore.getInstance().storeSecret(repository.id, 'password-1');
  repositories.RecoveryRepositoryStore.getInstance().setFingerprint(repository.id, 'f'.repeat(32));
  repositories.RecoveryRepositoryStore.getInstance().setActive(repository.id);
  const storageIdentity = identityStore.StorageIdentityStore.getInstance().observe({
    ownerNodeKey: ENGINE, kind: 'named_volume', locator: 'retention_data', generationToken: 't1',
    dependents: [{ stackName: 'retention-stack', serviceName: null }],
  });
  return { repository, storageIdentity };
}

function seedPoint(input: {
  storageId: string;
  repositoryId: string;
  generationToken?: string;
  completedAt: number;
  snapshotId: string;
  verified?: boolean;
}): RecoveryPoint {
  const store = pointsModule.RecoveryPointStore.getInstance();
  const point = store.begin({
    kind: 'root',
    storageId: input.storageId,
    expectedGenerationToken: input.generationToken ?? 't1',
    repositoryId: input.repositoryId,
    trigger: 'manual',
    actor: 'admin',
    sourceOperationId: randomUUID(),
    sourceNodeKey: ENGINE,
    engineId: 'restic',
  }, input.completedAt - 1000);
  store.finalize(point.id, {
    status: 'succeeded',
    evidence: {
      snapshotId: input.snapshotId,
      capture: { fileCount: 1, byteCount: 1, skippedCount: 0 },
      exclusions: [],
      consistency: 'crash_consistent_live',
    },
  }, input.completedAt);
  if (input.verified !== false) {
    store.recordVerification(point.id, 'engine_check_metadata', 'verified', null, input.completedAt);
  }
  return store.get(point.id) as RecoveryPoint;
}

/** Two roots: one recent (the last good root) and one past the age limit. */
function seedPlan(): { repositoryId: string; storageKey: string; storageIdentity: { id: string }; oldPoint: RecoveryPoint; recentPoint: RecoveryPoint; fake: FakeRunner } {
  const { repository, storageIdentity } = seedRepository();
  const recent = seedPoint({
    storageId: storageIdentity.id, repositoryId: repository.id, completedAt: Date.now() - DAY, snapshotId: 'snap-recent',
  });
  const old = seedPoint({
    storageId: storageIdentity.id, repositoryId: repository.id, completedAt: Date.now() - 40 * DAY, snapshotId: 'snap-old',
  });
  const fake = fakeRunner([recent.snapshotId as string, old.snapshotId as string]);
  const service = runnerModule.RecoveryEngineService.getInstance(1);
  service.setHelperRunnerForTests(fake as never);
  service.markReadyForTests();
  return { repositoryId: repository.id, storageKey: storageIdentity.storageKey, storageIdentity, oldPoint: old, recentPoint: recent, fake };
}

function admit(planDigest: string, idempotencyKey = 'retention-key') {
  return runnerModule.RecoveryEngineService.getInstance(1).admitRetentionExecute({
    actor: 'admin',
    idempotencyKey,
    requestDigest: runnerModule.sha256Digest(['retention_execute', planDigest]),
    transport: 'local',
    planDigest,
  });
}

function currentDigest(): string {
  return retentionPlan.buildRetentionPlan().digest;
}

/** A plan with nothing to remove: one recent, verified root. */
function seedNoopPlan(): { repositoryId: string; storageKey: string; point: RecoveryPoint; fake: FakeRunner } {
  const { repository, storageIdentity } = seedRepository();
  const point = seedPoint({
    storageId: storageIdentity.id, repositoryId: repository.id, completedAt: Date.now() - DAY, snapshotId: 'snap-keep',
  });
  const fake = fakeRunner([point.snapshotId as string]);
  const service = runnerModule.RecoveryEngineService.getInstance(1);
  service.setHelperRunnerForTests(fake as never);
  service.markReadyForTests();
  return { repositoryId: repository.id, storageKey: storageIdentity.storageKey, point, fake };
}

describe('admission', () => {
  it('refuses a stale or malformed digest with plan_changed and touches nothing', async () => {
    const { fake } = seedPlan();
    await expect(admit('b'.repeat(64))).rejects.toMatchObject({
      errorClass: 'precondition_failed',
      reason: 'plan_changed',
      detail: 'The retention plan changed since it was previewed. Request a new plan and confirm it again.',
    });
    await expect(admit('not-a-digest')).rejects.toMatchObject({ errorClass: 'precondition_failed' });
    expect(fake.calls).toEqual([]);
  });

  it('refuses while a point read is open, with read_capacity', async () => {
    const { repositoryId } = seedPlan();
    const release = pointContents.acquirePointReadSlot(repositoryId);
    expect(release).not.toBeNull();
    await expect(admit(currentDigest())).rejects.toMatchObject({ errorClass: 'lock_held', reason: 'read_capacity' });
    release!();
  });

  it('locks the repository and every touched storage, and a replay returns the same operation', async () => {
    const { repositoryId, storageKey, fake } = seedPlan();
    // A gate that never resolves until the end of the case, so the worker is
    // still holding the locks while they are asserted.
    let open!: () => void;
    const gate = new Promise<void>((resolve) => { open = resolve; });
    fake.forgetGate = gate;
    const first = await admit(currentDigest());
    expect(first.replayed).toBe(false);
    const locks = operations.RecoveryOperationStore.getInstance();
    expect(locks.getLock('repository', repositoryId)?.ownerOperationId).toBe(first.operation.id);
    expect(locks.getLock('storage', storageKey)?.ownerOperationId).toBe(first.operation.id);

    const digest = currentDigest();
    const replay = await admit(digest);
    expect(replay.replayed).toBe(true);
    expect(replay.operation.id).toBe(first.operation.id);

    open();
    await runnerModule.RecoveryEngineService.getInstance(1).whenIdleForTests();
    expect(locks.getLock('repository', repositoryId)).toBeNull();
  });

  it('keeps the owner\'s read fence when a contender is refused', async () => {
    const { repositoryId, fake } = seedPlan();
    let open!: () => void;
    fake.forgetGate = new Promise<void>((resolve) => { open = resolve; });
    const first = await admit(currentDigest(), 'owner-key');
    expect(first.replayed).toBe(false);

    // A second run is refused by the repository lock. Its admission must not
    // start and then delete the fence the owner is relying on.
    await expect(admit(currentDigest(), 'contender-key')).rejects.toMatchObject({ errorClass: 'lock_held' });
    expect(pointContents.acquirePointReadSlot(repositoryId)).toBeNull();

    open();
    await runnerModule.RecoveryEngineService.getInstance(1).whenIdleForTests();
    const release = pointContents.acquirePointReadSlot(repositoryId);
    expect(release).not.toBeNull();
    release!();
  });
});

describe('re-evaluation under the lock', () => {
  it('aborts before any restic call when a hold was added after the reviewed plan', async () => {
    const { oldPoint, fake } = seedPlan();
    const store = operations.RecoveryOperationStore.getInstance();
    const original = store.admit.bind(store);
    vi.spyOn(store, 'admit').mockImplementation(((...args: Parameters<typeof original>) => {
      const admitted = original(...args);
      // The administrator's plan was evaluated before the lock; the hold lands
      // after admission but before the worker evaluates again.
      pointsModule.RecoveryPointStore.getInstance().addHold({ pointId: oldPoint.id, holderKind: 'operator', holderRef: 'review' });
      return admitted;
    }) as typeof store.admit);

    const result = await admit(currentDigest());
    await runnerModule.RecoveryEngineService.getInstance(1).whenIdleForTests();
    expect(operations.RecoveryOperationStore.getInstance().get(result.operation.id))
      .toMatchObject({ state: 'failed', errorClass: 'precondition_failed' });
    expect(maintenanceRuns.MaintenanceRunStore.getInstance().getByOperation(result.operation.id)?.errorClass)
      .toBe('precondition_failed');
    expect(fake.calls).toEqual([]);
  });
});

describe('execution', () => {
  it('runs no helper and skips prune when the approved set is empty', async () => {
    const { repositoryId, point, fake } = seedNoopPlan();
    const result = await admit(currentDigest());
    await runnerModule.RecoveryEngineService.getInstance(1).whenIdleForTests();

    expect(fake.calls).toEqual([]);
    expect(operations.RecoveryOperationStore.getInstance().get(result.operation.id))
      .toMatchObject({ state: 'succeeded', errorClass: null });
    const run = maintenanceRuns.MaintenanceRunStore.getInstance().getByOperation(result.operation.id);
    expect(run).toMatchObject({
      forgetState: 'complete',
      pruneState: 'skipped',
      forgottenPointIds: [],
      remainingPointIds: [],
    });
    expect(pointsModule.RecoveryPointStore.getInstance().isRetired(point.id)).toBe(false);
    expect(operations.RecoveryOperationStore.getInstance().getLock('repository', repositoryId)).toBeNull();
  });

  it('forgets the approved snapshot, marks it, then prunes and succeeds', async () => {
    const { repositoryId, oldPoint, recentPoint, fake } = seedPlan();
    const result = await admit(currentDigest());
    await runnerModule.RecoveryEngineService.getInstance(1).whenIdleForTests();

    expect(operations.RecoveryOperationStore.getInstance().get(result.operation.id)?.state).toBe('succeeded');
    expect(fake.calls).toEqual(['forget', 'read', 'prune']);
    // restic released its own lock, so no unlock helper runs on success.
    expect(fake.calls).not.toContain('unlock');
    const run = maintenanceRuns.MaintenanceRunStore.getInstance().getByOperation(result.operation.id);
    expect(run).toMatchObject({ forgetState: 'complete', pruneState: 'succeeded' });
    expect(run?.forgottenPointIds).toEqual([oldPoint.id]);
    expect(run?.remainingPointIds).toEqual([]);
    expect(pointsModule.RecoveryPointStore.getInstance().isRetired(oldPoint.id)).toBe(true);
    expect(pointsModule.RecoveryPointStore.getInstance().isRetired(recentPoint.id)).toBe(false);
    // New reads are allowed again once the run settled.
    expect(pointContents.acquirePointReadSlot(repositoryId)).not.toBeNull();
    pointContents.resetPointReadSlotsForTests();
  });

  it('marks removals from a snapshot listing larger than 64 KiB and still succeeds', async () => {
    const { oldPoint, fake } = seedPlan();
    for (let index = 0; index < 1_200; index += 1) {
      fake.present.add(`decoy-${index}-${'x'.repeat(40)}`);
    }
    const listingBytes = Buffer.byteLength(JSON.stringify(
      [...fake.present].map((id) => ({ id, short_id: id.slice(0, 8) })),
    ));
    expect(listingBytes).toBeGreaterThan(64 * 1024);

    const result = await admit(currentDigest());
    await runnerModule.RecoveryEngineService.getInstance(1).whenIdleForTests();

    expect(operations.RecoveryOperationStore.getInstance().get(result.operation.id))
      .toMatchObject({ state: 'succeeded', errorClass: null });
    expect(fake.calls).toEqual(['forget', 'read', 'prune']);
    const run = maintenanceRuns.MaintenanceRunStore.getInstance().getByOperation(result.operation.id);
    expect(run).toMatchObject({ forgetState: 'complete', pruneState: 'succeeded' });
    expect(run?.forgottenPointIds).toEqual([oldPoint.id]);
    expect(pointsModule.RecoveryPointStore.getInstance().isRetired(oldPoint.id)).toBe(true);
  });

  it('ends partial and never prunes when an approved snapshot remains', async () => {
    const { storageIdentity, repositoryId, fake } = seedPlan();
    const secondOld = seedPoint({
      storageId: storageIdentity.id, repositoryId, completedAt: Date.now() - 41 * DAY, snapshotId: 'snap-old-2',
    });
    fake.present.add(secondOld.snapshotId as string);
    // The forget command removes one snapshot and then fails; the listing shows
    // the other still there, so the run is partial and must not prune.
    fake.removeOnFailure = 'snap-old';
    fake.forgetExit = 1;
    const result = await admit(currentDigest());
    await runnerModule.RecoveryEngineService.getInstance(1).whenIdleForTests();

    expect(operations.RecoveryOperationStore.getInstance().get(result.operation.id))
      .toMatchObject({ state: 'partial', errorClass: 'node_error' });
    expect(fake.calls).not.toContain('prune');
    const run = maintenanceRuns.MaintenanceRunStore.getInstance().getByOperation(result.operation.id);
    expect(run).toMatchObject({ forgetState: 'partial', pruneState: 'pending' });
    expect(run?.remainingPointIds).toEqual([secondOld.id]);
    expect(pointsModule.RecoveryPointStore.getInstance().isRetired(secondOld.id)).toBe(false);
  });

  it('reports a prune failure after a complete forget and keeps the points forgotten', async () => {
    const { oldPoint, fake } = seedPlan();
    fake.pruneExit = 1;
    const result = await admit(currentDigest());
    await runnerModule.RecoveryEngineService.getInstance(1).whenIdleForTests();

    expect(operations.RecoveryOperationStore.getInstance().get(result.operation.id))
      .toMatchObject({ state: 'failed', errorClass: 'node_error' });
    expect(fake.calls).toEqual(['forget', 'read', 'prune', 'unlock']);
    const run = maintenanceRuns.MaintenanceRunStore.getInstance().getByOperation(result.operation.id);
    expect(run).toMatchObject({ forgetState: 'complete', pruneState: 'failed' });
    expect(pointsModule.RecoveryPointStore.getInstance().isRetired(oldPoint.id)).toBe(true);
  });

  it('clears restic\'s lock after a killed forget while Sencho still holds the repository lock', async () => {
    const { repositoryId, fake } = seedPlan();
    const store = operations.RecoveryOperationStore.getInstance();
    let unlockSawSenchoLock = false;
    fake.forgetKilled = true;
    fake.onRun = (profile) => {
      if (profile === 'unlock') unlockSawSenchoLock = store.getLock('repository', repositoryId) !== null;
    };

    const result = await admit(currentDigest());
    await runnerModule.RecoveryEngineService.getInstance(1).whenIdleForTests();

    expect(fake.calls).toEqual(['forget', 'read', 'unlock']);
    expect(unlockSawSenchoLock).toBe(true);
    expect(operations.RecoveryOperationStore.getInstance().get(result.operation.id))
      .toMatchObject({ state: 'failed', errorClass: 'node_error' });
    // The Sencho lock is released only after the restic lock was cleared.
    expect(operations.RecoveryOperationStore.getInstance().getLock('repository', repositoryId)).toBeNull();
  });

  it('settles completion_unknown when restic\'s lock cannot be cleared', async () => {
    const { repositoryId, fake } = seedPlan();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    fake.forgetKilled = true;
    // The Sencho lock is still ours, but the unlock helper fails: the restic
    // lock may remain, so the intended failure would release the repository
    // while restic still considers it locked.
    fake.unlockExit = 1;

    const result = await admit(currentDigest());
    await runnerModule.RecoveryEngineService.getInstance(1).whenIdleForTests();

    expect(fake.calls).toEqual(['forget', 'read', 'unlock']);
    expect(operations.RecoveryOperationStore.getInstance().get(result.operation.id))
      .toMatchObject({ state: 'completion_unknown', errorClass: 'interrupted' });
    expect(maintenanceRuns.MaintenanceRunStore.getInstance().getByOperation(result.operation.id)?.errorClass)
      .toBe('interrupted');
    expect(operations.RecoveryOperationStore.getInstance().getLock('repository', repositoryId))
      .toMatchObject({ staleSince: expect.any(Number) });
    expect(warn.mock.calls.some(([format]) => String(format).includes('could not clear restic'))).toBe(true);
  });

  it('clears restic\'s lock after a killed prune', async () => {
    const { repositoryId, fake } = seedPlan();
    const store = operations.RecoveryOperationStore.getInstance();
    let unlockSawSenchoLock = false;
    fake.pruneKilled = true;
    fake.onRun = (profile) => {
      if (profile === 'unlock') unlockSawSenchoLock = store.getLock('repository', repositoryId) !== null;
    };

    const result = await admit(currentDigest());
    await runnerModule.RecoveryEngineService.getInstance(1).whenIdleForTests();

    expect(fake.calls).toEqual(['forget', 'read', 'prune', 'unlock']);
    expect(unlockSawSenchoLock).toBe(true);
    expect(operations.RecoveryOperationStore.getInstance().get(result.operation.id))
      .toMatchObject({ state: 'failed', errorClass: 'node_error' });
    expect(maintenanceRuns.MaintenanceRunStore.getInstance().getByOperation(result.operation.id)?.pruneState).toBe('failed');
    expect(operations.RecoveryOperationStore.getInstance().getLock('repository', repositoryId)).toBeNull();
  });

  it('counts a snapshot that was already absent as forgotten', async () => {
    const { oldPoint, fake } = seedPlan();
    // The snapshot is gone before the run and the forget command also fails:
    // the listing still says it is absent, which is the durable truth.
    fake.present.delete('snap-old');
    fake.forgetExit = 1;
    const result = await admit(currentDigest());
    await runnerModule.RecoveryEngineService.getInstance(1).whenIdleForTests();

    expect(operations.RecoveryOperationStore.getInstance().get(result.operation.id)?.state).toBe('succeeded');
    expect(fake.calls).toEqual(['forget', 'read', 'prune']);
    expect(pointsModule.RecoveryPointStore.getInstance().isRetired(oldPoint.id)).toBe(true);
  });

  it('marks snapshots an interrupted forget removed before settling partial', async () => {
    const { storageIdentity, repositoryId, oldPoint, fake } = seedPlan();
    const secondOld = seedPoint({
      storageId: storageIdentity.id, repositoryId, completedAt: Date.now() - 41 * DAY, snapshotId: 'snap-old-2',
    });
    fake.present.add(secondOld.snapshotId as string);
    // The forget removes one snapshot and then is interrupted. The listing must
    // still run so that removal is recorded, even though the operation was asked
    // to stop.
    fake.forgetAborted = true;
    fake.removeOnFailure = 'snap-old';

    const result = await admit(currentDigest());
    await runnerModule.RecoveryEngineService.getInstance(1).whenIdleForTests();

    expect(operations.RecoveryOperationStore.getInstance().get(result.operation.id))
      .toMatchObject({ state: 'partial', errorClass: 'interrupted' });
    expect(fake.calls).toEqual(['forget', 'read', 'unlock']);
    const run = maintenanceRuns.MaintenanceRunStore.getInstance().getByOperation(result.operation.id);
    expect(run).toMatchObject({ forgetState: 'partial', pruneState: 'pending' });
    expect(run?.forgottenPointIds).toEqual([oldPoint.id]);
    expect(run?.remainingPointIds).toEqual([secondOld.id]);
    expect(pointsModule.RecoveryPointStore.getInstance().isRetired(oldPoint.id)).toBe(true);
    expect(pointsModule.RecoveryPointStore.getInstance().isRetired(secondOld.id)).toBe(false);
  });

  it('settles completion_unknown when the listing after a forget cannot run', async () => {
    const { repositoryId, oldPoint, fake } = seedPlan();
    // The forget removes the snapshot but the listing that would prove it fails.
    // The repository state is unproven, so the run stays unknown and its
    // repository lock stays stale for review.
    fake.listingFails = true;

    const result = await admit(currentDigest());
    await runnerModule.RecoveryEngineService.getInstance(1).whenIdleForTests();

    expect(operations.RecoveryOperationStore.getInstance().get(result.operation.id))
      .toMatchObject({ state: 'completion_unknown', errorClass: 'interrupted' });
    expect(fake.calls).toEqual(['forget', 'read', 'unlock']);
    const run = maintenanceRuns.MaintenanceRunStore.getInstance().getByOperation(result.operation.id);
    expect(run).toMatchObject({ errorClass: 'interrupted' });
    expect(operations.RecoveryOperationStore.getInstance().getLock('repository', repositoryId))
      .toMatchObject({ staleSince: expect.any(Number) });
    // Nothing was marked from an unproven listing.
    expect(pointsModule.RecoveryPointStore.getInstance().isRetired(oldPoint.id)).toBe(false);
  });

  it('ends an aborted prune cancelled after a complete forget', async () => {
    const { oldPoint, fake } = seedPlan();
    fake.pruneAborted = true;

    const result = await admit(currentDigest());
    await runnerModule.RecoveryEngineService.getInstance(1).whenIdleForTests();

    expect(operations.RecoveryOperationStore.getInstance().get(result.operation.id))
      .toMatchObject({ state: 'cancelled', errorClass: null });
    expect(fake.calls).toEqual(['forget', 'read', 'prune', 'unlock']);
    const run = maintenanceRuns.MaintenanceRunStore.getInstance().getByOperation(result.operation.id);
    expect(run).toMatchObject({ forgetState: 'complete', pruneState: 'failed', errorClass: 'interrupted' });
    expect(pointsModule.RecoveryPointStore.getInstance().isRetired(oldPoint.id)).toBe(true);
  });

  it('aborts and settles completion_unknown when a lock lease cannot be renewed', async () => {
    const { repositoryId, fake } = seedPlan();
    let open!: () => void;
    fake.forgetGate = new Promise<void>((resolve) => { open = resolve; });
    const store = operations.RecoveryOperationStore.getInstance();
    vi.spyOn(store, 'renewLockLease').mockReturnValue(false);
    vi.useFakeTimers({ now: Date.now() });

    const result = await admit(currentDigest());
    await vi.advanceTimersByTimeAsync(operations.LOCK_LEASE_TTL_MS / 4);
    open();
    await runnerModule.RecoveryEngineService.getInstance(1).whenIdleForTests();

    expect(operations.RecoveryOperationStore.getInstance().get(result.operation.id))
      .toMatchObject({ state: 'completion_unknown', errorClass: 'interrupted' });
    expect(fake.calls).not.toContain('prune');
    expect(maintenanceRuns.MaintenanceRunStore.getInstance().getByOperation(result.operation.id)?.errorClass)
      .toBe('interrupted');
    expect(operations.RecoveryOperationStore.getInstance().getLock('repository', repositoryId))
      .toMatchObject({ staleSince: expect.any(Number) });
  });

  it('skips the restic unlock when the repository lock is no longer ours', async () => {
    const { repositoryId, fake } = seedPlan();
    let open!: () => void;
    fake.forgetGate = new Promise<void>((resolve) => { open = resolve; });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.useFakeTimers({ now: Date.now() });

    const result = await admit(currentDigest());
    // Another process released or fenced this run's lock while the forget was
    // still running. Its restic helper now owns the repository, so clearing all
    // restic locks would remove work this run no longer holds.
    recoveryDbModule.recoveryDb()
      .prepare("DELETE FROM recovery_locks WHERE scope = 'repository' AND resource_key = ?")
      .run(repositoryId);
    await vi.advanceTimersByTimeAsync(operations.LOCK_LEASE_TTL_MS / 4);
    open();
    await runnerModule.RecoveryEngineService.getInstance(1).whenIdleForTests();

    expect(fake.calls).toEqual(['forget', 'read']);
    expect(fake.calls).not.toContain('unlock');
    expect(operations.RecoveryOperationStore.getInstance().get(result.operation.id))
      .toMatchObject({ state: 'completion_unknown', errorClass: 'interrupted' });
    expect(warn.mock.calls.some(([format]) => String(format).includes('no longer owns'))).toBe(true);
  });
});

describe('verification of a retired point', () => {
  function retire(point: RecoveryPoint, repositoryId: string, storageKey: string): void {
    const operation = operations.RecoveryOperationStore.getInstance().start({
      idempotencyKey: `retire-${point.id}`,
      kind: 'create_point',
      storageId: point.storageId,
      actor: 'admin',
      transport: 'local',
      requestDigest: 'd'.repeat(64),
    }).operation;
    pointsModule.RecoveryPointStore.getInstance().markForgotten([{
      pointId: point.id,
      snapshotId: point.snapshotId as string,
      repositoryId,
      storageKey,
    }], operation.id);
  }

  function verify(pointId: string, idempotencyKey: string) {
    return runnerModule.RecoveryEngineService.getInstance(1).admitVerify({
      nodeId: 1,
      pointId,
      actor: 'admin',
      idempotencyKey,
      requestDigest: runnerModule.sha256Digest(['verify_point', pointId, 'engine_check_metadata']),
      transport: 'local',
      method: 'engine_check_metadata',
      authorize: () => true,
    });
  }

  async function fakeDockerForDependents(): Promise<void> {
    const DockerController = (await import('../services/DockerController')).default;
    vi.spyOn(DockerController.prototype, 'getDocker').mockReturnValue({
      info: async () => ({ ID: 'engine-retention-verify' }),
      listContainers: async () => [],
      listVolumes: async () => ({ Volumes: [] }),
      getVolume: () => ({
        inspect: async () => { throw Object.assign(new Error('no such volume'), { statusCode: 404 }); },
      }),
    } as never);
  }

  function fakeVerificationEngine(): void {
    runnerModule.RecoveryEngineService.setEngineFactoryForTests(() => ({
      engineId: 'fake',
      contractVersion: 1 as const,
      storageKinds: ['named_volume'] as const,
      probe: async () => ({ engineId: 'fake', build: 'test', usable: true }),
      createPoint: async () => ({ ok: false as const, errorClass: 'internal' as const }),
      verifyPoint: async () => ({ ok: true as const, evidence: { result: 'verified' as const } }),
      restore: async () => ({ ok: false as const, errorClass: 'internal' as const }),
    }) as never);
  }

  it('refuses a fresh verify for a point whose snapshot was forgotten', async () => {
    const { oldPoint, repositoryId, storageKey } = seedPlan();
    retire(oldPoint, repositoryId, storageKey);
    await fakeDockerForDependents();

    await expect(verify(oldPoint.id, 'verify-fresh')).rejects.toMatchObject({
      errorClass: 'invalid_request',
      reason: 'point_not_readable',
    });
  });

  it('replays an operation that was admitted before the point was retired', async () => {
    const { oldPoint, repositoryId, storageKey } = seedPlan();
    const key = 'verify-replay';
    const replay = operations.RecoveryOperationStore.getInstance().start({
      idempotencyKey: key,
      kind: 'verify_point',
      storageId: oldPoint.storageId,
      pointId: oldPoint.id,
      actor: 'admin',
      transport: 'local',
      requestDigest: runnerModule.sha256Digest(['verify_point', oldPoint.id, 'engine_check_metadata']),
    }).operation;
    retire(oldPoint, repositoryId, storageKey);
    await fakeDockerForDependents();

    const result = await verify(oldPoint.id, key);
    expect(result.replayed).toBe(true);
    expect(result.operation.id).toBe(replay.id);
  });

  it('does not append evidence to a retired point when a surviving point is verified', async () => {
    const { oldPoint, recentPoint, repositoryId } = seedPlan();
    const retention = await admit(currentDigest());
    await runnerModule.RecoveryEngineService.getInstance(1).whenIdleForTests();
    expect(operations.RecoveryOperationStore.getInstance().get(retention.operation.id)?.state).toBe('succeeded');
    expect(pointsModule.RecoveryPointStore.getInstance().isRetired(oldPoint.id)).toBe(true);

    const store = pointsModule.RecoveryPointStore.getInstance();
    const retiredBefore = store.listVerifications(oldPoint.id).length;
    const survivorBefore = store.listVerifications(recentPoint.id).length;
    await fakeDockerForDependents();
    fakeVerificationEngine();

    const verified = await verify(recentPoint.id, 'verify-survivor');
    await runnerModule.RecoveryEngineService.getInstance(1).whenIdleForTests();

    expect(operations.RecoveryOperationStore.getInstance().get(verified.operation.id)?.state).toBe('succeeded');
    expect(store.listVerifications(oldPoint.id)).toHaveLength(retiredBefore);
    expect(store.listVerifications(recentPoint.id)).toHaveLength(survivorBefore + 1);
    expect(store.latestRepositoryCheck(repositoryId)).not.toBeNull();
  });

  it('does not append evidence to a retired point on a repository check', async () => {
    const { oldPoint, recentPoint, repositoryId } = seedPlan();
    const retention = await admit(currentDigest());
    await runnerModule.RecoveryEngineService.getInstance(1).whenIdleForTests();
    expect(operations.RecoveryOperationStore.getInstance().get(retention.operation.id)?.state).toBe('succeeded');
    expect(pointsModule.RecoveryPointStore.getInstance().isRetired(oldPoint.id)).toBe(true);

    const store = pointsModule.RecoveryPointStore.getInstance();
    const retiredBefore = store.listVerifications(oldPoint.id).length;
    const survivorBefore = store.listVerifications(recentPoint.id).length;

    const inserted = recordRepositoryCheck(repositoryId, 'engine_check_metadata', 'verified', 'op-repo-check');

    expect(inserted).toBe(1);
    expect(store.latestRepositoryCheck(repositoryId)).toMatchObject({ result: 'verified', method: 'engine_check_metadata' });
    expect(store.listVerifications(oldPoint.id)).toHaveLength(retiredBefore);
    expect(store.listVerifications(recentPoint.id)).toHaveLength(survivorBefore + 1);
  });
});

describe('restart', () => {
  it('keeps a stale retention repository lock and marks its run interrupted, while other kinds are released', () => {
    const { repository } = seedRepository();
    const dead = new operations.RecoveryOperationStore('dead-epoch');
    const retention = dead.start({
      idempotencyKey: 'retention-dead', kind: 'retention_prune', actor: 'admin', transport: 'local', requestDigest: 'a'.repeat(64),
    }).operation;
    dead.markRunning(retention.id);
    dead.acquireLock('repository', repository.id, retention.id);
    maintenanceRuns.MaintenanceRunStore.getInstance().create({
      operationId: retention.id,
      repositoryId: repository.id,
      planDigest: 'a'.repeat(64),
      planGeneratedAt: Date.now(),
      policy: { version: 1 },
      expectedSnapshots: [],
    });
    const capture = dead.start({
      idempotencyKey: 'capture-dead', kind: 'create_point', actor: 'admin', transport: 'local', requestDigest: 'b'.repeat(64),
    }).operation;
    dead.markRunning(capture.id);
    // Same repository, a second lock cannot exist, so hang the capture on a different repository lock key.
    const otherRepository = repositories.RecoveryRepositoryStore.getInstance().register({
      ownerNodeKey: ENGINE, kind: 'local_volume', locator: 'sencho-recovery-retention-g2', failureDomain: 'same_failure_domain',
    });
    dead.acquireLock('repository', otherRepository.id, capture.id);

    const after = new operations.RecoveryOperationStore('new-epoch');
    after.reconcileAtStartup();
    // Boot releases each active repository's stale capture lock. The first call
    // is for the repository the retention run still gates; the second is the
    // repository the capture ran on.
    after.releaseInterruptedRepositoryLocks(repository.id);
    expect(after.getLock('repository', repository.id)).toMatchObject({ staleSince: expect.any(Number) });
    after.releaseInterruptedRepositoryLocks(otherRepository.id);
    expect(after.getLock('repository', otherRepository.id)).toBeNull();
    expect(after.get(retention.id)).toMatchObject({ state: 'completion_unknown', errorClass: 'interrupted' });
    expect(maintenanceRuns.MaintenanceRunStore.getInstance().getByOperation(retention.id)?.errorClass).toBe('interrupted');
  });
});

describe('route', () => {
  it('is admin only, requires a digest, answers 202 then 200, and returns the plan digest', async () => {
    const { fake } = seedPlan();
    const engine = runnerModule.RecoveryEngineService.getInstance(1);
    engine.markReadyForTests();

    const anonymous = await request(app).post('/api/recovery/retention/execute').send({ idempotencyKey: 'k', planDigest: 'a'.repeat(64) });
    expect(anonymous.status).toBe(401);

    const bcrypt = (await import('bcrypt')).default;
    const { DatabaseService } = await import('../services/DatabaseService');
    await DatabaseService.getInstance().addUser({
      username: 'retention-viewer', password_hash: await bcrypt.hash('x', 1), role: 'viewer',
    });
    const viewer = `Bearer ${signTestSession({ username: 'retention-viewer' }, TEST_JWT_SECRET, { expiresIn: '5m' })}`;
    const forbidden = await request(app)
      .post('/api/recovery/retention/execute')
      .set('Authorization', viewer)
      .send({ idempotencyKey: 'k', planDigest: 'a'.repeat(64) });
    expect(forbidden.status).toBe(403);

    const planResponse = await request(app).get('/api/recovery/retention/plan').set('Authorization', authHeader);
    expect(planResponse.status).toBe(200);
    expect(planResponse.headers['cache-control']).toBe('no-store');
    expect(planResponse.body.digest).toMatch(/^[0-9a-f]{64}$/);

    const missing = await request(app)
      .post('/api/recovery/retention/execute')
      .set('Authorization', authHeader)
      .send({ idempotencyKey: 'k' });
    expect(missing.status).toBe(400);

    const stale = await request(app)
      .post('/api/recovery/retention/execute')
      .set('Authorization', authHeader)
      .send({ idempotencyKey: 'stale-key', planDigest: 'b'.repeat(64) });
    expect(stale.status).toBe(409);
    expect(stale.body).toMatchObject({ errorClass: 'precondition_failed', reason: 'plan_changed' });
    expect(stale.body.error).toMatch(/retention plan changed since it was previewed/);

    const accepted = await request(app)
      .post('/api/recovery/retention/execute')
      .set('Authorization', authHeader)
      .send({ idempotencyKey: 'route-key', planDigest: planResponse.body.digest });
    expect(accepted.status).toBe(202);
    expect(accepted.body.operation.kind).toBe('retention_prune');
    expect(accepted.body.maintenance).toMatchObject({
      planDigest: planResponse.body.digest,
      storageKeys: expect.any(Array),
      expectedSnapshots: expect.any(Array),
    });

    const replay = await request(app)
      .post('/api/recovery/retention/execute')
      .set('Authorization', authHeader)
      .send({ idempotencyKey: 'route-key', planDigest: planResponse.body.digest });
    expect(replay.status).toBe(200);
    expect(replay.body.operation.id).toBe(accepted.body.operation.id);

    await engine.whenIdleForTests();
    expect(fake.calls).toContain('prune');
  });

  it('holds retention operation reads and cancellation to global system settings', async () => {
    const bcrypt = (await import('bcrypt')).default;
    const { DatabaseService } = await import('../services/DatabaseService');
    const db = DatabaseService.getInstance();
    const nodeId = db.getDefaultNode()!.id!;
    const hash = await bcrypt.hash('x', 1);
    db.addUser({ username: 'retention-auth-viewer', password_hash: hash, role: 'viewer' });
    const nodeAdminId = db.addUser({ username: 'retention-auth-node-admin', password_hash: hash, role: 'viewer' });
    db.addRoleAssignment({ user_id: nodeAdminId, role: 'node-admin', resource_type: 'node', resource_id: String(nodeId) });
    const viewer = `Bearer ${signTestSession({ username: 'retention-auth-viewer' }, TEST_JWT_SECRET, { expiresIn: '5m' })}`;
    const nodeAdmin = `Bearer ${signTestSession({ username: 'retention-auth-node-admin' }, TEST_JWT_SECRET, { expiresIn: '5m' })}`;
    const store = operations.RecoveryOperationStore.getInstance();

    for (const transport of ['local', 'node_proxy', 'pilot_tunnel'] as const) {
      const operation = store.start({
        idempotencyKey: `retention-auth-${transport}`,
        kind: 'retention_prune',
        actor: 'admin',
        transport,
        requestDigest: 'c'.repeat(64),
      }).operation;

      // A Viewer may not read the operation or its maintenance evidence.
      expect((await request(app).get(`/api/recovery/operations/${operation.id}`).set('Authorization', viewer)).status).toBe(403);
      // A Node Admin has no repository-administration authority here either.
      expect((await request(app).get(`/api/recovery/operations/${operation.id}`).set('Authorization', nodeAdmin)).status).toBe(403);
      expect((await request(app).post(`/api/recovery/operations/${operation.id}/cancel`).set('Authorization', nodeAdmin)).status).toBe(403);
      // The global administrator is allowed to read and cancel.
      expect((await request(app).get(`/api/recovery/operations/${operation.id}`).set('Authorization', authHeader)).status).toBe(200);
      expect((await request(app).post(`/api/recovery/operations/${operation.id}/cancel`).set('Authorization', authHeader)).status).toBe(202);
    }
  });
});
