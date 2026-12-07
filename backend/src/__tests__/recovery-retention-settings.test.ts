/**
 * The retention settings store and its API: the locked defaults are returned
 * without writing a row, a partial update is merged and validated, unknown and
 * out-of-bounds values are refused, and an identical PUT is idempotent. The
 * stored policy is what the plan evaluates, so changing it changes the digest.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import request from 'supertest';
import { setupTestDb, cleanupTestDb, loginAsTestAdmin } from './helpers/setupTestDb';

let tmpDir: string;
let app: import('express').Express;
let adminCookie: string;
let settingsModule: typeof import('../services/recovery/retentionSettings');
let retentionPlan: typeof import('../services/recovery/retentionPlan');
let recoveryDbModule: typeof import('../services/recovery/recoveryDb');

const BOUNDS = {
  capacityWarnPercent: { min: 1, max: 100 },
  cron: { fields: 5, timezone: 'UTC' },
  pathPoints: {
    maxAgeDays: { min: 1, max: 3650 },
    maxCount: { min: 1, max: 10000 },
  },
  rootPoints: {
    maxAgeDays: { min: 1, max: 3650 },
    maxCount: { min: 1, max: 10000 },
  },
};

beforeAll(async () => {
  tmpDir = await setupTestDb();
  ({ app } = await import('../index'));
  settingsModule = await import('../services/recovery/retentionSettings');
  retentionPlan = await import('../services/recovery/retentionPlan');
  recoveryDbModule = await import('../services/recovery/recoveryDb');
  adminCookie = await loginAsTestAdmin(app);
});

afterAll(() => cleanupTestDb(tmpDir));

beforeEach(() => {
  vi.restoreAllMocks();
  settingsModule.resetRetentionSettingsStoreForTests();
  const db = recoveryDbModule.recoveryDb();
  db.prepare('DELETE FROM recovery_retention_settings').run();
  db.prepare('DELETE FROM recovery_scheduler_state').run();
  db.prepare("DELETE FROM system_state WHERE key = 'recovery_active_repository_id'").run();
});

const get = () => request(app).get('/api/recovery/settings').set('Cookie', adminCookie);
const put = (body: unknown) => request(app).put('/api/recovery/settings').set('Cookie', adminCookie).send(body as object);

function rowCount(): number {
  return (recoveryDbModule.recoveryDb()
    .prepare('SELECT COUNT(*) AS n FROM recovery_retention_settings').get() as { n: number }).n;
}

describe('GET /api/recovery/settings', () => {
  it('returns the locked defaults without writing a row', async () => {
    const res = await get();
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      enabled: false,
      cron: '0 3 * * *',
      capacityWarnPercent: 85,
      policy: {
        version: 1,
        pathPoints: { maxAgeDays: 14, maxCount: 100 },
        rootPoints: { maxAgeDays: 30, maxCount: 10 },
      },
      updatedAt: null,
      updatedBy: null,
      version: 0,
      bounds: BOUNDS,
    });
    expect(rowCount()).toBe(0);
  });

  it('requires system:settings', async () => {
    const bcrypt = (await import('bcrypt')).default;
    const { DatabaseService } = await import('../services/DatabaseService');
    DatabaseService.getInstance().addUser({
      username: 'settings-viewer', password_hash: await bcrypt.hash('settings-pass', 1), role: 'viewer',
    });
    const login = await request(app).post('/api/auth/login')
      .send({ username: 'settings-viewer', password: 'settings-pass' });
    const cookies = login.headers['set-cookie'] as unknown as string[] | undefined;
    const cookie = Array.isArray(cookies) ? cookies.join('; ') : String(cookies ?? '');
    const res = await request(app).get('/api/recovery/settings').set('Cookie', cookie);
    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ errorClass: 'permission_denied', code: 'PERMISSION_DENIED' });
  });
});

describe('PUT /api/recovery/settings', () => {
  it('merges a partial update over the defaults and writes one row', async () => {
    const res = await put({ enabled: true, cron: '15 4 * * *', capacityWarnPercent: 90 });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      enabled: true,
      cron: '15 4 * * *',
      capacityWarnPercent: 90,
      policy: {
        pathPoints: { maxAgeDays: 14, maxCount: 100 },
        rootPoints: { maxAgeDays: 30, maxCount: 10 },
      },
      updatedBy: 'testadmin',
    });
    expect(res.body.updatedAt).toEqual(expect.any(Number));
    expect(res.body.version).toBe(res.body.updatedAt);
    expect(rowCount()).toBe(1);
  });

  it('merges a partial nested policy', async () => {
    const res = await put({ policy: { pathPoints: { maxCount: 50 } } });
    expect(res.status).toBe(200);
    expect(res.body.policy).toMatchObject({
      version: 1,
      pathPoints: { maxAgeDays: 14, maxCount: 50 },
      rootPoints: { maxAgeDays: 30, maxCount: 10 },
    });
  });

  it('is idempotent for an identical PUT and keeps the row version', async () => {
    const first = await put({ enabled: true, cron: '0 5 * * *' });
    expect(first.status).toBe(200);
    const second = await put({ enabled: true, cron: '0 5 * * *' });
    expect(second.status).toBe(200);
    expect(second.body.version).toBe(first.body.version);
    expect(second.body.updatedAt).toBe(first.body.updatedAt);
    expect(rowCount()).toBe(1);
  });

  it.each([
    ['a six-field cron', { cron: '0 0 3 * * *' }],
    ['an unparseable cron', { cron: 'every night' }],
    ['a warn percent below the minimum', { capacityWarnPercent: 0 }],
    ['a warn percent above the maximum', { capacityWarnPercent: 101 }],
    ['a non-integer warn percent', { capacityWarnPercent: 85.5 }],
    ['an age of zero days', { policy: { pathPoints: { maxAgeDays: 0 } } }],
    ['an age beyond the maximum', { policy: { rootPoints: { maxAgeDays: 3651 } } }],
    ['a count of zero', { policy: { pathPoints: { maxCount: 0 } } }],
    ['a count beyond the maximum', { policy: { rootPoints: { maxCount: 10001 } } }],
    ['a non-integer count', { policy: { pathPoints: { maxCount: 1.5 } } }],
    ['an unknown top-level field', { retentionDays: 14 }],
    ['an unknown policy field', { policy: { pathPoints: { keep: true } } }],
    ['a policy version other than 1', { policy: { version: 2 } }],
    ['a non-boolean enabled', { enabled: 'yes' }],
  ])('refuses %s with invalid_request', async (_label, body) => {
    const res = await put(body);
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ errorClass: 'invalid_request', code: 'INVALID_REQUEST' });
    expect(rowCount()).toBe(0);
  });

  it('does not read or write the Compose rollback settings', async () => {
    const { DatabaseService } = await import('../services/DatabaseService');
    const db = DatabaseService.getInstance();
    db.updateGlobalSetting('recovery_retention_days', '7');
    db.updateGlobalSetting('recovery_max_generations', '3');

    const res = await put({ enabled: true });
    expect(res.status).toBe(200);
    expect(db.getGlobalSettings()).toMatchObject({
      recovery_retention_days: '7',
      recovery_max_generations: '3',
    });
  });
});

describe('the stored policy feeds the plan', () => {
  it('changes the plan policy and its digest', async () => {
    const before = retentionPlan.buildRetentionPlan({ now: 1_000 });
    const res = await put({
      policy: {
        pathPoints: { maxAgeDays: 7, maxCount: 25 },
        rootPoints: { maxAgeDays: 60, maxCount: 4 },
      },
    });
    expect(res.status).toBe(200);
    const after = retentionPlan.buildRetentionPlan({ now: 1_000 });

    expect(after.policy).toEqual({
      version: 1,
      pathPoints: { maxAgeMs: 7 * 24 * 60 * 60 * 1000, maxCount: 25 },
      rootPoints: { maxAgeMs: 60 * 24 * 60 * 60 * 1000, maxCount: 4 },
    });
    expect(after.policy).not.toEqual(before.policy);
    expect(after.digest).not.toBe(before.digest);
  });
});
