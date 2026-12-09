/**
 * The maintenance status read: no helper, a cached capacity measurement, a lock
 * whose lease expired while its process is alive, the missing secondary copy
 * warning, and the same answer over every transport.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import { randomUUID } from 'crypto';
import { setupTestDb, cleanupTestDb, loginAsTestAdmin, TEST_JWT_SECRET } from './helpers/setupTestDb';
import { PROXY_ROLE_HEADER } from '../services/license-headers';

const { mockFsSize, mockDockerInfo, mockDockerDf } = vi.hoisted(() => ({
  mockFsSize: vi.fn(),
  mockDockerInfo: vi.fn(),
  mockDockerDf: vi.fn(),
}));

vi.mock('systeminformation', () => ({
  default: {
    fsSize: (...args: unknown[]) => mockFsSize(...args),
  },
}));

let tmpDir: string;
let app: import('express').Express;
let adminCookie: string;
let nodeId: number;
let engine: typeof import('../services/recovery/operationRunner');
let repositories: typeof import('../services/recovery/repositories');
let operations: typeof import('../services/recovery/operations');
let maintenanceRuns: typeof import('../services/recovery/maintenanceRuns');
let statusModule: typeof import('../services/recovery/maintenanceStatus');
let recoveryDbModule: typeof import('../services/recovery/recoveryDb');
let settingsModule: typeof import('../services/recovery/retentionSettings');
let schedulerStateModule: typeof import('../services/recovery/schedulerState');

const ENGINE = 'docker-engine:maintenance';
const LOCATOR = 'sencho-recovery-maintenance-g1';

beforeAll(async () => {
  tmpDir = await setupTestDb();
  ({ app } = await import('../index'));
  engine = await import('../services/recovery/operationRunner');
  repositories = await import('../services/recovery/repositories');
  operations = await import('../services/recovery/operations');
  maintenanceRuns = await import('../services/recovery/maintenanceRuns');
  statusModule = await import('../services/recovery/maintenanceStatus');
  recoveryDbModule = await import('../services/recovery/recoveryDb');
  settingsModule = await import('../services/recovery/retentionSettings');
  schedulerStateModule = await import('../services/recovery/schedulerState');
  const { DatabaseService } = await import('../services/DatabaseService');
  nodeId = DatabaseService.getInstance().getDefaultNode()?.id ?? 1;
  adminCookie = await loginAsTestAdmin(app);
});

afterAll(() => cleanupTestDb(tmpDir));

beforeEach(async () => {
  await engine.RecoveryEngineService.getInstance(nodeId).whenIdleForTests();
  engine.RecoveryEngineService.resetForTests();
  statusModule.resetMaintenanceStatusCacheForTests();
  vi.restoreAllMocks();
  mockFsSize.mockResolvedValue([{ mount: '/', size: 1_000, used: 900, use: 90 }]);
  mockDockerInfo.mockResolvedValue({ DockerRootDir: '/var/lib/docker' });
  mockDockerDf.mockResolvedValue({ Volumes: [{ Name: LOCATOR, UsageData: { Size: 123_456 } }] });
  const DockerController = (await import('../services/DockerController')).default;
  vi.spyOn(DockerController.prototype, 'getDocker').mockReturnValue({
    info: mockDockerInfo,
    df: mockDockerDf,
  } as never);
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

afterEach(() => {
  vi.restoreAllMocks();
});

function seedRepository(): string {
  const store = repositories.RecoveryRepositoryStore.getInstance();
  const repository = store.register({
    ownerNodeKey: ENGINE, kind: 'local_volume', locator: LOCATOR, failureDomain: 'same_failure_domain',
  });
  store.storeSecret(repository.id, 'maintenance-secret');
  store.setFingerprint(repository.id, 'b'.repeat(64));
  store.setActive(repository.id);
  return repository.id;
}

const get = (auth = adminCookie) => request(app).get('/api/recovery/maintenance').set('Cookie', auth);

describe('GET /api/recovery/maintenance', () => {
  it('starts no helper and reports the repository, warnings and measured capacity', async () => {
    seedRepository();
    const helperRun = vi.fn(async () => ({ exitCode: 0, stderrTail: '', aborted: false, killed: false }));
    engine.RecoveryEngineService.getInstance(nodeId).setHelperRunnerForTests({ run: helperRun } as never);

    const res = await get();
    expect(res.status).toBe(200);
    expect(helperRun).not.toHaveBeenCalled();
    expect(res.body.repository).toMatchObject({
      locator: LOCATOR,
      generation: 1,
      fingerprint: 'b'.repeat(64),
      secretState: 'stored',
      failureDomain: 'same_failure_domain',
      warning: expect.stringContaining('not an off-host copy'),
    });
    expect(res.body.missingSecondaryCopy).toMatchObject({
      onlyLocalVolumes: true,
      warning: expect.stringContaining('off-host copy'),
    });
    expect(res.body.warnings).toEqual(expect.arrayContaining([expect.stringMatching(/off-host copy/)]));
    expect(res.body.capacity.dockerRoot).toMatchObject({
      status: 'measured', path: '/var/lib/docker', usedBytes: 900, totalBytes: 1_000, percent: 90,
    });
    expect(res.body.capacity.dockerRoot.warning).toContain('85%');
    expect(res.body.capacity.repositoryVolume).toMatchObject({
      status: 'measured', name: LOCATOR, sizeBytes: 123_456,
    });
  });

  it('reports the default schedule without writing a settings row', async () => {
    seedRepository();
    const res = await get();
    expect(res.status).toBe(200);
    expect(res.body.schedule).toMatchObject({
      enabled: false,
      cron: '0 3 * * *',
      lastSlot: null,
      lastRunAt: null,
      lastOutcome: null,
      lastMessage: null,
      policyVersion: 1,
    });
    expect(res.body.schedule.nextRun).toBeGreaterThan(Date.now() - 60_000);
    const rows = recoveryDbModule.recoveryDb()
      .prepare('SELECT COUNT(*) AS n FROM recovery_retention_settings').get() as { n: number };
    expect(rows.n).toBe(0);
  });

  it('reports the persisted schedule state and policy version', async () => {
    seedRepository();
    settingsModule.RetentionSettingsStore.getInstance().update({ enabled: true, cron: '30 2 * * *' }, 'admin');
    schedulerStateModule.SchedulerStateStore.getInstance().record({
      lastSlot: Date.UTC(2026, 11, 6, 2, 30, 0),
      lastRunAt: Date.UTC(2026, 11, 6, 2, 31, 0),
      lastOutcome: 'nothing_to_do',
      lastMessage: 'Nothing to remove at this scheduled slot; no operation was created.',
    });

    const res = await get();
    expect(res.status).toBe(200);
    expect(res.body.schedule).toMatchObject({
      enabled: true,
      cron: '30 2 * * *',
      lastSlot: Date.UTC(2026, 11, 6, 2, 30, 0),
      lastRunAt: Date.UTC(2026, 11, 6, 2, 31, 0),
      lastOutcome: 'nothing_to_do',
      lastMessage: 'Nothing to remove at this scheduled slot; no operation was created.',
      policyVersion: 1,
    });
  });

  it('uses the configured capacity warning threshold instead of the fixed default', async () => {
    seedRepository();
    mockFsSize.mockResolvedValue([{ mount: '/', size: 1_000, used: 900, use: 90 }]);

    settingsModule.RetentionSettingsStore.getInstance().update({ capacityWarnPercent: 95 }, 'admin');
    const quiet = await get();
    expect(quiet.body.capacity.dockerRoot.warning).toBeNull();

    settingsModule.RetentionSettingsStore.getInstance().update({ capacityWarnPercent: 80 }, 'admin');
    const warned = await get();
    expect(warned.body.capacity.dockerRoot.warning).toContain('80%');
    expect(warned.body.warnings).toEqual(expect.arrayContaining([expect.stringContaining('80%')]));
  });

  it('serves a second read from the capacity cache without a second daemon call', async () => {
    seedRepository();
    expect((await get()).status).toBe(200);
    expect((await get()).status).toBe(200);
    expect(mockDockerInfo).toHaveBeenCalledTimes(1);
    expect(mockDockerDf).toHaveBeenCalledTimes(1);
    expect(mockFsSize).toHaveBeenCalledTimes(1);
  });

  it('degrades a failed df to unknown values with a warning instead of failing the status', async () => {
    seedRepository();
    mockDockerDf.mockRejectedValue(new Error('daemon gone'));
    const res = await get();
    expect(res.status).toBe(200);
    expect(res.body.capacity.repositoryVolume).toMatchObject({ status: 'unknown', sizeBytes: null });
    expect(res.body.capacity.repositoryVolume.warning).toEqual(expect.any(String));
    expect(res.body.capacity.dockerRoot.status).toBe('measured');
  });

  it('reports a lock whose lease expired while its process is alive as needing review', async () => {
    const repositoryId = seedRepository();
    const store = operations.RecoveryOperationStore.getInstance();
    const holder = store.start({
      idempotencyKey: randomUUID(), kind: 'create_point', actor: 'admin', transport: 'local',
      requestDigest: engine.sha256Digest(['maintenance-holder']),
    }).operation;
    store.markRunning(holder.id);
    store.acquireLock('repository', repositoryId, holder.id);
    recoveryDbModule.recoveryDb()
      .prepare('UPDATE recovery_locks SET lease_expires_at = ? WHERE scope = ? AND resource_key = ?')
      .run(Date.now() - 60_000, 'repository', repositoryId);

    const res = await get();
    expect(res.status).toBe(200);
    expect(res.body.locks).toHaveLength(1);
    expect(res.body.locks[0]).toMatchObject({
      scope: 'repository',
      resourceKey: repositoryId,
      ownerOperationId: holder.id,
      ownerOperationKind: 'create_point',
      needsReview: true,
      reviewReason: 'lease_expired',
    });
    expect(res.body.warnings).toEqual(expect.arrayContaining([expect.stringMatching(/needs review/)]));
  });

  it('includes the most recent maintenance runs, newest first', async () => {
    const repositoryId = seedRepository();
    const store = operations.RecoveryOperationStore.getInstance();
    for (const index of [1, 2]) {
      const operation = store.start({
        idempotencyKey: randomUUID(), kind: 'retention_prune', actor: 'admin', transport: 'local',
        requestDigest: engine.sha256Digest(['run', String(index)]),
      }).operation;
      maintenanceRuns.MaintenanceRunStore.getInstance().create({
        operationId: operation.id,
        repositoryId,
        planDigest: String(index).repeat(64),
        planGeneratedAt: index,
        policy: {},
        expectedSnapshots: [],
      }, 1_000 + index);
    }
    const res = await get();
    expect(res.status).toBe(200);
    expect(res.body.maintenanceRuns).toHaveLength(2);
    expect(res.body.maintenanceRuns[0].planDigest).toBe('2'.repeat(64));
  });

  it.each(['local', 'node_proxy'] as const)('answers the same shape to a %s caller', async (scope) => {
    seedRepository();
    const token = scope === 'local'
      ? null
      : jwt.sign({ scope }, TEST_JWT_SECRET, { expiresIn: '1m' });
    const req = request(app).get('/api/recovery/maintenance');
    if (token) req.set('Authorization', `Bearer ${token}`).set(PROXY_ROLE_HEADER, 'admin');
    else req.set('Cookie', adminCookie);
    const res = await req;
    expect(res.status).toBe(200);
    expect(Object.keys(res.body).sort()).toEqual(
      ['capacity', 'locks', 'maintenanceRuns', 'missingSecondaryCopy', 'repository', 'schedule', 'warnings'],
    );
  });

  it('refuses a caller without system settings', async () => {
    const bcrypt = (await import('bcrypt')).default;
    const { DatabaseService } = await import('../services/DatabaseService');
    DatabaseService.getInstance().addUser({
      username: 'maintenance-viewer', password_hash: await bcrypt.hash('maintenance-pass', 1), role: 'viewer',
    });
    const login = await request(app).post('/api/auth/login')
      .send({ username: 'maintenance-viewer', password: 'maintenance-pass' });
    const cookies = login.headers['set-cookie'];
    const cookie = Array.isArray(cookies) ? cookies.join('; ') : String(cookies ?? '');
    const res = await get(cookie);
    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ errorClass: 'permission_denied', code: 'PERMISSION_DENIED' });
  });
});
