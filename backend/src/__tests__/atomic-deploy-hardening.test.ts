/**
 * Route-level tests for the Atomic Deployments hardening pass.
 *
 * Covers:
 *  - The manual rollback route holds the per-stack lifecycle lock, so it cannot
 *    race a concurrent deploy/update on the same stack (and vice versa).
 *  - Rollback releases the lock after both success and failure.
 *  - Rollback dispatches a notification on success/failure.
 *  - The backup-metadata read and the rollback action are available on every
 *    tier (deploy safety is free).
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import request from 'supertest';
import { setupTestDb, cleanupTestDb, loginAsTestAdmin } from './helpers/setupTestDb';
import { DatabaseService } from '../services/DatabaseService';
import { HealthGateService } from '../services/HealthGateService';
import { StackUpdateRecoveryService } from '../services/StackUpdateRecoveryService';

const {
  mockDeployStack,
  mockComposeUpWithRecoveryOverride,
  mockGetBackupInfo,
  mockRestoreStackFiles,
  mockSnapshotStackFiles,
  mockAdmitStackFileWork,
  leaseReleased,
} = vi.hoisted(() => {
  const leaseReleased = vi.fn();
  return {
  leaseReleased,
  mockAdmitStackFileWork: vi.fn(async () => ({ recheck: () => null, release: leaseReleased })),
  mockDeployStack: vi.fn(),
  mockComposeUpWithRecoveryOverride: vi.fn(),
  mockGetBackupInfo: vi.fn(),
  mockRestoreStackFiles: vi.fn(),
  mockSnapshotStackFiles: vi.fn(),
  };
});

vi.mock('../services/ComposeService', async () => {
  const actual = await vi.importActual<typeof import('../services/ComposeService')>(
    '../services/ComposeService',
  );
  return {
    ...actual,
    ComposeService: {
      ...actual.ComposeService,
      getInstance: () => ({
        evaluateDockerEndpoint: async () => null,
        deployStack: mockDeployStack,
        composeUpWithRecoveryOverride: mockComposeUpWithRecoveryOverride,
      }),
    },
  };
});

vi.mock('../services/FileSystemService', () => ({
  FileSystemService: {
    getInstance: () => ({
      getBaseDir: () => '/tmp/compose',
      hasComposeFile: vi.fn().mockResolvedValue(true),
      refuseIfComposeFenced: vi.fn().mockResolvedValue(undefined),
      getBackupInfo: mockGetBackupInfo,
      restoreStackFiles: mockRestoreStackFiles,
      snapshotStackFiles: mockSnapshotStackFiles,
      keepReplacedMounts: async () => ({ root: '/tmp/compose', files: new Map(), unchanged: new Set() }),
      keptPathsOf: async () => [],
      stillKeptFiles: async (_stack: string, files: string[]) => files,
      admitStackFileWork: mockAdmitStackFileWork,
    }),
  },
}));

let tmpDir: string;
let app: import('express').Express;
let authCookie: string;
let LicenseService: typeof import('../services/LicenseService').LicenseService;

function mockTier(tier: 'paid' | 'community') {
  vi.spyOn(LicenseService.getInstance(), 'getTier').mockReturnValue(tier);
}

/** A current recovery generation, which is what routes a rollback to the generation path. */
function insertGeneration(over: { id: string; services_json?: string }) {
  DatabaseService.getInstance().insertStackUpdateRecoveryGeneration({
    id: over.id, node_id: 1, stack_name: 'web', status: 'active', phase: 'immediate_verified',
    is_current: 1, backup_slot_id: null, content_path: null, operation_kind: 'update',
    override_path: 'rollback-override-path',
    services_json: over.services_json ?? '[]',
    health_gate_id: null, gate_retain_until: null,
    artifact_expires_at: null, operation_lease_expires_at: null, created_at: Date.now(),
    updated_at: Date.now(), created_by: 'tester', artifacts_retired: 0,
    released_at: null, released_by: null,
  });
}

/** The other tests in this file take the backup path, which needs no generation row. */
function clearGenerations() {
  const raw = (DatabaseService.getInstance() as unknown as { db: { prepare: (s: string) => { run: () => void } } }).db;
  raw.prepare('DELETE FROM stack_update_recovery_generations').run();
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => { resolve = res; });
  return { promise, resolve };
}

beforeAll(async () => {
  tmpDir = await setupTestDb();
  ({ app } = await import('../index'));
  ({ LicenseService } = await import('../services/LicenseService'));
  authCookie = await loginAsTestAdmin(app);
});

