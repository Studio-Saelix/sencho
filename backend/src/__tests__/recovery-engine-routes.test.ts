/**
 * The recovery HTTP surface: who may see what, the error contract, and the
 * admission refusals that have to happen before an answer.
 *
 * The engine is closed here (boot has not finished), so the mutating routes are
 * exercised for their gates rather than for a capture; the capture flows are in
 * the operation-runner tests.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import request from 'supertest';
import { randomUUID } from 'crypto';
import fs from 'fs';
import path from 'path';
import { setupTestDb, cleanupTestDb, loginAsTestAdmin } from './helpers/setupTestDb';
import { ROOT_COVERAGE_FRESHNESS_MS } from '../services/recovery/types';

vi.mock('../services/ComposeService', () => ({
  ComposeService: {
    getInstance: () => ({
      renderConfig: async (stackName: string) => ({
        rendered: JSON.stringify({
          name: stackName,
          services: { web: { name: 'web', image: 'nginx', storageMounts: [] } },
          networks: {},
          volumes: {},
        }),
        stderr: '',
        timedOut: false,
      }),
    }),
  },
}));

let tmpDir: string;
let app: import('express').Express;
let adminCookie: string;
let viewerCookie: string;
let engine: typeof import('../services/recovery/operationRunner');
let repositories: typeof import('../services/recovery/repositories');
let points: typeof import('../services/recovery/recoveryPoints');
let identityStore: typeof import('../services/recovery/storageIdentity');
let operations: typeof import('../services/recovery/operations');
let recoveryDbModule: typeof import('../services/recovery/recoveryDb');
let capability: typeof import('../services/recovery/capability');
let DatabaseService: typeof import('../services/DatabaseService').DatabaseService;
let nodeId: number;

const VIEWER = 'viewer-recovery';
const VIEWER_PASS = 'viewer-pass-123';

function service() {
  return engine.RecoveryEngineService.getInstance(nodeId);
}

/**
 * The route reads its descriptor through the capability registry, which is what
 * production registers at startup. Registering here keeps the projection tests
 * about the route rather than about startup.
 */
async function registerEngine(): Promise<void> {
  const instance = service();
  capability.registerBackupEngine({
    engineId: 'test',
    contractVersion: 1,
    storageKinds: ['named_volume'],
    probe: async () => ({ engineId: 'test', build: 'test', usable: true }),
    createPoint: async () => ({ ok: false, errorClass: 'internal' }),
    verifyPoint: async () => ({ ok: false, errorClass: 'internal' }),
    restore: async () => ({ ok: false, errorClass: 'internal' }),
  } as never, () => instance.health());
}

/** A Docker controller with the named volumes and no containers. */
async function stubDocker(
  volumeNames: string[] = [],
  labels: Record<string, Record<string, string>> = {},
  containers: Array<Record<string, unknown>> = [],
): Promise<void> {
  const DockerController = (await import('../services/DockerController')).default;
  const createdAt = new Date().toISOString();
  vi.spyOn(DockerController.prototype, 'getDocker').mockReturnValue({
    info: async () => ({ ID: 'engine-routes' }),
    listVolumes: async () => ({
      Volumes: volumeNames.map((Name) => ({ Name, Driver: 'local', Labels: labels[Name] ?? {}, CreatedAt: createdAt })),
    }),
    listContainers: async () => containers,
    getVolume: (name: string) => ({
      inspect: async () => {
        if (!volumeNames.includes(name)) {
          throw Object.assign(new Error('no such volume'), { statusCode: 404 });
        }
        return { Name: name, Driver: 'local', Labels: labels[name] ?? {}, CreatedAt: createdAt };
      },
    }),
    getImage: () => ({ inspect: async () => ({ Id: 'sha256:helper' }) }),
  } as unknown as import('dockerode'));
}

beforeAll(async () => {
  tmpDir = await setupTestDb();
  const index = await import('../index');
  app = index.app;
  DatabaseService = (await import('../services/DatabaseService')).DatabaseService;
  engine = await import('../services/recovery/operationRunner');
  repositories = await import('../services/recovery/repositories');
  points = await import('../services/recovery/recoveryPoints');
  identityStore = await import('../services/recovery/storageIdentity');
  operations = await import('../services/recovery/operations');
  recoveryDbModule = await import('../services/recovery/recoveryDb');
  capability = await import('../services/recovery/capability');
  nodeId = DatabaseService.getInstance().getDefaultNode()?.id ?? 1;
  adminCookie = await loginAsTestAdmin(app);
  const bcrypt = (await import('bcrypt')).default;
  DatabaseService.getInstance().addUser({
    username: VIEWER, password_hash: await bcrypt.hash(VIEWER_PASS, 1), role: 'viewer',
  });
  const login = await request(app).post('/api/auth/login').send({ username: VIEWER, password: VIEWER_PASS });
  expect(login.status).toBe(200);
  const cookies = login.headers['set-cookie'];
  viewerCookie = Array.isArray(cookies) ? cookies.join('; ') : String(cookies ?? '');
});

afterAll(async () => {
  await cleanupTestDb(tmpDir);
});

beforeEach(async () => {
  // A previous case's admitted operation may still be running; settle it before
  // the tables it reads are cleared.
  await engine.RecoveryEngineService.getInstance(nodeId).whenIdleForTests();
  engine.RecoveryEngineService.resetForTests();
  capability.resetBackupEnginesForTests();
  vi.restoreAllMocks();
  const db = recoveryDbModule.recoveryDb();
  for (const table of [
    'recovery_restore_fence_members', 'recovery_restore_intents', 'recovery_repository_checks', 'recovery_locks',
    'recovery_operations', 'recovery_point_verifications', 'recovery_point_holds', 'recovery_points',
    'recovery_repositories',
    'recovery_storage_dependents', 'recovery_storage_identities',
  ]) {
    db.prepare(`DELETE FROM ${table}`).run();
  }
  db.prepare("DELETE FROM system_state WHERE key = 'recovery_active_repository_id'").run();
});

/** A signed-in cookie for a new user holding `role` globally. */
async function loginNewUser(username: string, role: 'viewer' | 'node-admin'): Promise<{ cookie: string; userId: number }> {
  const bcrypt = (await import('bcrypt')).default;
  const db = DatabaseService.getInstance();
  db.addUser({ username, password_hash: await bcrypt.hash('scoped-pass-123', 1), role });
  const login = await request(app).post('/api/auth/login').send({ username, password: 'scoped-pass-123' });
  expect(login.status).toBe(200);
  const cookies = login.headers['set-cookie'];
  return {
    cookie: Array.isArray(cookies) ? cookies.join('; ') : String(cookies ?? ''),
    userId: db.getUserByUsername(username)!.id,
  };
}

function seedRepository(): string {
  const repository = repositories.RecoveryRepositoryStore.getInstance().register({
    ownerNodeKey: 'docker-engine:routes',
    kind: 'local_volume',
    locator: 'sencho-recovery-routes-g1',
    failureDomain: 'same_failure_domain',
  });
  repositories.RecoveryRepositoryStore.getInstance().storeSecret(repository.id, 'password');
  repositories.RecoveryRepositoryStore.getInstance().setFingerprint(repository.id, 'a'.repeat(32));
  repositories.RecoveryRepositoryStore.getInstance().setActive(repository.id);
  return repository.id;
}

async function seedPoint(): Promise<string> {
  const repositoryId = seedRepository();
  const storage = identityStore.StorageIdentityStore.getInstance().observe({
    ownerNodeKey: 'docker-engine:routes',
    kind: 'named_volume',
    locator: 'app_data',
    generationToken: 't1',
    dependents: [],
  });
  const point = points.RecoveryPointStore.getInstance().begin({
    kind: 'root',
    storageId: storage.id,
    expectedGenerationToken: 't1',
    repositoryId,
    trigger: 'manual',
    actor: 'admin',
    sourceOperationId: 'op-src',
    sourceNodeKey: 'docker-engine:routes',
    engineId: 'restic',
  });
  points.RecoveryPointStore.getInstance().finalize(point.id, {
    status: 'succeeded',
    evidence: { snapshotId: 'snap', capture: { fileCount: 1, byteCount: 1, skippedCount: 0 }, exclusions: [], consistency: 'unknown' },
  });
  return point.id;
}

describe('GET /api/recovery/node', () => {
  it('needs a signed-in caller', async () => {
    expect((await request(app).get('/api/recovery/node')).status).toBe(401);
  });
});

describe('GET /api/recovery/repository', () => {
  it('gives a stack reader the verdict but not the repository identity', async () => {
    seedRepository();
    service().markReadyForTests();
    await registerEngine();
    const res = await request(app).get('/api/recovery/repository').set('Cookie', viewerCookie);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      health: 'available',
      failureDomain: 'same_failure_domain',
      initialized: true,
    });
    expect(typeof res.body.warning).toBe('string');
    expect(res.body.warning).toContain('not an off-host copy');
    // Configuration facts are for system:settings only.
    expect(res.body.repository).toBeUndefined();
    expect(JSON.stringify(res.body)).not.toContain('sencho-recovery-routes-g1');
    expect(JSON.stringify(res.body)).not.toContain('password');
  });

  it('gives an administrator the locator, the fingerprint and the last check', async () => {
    const repositoryId = seedRepository();
    service().markReadyForTests();
    await registerEngine();
    points.RecoveryPointStore.getInstance().recordVerificationForRepository(
      repositoryId, 'engine_check_metadata', 'verified', null,
    );
    const res = await request(app).get('/api/recovery/repository').set('Cookie', adminCookie);
    expect(res.status).toBe(200);
    expect(res.body.repository).toMatchObject({
      locator: 'sencho-recovery-routes-g1',
      fingerprint: 'a'.repeat(32),
      secretState: 'stored',
      lastCheck: { result: 'verified' },
    });
    expect(JSON.stringify(res.body)).not.toContain('enc:');
  });
});

describe('POST /api/recovery/repository', () => {
  it('needs system:settings', async () => {
    const res = await request(app).post('/api/recovery/repository').set('Cookie', viewerCookie)
      .send({ idempotencyKey: randomUUID() });
    expect(res.status).toBe(403);
  });

  it('answers 503 with the boot reason while the engine is still starting', async () => {
    const res = await request(app).post('/api/recovery/repository').set('Cookie', adminCookie)
      .send({ idempotencyKey: randomUUID() });
    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({
      errorClass: 'capability_unavailable',
      code: 'CAPABILITY_UNAVAILABLE',
      reason: 'engine_starting',
    });
  });

  it('rejects a body without an idempotency key', async () => {
    service().markReadyForTests();
    const res = await request(app).post('/api/recovery/repository').set('Cookie', adminCookie).send({});
    expect(res.status).toBe(400);
    expect(res.body.errorClass).toBe('invalid_request');
  });
});

describe('the log line for an unexpected failure', () => {
  it('carries no control character from the method or the path', async () => {
    const { logInternalFailure } = await import('../routes/recovery');
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    logInternalFailure('PO\nST', '/api/recovery/x\r\n[forged] line\u001b[31m', new Error('boom'));
    const printed = spy.mock.calls[0].map(String).join(' ');
    expect(printed).not.toMatch(/[\x00-\x1F\x7F]/);
    expect(printed).toContain('POST');
    expect(printed).toContain('/api/recovery/x[forged] line[31m');
  });

  it('is what a handler that throws an unclassified error logs', async () => {
    service().markReadyForTests();
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(engine.RecoveryEngineService.prototype, 'admitRepositoryInit').mockRejectedValue(new Error('unexpected'));
    const res = await request(app).post('/api/recovery/repository').set('Cookie', adminCookie)
      .send({ idempotencyKey: randomUUID() });
    expect(res.status).toBe(500);
    expect(spy.mock.calls.some((call) => String(call[0]).startsWith('Recovery: %s %s failed:')
      && call[1] === 'POST' && call[2] === '/repository')).toBe(true);
  });
});

