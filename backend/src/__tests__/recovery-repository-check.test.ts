/**
 * The on-demand repository check: no point to name, the repository lock, the
 * same repository-wide evidence as a verification, and the v6 operation kind.
 *
 * The restic helper is faked: these cases prove the admission, the ending and
 * the recorded evidence, not restic itself.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import { randomUUID } from 'crypto';
import { setupTestDb, cleanupTestDb, loginAsTestAdmin, TEST_JWT_SECRET } from './helpers/setupTestDb';
import { PROXY_ROLE_HEADER } from '../services/license-headers';

let tmpDir: string;
let app: import('express').Express;
let adminCookie: string;
let nodeId: number;
let engine: typeof import('../services/recovery/operationRunner');
let repositories: typeof import('../services/recovery/repositories');
let operations: typeof import('../services/recovery/operations');
let points: typeof import('../services/recovery/recoveryPoints');
let recoveryDbModule: typeof import('../services/recovery/recoveryDb');
let redaction: typeof import('../services/recovery/redaction');

beforeAll(async () => {
  tmpDir = await setupTestDb();
  ({ app } = await import('../index'));
  engine = await import('../services/recovery/operationRunner');
  repositories = await import('../services/recovery/repositories');
  operations = await import('../services/recovery/operations');
  points = await import('../services/recovery/recoveryPoints');
  recoveryDbModule = await import('../services/recovery/recoveryDb');
  redaction = await import('../services/recovery/redaction');
  const { DatabaseService } = await import('../services/DatabaseService');
  nodeId = DatabaseService.getInstance().getDefaultNode()?.id ?? 1;
  adminCookie = await loginAsTestAdmin(app);
});

afterAll(() => cleanupTestDb(tmpDir));

beforeEach(async () => {
  await engine.RecoveryEngineService.getInstance(nodeId).whenIdleForTests();
  engine.RecoveryEngineService.resetForTests();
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
  delete process.env.SENCHO_RECOVERY_HELPER_IMAGE;
});

afterEach(() => {
  vi.restoreAllMocks();
  delete process.env.SENCHO_RECOVERY_HELPER_IMAGE;
});

function service() {
  return engine.RecoveryEngineService.getInstance(nodeId);
}

function seedRepository(): string {
  const repository = repositories.RecoveryRepositoryStore.getInstance().register({
    ownerNodeKey: 'docker-engine:check',
    kind: 'local_volume',
    locator: 'sencho-recovery-check-g1',
    failureDomain: 'same_failure_domain',
  });
  repositories.RecoveryRepositoryStore.getInstance().storeSecret(repository.id, 'check-secret');
  repositories.RecoveryRepositoryStore.getInstance().setFingerprint(repository.id, 'a'.repeat(64));
  repositories.RecoveryRepositoryStore.getInstance().setActive(repository.id);
  return repository.id;
}

function fakeHelper(run: (profile: string) => { exitCode: number; stderrTail: string; aborted: boolean; killed: boolean }) {
  const calls: string[] = [];
  service().setHelperRunnerForTests({
    run: async (spec: { profile: string }) => {
      calls.push(spec.profile);
      return run(spec.profile);
    },
  } as never);
  return calls;
}

const post = (body: Record<string, unknown> = {}) => request(app)
  .post('/api/recovery/repository/check')
  .set('Cookie', adminCookie)
  .send({ idempotencyKey: randomUUID(), ...body });

describe('POST /api/recovery/repository/check', () => {
  it('proves a repository that has no points, and records the check', async () => {
    seedRepository();
    service().markReadyForTests();
    fakeHelper(() => ({ exitCode: 0, stderrTail: '', aborted: false, killed: false }));

    const res = await post();
    expect(res.status).toBe(202);
    expect(res.body.operation.kind).toBe('repository_check');
    await service().whenIdleForTests();

    const polled = await request(app).get(`/api/recovery/operations/${res.body.operation.id}`).set('Cookie', adminCookie);
    expect(polled.body.operation.state).toBe('succeeded');
    expect(polled.body.result.repository.lastCheck).toMatchObject({ method: 'engine_check_metadata', result: 'verified' });
    expect(points.RecoveryPointStore.getInstance().listVerifications('no-such-point')).toEqual([]);
  });

  it('answers 200 with the same operation for a replay of the same key', async () => {
    seedRepository();
    service().markReadyForTests();
    fakeHelper(() => ({ exitCode: 0, stderrTail: '', aborted: false, killed: false }));
    const key = randomUUID();
    const first = await post({ idempotencyKey: key });
    await service().whenIdleForTests();
    const replay = await post({ idempotencyKey: key });
    expect(first.status).toBe(202);
    expect(replay.status).toBe(200);
    expect(replay.body.operation.id).toBe(first.body.operation.id);
  });

  it('ends failed with integrity_mismatch when the check finds damage', async () => {
    seedRepository();
    service().markReadyForTests();
    fakeHelper((profile) => ({
      exitCode: profile === 'check' ? 1 : 0, stderrTail: '', aborted: false, killed: false,
    }));
    const res = await post({ method: 'engine_check_read_data' });
    await service().whenIdleForTests();
    const polled = await request(app).get(`/api/recovery/operations/${res.body.operation.id}`).set('Cookie', adminCookie);
    expect(polled.body.operation).toMatchObject({ state: 'failed', errorClass: 'integrity_mismatch' });
    expect(polled.body.result.repository.lastCheck).toMatchObject({ method: 'engine_check_read_data', result: 'mismatch' });
  });

  it('ends failed with the helper error class when the check cannot run', async () => {
    seedRepository();
    service().markReadyForTests();
    service().setHelperRunnerForTests({
      run: async () => { throw new redaction.RecoveryError('node_error'); },
    } as never);
    const res = await post();
    await service().whenIdleForTests();
    const polled = await request(app).get(`/api/recovery/operations/${res.body.operation.id}`).set('Cookie', adminCookie);
    expect(polled.body.operation).toMatchObject({ state: 'failed', errorClass: 'node_error' });
    expect(polled.body.result.repository.lastCheck).toMatchObject({ result: 'error' });
  });

  it('answers 409 while a capture or retention run holds the repository lock, and admits the retry after it ends', async () => {
    const repositoryId = seedRepository();
    service().markReadyForTests();
    fakeHelper(() => ({ exitCode: 0, stderrTail: '', aborted: false, killed: false }));
    const store = operations.RecoveryOperationStore.getInstance();
    const holder = store.start({
      idempotencyKey: randomUUID(), kind: 'create_point', actor: 'admin', transport: 'local',
      requestDigest: engine.sha256Digest(['holder']),
    }).operation;
    store.markRunning(holder.id);
    store.acquireLock('repository', repositoryId, holder.id);

    const key = randomUUID();
    const refused = await post({ idempotencyKey: key });
    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({ errorClass: 'lock_held', code: 'LOCK_HELD' });

    store.finish(holder.id, { state: 'succeeded' });
    const retried = await post({ idempotencyKey: key });
    expect(retried.status).toBe(202);
  });

  it('runs for a person session and refuses the node_proxy transport at the session boundary', async () => {
    seedRepository();
    service().markReadyForTests();
    fakeHelper(() => ({ exitCode: 0, stderrTail: '', aborted: false, killed: false }));

    const local = await request(app)
      .post('/api/recovery/repository/check')
      .set('Cookie', adminCookie)
      .send({ idempotencyKey: randomUUID() });
    expect(local.status).toBe(202);
    expect(local.body.operation).toMatchObject({ kind: 'repository_check', transport: 'local' });
    await service().whenIdleForTests();

    const relayed = await request(app)
      .post('/api/recovery/repository/check')
      .set('Authorization', `Bearer ${jwt.sign({ scope: 'node_proxy' }, TEST_JWT_SECRET, { expiresIn: '1m' })}`)
      .set(PROXY_ROLE_HEADER, 'admin')
      .send({ idempotencyKey: randomUUID() });
    expect(relayed.status).toBe(403);
    expect(relayed.body.code).toBe('SESSION_REQUIRED');
  });

  it('answers 503 repository_unavailable when this node has no active repository', async () => {
    service().markReadyForTests();
    const res = await post();
    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({ errorClass: 'repository_unavailable', code: 'REPOSITORY_UNAVAILABLE' });
  });
});