afterAll(() => {
  vi.restoreAllMocks();
  cleanupTestDb(tmpDir);
});

beforeEach(async () => {
  mockDeployStack.mockReset().mockResolvedValue({ recoveryId: null, deployedGenerationId: null, gitopsOperationId: null });
  mockComposeUpWithRecoveryOverride.mockReset().mockResolvedValue(undefined);
  mockGetBackupInfo.mockReset().mockResolvedValue({ exists: true, timestamp: Date.now() });
  mockRestoreStackFiles.mockReset().mockResolvedValue(undefined);
  mockSnapshotStackFiles.mockReset().mockResolvedValue({ adoptKept: () => undefined, recordRestored: async () => {}, revert: async () => {} });
  const { StackOpLockService } = await import('../services/StackOpLockService');
  StackOpLockService.resetForTests();
});

afterEach(() => vi.restoreAllMocks());

describe('Rollback holds the stack lifecycle lock (H-1)', () => {
  it('blocks deploy while a rollback is in flight on the same stack', async () => {
    mockTier('paid');
    const gate = deferred<{ recoveryId: string | null; deployedGenerationId: string | null; gitopsOperationId: string | null }>();
    mockDeployStack.mockImplementationOnce(() => gate.promise);

    const rollback = request(app)
      .post('/api/stacks/web/rollback')
      .set('Cookie', authCookie)
      .then(r => r);
    await vi.waitFor(() => expect(mockDeployStack).toHaveBeenCalled());

    const deploy = await request(app)
      .post('/api/stacks/web/deploy')
      .set('Cookie', authCookie)
      .send({ skip_scan: true });
    expect(deploy.status).toBe(409);
    expect(deploy.body.code).toBe('stack_op_in_progress');
    expect(deploy.body.inProgress.action).toBe('rollback');

    gate.resolve({ recoveryId: null, deployedGenerationId: null, gitopsOperationId: null });
    const rollbackRes = await rollback;
    expect(rollbackRes.status).toBe(200);
  });

  it('returns 409 when a rollback lands while a deploy is in flight', async () => {
    mockTier('paid');
    const gate = deferred<{ recoveryId: string | null; deployedGenerationId: string | null; gitopsOperationId: string | null }>();
    mockDeployStack.mockImplementationOnce(() => gate.promise);

    const deploy = request(app)
      .post('/api/stacks/web/deploy')
      .set('Cookie', authCookie)
      .send({ skip_scan: true })
      .then(r => r);
    await vi.waitFor(() => expect(mockDeployStack).toHaveBeenCalled());

    const rollback = await request(app)
      .post('/api/stacks/web/rollback')
      .set('Cookie', authCookie);
    expect(rollback.status).toBe(409);
    expect(rollback.body.inProgress.action).toBe('deploy');

    gate.resolve({ recoveryId: null, deployedGenerationId: null, gitopsOperationId: null });
    await deploy;
  });

  it('leaves a live gate alone when the rollback is refused', async () => {
    mockTier('paid');
    // A current recovery generation is what sends the route down the generation
    // path. Its service state is unreadable, so the restore refuses on
    // eligibility before it touches a file or a container: nothing changed, so
    // a gate that is observing must keep observing, and it must not be told the
    // stack was rolled back.
    insertGeneration({ id: 'gen-refused', services_json: 'not json' });
    const supersede = vi.spyOn(HealthGateService.prototype, 'supersedeForContainerOp').mockReturnValue(0);
    try {
      const res = await request(app).post('/api/stacks/web/rollback').set('Cookie', authCookie);
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('ROLLBACK_PROHIBITED');
      expect(supersede).not.toHaveBeenCalled();
    } finally {
      clearGenerations();
      supersede.mockRestore();
    }
  });

  it('keeps the gates and answers 409 when the restore up is refused for another folder\'s project claim', async () => {
    mockTier('paid');
    insertGeneration({ id: 'gen-claimed' });
    const supersede = vi.spyOn(HealthGateService.prototype, 'supersedeForContainerOp').mockReturnValue(0);
    const { ComposeProjectClaimError } = await import('../services/ComposeService');
    // The up's own guard refuses before it would run the caller's step.
    mockComposeUpWithRecoveryOverride.mockRejectedValue(new ComposeProjectClaimError(
      'Sencho cannot run this operation on "web" because the Compose project has a running container (web-1) from another folder (/srv/other).',
    ));
    const compensate = vi.spyOn(StackUpdateRecoveryService.prototype, 'compensateWithCandidateOutcome')
      .mockImplementation(async (_id, composeUp) => {
        await composeUp('rollback-override-path', null, undefined, async () => undefined);
        return { rolledBack: true };
      });
    try {
      const res = await request(app).post('/api/stacks/web/rollback').set('Cookie', authCookie);
      expect(res.status).toBe(409);
      expect(res.body).toMatchObject({ code: 'project_claim_conflict', failureClass: 'pre_mutation' });
      expect(supersede).not.toHaveBeenCalled();
    } finally {
      clearGenerations();
      supersede.mockRestore();
      compensate.mockRestore();
      mockComposeUpWithRecoveryOverride.mockReset();
    }
  });

  it('ends the gates once a rollback is permitted, before its compose up runs', async () => {
    mockTier('paid');
    insertGeneration({ id: 'gen-permitted' });
    const order: string[] = [];
    const supersede = vi.spyOn(HealthGateService.prototype, 'supersedeForContainerOp')
      .mockImplementation(() => { order.push('gates ended'); return 0; });
    // The up runs the caller's step once its own guards pass, just before it
    // spawns Compose; this stand-in does the same.
    mockComposeUpWithRecoveryOverride.mockImplementation(async (...args: unknown[]) => {
      await (args[5] as ((project: string | null) => Promise<void>) | undefined)?.('web');
      order.push('compose up');
      return undefined;
    });
    // The restore stands in for one that passes every check and reaches its
    // compose up, which is the point at which the runtime is about to change.
    const compensate = vi.spyOn(StackUpdateRecoveryService.prototype, 'compensateWithCandidateOutcome')
      .mockImplementation(async (_id, composeUp) => {
        order.push('restore permitted');
        await composeUp('rollback-override-path', null, undefined, async () => { order.push('held images confirmed'); });
        return { rolledBack: true };
      });
    try {
      const res = await request(app).post('/api/stacks/web/rollback').set('Cookie', authCookie);
      expect(res.status).toBe(200);
      expect(supersede).toHaveBeenCalledWith(1, 'web', expect.stringContaining('rolled back'));
      // Ending the gates inside the compose-up callback puts them after the
      // eligibility and policy checks, so a refusal costs nothing, and still
      // before the compose up, so the restore's own recovery observation is armed
      // afterwards and survives to verify the rollback.
      expect(order).toEqual(['restore permitted', 'held images confirmed', 'gates ended', 'compose up']);
    } finally {
      clearGenerations();
      supersede.mockRestore();
      compensate.mockRestore();
    }
  });

  it('releases the lock after a successful rollback', async () => {
    mockTier('paid');
    mockDeployStack.mockResolvedValue({ recoveryId: null, deployedGenerationId: null, gitopsOperationId: null });

    const first = await request(app).post('/api/stacks/web/rollback').set('Cookie', authCookie);
    expect(first.status).toBe(200);

    const second = await request(app).post('/api/stacks/web/rollback').set('Cookie', authCookie);
    expect(second.status).toBe(200);
  });

  it('releases the lock after a failed rollback', async () => {
    mockTier('paid');
    mockDeployStack.mockRejectedValueOnce(new Error('image pull failed'));
    const first = await request(app).post('/api/stacks/web/rollback').set('Cookie', authCookie);
    expect(first.status).toBe(500);

    mockDeployStack.mockResolvedValueOnce({ recoveryId: null, deployedGenerationId: null, gitopsOperationId: null });
    const second = await request(app).post('/api/stacks/web/rollback').set('Cookie', authCookie);
    expect(second.status).toBe(200);
  });
});