describe('POST /api/recovery/storage/points', () => {
  it('needs protect access, so a viewer is refused', async () => {
    seedRepository();
    service().markReadyForTests();
    await stubDocker(['app_data']);
    const res = await request(app).post('/api/recovery/storage/points').set('Cookie', viewerCookie)
      .send({ volumeName: 'app_data', idempotencyKey: randomUUID() });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('PERMISSION_DENIED');
    // A denial never names a stack.
    expect(JSON.stringify(res.body)).not.toContain('stack');
  });

  it('admits a capture with the failure domain and the warning sentence', async () => {
    seedRepository();
    service().markReadyForTests();
    await stubDocker(['app_data']);
    await registerEngine();
    service().setHelperRunnerForTests({
      run: async (spec: { profile: string; onStdoutLine?: (line: string) => void }) => {
        if (spec.profile === 'probe' && spec.onStdoutLine) {
          spec.onStdoutLine(JSON.stringify({ dev: 1, ino: 2, uid: 0, gid: 0, mode: 16877 }));
          return { exitCode: 0, stderrTail: '', aborted: false, killed: false };
        }
        return { exitCode: 1, stderrTail: '', aborted: false, killed: false };
      },
      removeForeignEpochHelpers: async () => 0,
      countForeignEpochHelpers: async () => 0,
    } as never);
    engine.RecoveryEngineService.setEngineFactoryForTests(() => ({
      engineId: 'fake',
      contractVersion: 1,
      storageKinds: ['named_volume'],
      probe: async () => ({ engineId: 'fake', build: 'test', usable: true }),
      createPoint: async () => ({
        ok: true as const,
        evidence: {
          snapshotId: 'snap-route',
          capture: { fileCount: 1, byteCount: 1, skippedCount: 0 },
          exclusions: [],
          consistency: 'crash_consistent_stopped',
        },
      }),
      verifyPoint: async () => ({ ok: true as const, evidence: { result: 'verified' } }),
      restore: async () => ({ ok: false as const, errorClass: 'internal' }),
    }) as never);

    const res = await request(app).post('/api/recovery/storage/points').set('Cookie', adminCookie)
      .send({ volumeName: 'app_data', idempotencyKey: randomUUID() });
    expect(res.status).toBe(202);
    expect(res.body).toMatchObject({
      failureDomain: 'same_failure_domain',
      warning: expect.stringContaining('not an off-host copy'),
    });
    expect(res.body.operation.kind).toBe('create_point');
    await service().whenIdleForTests();
    const polled = await request(app).get(`/api/recovery/operations/${res.body.operation.id}`)
      .set('Cookie', adminCookie);
    expect(polled.body.operation.state).toBe('succeeded');
    expect(polled.body.result.point.status).toBe('succeeded');
  });

  it('answers 503 before boot finishes, even for an administrator', async () => {
    const res = await request(app).post('/api/recovery/storage/points').set('Cookie', adminCookie)
      .send({ volumeName: 'app_data', idempotencyKey: randomUUID() });
    expect(res.status).toBe(503);
    expect(res.body.reason).toBe('engine_starting');
  });
});

describe('POST /api/recovery/points/:id/restore', () => {
  it('refuses a target name Sencho reserves', async () => {
    service().markReadyForTests();
    const pointId = await seedPoint();
    const res = await request(app).post(`/api/recovery/points/${pointId}/restore`).set('Cookie', adminCookie)
      .send({ targetVolumeName: 'sencho-recovery-abc-g1', idempotencyKey: randomUUID() });
    expect(res.status).toBe(400);
    expect(res.body.errorClass).toBe('invalid_request');
  });

  it('refuses a reserved secret volume name as the new volume', async () => {
    service().markReadyForTests();
    const pointId = await seedPoint();
    const res = await request(app).post(`/api/recovery/points/${pointId}/restore`).set('Cookie', adminCookie)
      .send({ targetVolumeName: 'sencho_edge_secret', idempotencyKey: randomUUID() });
    expect(res.status).toBe(400);
    expect(res.body.errorClass).toBe('invalid_request');
    expect(JSON.stringify(res.body)).toMatch(/reserved for a secret/);
  });

  it('refuses a mode this release does not implement', async () => {
    service().markReadyForTests();
    const pointId = await seedPoint();
    for (const targetMode of ['new_path', 'staged_overwrite'] as const) {
      const res = await request(app).post(`/api/recovery/points/${pointId}/restore`).set('Cookie', adminCookie)
        .send({ targetVolumeName: 'fresh_target', targetMode, idempotencyKey: randomUUID() });
      expect(res.status, targetMode).toBe(400);
      expect(res.body.errorClass, targetMode).toBe('invalid_request');
    }
  });

  it('refuses a target that already exists, leaving it untouched', async () => {
    service().markReadyForTests();
    const pointId = await seedPoint();
    // Authorization runs before the target is looked at, so the stub answers the
    // dependents reads too.
    await stubDocker(['existing']);
    const res = await request(app).post(`/api/recovery/points/${pointId}/restore`).set('Cookie', adminCookie)
      .send({ targetVolumeName: 'existing', idempotencyKey: randomUUID() });
    expect(res.status).toBe(400);
    expect(res.body.errorClass).toBe('invalid_request');
  });
});

describe('restore replay', () => {
  it('returns the operation an earlier request made, even after it created the target', async () => {
    seedRepository();
    service().markReadyForTests();
    await stubDocker(['app_data']);
    await registerEngine();
    service().setHelperRunnerForTests({
      run: async (spec: { profile: string; onStdoutLine?: (line: string) => void }) => {
        if (spec.profile === 'probe' && spec.onStdoutLine) {
          spec.onStdoutLine(JSON.stringify({ dev: 1, ino: 2, uid: 0, gid: 0, mode: 16877 }));
        }
        return { exitCode: 0, stderrTail: '', aborted: false, killed: false };
      },
      removeForeignEpochHelpers: async () => 0,
      countForeignEpochHelpers: async () => 0,
    } as never);
    engine.RecoveryEngineService.setEngineFactoryForTests(() => ({
      engineId: 'fake',
      contractVersion: 1,
      storageKinds: ['named_volume'],
      probe: async () => ({ engineId: 'fake', build: 'test', usable: true }),
      createPoint: async () => ({ ok: false as const, errorClass: 'internal' }),
      verifyPoint: async () => ({ ok: false as const, errorClass: 'internal' }),
      restore: async () => ({
        ok: true as const,
        evidence: { filesRestored: 1, bytesRestored: 1, verified: true },
      }),
    }) as never);

    const storage = identityStore.StorageIdentityStore.getInstance().observe({
      ownerNodeKey: 'docker-engine:engine-routes',
      kind: 'named_volume',
      locator: 'app_data',
      generationToken: 'tok',
      dependents: [],
    });
    const point = points.RecoveryPointStore.getInstance().begin({
      kind: 'root',
      storageId: storage.id,
      expectedGenerationToken: 'tok',
      repositoryId: repositories.RecoveryRepositoryStore.getInstance().getActive()?.id ?? '',
      trigger: 'manual',
      actor: 'admin',
      sourceOperationId: 'op-src',
      sourceNodeKey: 'docker-engine:engine-routes',
      engineId: 'restic',
    });
    points.RecoveryPointStore.getInstance().finalize(point.id, {
      status: 'succeeded',
      evidence: { snapshotId: 'snap', capture: { fileCount: 1, byteCount: 1, skippedCount: 0 }, exclusions: [], consistency: 'unknown' },
    });

    const key = randomUUID();
    const first = await request(app).post(`/api/recovery/points/${point.id}/restore`).set('Cookie', adminCookie)
      .send({ targetVolumeName: 'fresh_target', idempotencyKey: key });
    expect(first.status).toBe(202);

    // The retry happens after the first attempt created the volume, which is
    // exactly when the target-existence check would otherwise answer 400.
    const replay = await request(app).post(`/api/recovery/points/${point.id}/restore`).set('Cookie', adminCookie)
      .send({ targetVolumeName: 'fresh_target', idempotencyKey: key });
    expect(replay.status).toBe(200);
    expect(replay.body.operation.id).toBe(first.body.operation.id);
    await service().whenIdleForTests();
  });
});

describe('GET /api/recovery/operations/:id', () => {
  it('keeps a repository_init operation on system:settings', async () => {
    const operation = operations.RecoveryOperationStore.getInstance().start({
      idempotencyKey: randomUUID(),
      kind: 'repository_init',
      actor: 'admin',
      transport: 'local',
      requestDigest: engine.sha256Digest(['repository_init', 'provision']),
    });
    const viewer = await request(app).get(`/api/recovery/operations/${operation.operation.id}`).set('Cookie', viewerCookie);
    expect(viewer.status).toBe(403);
    const admin = await request(app).get(`/api/recovery/operations/${operation.operation.id}`).set('Cookie', adminCookie);
    expect(admin.status).toBe(200);
    expect(admin.body.operation.kind).toBe('repository_init');
  });

  it('answers invalid_request for an operation that does not exist', async () => {
    const res = await request(app).get(`/api/recovery/operations/${randomUUID()}`).set('Cookie', adminCookie);
    expect(res.status).toBe(400);
  });

  it('refuses to cancel a repository_init operation', async () => {
    const operation = operations.RecoveryOperationStore.getInstance().start({
      idempotencyKey: randomUUID(),
      kind: 'repository_init',
      actor: 'admin',
      transport: 'local',
      requestDigest: engine.sha256Digest(['repository_init', 'provision']),
    });
    const res = await request(app).post(`/api/recovery/operations/${operation.operation.id}/cancel`).set('Cookie', adminCookie);
    expect(res.status).toBe(409);
    expect(res.body.errorClass).toBe('not_cancellable');
    expect(res.body.code).toBe('NOT_CANCELLABLE');
    // A repository operation is not a restore, and the answer must not say it is.
    expect(res.body.error).toMatch(/repository provisioning/i);
    expect(res.body.error).not.toMatch(/restore/i);
  });
});

describe('an id or state is not reported to a caller who may not act on it', () => {
  // The viewer holds stack:read only. Every case compares what that caller is told
  // for a record that exists with what it is told for one that does not: the two
  // must be the same refusal, and the administrator still gets the specific answer.
  const unknown = () => randomUUID();

  function repositoryOperation(): string {
    return operations.RecoveryOperationStore.getInstance().start({
      idempotencyKey: randomUUID(),
      kind: 'repository_init',
      actor: 'admin',
      transport: 'local',
      requestDigest: engine.sha256Digest(['repository_init', 'provision']),
    }).operation.id;
  }

  function pendingPointId(): string {
    const repositoryId = seedRepository();
    const storage = identityStore.StorageIdentityStore.getInstance().observe({
      ownerNodeKey: 'docker-engine:routes',
      kind: 'named_volume',
      locator: 'app_data',
      generationToken: 't1',
      dependents: [],
    });
    return points.RecoveryPointStore.getInstance().begin({
      kind: 'root',
      storageId: storage.id,
      expectedGenerationToken: 't1',
      repositoryId,
      trigger: 'manual',
      actor: 'admin',
      sourceOperationId: 'op-pending',
      sourceNodeKey: 'docker-engine:routes',
      engineId: 'restic',
    }).id;
  }

  it('answers the same 403 for an existing and an unknown operation id on a read', async () => {
    const existing = await request(app).get(`/api/recovery/operations/${repositoryOperation()}`).set('Cookie', viewerCookie);
    const missing = await request(app).get(`/api/recovery/operations/${unknown()}`).set('Cookie', viewerCookie);
    expect(existing.status).toBe(403);
    expect(missing.status).toBe(403);
    expect(missing.body).toEqual(existing.body);
    expect((await request(app).get(`/api/recovery/operations/${unknown()}`).set('Cookie', adminCookie)).status).toBe(400);
  });

  it('checks access before state on a cancel, for an existing and an unknown operation id', async () => {
    const operationId = repositoryOperation();
    const existing = await request(app).post(`/api/recovery/operations/${operationId}/cancel`).set('Cookie', viewerCookie);
    const missing = await request(app).post(`/api/recovery/operations/${unknown()}/cancel`).set('Cookie', viewerCookie);
    expect(existing.status).toBe(403);
    expect(existing.body.reason).toBeUndefined();
    expect(missing.status).toBe(403);
    expect(missing.body).toEqual(existing.body);

    // The administrator still gets the state answer, and the unknown id its 400.
    const admin = await request(app).post(`/api/recovery/operations/${operationId}/cancel`).set('Cookie', adminCookie);
    expect(admin.status).toBe(409);
    expect(admin.body.errorClass).toBe('not_cancellable');
    const adminMissing = await request(app).post(`/api/recovery/operations/${unknown()}/cancel`).set('Cookie', adminCookie);
    expect(adminMissing.status).toBe(400);
    expect(adminMissing.body.reason).toBeUndefined();
  });

  it('holds a caller with stack:edit but not system:settings to configure for repository and unknown operations', async () => {
    // Without system:settings this caller could be told apart from an administrator
    // by the answer for an id no record has, because a repository operation needs it.
    const editor = await loginNewUser('editor-no-settings', 'node-admin');
    const operationId = repositoryOperation();
    const send = (id: string, cookie: string) => request(app)
      .post(`/api/recovery/operations/${id}/cancel`).set('Cookie', cookie);
    const existing = await send(operationId, editor.cookie);
    const missing = await send(unknown(), editor.cookie);
    expect(existing.status).toBe(403);
    expect(missing.status).toBe(403);
    expect(missing.body).toEqual(existing.body);
    const read = await request(app).get(`/api/recovery/operations/${unknown()}`).set('Cookie', editor.cookie);
    expect(read.status).toBe(403);
    expect((await send(unknown(), adminCookie)).status).toBe(400);
  });

  it('lets a caller who can read every stack tell a known storage id from an unknown one', async () => {
    const pointId = pendingPointId();
    const storageId = points.RecoveryPointStore.getInstance().get(pointId)!.storageId;
    // A volume that only has its historical point is detached storage, so this
    // is the administrator's answer, not a stack reader's.
    const existing = await request(app).get(`/api/recovery/storage/${storageId}/points`).set('Cookie', adminCookie);
    const missing = await request(app).get(`/api/recovery/storage/${unknown()}/points`).set('Cookie', adminCookie);
    // The administrator reads every stack, so it may learn that an id is unknown;
    // the next case removes that access and shows the two answers merge.
    expect(existing.status).toBe(200);
    expect(missing.status).toBe(400);
  });

  it('refuses an unknown storage id to a caller without read access, exactly as a denied one', async () => {
    const pointId = pendingPointId();
    const storageId = points.RecoveryPointStore.getInstance().get(pointId)!.storageId;
    const { ROLE_PERMISSIONS } = await import('../middleware/permissions');
    const original = [...ROLE_PERMISSIONS.viewer];
    ROLE_PERMISSIONS.viewer.splice(0, ROLE_PERMISSIONS.viewer.length, ...original.filter((a) => a !== 'stack:read'));
    try {
      const existing = await request(app).get(`/api/recovery/storage/${storageId}/points`).set('Cookie', viewerCookie);
      const missing = await request(app).get(`/api/recovery/storage/${unknown()}/points`).set('Cookie', viewerCookie);
      expect(existing.status).toBe(403);
      expect(missing.status).toBe(403);
      expect(missing.body).toEqual(existing.body);
    } finally {
      ROLE_PERMISSIONS.viewer.splice(0, ROLE_PERMISSIONS.viewer.length, ...original);
    }
  });

  it('answers the same 403 for an existing and an unknown point on verify, whatever the point\'s state', async () => {
    service().markReadyForTests();
    const pending = pendingPointId();
    const send = (pointId: string, cookie: string) => request(app).post(`/api/recovery/points/${pointId}/verify`)
      .set('Cookie', cookie).send({ idempotencyKey: randomUUID() });
    const existing = await send(pending, viewerCookie);
    const missing = await send(unknown(), viewerCookie);
    expect(existing.status).toBe(403);
    expect(missing.status).toBe(403);
    expect(missing.body).toEqual(existing.body);
    // The administrator is told the specific reason: a pending point cannot be verified.
    expect((await send(pending, adminCookie)).status).toBe(400);
    expect((await send(unknown(), adminCookie)).status).toBe(400);
  });

  it('answers the same 403 for an existing and an unknown point on restore, without reporting whether the target exists', async () => {
    service().markReadyForTests();
    const pointId = await seedPoint();
    await stubDocker(['existing_target']);
    const send = (id: string, targetVolumeName: string, cookie: string) => request(app)
      .post(`/api/recovery/points/${id}/restore`).set('Cookie', cookie)
      .send({ targetVolumeName, idempotencyKey: randomUUID() });

    const existingTarget = await send(pointId, 'existing_target', viewerCookie);
    const freeTarget = await send(pointId, 'free_target', viewerCookie);
    const unknownPoint = await send(unknown(), 'free_target', viewerCookie);
    for (const res of [existingTarget, freeTarget, unknownPoint]) expect(res.status).toBe(403);
    expect(existingTarget.body).toEqual(freeTarget.body);
    expect(unknownPoint.body).toEqual(freeTarget.body);

    // The administrator still gets the specific refusal for a target that exists.
    const admin = await send(pointId, 'existing_target', adminCookie);
    expect(admin.status).toBe(400);
    expect(admin.body.errorClass).toBe('invalid_request');
  });

  it('answers the same 403 for an unknown, an ineligible and an eligible volume on create-point', async () => {
    service().markReadyForTests();
    seedRepository();
    // The reserved volume exists, so it is the ineligible-but-present case; the
    // other two reach the lookup that finds no volume at all.
    await stubDocker(['app_data', 'sencho-recovery-abc-g1']);
    const send = (volumeName: string, cookie: string) => request(app).post('/api/recovery/storage/points')
      .set('Cookie', cookie).send({ volumeName, idempotencyKey: randomUUID() });
    const eligible = await send('app_data', viewerCookie);
    const missing = await send('no_such_volume', viewerCookie);
    const reserved = await send('sencho-recovery-abc-g1', viewerCookie);
    for (const res of [eligible, missing, reserved]) expect(res.status).toBe(403);
    expect(missing.body).toEqual(eligible.body);
    expect(reserved.body).toEqual(eligible.body);
    expect((await send('no_such_volume', adminCookie)).status).toBe(400);
    expect((await send('sencho-recovery-abc-g1', adminCookie)).status).toBe(400);
  });

  it('keeps the specific 400 for a caller who may protect the stack that uses an ineligible volume', async () => {
    service().markReadyForTests();
    seedRepository();
    const stackDir = path.join(process.env.COMPOSE_DIR!, 'alpha');
    fs.mkdirSync(stackDir, { recursive: true });
    fs.writeFileSync(path.join(stackDir, 'compose.yaml'), 'services:\n  web:\n    image: nginx\n');
    const ineligible = 'sencho-recovery-alpha-scoped-g1';
    // A running container mounts the ineligible volume, so the stack is a
    // current dependent and a caller who may protect it gets the specific 400.
    await stubDocker([ineligible], { [ineligible]: { 'com.docker.compose.project': 'alpha' } }, [{
      Labels: { 'com.docker.compose.project': 'alpha', 'com.docker.compose.service': 'web' },
      Mounts: [{ Type: 'volume', Name: ineligible }],
    }]);
    const scoped = await loginNewUser('scoped-alpha', 'viewer');
    DatabaseService.getInstance().addRoleAssignment({
      user_id: scoped.userId, role: 'node-admin', resource_type: 'stack', resource_id: 'alpha', node_id: nodeId,
    });
    const send = (cookie: string) => request(app).post('/api/recovery/storage/points')
      .set('Cookie', cookie).send({ volumeName: ineligible, idempotencyKey: randomUUID() });

    const scopedRes = await send(scoped.cookie);
    expect(scopedRes.status).toBe(400);
    expect(scopedRes.body.errorClass).toBe('invalid_request');
    expect((await send(viewerCookie)).status).toBe(403);
  });

  it('refuses a stack-scoped caller when only the volume label names the stack', async () => {
    // A removed stack left this volume and its project label behind. A stack
    // that reuses the name must not learn whether the volume exists, so the
    // answer is the generic refusal, not the specific ineligible-volume 400.
    service().markReadyForTests();
    seedRepository();
    const stackDir = path.join(process.env.COMPOSE_DIR!, 'beta');
    fs.mkdirSync(stackDir, { recursive: true });
    fs.writeFileSync(path.join(stackDir, 'compose.yaml'), 'services:\n  web:\n    image: nginx\n');
    const ineligible = 'sencho-recovery-beta-scoped-g2';
    await stubDocker([ineligible], { [ineligible]: { 'com.docker.compose.project': 'beta' } });
    const scoped = await loginNewUser('scoped-beta', 'viewer');
    DatabaseService.getInstance().addRoleAssignment({
      user_id: scoped.userId, role: 'node-admin', resource_type: 'stack', resource_id: 'beta', node_id: nodeId,
    });
    const send = (cookie: string) => request(app).post('/api/recovery/storage/points')
      .set('Cookie', cookie).send({ volumeName: ineligible, idempotencyKey: randomUUID() });

    const scopedRes = await send(scoped.cookie);
    expect(scopedRes.status).toBe(403);
    expect(scopedRes.body.errorClass).not.toBe('invalid_request');
    expect((await send(viewerCookie)).status).toBe(403);
  });

  it('answers the same 403 for a known and an unknown storage key when releasing a stale lock', async () => {
    const pointId = pendingPointId();
    const storageKey = identityStore.StorageIdentityStore.getInstance()
      .getById(points.RecoveryPointStore.getInstance().get(pointId)!.storageId)!.storageKey;
    const send = (resourceKey: string, cookie: string) => request(app).post('/api/recovery/locks/release')
      .set('Cookie', cookie).send({ scope: 'storage', resourceKey });
    const existing = await send(storageKey, viewerCookie);
    const missing = await send(unknown(), viewerCookie);
    expect(existing.status).toBe(403);
    expect(missing.status).toBe(403);
    expect(missing.body).toEqual(existing.body);
    expect((await send(unknown(), adminCookie)).status).toBe(400);
  });
});

describe('POST /api/recovery/locks/release', () => {
  it('refuses a live lock, which belongs to its owner', async () => {
    const operation = operations.RecoveryOperationStore.getInstance().start({
      idempotencyKey: randomUUID(),
      kind: 'create_point',
      actor: 'admin',
      transport: 'local',
      requestDigest: engine.sha256Digest(['create_point', 'v']),
    });
    operations.RecoveryOperationStore.getInstance().markRunning(operation.operation.id);
    const repositoryId = seedRepository();
    operations.RecoveryOperationStore.getInstance().acquireLock('repository', repositoryId, operation.operation.id);
    const res = await request(app).post('/api/recovery/locks/release').set('Cookie', adminCookie)
      .send({ scope: 'repository', resourceKey: repositoryId });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('LOCK_HELD');
  });

  it('releases a stale lock after review', async () => {
    const operation = operations.RecoveryOperationStore.getInstance().start({
      idempotencyKey: randomUUID(),
      kind: 'create_point',
      actor: 'admin',
      transport: 'local',
      requestDigest: engine.sha256Digest(['create_point', 'v']),
    });
    operations.RecoveryOperationStore.getInstance().markRunning(operation.operation.id);
    const repositoryId = seedRepository();
    operations.RecoveryOperationStore.getInstance().acquireLock('repository', repositoryId, operation.operation.id);
    operations.RecoveryOperationStore.getInstance().finish(operation.operation.id, { state: 'completion_unknown' });
    const res = await request(app).post('/api/recovery/locks/release').set('Cookie', adminCookie)
      .send({ scope: 'repository', resourceKey: repositoryId });
    expect(res.status).toBe(200);
    expect(res.body.released).toMatchObject({ scope: 'repository', resourceKey: repositoryId });
    expect(operations.RecoveryOperationStore.getInstance().getLock('repository', repositoryId)).toBeNull();
  });

  it('needs system:settings for a repository lock', async () => {
    const res = await request(app).post('/api/recovery/locks/release').set('Cookie', viewerCookie)
      .send({ scope: 'repository', resourceKey: 'whatever' });
    expect(res.status).toBe(403);
  });
});