describe('A data restore fence recorded after the rollback pre-check', () => {
  it('answers 409 data_restore with the restore\'s class when the recovery up is refused', async () => {
    mockTier('paid');
    insertGeneration({ id: 'gen-fenced' });
    const { DataRestoreFenceError } = await import('../helpers/dataRestoreFenceError');
    const compensate = vi.spyOn(StackUpdateRecoveryService.prototype, 'compensateWithCandidateOutcome')
      .mockRejectedValue(Object.assign(new DataRestoreFenceError('/srv/data', 'browse', 'directory'), { failureClass: 'pre_mutation' }));
    const { NotificationService } = await import('../services/NotificationService');
    const alert = vi.spyOn(NotificationService.getInstance(), 'dispatchAlert').mockResolvedValue({ persisted: true });
    const errors = vi.spyOn(console, 'error');
    try {
      const res = await request(app).post('/api/stacks/web/rollback').set('Cookie', authCookie);
      expect(res.status).toBe(409);
      expect(res.body).toMatchObject({ code: 'data_restore', failureClass: 'pre_mutation' });
      expect(alert.mock.calls.filter(([level]) => level === 'error')).toEqual([]);
      // A refusal, not a failed rollback.
      expect(errors.mock.calls.filter(([first]) => String(first).includes('Rollback failed'))).toEqual([]);
    } finally {
      errors.mockRestore();
      clearGenerations();
      compensate.mockRestore();
    }
  });

  it('registers the backup rollback\'s files before the snapshot, moves nothing when one is held, and releases it when the route answers', async () => {
    mockTier('paid');
    const { DataRestoreFenceError } = await import('../helpers/dataRestoreFenceError');
    mockGetBackupInfo.mockResolvedValue({ exists: true, timestamp: Date.now() });
    mockSnapshotStackFiles.mockClear();
    mockRestoreStackFiles.mockClear();
    mockDeployStack.mockClear();
    mockAdmitStackFileWork.mockClear();
    mockAdmitStackFileWork.mockRejectedValueOnce(new DataRestoreFenceError('/srv/data', 'browse', 'directory'));
    const refused = await request(app).post('/api/stacks/web/rollback').set('Cookie', authCookie);
    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({ code: 'data_restore', failureClass: 'pre_mutation' });
    expect(mockSnapshotStackFiles).not.toHaveBeenCalled();
    expect(mockRestoreStackFiles).not.toHaveBeenCalled();
    expect(mockDeployStack).not.toHaveBeenCalled();

    // Admitted: held through the snapshot, the restore and the deploy, then released.
    leaseReleased.mockClear();
    mockSnapshotStackFiles.mockResolvedValue({ adoptKept: () => undefined, recordRestored: async () => {}, revert: vi.fn().mockResolvedValue(undefined) });
    let releasedDuringDeploy: boolean | null = null;
    mockDeployStack.mockImplementationOnce(async () => {
      releasedDuringDeploy = leaseReleased.mock.calls.length > 0;
    });
    const ok = await request(app).post('/api/stacks/web/rollback').set('Cookie', authCookie);
    expect(ok.status).toBe(200);
    expect(releasedDuringDeploy).toBe(false);
    expect(mockAdmitStackFileWork.mock.invocationCallOrder[1]).toBeLessThan(mockSnapshotStackFiles.mock.invocationCallOrder[0]);
    expect(leaseReleased).toHaveBeenCalledTimes(1);
  });

  it('puts the restored backup files back and answers 409 data_restore when the deploy is refused', async () => {
    mockTier('paid');
    const { DataRestoreFenceError } = await import('../helpers/dataRestoreFenceError');
    const revert = vi.fn().mockResolvedValue(undefined);
    mockSnapshotStackFiles.mockResolvedValue({ adoptKept: () => undefined, recordRestored: async () => {}, revert });
    mockDeployStack.mockRejectedValueOnce(new DataRestoreFenceError('/srv/data', 'browse', 'directory'));
    const errors = vi.spyOn(console, 'error');
    const res = await request(app).post('/api/stacks/web/rollback').set('Cookie', authCookie);
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ code: 'data_restore', failureClass: 'pre_mutation' });
    expect(revert).toHaveBeenCalledTimes(1);
    expect(errors.mock.calls.filter(([first]) => String(first).includes('Rollback failed'))).toEqual([]);
    errors.mockRestore();

    // A revert that fails leaves restored files in place: the answer says something moved.
    revert.mockReset().mockRejectedValue(new Error('disk full'));
    mockDeployStack.mockRejectedValueOnce(new DataRestoreFenceError('/srv/data', 'browse', 'directory'));
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const mixed = await request(app).post('/api/stacks/web/rollback').set('Cookie', authCookie);
    expect(mixed.status).toBe(409);
    expect(mixed.body).toMatchObject({ code: 'data_restore', failureClass: 'post_mutation' });
  });
});