describe('GET /api/recovery/storage', () => {
  it('answers with the verdict and no roots on a node with no volumes', async () => {
    service().markReadyForTests();
    await registerEngine();
    await stubDocker();
    const res = await request(app).get('/api/recovery/storage').set('Cookie', adminCookie);
    expect(res.status).toBe(200);
    expect(res.body).toHaveProperty('verdict');
    expect(res.body.roots).toEqual([]);
    expect(res.body.verdict.reason).toBe('no_qualifying_storage');
  });

  it('keeps a volume whose inspect fails as an unknown root and an unknown verdict', async () => {
    service().markReadyForTests();
    await registerEngine();
    const DockerController = (await import('../services/DockerController')).default;
    vi.spyOn(DockerController.prototype, 'getDocker').mockReturnValue({
      info: async () => ({ ID: 'engine-routes' }),
      listVolumes: async () => ({
        Volumes: [{ Name: 'app_data', Driver: 'local', Labels: {}, CreatedAt: new Date().toISOString() }],
      }),
      listContainers: async () => [],
      getVolume: () => ({
        inspect: async () => { throw Object.assign(new Error('daemon unavailable'), { statusCode: 500 }); },
      }),
      getImage: () => ({ inspect: async () => ({ Id: 'sha256:helper' }) }),
    } as unknown as import('dockerode'));

    const res = await request(app).get('/api/recovery/storage').set('Cookie', adminCookie);

    // A failed inspect is not an absent volume. Dropping it would let the other
    // roots decide the verdict from partial evidence.
    expect(res.status).toBe(200);
    expect(res.body.roots).toContainEqual(expect.objectContaining({ kind: 'named_volume', access: 'unknown' }));
    expect(res.body.verdict).toMatchObject({ state: 'unknown', reason: 'root_evidence_unknown' });
  });

  it('returns unknown when a covered volume is mixed with a failed inspect', async () => {
    service().markReadyForTests();
    await registerEngine();
    const repositoryId = seedRepository();
    const storage = identityStore.StorageIdentityStore.getInstance().observe({
      ownerNodeKey: 'docker-engine:engine-routes',
      kind: 'named_volume',
      locator: 'app_data',
      generationToken: 'tok',
      dependents: [],
    });
    const point = points.RecoveryPointStore.getInstance().begin({
      kind: 'root',
      storageId: storage.id,
      expectedGenerationToken: 'tok',
      repositoryId,
      trigger: 'manual',
      actor: 'admin',
      sourceOperationId: 'op-covered-mixed',
      sourceNodeKey: 'docker-engine:routes',
      engineId: 'restic',
    });
    points.RecoveryPointStore.getInstance().finalize(point.id, {
      status: 'succeeded',
      evidence: { snapshotId: 'snap-covered', capture: { fileCount: 1, byteCount: 1, skippedCount: 0 }, exclusions: [], consistency: 'unknown' },
    });
    points.RecoveryPointStore.getInstance().recordVerificationForRepository(
      repositoryId, 'engine_check_metadata', 'verified', null,
    );
    const DockerController = (await import('../services/DockerController')).default;
    vi.spyOn(DockerController.prototype, 'getDocker').mockReturnValue({
      info: async () => ({ ID: 'engine-routes' }),
      listVolumes: async () => ({
        Volumes: [
          { Name: 'app_data', Driver: 'local', Labels: {}, CreatedAt: new Date().toISOString() },
          { Name: 'broken_data', Driver: 'local', Labels: {}, CreatedAt: new Date().toISOString() },
        ],
      }),
      listContainers: async () => [],
      getVolume: (name: string) => ({
        inspect: async () => {
          if (name === 'broken_data') throw Object.assign(new Error('daemon unavailable'), { statusCode: 500 });
          return { Name: name, Driver: 'local', Labels: {}, CreatedAt: new Date().toISOString() };
        },
      }),
      getImage: () => ({ inspect: async () => ({ Id: 'sha256:helper' }) }),
    } as unknown as import('dockerode'));

    const res = await request(app).get('/api/recovery/storage').set('Cookie', adminCookie);

    const roots = res.body.roots as Array<{ volumeName?: string; access?: string; coverage?: string }>;
    expect(roots.find((root) => root.volumeName === 'app_data')?.coverage).toBe('covered');
    expect(roots).toContainEqual(expect.objectContaining({ access: 'unknown' }));
    expect(res.body.verdict).toMatchObject({ state: 'unknown', reason: 'root_evidence_unknown' });
  });

  it('counts only points from the active repository', async () => {
    service().markReadyForTests();
    await registerEngine();
    await stubDocker(['app_data']);
    const authorityId = (await import('../services/recovery/recoveryDb')).getRecoveryAuthorityId();
    void authorityId;
    // Two repositories: one active, one left behind by a replace.
    const active = repositories.RecoveryRepositoryStore.getInstance().register({
      ownerNodeKey: 'docker-engine:routes', kind: 'local_volume', locator: 'active-repo', failureDomain: 'same_failure_domain',
    });
    repositories.RecoveryRepositoryStore.getInstance().storeSecret(active.id, 'pw');
    repositories.RecoveryRepositoryStore.getInstance().setFingerprint(active.id, 'b'.repeat(32));
    repositories.RecoveryRepositoryStore.getInstance().setActive(active.id);
    const old = repositories.RecoveryRepositoryStore.getInstance().register({
      ownerNodeKey: 'docker-engine:old', kind: 'local_volume', locator: 'old-repo', failureDomain: 'same_failure_domain',
    });
    repositories.RecoveryRepositoryStore.getInstance().storeSecret(old.id, 'pw');
    repositories.RecoveryRepositoryStore.getInstance().setFingerprint(old.id, 'c'.repeat(32));

    const storage = (await import('../services/recovery/storageIdentity')).StorageIdentityStore.getInstance().observe({
      ownerNodeKey: 'docker-engine:engine-routes',
      kind: 'named_volume',
      locator: 'app_data',
      generationToken: 'tok',
      dependents: [],
    });
    const makePoint = (repositoryId: string, kind: 'root' | 'path') => {
      const point = points.RecoveryPointStore.getInstance().begin({
        kind,
        ...(kind === 'path' ? { pathScope: 'sub' } : {}),
        storageId: storage.id,
        expectedGenerationToken: 'tok',
        repositoryId,
        trigger: 'manual',
        actor: 'admin',
        sourceOperationId: `op-${repositoryId}-${kind}`,
        sourceNodeKey: 'docker-engine:routes',
        engineId: 'restic',
      } as never);
      points.RecoveryPointStore.getInstance().finalize(point.id, {
        status: 'succeeded',
        evidence: { snapshotId: `snap-${kind}`, capture: { fileCount: 1, byteCount: 1, skippedCount: 0 }, exclusions: [], consistency: 'unknown' },
      });
      points.RecoveryPointStore.getInstance().recordVerificationForRepository(
        repositoryId, 'engine_check_metadata', 'verified', null,
      );
      return point;
    };
    makePoint(old.id, 'root');
    makePoint(active.id, 'path');

    const stale = await request(app).get('/api/recovery/storage').set('Cookie', adminCookie);
    const staleRoot = (stale.body.roots as Array<{ volumeName?: string; coverage?: string }>)
      .find((root) => root.volumeName === 'app_data');
    // The old repository point and the active repository path point both fail to cover.
    expect(staleRoot?.coverage).toBe('no_point');

    makePoint(active.id, 'root');
    const fresh = await request(app).get('/api/recovery/storage').set('Cookie', adminCookie);
    const freshRoot = (fresh.body.roots as Array<{ volumeName?: string; coverage?: string }>)
      .find((root) => root.volumeName === 'app_data');
    expect(freshRoot?.coverage).toBe('covered');
  });

  it('checks the stack permission before listing a named stack', async () => {
    service().markReadyForTests();
    await stubDocker();
    const res = await request(app).get('/api/recovery/storage?stack=no-such-stack').set('Cookie', viewerCookie);
    // The viewer holds stack:read, so the read is allowed and simply finds nothing.
    expect(res.status).toBe(200);
    await stubDocker();
    const { ROLE_PERMISSIONS } = await import('../middleware/permissions');
    const original = [...ROLE_PERMISSIONS.viewer];
    ROLE_PERMISSIONS.viewer.splice(0, ROLE_PERMISSIONS.viewer.length, ...original.filter((a) => a !== 'stack:read'));
    try {
      const denied = await request(app).get('/api/recovery/storage?stack=no-such-stack').set('Cookie', viewerCookie);
      expect(denied.status).toBe(403);
    } finally {
      ROLE_PERMISSIONS.viewer.splice(0, ROLE_PERMISSIONS.viewer.length, ...original);
    }
  });
});

describe('a deleted stack recreated under the same name', () => {
  it('does not inherit access to the deleted stack\'s recovery points', async () => {
    service().markReadyForTests();
    const repositoryId = seedRepository();
    const storage = identityStore.StorageIdentityStore.getInstance().observe({
      ownerNodeKey: 'docker-engine:routes',
      kind: 'named_volume',
      locator: 'recreated_data',
      generationToken: 't1',
      dependents: [{ stackName: 'recreated', serviceName: null }],
    });
    const point = points.RecoveryPointStore.getInstance().begin({
      kind: 'root', storageId: storage.id, expectedGenerationToken: 't1', repositoryId,
      trigger: 'manual', actor: 'admin', sourceOperationId: 'op-recreated', sourceNodeKey: 'docker-engine:routes', engineId: 'restic',
    });

    // Deleting the stack clears its recorded dependencies in the ready
    // transaction. Removing them here keeps this route test on the HTTP surface
    // while exercising the same forward fix.
    const stackDir = path.join(process.env.COMPOSE_DIR!, 'recreated');
    fs.mkdirSync(stackDir, { recursive: true });
    fs.writeFileSync(path.join(stackDir, 'compose.yaml'), 'services:\n  web:\n    image: nginx\n');
    identityStore.StorageIdentityStore.getInstance().removeDependentsForStack('recreated');
    expect(identityStore.StorageIdentityStore.getInstance().listDependents(storage.storageKey)).toEqual([]);

    // A new stack with the same name is a different owner, and this storage now
    // only has its historical point: it is detached storage.
    const editor = await loginNewUser('recreated-editor', 'viewer');
    DatabaseService.getInstance().addRoleAssignment({
      user_id: editor.userId, role: 'node-admin', resource_type: 'stack', resource_id: 'recreated', node_id: nodeId,
    });

    const list = await request(app).get(`/api/recovery/storage/${storage.id}/points`).set('Cookie', editor.cookie);
    expect(list.status).toBe(403);
    const verify = await request(app).post(`/api/recovery/points/${point.id}/verify`)
      .set('Cookie', editor.cookie).send({ idempotencyKey: randomUUID() });
    expect(verify.status).toBe(403);
    const restore = await request(app).post(`/api/recovery/points/${point.id}/restore`)
      .set('Cookie', editor.cookie).send({ targetVolumeName: 'free_target', idempotencyKey: randomUUID() });
    expect(restore.status).toBe(403);

    expect((await request(app).get(`/api/recovery/storage/${storage.id}/points`).set('Cookie', adminCookie)).status).toBe(200);
    expect((await request(app).post(`/api/recovery/points/${point.id}/verify`)
      .set('Cookie', adminCookie).send({ idempotencyKey: randomUUID() })).status).not.toBe(403);
    expect((await request(app).post(`/api/recovery/points/${point.id}/restore`)
      .set('Cookie', adminCookie).send({ targetVolumeName: 'free_target', idempotencyKey: randomUUID() })).status).not.toBe(403);
    fs.rmSync(stackDir, { recursive: true, force: true });
  });
});

describe('input the daemon would reject', () => {
  async function operationRows(): Promise<number> {
    return (recoveryDbModule.recoveryDb().prepare('SELECT COUNT(*) AS n FROM recovery_operations').get() as { n: number }).n;
  }

  const BAD_NAMES = ['a b;rm -rf', 'x/../y', '../../etc', 'with\u0000nul', 'café_data', '.hidden', 'a'];

  it('answers 400 for a volume name Docker rejects, before an operation row exists', async () => {
    seedRepository();
    service().markReadyForTests();
    await stubDocker(['app_data']);
    // The daemon answers 500 to a name it cannot parse, so only a name refused
    // before the daemon is asked gives a 400: a stub that said "no such volume"
    // would pass without any validation.
    const DockerController = (await import('../services/DockerController')).default;
    const asked: string[] = [];
    vi.spyOn(DockerController.prototype, 'getDocker').mockReturnValue({
      info: async () => ({ ID: 'engine-routes' }),
      listVolumes: async () => ({ Volumes: [] }),
      listContainers: async () => [],
      getVolume: (name: string) => ({
        inspect: async () => {
          asked.push(name);
          throw Object.assign(new Error('Request path contains unescaped characters'), { statusCode: 500 });
        },
      }),
      getImage: () => ({ inspect: async () => ({ Id: 'sha256:helper' }) }),
    } as unknown as import('dockerode'));
    for (const volumeName of BAD_NAMES) {
      const res = await request(app).post('/api/recovery/storage/points').set('Cookie', adminCookie)
        .send({ volumeName, idempotencyKey: randomUUID() });
      expect(res.status, volumeName).toBe(400);
      expect(res.body.errorClass, volumeName).toBe('invalid_request');
    }
    expect(asked).toEqual([]);
    expect(await operationRows()).toBe(0);
  });

  it('answers 400 for a restore target Docker rejects, before an operation row exists', async () => {
    const repositoryId = seedRepository();
    service().markReadyForTests();
    await stubDocker([]);
    const storage = identityStore.StorageIdentityStore.getInstance().observe({
      ownerNodeKey: 'docker-engine:routes', kind: 'named_volume', locator: 'app_data',
      generationToken: 't1', dependents: [],
    });
    const point = points.RecoveryPointStore.getInstance().begin({
      kind: 'root', storageId: storage.id, expectedGenerationToken: 't1', repositoryId, trigger: 'manual',
      actor: 'admin', sourceOperationId: 'op-names', sourceNodeKey: 'docker-engine:routes', engineId: 'restic',
    });
    points.RecoveryPointStore.getInstance().finalize(point.id, {
      status: 'succeeded',
      evidence: { snapshotId: 'snap', capture: { fileCount: 1, byteCount: 1, skippedCount: 0 }, exclusions: [], consistency: 'unknown' },
    });
    for (const targetVolumeName of BAD_NAMES) {
      const res = await request(app).post(`/api/recovery/points/${point.id}/restore`).set('Cookie', adminCookie)
        .send({ targetVolumeName, idempotencyKey: randomUUID() });
      expect(res.status, targetVolumeName).toBe(400);
      expect(res.body.errorClass, targetVolumeName).toBe('invalid_request');
    }
    expect(await operationRows()).toBe(0);
    expect(recoveryDbModule.recoveryDb().prepare('SELECT COUNT(*) AS n FROM recovery_restore_intents').get())
      .toEqual({ n: 0 });
  });

  it('answers an unknown stack with an empty listing and a malformed one with 400', async () => {
    service().markReadyForTests();
    await registerEngine();
    await stubDocker(['app_data']);
    const unknown = await request(app).get('/api/recovery/storage?stack=nonexistent-stack').set('Cookie', adminCookie);
    expect(unknown.status).toBe(200);
    expect(unknown.body.roots).toEqual([]);
    for (const query of ['stack=../x', 'stack=a&stack=b', 'stack=a%00b', 'stack=a%2Fb']) {
      const res = await request(app).get(`/api/recovery/storage?${query}`).set('Cookie', adminCookie);
      expect(res.status, query).toBe(400);
      expect(res.body.errorClass, query).toBe('invalid_request');
    }
  });
});