describe('Rollback notifications (M-2)', () => {
  it('dispatches a success notification when a rollback completes', async () => {
    mockTier('paid');
    mockDeployStack.mockResolvedValue({ recoveryId: null, deployedGenerationId: null, gitopsOperationId: null });
    const { NotificationService } = await import('../services/NotificationService');
    const spy = vi.spyOn(NotificationService.getInstance(), 'dispatchAlert').mockResolvedValue({ persisted: true });

    const res = await request(app).post('/api/stacks/web/rollback').set('Cookie', authCookie);
    expect(res.status).toBe(200);
    await vi.waitFor(() =>
      expect(spy).toHaveBeenCalledWith(
        'info',
        'deploy_success',
        expect.stringMatching(/rolled back/i),
        expect.objectContaining({ stackName: 'web', actor: expect.any(String) }),
      ),
    );
  });

  it('dispatches a failure notification when a rollback fails', async () => {
    mockTier('paid');
    mockDeployStack.mockRejectedValueOnce(new Error('restore failed'));
    const { NotificationService } = await import('../services/NotificationService');
    const spy = vi.spyOn(NotificationService.getInstance(), 'dispatchAlert').mockResolvedValue({ persisted: true });

    const res = await request(app).post('/api/stacks/web/rollback').set('Cookie', authCookie);
    expect(res.status).toBe(500);
    await vi.waitFor(() =>
      expect(spy).toHaveBeenCalledWith(
        'error',
        'deploy_failure',
        expect.any(String),
        expect.objectContaining({ stackName: 'web', actor: expect.any(String) }),
      ),
    );
  });
});