describe('a point whose volume was removed', () => {
  async function seedOrphan(): Promise<{ storageId: string; storageKey: string; pointId: string; repositoryId: string }> {
    const repositoryId = seedRepository();
    const storage = identityStore.StorageIdentityStore.getInstance().observe({
      ownerNodeKey: 'docker-engine:engine-routes', kind: 'named_volume', locator: 'gone_data',
      generationToken: 'created|1:2', dependents: [],
    });
    const point = points.RecoveryPointStore.getInstance().begin({
      kind: 'root', storageId: storage.id, expectedGenerationToken: 'created|1:2', repositoryId,
      trigger: 'manual', actor: 'admin', sourceOperationId: 'op-gone',
      sourceNodeKey: 'docker-engine:engine-routes', engineId: 'restic',
    });
    points.RecoveryPointStore.getInstance().finalize(point.id, {
      status: 'succeeded',
      evidence: { snapshotId: 'snap', capture: { fileCount: 1, byteCount: 1, skippedCount: 0 }, exclusions: [], consistency: 'unknown' },
    });
    return { storageId: storage.id, storageKey: storage.storageKey, pointId: point.id, repositoryId };
  }

  it('still lists its points', async () => {
    const { storageId, pointId } = await seedOrphan();
    service().markReadyForTests();
    await stubDocker([]);
    const res = await request(app).get(`/api/recovery/storage/${storageId}/points`).set('Cookie', adminCookie);
    expect(res.status).toBe(200);
    expect(res.body.storage.locator).toBe('gone_data');
    expect(res.body.points.map((entry: { point: { id: string } }) => entry.point.id)).toEqual([pointId]);
  });

  it('still restores to a new name', async () => {
    const { pointId } = await seedOrphan();
    service().markReadyForTests();
    await stubDocker([]);
    await registerEngine();
    engine.RecoveryEngineService.setEngineFactoryForTests(() => ({
      engineId: 'fake', contractVersion: 1, storageKinds: ['named_volume'],
      probe: async () => ({ engineId: 'fake', build: 'test', usable: true }),
      createPoint: async () => ({ ok: false as const, errorClass: 'internal' }),
      verifyPoint: async () => ({ ok: true as const, evidence: { result: 'verified' } }),
      restore: async () => ({ ok: true as const, evidence: { filesRestored: 1, bytesRestored: 1, verified: true } }),
    }) as never);
    // The source volume is gone; the target is created by the background restore.
    const DockerController = (await import('../services/DockerController')).default;
    const createdAt = new Date().toISOString();
    const volumes = new Map<string, Record<string, string>>();
    vi.spyOn(DockerController.prototype, 'getDocker').mockReturnValue({
      info: async () => ({ ID: 'engine-routes' }),
      listVolumes: async () => ({ Volumes: [] }),
      listContainers: async () => [],
      createVolume: async (spec: { Name: string; Labels?: Record<string, string> }) => {
        volumes.set(spec.Name, spec.Labels ?? {});
        return { Name: spec.Name };
      },
      getVolume: (name: string) => ({
        inspect: async () => {
          const labels = volumes.get(name);
          if (!labels) throw Object.assign(new Error('no such volume'), { statusCode: 404 });
          return { Name: name, Driver: 'local', Labels: labels, CreatedAt: createdAt };
        },
      }),
    } as unknown as import('dockerode'));
    const res = await request(app).post(`/api/recovery/points/${pointId}/restore`).set('Cookie', adminCookie)
      .send({ targetVolumeName: 'rescued_data', idempotencyKey: randomUUID() });
    expect(res.status).toBe(202);
    await service().whenIdleForTests();
    const polled = await request(app).get(`/api/recovery/operations/${res.body.operation.id}`).set('Cookie', adminCookie);
    expect(polled.body.operation.state).toBe('succeeded');
    expect(volumes.has('rescued_data')).toBe(true);
  });

  it('still verifies', async () => {
    const { pointId } = await seedOrphan();
    service().markReadyForTests();
    await stubDocker([]);
    await registerEngine();
    engine.RecoveryEngineService.setEngineFactoryForTests(() => ({
      engineId: 'fake', contractVersion: 1, storageKinds: ['named_volume'],
      probe: async () => ({ engineId: 'fake', build: 'test', usable: true }),
      createPoint: async () => ({ ok: false as const, errorClass: 'internal' }),
      verifyPoint: async () => ({ ok: true as const, evidence: { result: 'verified' } }),
      restore: async () => ({ ok: false as const, errorClass: 'internal' }),
    }) as never);
    const res = await request(app).post(`/api/recovery/points/${pointId}/verify`).set('Cookie', adminCookie)
      .send({ idempotencyKey: randomUUID() });
    expect(res.status).toBe(202);
    await service().whenIdleForTests();
  });

  it('still releases its stale storage lock', async () => {
    const { storageKey, repositoryId } = await seedOrphan();
    service().markReadyForTests();
    await stubDocker([]);
    const store = operations.RecoveryOperationStore.getInstance();
    const stuck = store.start({
      idempotencyKey: randomUUID(), kind: 'create_point', actor: 'admin', transport: 'local',
      requestDigest: engine.sha256Digest(['create_point', 'gone_data']),
    }).operation;
    store.markRunning(stuck.id);
    store.acquireLock('storage', storageKey, stuck.id);
    store.finish(stuck.id, { state: 'completion_unknown' });
    const res = await request(app).post('/api/recovery/locks/release').set('Cookie', adminCookie)
      .send({ scope: 'storage', resourceKey: storageKey });
    expect(res.status).toBe(200);
    expect(store.getLock('storage', storageKey)).toBeNull();
    expect(repositoryId).toBeTruthy();
  });
});

describe('coverage of a volume that was recreated', () => {
  it('stops counting the old point as soon as Docker reports a new volume, without a capture', async () => {
    const repositoryId = seedRepository();
    service().markReadyForTests();
    await registerEngine();
    const storage = identityStore.StorageIdentityStore.getInstance().observe({
      ownerNodeKey: 'docker-engine:engine-routes', kind: 'named_volume', locator: 'app_data',
      generationToken: '2026-10-31T10:00:00Z|63:42', dependents: [],
    });
    const point = points.RecoveryPointStore.getInstance().begin({
      kind: 'root', storageId: storage.id, expectedGenerationToken: '2026-10-31T10:00:00Z|63:42',
      repositoryId, trigger: 'manual', actor: 'admin', sourceOperationId: 'op-covered',
      sourceNodeKey: 'docker-engine:engine-routes', engineId: 'restic',
    });
    points.RecoveryPointStore.getInstance().finalize(point.id, {
      status: 'succeeded',
      evidence: { snapshotId: 'snap', capture: { fileCount: 1, byteCount: 1, skippedCount: 0 }, exclusions: [], consistency: 'unknown' },
    });
    points.RecoveryPointStore.getInstance().recordVerificationForRepository(
      repositoryId, 'engine_check_metadata', 'verified', null,
    );

    const DockerController = (await import('../services/DockerController')).default;
    const dockerAt = (createdAt: string) => ({
      info: async () => ({ ID: 'engine-routes' }),
      listVolumes: async () => ({
        Volumes: [{ Name: 'app_data', Driver: 'local', Labels: {}, CreatedAt: createdAt }],
      }),
      listContainers: async () => [],
      getVolume: () => ({
        inspect: async () => ({ Name: 'app_data', Driver: 'local', Labels: {}, CreatedAt: createdAt }),
      }),
    } as unknown as import('dockerode'));
    const rootOf = async (url: string) => {
      const res = await request(app).get(url).set('Cookie', adminCookie);
      expect(res.status).toBe(200);
      return (res.body.roots as Array<{ volumeName?: string; coverage?: string; coveringPointId?: string | null }>)
        .find((root) => root.volumeName === 'app_data');
    };

    vi.spyOn(DockerController.prototype, 'getDocker').mockReturnValue(dockerAt('2026-10-31T10:00:00Z'));
    expect((await rootOf('/api/recovery/storage'))?.coverage).toBe('covered');

    // `down -v` then `up`: same name, new volume, new creation time.
    vi.spyOn(DockerController.prototype, 'getDocker').mockReturnValue(dockerAt('2026-10-31T11:30:00Z'));
    const recreated = await rootOf('/api/recovery/storage');
    expect(recreated?.coverage).toBe('older_generation');
    expect(recreated?.coveringPointId).toBeNull();
    const verdict = await request(app).get('/api/recovery/storage').set('Cookie', adminCookie);
    expect(verdict.body.verdict.state).toBe('unprotected');
  });
});

describe('a refused request can be sent again', () => {
  it('runs the same capture key after the lock that refused it is released', async () => {
    const repositoryId = seedRepository();
    service().markReadyForTests();
    await stubDocker(['app_data']);
    await registerEngine();
    service().setHelperRunnerForTests({
      run: async (spec: { profile: string; onStdoutLine?: (line: string) => void }) => {
        if (spec.profile === 'probe' && spec.onStdoutLine) {
          spec.onStdoutLine(JSON.stringify({ dev: 1, ino: 2, uid: 0, gid: 0, mode: 16877 }));
        }
        return { exitCode: 0, stderrTail: '', aborted: false, killed: false };
      },
      removeForeignEpochHelpers: async () => 0,
      countForeignEpochHelpers: async () => 0,
    } as never);
    engine.RecoveryEngineService.setEngineFactoryForTests(() => ({
      engineId: 'fake', contractVersion: 1, storageKinds: ['named_volume'],
      probe: async () => ({ engineId: 'fake', build: 'test', usable: true }),
      createPoint: async () => ({
        ok: true as const,
        evidence: { snapshotId: 'snap-retry', capture: { fileCount: 1, byteCount: 1, skippedCount: 0 }, exclusions: [], consistency: 'crash_consistent_stopped' },
      }),
      verifyPoint: async () => ({ ok: true as const, evidence: { result: 'verified' } }),
      restore: async () => ({ ok: false as const, errorClass: 'internal' }),
    }) as never);

    const store = operations.RecoveryOperationStore.getInstance();
    const holder = store.start({
      idempotencyKey: randomUUID(), kind: 'verify_point', actor: 'admin', transport: 'local',
      requestDigest: engine.sha256Digest(['holder']),
    }).operation;
    store.markRunning(holder.id);
    store.acquireLock('repository', repositoryId, holder.id);

    const key = randomUUID();
    const refused = await request(app).post('/api/recovery/storage/points').set('Cookie', adminCookie)
      .send({ volumeName: 'app_data', idempotencyKey: key });
    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({ errorClass: 'lock_held', code: 'LOCK_HELD' });
    expect(refused.body.error).toContain('on this node');

    store.finish(holder.id, { state: 'succeeded' });
    const retried = await request(app).post('/api/recovery/storage/points').set('Cookie', adminCookie)
      .send({ volumeName: 'app_data', idempotencyKey: key });
    // 202, not a 200 replay of a failed operation that never ran.
    expect(retried.status).toBe(202);
    await service().whenIdleForTests();
    const polled = await request(app).get(`/api/recovery/operations/${retried.body.operation.id}`)
      .set('Cookie', adminCookie);
    expect(polled.body.operation.state).toBe('succeeded');
  });
});

describe('one error shape', () => {
  it('answers a refused permission with errorClass and code, on every route that checks one', async () => {
    seedRepository();
    service().markReadyForTests();
    await stubDocker([]);
    const refusals = [
      await request(app).post('/api/recovery/repository').set('Cookie', viewerCookie).send({ idempotencyKey: randomUUID() }),
      await request(app).post('/api/recovery/locks/release').set('Cookie', viewerCookie)
        .send({ scope: 'repository', resourceKey: 'x' }),
    ];
    for (const res of refusals) {
      expect(res.status).toBe(403);
      expect(res.body).toMatchObject({ errorClass: 'permission_denied', code: 'PERMISSION_DENIED' });
      expect(typeof res.body.error).toBe('string');
    }
  });

  it('answers a refused read with the same shape on /node, /repository and both /storage forms', async () => {
    seedRepository();
    service().markReadyForTests();
    await stubDocker(['app_data']);
    const { ROLE_PERMISSIONS } = await import('../middleware/permissions');
    const original = [...ROLE_PERMISSIONS.viewer];
    ROLE_PERMISSIONS.viewer.splice(0, ROLE_PERMISSIONS.viewer.length, ...original.filter((a) => a !== 'stack:read'));
    try {
      for (const path of ['/api/recovery/node', '/api/recovery/repository', '/api/recovery/storage', '/api/recovery/storage?stack=app']) {
        const res = await request(app).get(path).set('Cookie', viewerCookie);
        expect(res.status, path).toBe(403);
        expect(res.body, path).toMatchObject({ errorClass: 'permission_denied', code: 'PERMISSION_DENIED' });
      }
    } finally {
      ROLE_PERMISSIONS.viewer.splice(0, ROLE_PERMISSIONS.viewer.length, ...original);
    }
  });

  it('answers a capture with no repository as not provisioned', async () => {
    service().markReadyForTests();
    await stubDocker(['app_data']);
    const res = await request(app).post('/api/recovery/storage/points').set('Cookie', adminCookie)
      .send({ volumeName: 'app_data', idempotencyKey: randomUUID() });
    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({
      errorClass: 'capability_unavailable',
      reason: 'repository_not_initialized',
    });
    expect(res.body.error).toContain('no recovery repository');
  });
});

describe('audit summaries', () => {
  it('names each recovery action without naming any captured data', async () => {
    const { getAuditSummary } = await import('../utils/audit-summaries');
    expect(getAuditSummary('POST', 'recovery/repository')).toBe('Provisioned recovery repository');
    expect(getAuditSummary('POST', 'recovery/storage/points')).toBe('Created a recovery point');
    expect(getAuditSummary('POST', 'recovery/points/abc/verify')).toBe('Verified recovery point: abc');
    expect(getAuditSummary('POST', 'recovery/points/abc/restore')).toBe('Restored recovery point: abc');
    expect(getAuditSummary('POST', 'recovery/points/abc/overwrite')).toBe('Started a restore over the existing data: abc');
    expect(getAuditSummary('POST', 'recovery/locks/release')).toBe('Released a stale recovery lock');
  });

  it('records a preview as a preview, not as a restore', async () => {
    // A preview changes nothing, so it is never worded as a restore.
    const { getAuditSummary } = await import('../utils/audit-summaries');
    expect(getAuditSummary('POST', 'recovery/points/abc/overwrite/preview', 200))
      .toBe('Previewed a restore over the existing data: abc');
    expect(getAuditSummary('POST', 'recovery/points/abc/overwrite/preview', 403))
      .toBe('Preview of a restore over the existing data refused (403): abc');
  });

  it('tells retry from release_fence, and a refusal from an action', async () => {
    const { getAuditSummary } = await import('../utils/audit-summaries');
    const retry = getAuditSummary('POST', 'recovery/restores/intent-1/resolve', 200, { action: 'retry' });
    const release = getAuditSummary('POST', 'recovery/restores/intent-1/resolve', 200, { action: 'release_fence' });
    expect(retry).toBe('Retried a restore over the existing data: intent-1');
    expect(release).toBe('Released the fence of a restore over the existing data: intent-1');
    expect(retry).not.toBe(release);
    expect(getAuditSummary('POST', 'recovery/restores/intent-1/resolve', 409, { action: 'release_fence' }))
      .toBe('Release of a restore fence refused (409): intent-1');
    expect(getAuditSummary('POST', 'recovery/restores/intent-1/resolve', 409, { action: 'retry' }))
      .toBe('Retry of a restore over the existing data refused (409): intent-1');
    // A body without a known action (a refused 400, or a request a hub forwarded
    // to a remote node without reading it) still words the route without claiming one.
    expect(getAuditSummary('POST', 'recovery/restores/intent-1/resolve', 400, { action: 'other' }))
      .toBe('Resolve of a restore over the existing data refused (400): intent-1');
    expect(getAuditSummary('POST', 'recovery/restores/intent-1/resolve', 200))
      .toBe('Resolved a restore over the existing data: intent-1');
    expect(getAuditSummary('POST', 'recovery/restores/intent-1/resolve', 200, { action: '__proto__' }))
      .toBe('Resolved a restore over the existing data: intent-1');
    expect(getAuditSummary('POST', 'recovery/restores/intent-1/resolve', 200, [{ action: 'retry' }]))
      .toBe('Resolved a restore over the existing data: intent-1');
  });

  it('does not word a request that was not served as a restore', async () => {
    const { getAuditSummary } = await import('../utils/audit-summaries');
    expect(getAuditSummary('POST', 'recovery/points/abc/overwrite', 409))
      .toBe('Restore over the existing data refused (409): abc');
    // A server error is a failure, not a refusal.
    expect(getAuditSummary('POST', 'recovery/points/abc/overwrite', 503))
      .toBe('Restore over the existing data failed (503): abc');
    expect(getAuditSummary('POST', 'recovery/restores/intent-1/resolve', 500, { action: 'retry' }))
      .toBe('Retry of a restore over the existing data failed (500): intent-1');
    expect(getAuditSummary('POST', 'recovery/points/abc/overwrite', 202))
      .toBe('Started a restore over the existing data: abc');
  });

  it('words a trailing slash and a malformed escape like the route the router served', async () => {
    // Express serves `/overwrite/` as `/overwrite`, and a path segment that does
    // not decode must not drop the audit row.
    const { getAuditSummary } = await import('../utils/audit-summaries');
    expect(getAuditSummary('POST', 'recovery/points/abc/overwrite/', 202))
      .toBe('Started a restore over the existing data: abc');
    expect(getAuditSummary('POST', 'recovery/points/abc/overwrite/preview/', 200))
      .toBe('Previewed a restore over the existing data: abc');
    expect(getAuditSummary('POST', 'recovery/restores/intent-1/resolve/', 200, { action: 'retry' }))
      .toBe('Retried a restore over the existing data: intent-1');
    expect(getAuditSummary('POST', 'recovery/points/%E0%A4%A/overwrite', 202))
      .toBe('Started a restore over the existing data: %E0%A4%A');
  });
});

describe('the audit log row of a restore resolve', () => {
  // The unit tests above call the summary directly. This one goes through the
  // real middleware, so a body that never reaches the summary fails here. An
  // unknown intent answers 400, so the rows are the refused wording of each action.
  async function auditRowFor(action: string): Promise<{ intentId: string; summary: string | undefined }> {
    service().markReadyForTests();
    const intentId = randomUUID();
    const res = await request(app).post(`/api/recovery/restores/${intentId}/resolve`).set('Cookie', adminCookie).send({ action });
    expect(res.status).toBe(400);
    const { DatabaseService } = await import('../services/DatabaseService');
    const { entries } = DatabaseService.getInstance().getAuditLogs({ search: intentId });
    return {
      intentId,
      summary: entries.find((entry) => entry.path === `/api/recovery/restores/${intentId}/resolve`)?.summary,
    };
  }

  it('names the action the request carried, so a retry and a release_fence read differently', async () => {
    const retry = await auditRowFor('retry');
    const release = await auditRowFor('release_fence');
    expect(retry.summary).toBe(`Retry of a restore over the existing data refused (400): ${retry.intentId}`);
    expect(release.summary).toBe(`Release of a restore fence refused (400): ${release.intentId}`);
  });
});

describe('restore over the existing volume', () => {
  const token = 'a'.repeat(64);

  it('refuses the preview to a caller who may not restore, before it describes anything', async () => {
    const res = await request(app).post('/api/recovery/points/p1/overwrite/preview').set('Cookie', viewerCookie).send({});
    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ errorClass: 'permission_denied', code: 'PERMISSION_DENIED' });
  });

  it('answers the preview 503 while the engine is starting', async () => {
    const res = await request(app).post('/api/recovery/points/p1/overwrite/preview').set('Cookie', adminCookie).send({});
    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({ errorClass: 'capability_unavailable', reason: 'engine_starting' });
  });

  it('rejects a confirmation that is not a token, and a body without one', async () => {
    service().markReadyForTests();
    for (const body of [
      { idempotencyKey: randomUUID(), confirmVolumeName: 'app_data' },
      { idempotencyKey: randomUUID(), confirmationToken: 'not-a-token', confirmVolumeName: 'app_data' },
      { idempotencyKey: randomUUID(), confirmationToken: token },
    ]) {
      const res = await request(app).post('/api/recovery/points/p1/overwrite').set('Cookie', adminCookie).send(body);
      expect(res.status).toBe(400);
      expect(res.body.errorClass).toBe('invalid_request');
    }
  });

  it('rejects a typed volume name Docker could not have created', async () => {
    service().markReadyForTests();
    const res = await request(app).post('/api/recovery/points/p1/overwrite').set('Cookie', adminCookie)
      .send({ idempotencyKey: randomUUID(), confirmationToken: token, confirmVolumeName: '../escape' });
    expect(res.status).toBe(400);
  });

  it('refuses the resolve route to a caller who may not restore, and an unknown action', async () => {
    const viewer = await request(app).post('/api/recovery/restores/i1/resolve').set('Cookie', viewerCookie)
      .send({ action: 'retry' });
    expect(viewer.status).toBe(403);
    const bad = await request(app).post('/api/recovery/restores/i1/resolve').set('Cookie', adminCookie)
      .send({ action: 'explode' });
    expect(bad.status).toBe(400);
  });

  it('keeps the restore-to-new route refusing the overwrite mode, and says where to go', async () => {
    service().markReadyForTests();
    const res = await request(app).post('/api/recovery/points/p1/restore').set('Cookie', adminCookie)
      .send({ idempotencyKey: randomUUID(), targetVolumeName: 'fresh', targetMode: 'staged_overwrite' });
    expect(res.status).toBe(400);
    expect(res.body.errorClass).toBe('invalid_request');
    expect(res.body.reason).toBe('wrong_route');
    expect(res.body.error).toContain('overwrite route');
  });
});