describe('Rollback returns 404 when no backup exists', () => {
  it('does not touch compose when there is nothing to restore, and releases the lock', async () => {
    mockTier('paid');
    mockGetBackupInfo.mockResolvedValue({ exists: false, timestamp: null });

    const res = await request(app).post('/api/stacks/web/rollback').set('Cookie', authCookie);
    expect(res.status).toBe(404);
    expect(mockRestoreStackFiles).not.toHaveBeenCalled();
    expect(mockDeployStack).not.toHaveBeenCalled();

    // The 404 is an early return inside the try; the finally must still release
    // the lock so the stack is not wedged at 409 afterwards.
    mockGetBackupInfo.mockResolvedValue({ exists: true, timestamp: Date.now() });
    mockDeployStack.mockResolvedValue({ recoveryId: null, deployedGenerationId: null, gitopsOperationId: null });
    const next = await request(app).post('/api/stacks/web/rollback').set('Cookie', authCookie);
    expect(next.status).toBe(200);
  });
});

describe('Developer Mode logging matrix', () => {
  it('only emits rollback diagnostic logs when Developer Mode is enabled', async () => {
    mockTier('paid');
    mockDeployStack.mockResolvedValue({ recoveryId: null, deployedGenerationId: null, gitopsOperationId: null });
    const { DatabaseService } = await import('../services/DatabaseService');
    const db = DatabaseService.getInstance();
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    db.updateGlobalSetting('developer_mode', '0');
    const quiet = await request(app).post('/api/stacks/web/rollback').set('Cookie', authCookie);
    expect(quiet.status).toBe(200);
    expect(logSpy.mock.calls.flat().some(a => typeof a === 'string' && /Rollback initiated/i.test(a))).toBe(false);

    db.updateGlobalSetting('developer_mode', '1');
    const noisy = await request(app).post('/api/stacks/web/rollback').set('Cookie', authCookie);
    expect(noisy.status).toBe(200);
    expect(logSpy.mock.calls.flat().some(a => typeof a === 'string' && /Rollback initiated/i.test(a))).toBe(true);

    db.updateGlobalSetting('developer_mode', '0');
  });
});

describe('Deploy safety is available on every tier', () => {
  it('allows rollback on community', async () => {
    mockTier('community');
    mockGetBackupInfo.mockResolvedValue({ exists: true, timestamp: 1700000000000 });
    mockDeployStack.mockResolvedValue({ recoveryId: null, deployedGenerationId: null, gitopsOperationId: null });
    const res = await request(app).post('/api/stacks/web/rollback').set('Cookie', authCookie);
    expect(res.status).toBe(200);
    expect(mockDeployStack).toHaveBeenCalled();
  });

  it('returns backup metadata on community', async () => {
    mockTier('community');
    mockGetBackupInfo.mockResolvedValue({ exists: true, timestamp: 1700000000000 });
    const res = await request(app).get('/api/stacks/web/backup').set('Cookie', authCookie);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ exists: true, timestamp: 1700000000000 });
  });

  it('returns backup metadata on paid', async () => {
    mockTier('paid');
    mockGetBackupInfo.mockResolvedValue({ exists: true, timestamp: 1700000000000 });
    const res = await request(app).get('/api/stacks/web/backup').set('Cookie', authCookie);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ exists: true, timestamp: 1700000000000 });
  });
});