describe('an overwrite is authorized against the stacks its fence stopped', () => {
  /**
   * A point of `app_data`, whose stored dependents are `alpha` only, and an
   * overwrite intent that recorded `alpha` and `beta` and stopped `beta`. `beta` has
   * since dropped the volume, so neither the stored nor the live dependents name it.
   */
  async function seedStoppedStacks(): Promise<{ intentId: string; operationId: string }> {
    service().markReadyForTests();
    const pointId = await seedPoint();
    const point = points.RecoveryPointStore.getInstance().get(pointId)!;
    identityStore.StorageIdentityStore.getInstance().observe({
      ownerNodeKey: 'docker-engine:routes',
      kind: 'named_volume',
      locator: 'app_data',
      generationToken: 't1',
      dependents: [{ stackName: 'alpha', serviceName: null }],
    });
    await stubDocker(['app_data']);
    const db = recoveryDbModule.recoveryDb();
    const operationId = randomUUID();
    db.prepare(`INSERT INTO recovery_operations
      (id, idempotency_key, kind, storage_id, point_id, actor, transport, state, process_epoch, created_at, updated_at)
      VALUES (?, ?, 'restore', ?, ?, 'admin', 'local', 'failed', 'e', 1, 1)`)
      .run(operationId, randomUUID(), point.storageId, pointId);
    const { RestoreIntentStore } = await import('../services/recovery/restoreIntents');
    const { RestoreFenceStore } = await import('../services/recovery/restoreFence');
    const intent = RestoreIntentStore.getInstance().recordOverwrite({
      operationId,
      pointId,
      targetVolume: 'app_data',
      actor: 'admin',
      processEpoch: 'e',
      stagingVolume: 'sencho-recovery-stage-routes',
      expectedGenerationToken: 't1',
      dependentStacks: ['alpha', 'beta'],
    });
    RestoreFenceStore.getInstance().recordMembers(intent.id, [{
      containerId: 'c-beta', containerName: 'beta-web-1', stackName: 'beta', projectName: 'beta',
      restartPolicy: { Name: 'always' }, wasRunning: true,
    }]);
    return { intentId: intent.id, operationId };
  }

  async function userEditing(name: string, stacks: string[]): Promise<string> {
    const user = await loginNewUser(name, 'viewer');
    for (const stack of stacks) {
      DatabaseService.getInstance().addRoleAssignment({
        user_id: user.userId, role: 'node-admin', resource_type: 'stack', resource_id: stack, node_id: nodeId,
      });
    }
    return user.cookie;
  }

  it('refuses resolve to a caller who may edit the current dependent but not a stack the fence stopped', async () => {
    const { intentId } = await seedStoppedStacks();
    const alphaOnly = await userEditing('edits-alpha-only-resolve', ['alpha']);
    for (const action of ['retry', 'release_fence']) {
      const res = await request(app).post(`/api/recovery/restores/${intentId}/resolve`)
        .set('Cookie', alphaOnly).send({ action });
      expect(res.status, action).toBe(403);
      expect(res.body.errorClass).toBe('permission_denied');
    }
    // Nothing moved: the denied call did not reach the reconciler.
    const { RestoreIntentStore } = await import('../services/recovery/restoreIntents');
    expect(RestoreIntentStore.getInstance().get(intentId)?.phase).toBe('recorded');

    const both = await userEditing('edits-both-resolve', ['alpha', 'beta']);
    const allowed = await request(app).post(`/api/recovery/restores/${intentId}/resolve`)
      .set('Cookie', both).send({ action: 'retry' });
    expect(allowed.status).toBe(200);
    expect(RestoreIntentStore.getInstance().get(intentId)?.phase).toBe('rolled_back');
  });

  it('holds resolve to the node-wide check when the fence stopped a container no stack owns', async () => {
    const { intentId } = await seedStoppedStacks();
    const { RestoreFenceStore } = await import('../services/recovery/restoreFence');
    RestoreFenceStore.getInstance().recordMembers(intentId, [{
      containerId: 'c-loose', containerName: 'loose-1', stackName: null, projectName: null,
      restartPolicy: { Name: 'no' }, wasRunning: true,
    }]);
    const both = await userEditing('edits-both-loose', ['alpha', 'beta']);
    const res = await request(app).post(`/api/recovery/restores/${intentId}/resolve`)
      .set('Cookie', both).send({ action: 'retry' });
    expect(res.status).toBe(403);
    const admin = await request(app).post(`/api/recovery/restores/${intentId}/resolve`)
      .set('Cookie', adminCookie).send({ action: 'retry' });
    expect(admin.status).toBe(200);
  });

  it('holds resolve to a stack only the intent recorded, one with no container and no longer declaring the volume', async () => {
    const { intentId } = await seedStoppedStacks();
    // `gamma` is in the intent's own record and nowhere else: no fence member,
    // no stored dependent, no live model.
    recoveryDbModule.recoveryDb().prepare('UPDATE recovery_restore_intents SET dependent_stacks_json = ? WHERE id = ?')
      .run(JSON.stringify(['alpha', 'beta', 'gamma']), intentId);
    const alphaBeta = await userEditing('edits-alpha-beta-gamma-gap', ['alpha', 'beta']);
    const denied = await request(app).post(`/api/recovery/restores/${intentId}/resolve`)
      .set('Cookie', alphaBeta).send({ action: 'retry' });
    expect(denied.status).toBe(403);
    const all = await userEditing('edits-all-three', ['alpha', 'beta', 'gamma']);
    const allowed = await request(app).post(`/api/recovery/restores/${intentId}/resolve`)
      .set('Cookie', all).send({ action: 'retry' });
    expect(allowed.status).toBe(200);
  });

  it('holds cancelling to the node-wide check when the fence stopped a container no stack owns', async () => {
    const { operationId, intentId } = await seedStoppedStacks();
    const { RestoreFenceStore } = await import('../services/recovery/restoreFence');
    RestoreFenceStore.getInstance().recordMembers(intentId, [{
      containerId: 'c-loose', containerName: 'loose-1', stackName: null, projectName: null,
      restartPolicy: { Name: 'no' }, wasRunning: true,
    }]);
    const both = await userEditing('edits-both-cancel-loose', ['alpha', 'beta']);
    const denied = await request(app).post(`/api/recovery/operations/${operationId}/cancel`).set('Cookie', both);
    expect(denied.status).toBe(403);
    const admin = await request(app).post(`/api/recovery/operations/${operationId}/cancel`).set('Cookie', adminCookie);
    expect(admin.status).not.toBe(403);
  });

  it('holds cancelling the operation to the same set', async () => {
    const { operationId } = await seedStoppedStacks();
    const alphaOnly = await userEditing('edits-alpha-only-cancel', ['alpha']);
    const denied = await request(app).post(`/api/recovery/operations/${operationId}/cancel`).set('Cookie', alphaOnly);
    expect(denied.status).toBe(403);
    const both = await userEditing('edits-both-cancel', ['alpha', 'beta']);
    const allowed = await request(app).post(`/api/recovery/operations/${operationId}/cancel`).set('Cookie', both);
    expect(allowed.status).not.toBe(403);
  });

  it('refuses to cancel a restore whose swap started, saying it is about the restore', async () => {
    const { operationId, intentId } = await seedStoppedStacks();
    for (const phase of ['swapping', 'swapped']) {
      recoveryDbModule.recoveryDb().prepare('UPDATE recovery_restore_intents SET phase = ? WHERE id = ?').run(phase, intentId);
      const res = await request(app).post(`/api/recovery/operations/${operationId}/cancel`).set('Cookie', adminCookie);
      expect(res.status, phase).toBe(409);
      expect(res.body.errorClass, phase).toBe('not_cancellable');
      expect(res.body.error, phase).toMatch(/This restore has passed the point/);
    }
  });

  // Boot parks what a dead process left as `completion_unknown`; the overwrite
  // reconciler then proves the volume and the operation takes that ending. Until boot
  // has finished the parked ending is provisional, so a read must not report it.
  describe('an interrupted overwrite whose boot reconciliation has not finished', () => {
    async function seedParked(overrides: { errorClass?: string } = {}): Promise<{ operationId: string; intentId: string }> {
      const { operationId, intentId } = await seedStoppedStacks();
      recoveryDbModule.recoveryDb().prepare(
        "UPDATE recovery_operations SET state = 'completion_unknown', error_class = ? WHERE id = ?",
      ).run(overrides.errorClass ?? 'interrupted', operationId);
      // A fresh service that is in the middle of its boot sequence.
      engine.RecoveryEngineService.resetForTests();
      service().setBootStateForTests('settling');
      return { operationId, intentId };
    }

    it('is not reported by a read, or by a cancel that would echo it', async () => {
      const { operationId } = await seedParked();
      const read = await request(app).get(`/api/recovery/operations/${operationId}`).set('Cookie', adminCookie);
      expect(read.status).toBe(503);
      expect(read.body).toMatchObject({ errorClass: 'capability_unavailable', reason: 'engine_starting' });
      expect(JSON.stringify(read.body)).not.toContain('completion_unknown');
      const cancel = await request(app).post(`/api/recovery/operations/${operationId}/cancel`).set('Cookie', adminCookie);
      expect(cancel.status).toBe(503);
      expect(JSON.stringify(cancel.body)).not.toContain('completion_unknown');
    });

    it('is held before the phase of the intent is described, so a cancel does not report how far it got', async () => {
      const { operationId, intentId } = await seedParked();
      recoveryDbModule.recoveryDb().prepare('UPDATE recovery_restore_intents SET phase = ? WHERE id = ?').run('swapping', intentId);
      const cancel = await request(app).post(`/api/recovery/operations/${operationId}/cancel`).set('Cookie', adminCookie);
      expect(cancel.status).toBe(503);
      expect(cancel.body.errorClass).toBe('capability_unavailable');
    });

    it('is held back for a caller who may read it, and a cancel checks access before it', async () => {
      const { operationId } = await seedParked();
      const viewer = await request(app).get(`/api/recovery/operations/${operationId}`).set('Cookie', viewerCookie);
      expect(viewer.status).toBe(503);
      // Access first: a caller who may not touch the restore is told nothing about its state.
      const alphaOnly = await userEditing('edits-alpha-only-parked', ['alpha']);
      const denied = await request(app).post(`/api/recovery/operations/${operationId}/cancel`).set('Cookie', alphaOnly);
      expect(denied.status).toBe(403);
      expect(JSON.stringify(denied.body)).not.toContain('engine_starting');
    });

    it('keeps its stale storage lock until the reconciler has proven the volume', async () => {
      const { operationId } = await seedParked();
      const storage = identityStore.StorageIdentityStore.getInstance().getCurrent(
        (await import('../services/recovery/storageIdentity')).StorageIdentityStore.getInstance()
          .getById(operations.RecoveryOperationStore.getInstance().get(operationId)!.storageId!)!.storageKey,
      )!;
      operations.RecoveryOperationStore.getInstance();
      recoveryDbModule.recoveryDb().prepare(
        `INSERT INTO recovery_locks (scope, resource_key, owner_operation_id, process_epoch, acquired_at, stale_since)
         VALUES ('storage', ?, ?, 'e', 1, 2)`,
      ).run(storage.storageKey, operationId);
      const during = await request(app).post('/api/recovery/locks/release').set('Cookie', adminCookie)
        .send({ scope: 'storage', resourceKey: storage.storageKey });
      expect(during.status).toBe(503);
      expect(during.body).toMatchObject({ errorClass: 'capability_unavailable', reason: 'engine_starting' });
      expect(operations.RecoveryOperationStore.getInstance().getLock('storage', storage.storageKey)).not.toBeNull();
      // Once boot has ended the reviewed release works as it always did.
      service().setBootStateForTests('failed');
      const after = await request(app).post('/api/recovery/locks/release').set('Cookie', adminCookie)
        .send({ scope: 'storage', resourceKey: storage.storageKey });
      expect(after.status).toBe(200);
    });

    it('answers what boot proved once the operation is settled', async () => {
      const { operationId } = await seedParked();
      operations.RecoveryOperationStore.getInstance().settleReconciled(operationId, { state: 'failed', errorClass: 'interrupted' });
      service().markReadyForTests();
      const settled = await request(app).get(`/api/recovery/operations/${operationId}`).set('Cookie', adminCookie);
      expect(settled.status).toBe(200);
      expect(settled.body.operation).toMatchObject({ state: 'failed', errorClass: 'interrupted' });
    });

    it('reports an unproven ending once boot has finished and stays unproven', async () => {
      const { operationId } = await seedParked();
      service().markReadyForTests();
      const res = await request(app).get(`/api/recovery/operations/${operationId}`).set('Cookie', adminCookie);
      expect(res.status).toBe(200);
      expect(res.body.operation).toMatchObject({ state: 'completion_unknown', errorClass: 'interrupted' });
    });

    it('reports the parked ending when boot failed before it reached the reconciler, since nothing will settle it', async () => {
      const { operationId } = await seedParked();
      service().setBootStateForTests('failed');
      const res = await request(app).get(`/api/recovery/operations/${operationId}`).set('Cookie', adminCookie);
      expect(res.status).toBe(200);
      expect(res.body.operation).toMatchObject({ state: 'completion_unknown', errorClass: 'interrupted' });
    });

    it('reports it when no boot sequence ever started, since there is nothing to wait for', async () => {
      const { operationId } = await seedParked();
      service().setBootStateForTests('idle');
      const res = await request(app).get(`/api/recovery/operations/${operationId}`).set('Cookie', adminCookie);
      expect(res.status).toBe(200);
    });

    it('does not hold back a new-volume restore, whose operation boot never settles later', async () => {
      const { operationId, intentId } = await seedParked();
      recoveryDbModule.recoveryDb().prepare("UPDATE recovery_restore_intents SET target_mode = 'new_volume' WHERE id = ?").run(intentId);
      const res = await request(app).get(`/api/recovery/operations/${operationId}`).set('Cookie', adminCookie);
      expect(res.status).toBe(200);
    });

    it('does not hold back an overwrite that ended unproven for a reason other than an interruption', async () => {
      const { operationId } = await seedParked({ errorClass: 'node_error' });
      const res = await request(app).get(`/api/recovery/operations/${operationId}`).set('Cookie', adminCookie);
      expect(res.status).toBe(200);
    });

    it('does not hold back an interrupted operation that is not a restore', async () => {
      const pointId = await seedPoint();
      const point = points.RecoveryPointStore.getInstance().get(pointId)!;
      const captureId = randomUUID();
      recoveryDbModule.recoveryDb().prepare(`INSERT INTO recovery_operations
        (id, idempotency_key, kind, storage_id, point_id, actor, transport, state, error_class, process_epoch, created_at, updated_at)
        VALUES (?, ?, 'create_point', ?, ?, 'admin', 'local', 'completion_unknown', 'interrupted', 'e', 1, 1)`)
        .run(captureId, randomUUID(), point.storageId, pointId);
      engine.RecoveryEngineService.resetForTests();
      service().setBootStateForTests('settling');
      const res = await request(app).get(`/api/recovery/operations/${captureId}`).set('Cookie', adminCookie);
      expect(res.status).toBe(200);
      expect(res.body.operation).toMatchObject({ state: 'completion_unknown' });
    });
  });
});

describe('GET /api/recovery/coverage', () => {
  function observeStorage(locator: string) {
    return identityStore.StorageIdentityStore.getInstance().observe({
      ownerNodeKey: 'docker-engine:engine-routes',
      kind: 'named_volume',
      locator,
      generationToken: 'tok',
      dependents: [],
    });
  }

  function seedRoot(storageId: string, repositoryId: string, completedAt = Date.now()): string {
    const point = points.RecoveryPointStore.getInstance().begin({
      kind: 'root',
      storageId,
      expectedGenerationToken: 'tok',
      repositoryId,
      trigger: 'manual',
      actor: 'admin',
      sourceOperationId: `op-${randomUUID()}`,
      sourceNodeKey: 'docker-engine:engine-routes',
      engineId: 'restic',
    });
    points.RecoveryPointStore.getInstance().finalize(point.id, {
      status: 'succeeded',
      evidence: {
        snapshotId: `snap-${randomUUID()}`,
        capture: { fileCount: 1, byteCount: 1, skippedCount: 0 },
        exclusions: [],
        consistency: 'unknown',
      },
    }, completedAt);
    return point.id;
  }

  function verifyRepository(repositoryId: string): void {
    points.RecoveryPointStore.getInstance().recordVerificationForRepository(
      repositoryId, 'engine_check_metadata', 'verified', null,
    );
  }

  it('is Protected when every qualifying root is fresh and verified', async () => {
    service().markReadyForTests();
    await registerEngine();
    const repositoryId = seedRepository();
    await stubDocker(['app_data']);
    const storage = observeStorage('app_data');
    seedRoot(storage.id, repositoryId);
    verifyRepository(repositoryId);

    const res = await request(app).get('/api/recovery/coverage').set('Cookie', adminCookie);

    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body).toMatchObject({
      scope: 'node',
      stackName: null,
      freshnessMs: ROOT_COVERAGE_FRESHNESS_MS,
      verdict: {
        state: 'protected',
        reason: 'all_roots_covered',
        rootCount: 1,
        qualifyingRootCount: 1,
        coveredRootCount: 1,
      },
    });
    const row = (res.body.storages as Array<Record<string, unknown>>).find((entry) => entry.locator === 'app_data');
    expect(row).toMatchObject({
      kind: 'named_volume',
      storageId: storage.id,
      verdict: 'protected',
      reason: 'all_roots_covered',
      reasons: ['covered'],
      qualifyingRootCount: 1,
      unsupported: false,
      unknown: false,
    });
    expect(row!.freshness).toMatchObject({ windowMs: ROOT_COVERAGE_FRESHNESS_MS, fresh: true });
    expect(typeof row!.lastVerifiedAt).toBe('number');
    expect(row!.lastVerifiedPointAt).toBe((row!.freshness as Record<string, unknown>).coveringPointCompletedAt);
    expect(row!.coveringPointId).toBe((row!.freshness as Record<string, unknown>).coveringPointId);
    expect(typeof row!.coveringPointId).toBe('string');
  });

  it('reports a stack scope with its declared volume and the stack aggregate', async () => {
    service().markReadyForTests();
    await registerEngine();
    const repositoryId = seedRepository();
    await stubDocker(['app_data', 'other_data']);
    const storage = observeStorage('app_data');
    seedRoot(storage.id, repositoryId);
    verifyRepository(repositoryId);
    const stackDir = path.join(process.env.COMPOSE_DIR!, 'coverage-alpha');
    fs.mkdirSync(stackDir, { recursive: true });
    fs.writeFileSync(
      path.join(stackDir, 'compose.yaml'),
      'services:\n  web:\n    image: nginx\n    volumes:\n      - app_data:/data\nvolumes:\n  app_data:\n    name: app_data\n',
    );
    const { ComposeService } = await import('../services/ComposeService');
    vi.spyOn(ComposeService, 'getInstance').mockReturnValue({
      renderConfig: async (stackName: string) => ({
        rendered: JSON.stringify({
          name: stackName,
          services: { web: { image: 'nginx', storageMounts: [] } },
          networks: {},
          volumes: { data: { name: 'app_data' } },
        }),
        stderr: '',
        timedOut: false,
      }),
    } as never);
    try {
      const res = await request(app).get('/api/recovery/coverage?stack=coverage-alpha').set('Cookie', adminCookie);

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ scope: 'stack', stackName: 'coverage-alpha' });
      const rows = res.body.storages as Array<Record<string, unknown>>;
      expect(rows.find((row) => row.locator === 'app_data')).toMatchObject({ verdict: 'protected' });
      // A volume another stack owns is not part of this stack's report.
      expect(rows.find((row) => row.locator === 'other_data')).toBeUndefined();
      expect(res.body.verdict.coveredRootCount).toBe(1);
      expect(res.body.verdict.rootCount).toBe(rows.length);
      // The stack's source directory has no point, so the covered volume alone
      // cannot make the stack read protected.
      expect(res.body.verdict.state).toBe('partially_protected');
    } finally {
      fs.rmSync(stackDir, { recursive: true, force: true });
    }
  });

  it('is Partially protected when one root is stale', async () => {
    service().markReadyForTests();
    await registerEngine();
    const repositoryId = seedRepository();
    await stubDocker(['fresh_data', 'stale_data']);
    const fresh = observeStorage('fresh_data');
    const stale = observeStorage('stale_data');
    seedRoot(fresh.id, repositoryId);
    seedRoot(stale.id, repositoryId, Date.now() - ROOT_COVERAGE_FRESHNESS_MS - 60_000);
    verifyRepository(repositoryId);

    const res = await request(app).get('/api/recovery/coverage').set('Cookie', adminCookie);

    expect(res.status).toBe(200);
    expect(res.body.verdict).toMatchObject({
      state: 'partially_protected',
      reason: 'some_roots_covered',
      rootCount: 2,
      qualifyingRootCount: 2,
      coveredRootCount: 1,
    });
    const rows = res.body.storages as Array<Record<string, unknown>>;
    expect(rows.find((entry) => entry.locator === 'fresh_data')).toMatchObject({ verdict: 'protected' });
    const staleRow = rows.find((entry) => entry.locator === 'stale_data');
    expect(staleRow).toMatchObject({ verdict: 'unprotected', reasons: ['stale'], unknown: false, unsupported: false });
    expect((staleRow!.freshness as Record<string, unknown>).fresh).toBe(false);
  });

  it('is Unknown when a root has insufficient evidence', async () => {
    service().markReadyForTests();
    await registerEngine();
    const DockerController = (await import('../services/DockerController')).default;
    vi.spyOn(DockerController.prototype, 'getDocker').mockReturnValue({
      info: async () => ({ ID: 'engine-routes' }),
      listVolumes: async () => ({
        Volumes: [{ Name: 'broken_data', Driver: 'local', Labels: {}, CreatedAt: new Date().toISOString() }],
      }),
      listContainers: async () => [],
      getVolume: () => ({
        inspect: async () => { throw Object.assign(new Error('daemon unavailable'), { statusCode: 500 }); },
      }),
      getImage: () => ({ inspect: async () => ({ Id: 'sha256:helper' }) }),
    } as unknown as import('dockerode'));

    const res = await request(app).get('/api/recovery/coverage').set('Cookie', adminCookie);

    expect(res.status).toBe(200);
    expect(res.body.verdict).toMatchObject({
      state: 'unknown',
      reason: 'root_evidence_unknown',
      rootCount: 1,
      qualifyingRootCount: 1,
      coveredRootCount: 0,
    });
    expect(res.body.storages).toHaveLength(1);
    expect(res.body.storages[0]).toMatchObject({
      kind: 'named_volume',
      locator: 'broken_data',
      verdict: 'unknown',
      reasons: ['identity_unknown'],
      unknown: true,
      unsupported: false,
    });
    // A failed inspect still names the volume the caller asked about.
    expect(res.body.storages[0].storageKey).toEqual(expect.any(String));
  });

  it('is Unprotected when no root qualifies', async () => {
    service().markReadyForTests();
    await registerEngine();
    await stubDocker(['sencho-recovery-unqualifying-g1']);

    const res = await request(app).get('/api/recovery/coverage').set('Cookie', adminCookie);

    expect(res.status).toBe(200);
    expect(res.body.verdict).toMatchObject({
      state: 'unprotected',
      reason: 'no_root_covered',
      rootCount: 1,
      qualifyingRootCount: 0,
      coveredRootCount: 0,
    });
    expect(res.body.storages[0]).toMatchObject({
      kind: 'named_volume',
      verdict: 'unprotected',
      reasons: ['unsupported'],
      qualifyingRootCount: 0,
      unsupported: true,
      unknown: false,
    });
    // An ineligible volume has no stored identity yet, but its name still names one.
    expect(res.body.storages[0].storageKey).toEqual(expect.any(String));
  });

  it('answers 503 capability_unavailable on a node without volume protection', async () => {
    const res = await request(app).get('/api/recovery/coverage').set('Cookie', adminCookie);

    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({
      errorClass: 'capability_unavailable',
      code: 'CAPABILITY_UNAVAILABLE',
    });
    expect(res.body.storages).toBeUndefined();
  });

  it('refuses a caller without stack:read instead of returning an empty report', async () => {
    const { ROLE_PERMISSIONS } = await import('../middleware/permissions');
    const original = [...ROLE_PERMISSIONS.viewer];
    ROLE_PERMISSIONS.viewer.splice(0, ROLE_PERMISSIONS.viewer.length, ...original.filter((action) => action !== 'stack:read'));
    try {
      const res = await request(app).get('/api/recovery/coverage?stack=alpha').set('Cookie', viewerCookie);
      expect(res.status).toBe(403);
      expect(res.body).toMatchObject({
        errorClass: 'permission_denied',
        code: 'PERMISSION_DENIED',
      });
      expect(res.body.storages).toBeUndefined();
    } finally {
      ROLE_PERMISSIONS.viewer.splice(0, ROLE_PERMISSIONS.viewer.length, ...original);
    }
  });

  it('refuses a caller who may not read one storage identity instead of omitting it', async () => {
    service().markReadyForTests();
    await registerEngine();
    const repositoryId = seedRepository();
    await stubDocker(['detached_data']);
    const storage = observeStorage('detached_data');
    seedRoot(storage.id, repositoryId);
    verifyRepository(repositoryId);

    // The viewer reads stacks but not system settings. A volume with no stack
    // depending on it now but with historical points needs that floor.
    const denied = await request(app).get('/api/recovery/coverage').set('Cookie', viewerCookie);
    expect(denied.status).toBe(403);
    expect(denied.body).toMatchObject({ errorClass: 'permission_denied', code: 'PERMISSION_DENIED' });
    expect(denied.body.storages).toBeUndefined();
    expect((await request(app).get('/api/recovery/coverage').set('Cookie', adminCookie)).status).toBe(200);
  });

  it('refuses a stack-scoped caller when the storage also names another stack', async () => {
    service().markReadyForTests();
    await registerEngine();
    await stubDocker(
      ['app_data'],
      { app_data: { 'com.docker.compose.project': 'coverage-beta' } },
      [{
        Labels: { 'com.docker.compose.project': 'coverage-beta', 'com.docker.compose.service': 'web' },
        Mounts: [{ Type: 'volume', Name: 'app_data' }],
      }],
    );
    const alphaDir = path.join(process.env.COMPOSE_DIR!, 'coverage-alpha');
    const betaDir = path.join(process.env.COMPOSE_DIR!, 'coverage-beta');
    fs.mkdirSync(alphaDir, { recursive: true });
    fs.mkdirSync(betaDir, { recursive: true });
    fs.writeFileSync(path.join(alphaDir, 'compose.yaml'), 'services:\n  web:\n    image: nginx\n');
    fs.writeFileSync(path.join(betaDir, 'compose.yaml'), 'services:\n  web:\n    image: nginx\n');
    const { ComposeService } = await import('../services/ComposeService');
    vi.spyOn(ComposeService, 'getInstance').mockReturnValue({
      renderConfig: async (stackName: string) => ({
        rendered: JSON.stringify({
          name: stackName,
          services: { web: { image: 'nginx', storageMounts: [] } },
          networks: {},
          volumes: { data: { name: 'app_data' } },
        }),
        stderr: '',
        timedOut: false,
      }),
    } as never);
    const scoped = await loginNewUser('coverage-scoped-alpha', 'viewer');
    DatabaseService.getInstance().addRoleAssignment({
      user_id: scoped.userId,
      role: 'node-admin',
      resource_type: 'stack',
      resource_id: 'coverage-alpha',
      node_id: nodeId,
    });
    const { ROLE_PERMISSIONS } = await import('../middleware/permissions');
    const original = [...ROLE_PERMISSIONS.viewer];
    ROLE_PERMISSIONS.viewer.splice(0, ROLE_PERMISSIONS.viewer.length, ...original.filter((action) => action !== 'stack:read'));
    try {
      const res = await request(app).get('/api/recovery/coverage?stack=coverage-alpha').set('Cookie', scoped.cookie);
      expect(res.status).toBe(403);
      expect(res.body).toMatchObject({ errorClass: 'permission_denied', code: 'PERMISSION_DENIED' });
      expect(res.body.storages).toBeUndefined();

      // Give the same caller the other dependent stack: the report is then allowed,
      // so the refusal above came from the per-storage check, not another gate.
      DatabaseService.getInstance().addRoleAssignment({
        user_id: scoped.userId,
        role: 'node-admin',
        resource_type: 'stack',
        resource_id: 'coverage-beta',
        node_id: nodeId,
      });
      const allowed = await request(app).get('/api/recovery/coverage?stack=coverage-alpha').set('Cookie', scoped.cookie);
      expect(allowed.status).toBe(200);
      expect(allowed.body.storages.length).toBeGreaterThan(0);
    } finally {
      ROLE_PERMISSIONS.viewer.splice(0, ROLE_PERMISSIONS.viewer.length, ...original);
      fs.rmSync(alphaDir, { recursive: true, force: true });
      fs.rmSync(betaDir, { recursive: true, force: true });
    }
  });

  it('answers 409 update_required when the node contract is older', async () => {
    const capabilityModule = await import('../services/recovery/capability');
    const spy = vi.spyOn(capabilityModule, 'getLocalVolumeProtectionStatus').mockReturnValue({
      capability: 'volume-protection-v1',
      version: 1,
      state: 'update_required',
      reason: 'node_contract_older',
    });
    try {
      const res = await request(app).get('/api/recovery/coverage').set('Cookie', adminCookie);
      expect(res.status).toBe(409);
      expect(res.body).toMatchObject({ errorClass: 'update_required', code: 'UPDATE_REQUIRED' });
      expect(res.body.storages).toBeUndefined();
    } finally {
      spy.mockRestore();
    }
  });
});
