/**
 * Integration tests for /api/settings (GET/POST/PATCH). These endpoints had
 * zero route-layer coverage prior to Phase 4B of the index.ts refactor; this
 * file locks down the shape before extraction.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import request from 'supertest';
import bcrypt from 'bcrypt';
import { setupTestDb, cleanupTestDb, loginAsTestAdmin } from './helpers/setupTestDb';
import { withLoopbackTargetProtection } from './helpers/allowLoopbackTargets';

let tmpDir: string;
let app: import('express').Express;
let DatabaseService: typeof import('../services/DatabaseService').DatabaseService;
let adminCookie: string;
let viewerCookie: string;

beforeAll(async () => {
  tmpDir = await setupTestDb();
  ({ DatabaseService } = await import('../services/DatabaseService'));

  const { LicenseService } = await import('../services/LicenseService');
  vi.spyOn(LicenseService.getInstance(), 'getTier').mockReturnValue('paid');

  ({ app } = await import('../index'));
  adminCookie = await loginAsTestAdmin(app);

  const viewerHash = await bcrypt.hash('viewerpass', 1);
  DatabaseService.getInstance().addUser({ username: 'settings-viewer', password_hash: viewerHash, role: 'viewer' });
  const viewerRes = await request(app).post('/api/auth/login').send({ username: 'settings-viewer', password: 'viewerpass' });
  const cookies = viewerRes.headers['set-cookie'] as string | string[];
  viewerCookie = Array.isArray(cookies) ? cookies[0] : cookies;
});

afterAll(() => cleanupTestDb(tmpDir));

describe('GET /api/settings', () => {
  it('rejects unauthenticated requests with 401', async () => {
    const res = await request(app).get('/api/settings');
    expect(res.status).toBe(401);
  });

  it('returns settings for authenticated users', async () => {
    const res = await request(app).get('/api/settings').set('Cookie', adminCookie);
    expect(res.status).toBe(200);
    expect(res.body).toBeInstanceOf(Object);
  });

  it('strips auth credentials from the response', async () => {
    const res = await request(app).get('/api/settings').set('Cookie', adminCookie);
    expect(res.status).toBe(200);
    expect(res.body.auth_username).toBeUndefined();
    expect(res.body.auth_password_hash).toBeUndefined();
    expect(res.body.auth_jwt_secret).toBeUndefined();
  });

  describe('credential projection (leak prevention)', () => {
    // Seeded leak-probe values are reset afterward so the shared test DB does
    // not carry them into later suites (matches the cleanup convention used by
    // the mesh_auto_recreate write test below).
    afterAll(() => {
      const db = DatabaseService.getInstance();
      for (const k of [
        'cloud_backup_access_key',
        'cloud_backup_secret_key',
        'cloud_backup_endpoint',
        'cloud_backup_bucket',
        'some_future_setting',
      ]) {
        db.updateGlobalSetting(k, '');
      }
      db.updateGlobalSetting('trivy_auto_update', '0');
      db.updateGlobalSetting('pre_deploy_scan_advisory', '0');
      db.updateGlobalSetting('mesh_auto_recreate', '0');
    });

    it('never returns credentials or other non-allowlisted keys, even to admins', async () => {
      // Cloud backup config is stored in global_settings by the cloud-backup
      // route (access key plaintext, secret key encrypted). The generic settings
      // GET projects an allowlist, so these credentials and any other key written
      // to the table are never disclosed here.
      const db = DatabaseService.getInstance();
      db.updateGlobalSetting('cloud_backup_access_key', 'AKIA-must-not-leak');
      db.updateGlobalSetting('cloud_backup_secret_key', 'cipher-must-not-leak');
      db.updateGlobalSetting('cloud_backup_endpoint', 'https://s3.example.com');
      db.updateGlobalSetting('cloud_backup_bucket', 'private-bucket');
      db.updateGlobalSetting('trivy_auto_update', '1');
      // Scanner toggles live under /api/security/*, never the generic settings
      // allowlist, so the advisory key must not surface here either.
      db.updateGlobalSetting('pre_deploy_scan_advisory', '1');
      // A key that is neither allowlisted nor obviously sensitive: the allowlist
      // must still exclude it. This locks the fail-closed contract that is the
      // reason the GET uses an allowlist rather than a denylist.
      db.updateGlobalSetting('some_future_setting', 'should-not-appear');
      db.updateGlobalSetting('host_cpu_limit', '80');
      db.updateGlobalSetting('mesh_auto_recreate', '1');

      const res = await request(app).get('/api/settings').set('Cookie', adminCookie);
      expect(res.status).toBe(200);
      expect(res.body.cloud_backup_access_key).toBeUndefined();
      expect(res.body.cloud_backup_secret_key).toBeUndefined();
      expect(res.body.cloud_backup_endpoint).toBeUndefined();
      expect(res.body.cloud_backup_bucket).toBeUndefined();
      expect(res.body.trivy_auto_update).toBeUndefined();
      expect(res.body.pre_deploy_scan_advisory).toBeUndefined();
      expect(res.body.some_future_setting).toBeUndefined();
      // Allowlisted keys still come through. Two structurally different keys (a
      // numeric and an enum-shaped one) prove the projection passes the whole
      // allowlist, not just one key.
      expect(res.body.host_cpu_limit).toBe('80');
      expect(res.body.mesh_auto_recreate).toBe('1');
    });

    it('allows non-admin users to read settings without leaking credentials', async () => {
      // Settings is read-only for non-admins; write is admin-gated separately.
      // The leak matters most here: a viewer must never receive backup creds.
      DatabaseService.getInstance().updateGlobalSetting('cloud_backup_access_key', 'AKIA-viewer-must-not-see');
      const res = await request(app).get('/api/settings').set('Cookie', viewerCookie);
      expect(res.status).toBe(200);
      expect(res.body.cloud_backup_access_key).toBeUndefined();
      expect(res.body.auth_password_hash).toBeUndefined();
    });
  });
});

describe('POST /api/settings (single-key write)', () => {
  it('rejects unauthenticated requests with 401', async () => {
    const res = await request(app).post('/api/settings').send({ key: 'host_cpu_limit', value: '80' });
    expect(res.status).toBe(401);
  });

  it('rejects non-admin users with 403', async () => {
    const res = await request(app)
      .post('/api/settings')
      .set('Cookie', viewerCookie)
      .send({ key: 'host_cpu_limit', value: '80' });
    expect(res.status).toBe(403);
  });

  it('rejects disallowed setting keys with 400', async () => {
    const res = await request(app)
      .post('/api/settings')
      .set('Cookie', adminCookie)
      .send({ key: 'auth_jwt_secret', value: 'pwned' });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/Invalid or disallowed setting key/);
  });

  it('rejects missing value with 400', async () => {
    const res = await request(app)
      .post('/api/settings')
      .set('Cookie', adminCookie)
      .send({ key: 'host_cpu_limit' });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/value is required/);
  });

  it('updates an allowlisted key', async () => {
    const res = await request(app)
      .post('/api/settings')
      .set('Cookie', adminCookie)
      .send({ key: 'host_cpu_limit', value: '75' });
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);

    const settings = DatabaseService.getInstance().getGlobalSettings();
    expect(settings.host_cpu_limit).toBe('75');
  });

  it('rejects an enum-shaped key whose value is not one of the allowed literals', async () => {
    // Regression: the single-key POST previously wrote `String(value)`
    // without re-validating, so an allowlisted enum-shaped key like
    // `mesh_auto_recreate` could store arbitrary strings (`'banana'`)
    // that the bulk PATCH would later refuse. The single-key path now
    // routes through the same SettingsPatchSchema as PATCH.
    const res = await request(app)
      .post('/api/settings')
      .set('Cookie', adminCookie)
      .send({ key: 'mesh_auto_recreate', value: 'banana' });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('Validation failed');
    expect(res.body.details).toBeInstanceOf(Object);
    const settings = DatabaseService.getInstance().getGlobalSettings();
    // Confirm the bad write did NOT leak through.
    expect(settings.mesh_auto_recreate).not.toBe('banana');
  });

  it('accepts a well-formed mesh_auto_recreate write', async () => {
    const res = await request(app)
      .post('/api/settings')
      .set('Cookie', adminCookie)
      .send({ key: 'mesh_auto_recreate', value: '1' });
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(DatabaseService.getInstance().getGlobalSettings().mesh_auto_recreate).toBe('1');
    // Reset for any later tests that read the value.
    DatabaseService.getInstance().updateGlobalSetting('mesh_auto_recreate', '0');
  });

  it('rejects an out-of-range numeric value on the single-key path (now schema-validated)', async () => {
    // Same regression class as mesh_auto_recreate=banana, but exercised
    // on a numeric setting to lock down the schema routing.
    const res = await request(app)
      .post('/api/settings')
      .set('Cookie', adminCookie)
      .send({ key: 'host_cpu_limit', value: '9999' });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('Validation failed');
  });
});

describe('prune_on_update (auto-prune after updates)', () => {
  it('defaults to ON in a freshly seeded database', () => {
    expect(DatabaseService.getInstance().getGlobalSettings().prune_on_update).toBe('1');
  });

  it('is exposed through the settings GET projection', async () => {
    const res = await request(app).get('/api/settings').set('Cookie', adminCookie);
    expect(res.status).toBe(200);
    expect(res.body.prune_on_update).toBeDefined();
  });

  it('accepts a well-formed prune_on_update write and persists it', async () => {
    const res = await request(app)
      .post('/api/settings')
      .set('Cookie', adminCookie)
      .send({ key: 'prune_on_update', value: '0' });
    expect(res.status).toBe(200);
    expect(DatabaseService.getInstance().getGlobalSettings().prune_on_update).toBe('0');
    // Restore the seeded default so later suites observe the shipped behavior.
    DatabaseService.getInstance().updateGlobalSetting('prune_on_update', '1');
  });

  it('rejects a non-enum prune_on_update value (400) and does not write it', async () => {
    const res = await request(app)
      .post('/api/settings')
      .set('Cookie', adminCookie)
      .send({ key: 'prune_on_update', value: 'banana' });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('Validation failed');
    expect(DatabaseService.getInstance().getGlobalSettings().prune_on_update).not.toBe('banana');
  });
});

describe('gitops_history_retention_days (GitOps history and outbox retention)', () => {
  it('defaults to 30 days in a freshly seeded database', () => {
    expect(DatabaseService.getInstance().getGlobalSettings().gitops_history_retention_days).toBe('30');
  });

  it('is exposed through the settings GET projection', async () => {
    const res = await request(app).get('/api/settings').set('Cookie', adminCookie);
    expect(res.status).toBe(200);
    expect(res.body.gitops_history_retention_days).toBe('30');
  });

  it('accepts a well-formed write and persists it', async () => {
    const res = await request(app)
      .post('/api/settings')
      .set('Cookie', adminCookie)
      .send({ key: 'gitops_history_retention_days', value: '90' });
    try {
      expect(res.status).toBe(200);
      expect(DatabaseService.getInstance().getGlobalSettings().gitops_history_retention_days).toBe('90');
    } finally {
      DatabaseService.getInstance().updateGlobalSetting('gitops_history_retention_days', '30');
    }
  });

  it('rejects an out-of-range value (400) and does not write it', async () => {
    const res = await request(app)
      .post('/api/settings')
      .set('Cookie', adminCookie)
      .send({ key: 'gitops_history_retention_days', value: '366' });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('Validation failed');
    expect(DatabaseService.getInstance().getGlobalSettings().gitops_history_retention_days).not.toBe('366');
  });

  it('rejects a non-numeric value (400) and does not write it', async () => {
    const res = await request(app)
      .post('/api/settings')
      .set('Cookie', adminCookie)
      .send({ key: 'gitops_history_retention_days', value: 'banana' });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('Validation failed');
  });

  it('accepts the bounds the settings page saves', async () => {
    // The page PATCHes the stored string. 1 and 365 are the schema edges.
    // Restore in a finally: a failed assertion would otherwise leave the
    // shared test database on the last value this test wrote.
    try {
      for (const value of ['1', '365']) {
        const res = await request(app)
          .patch('/api/settings')
          .set('Cookie', adminCookie)
          .send({ gitops_history_retention_days: value });
        expect(res.status, value).toBe(200);
        expect(DatabaseService.getInstance().getGlobalSettings().gitops_history_retention_days).toBe(value);
      }
    } finally {
      DatabaseService.getInstance().updateGlobalSetting('gitops_history_retention_days', '30');
    }
  });

  it('rejects an off value, a value past the ceiling, and a non-numeric value on PATCH', async () => {
    // 0 is not an off switch. The page save is a PATCH, so a POST-only check
    // would miss a schema that accepted it there.
    for (const value of [0, 366, 'banana']) {
      const res = await request(app)
        .patch('/api/settings')
        .set('Cookie', adminCookie)
        .send({ gitops_history_retention_days: value });
      expect(res.status, String(value)).toBe(400);
      expect(res.body.error).toBe('Validation failed');
    }
    const postZero = await request(app)
      .post('/api/settings')
      .set('Cookie', adminCookie)
      .send({ key: 'gitops_history_retention_days', value: 0 });
    expect(postZero.status).toBe(400);
    expect(DatabaseService.getInstance().getGlobalSettings().gitops_history_retention_days).toBe('30');
  });
});

describe('recovery_retention_days (superseded rollback generation retention)', () => {
  it('defaults to 7 days in a freshly seeded database', () => {
    expect(DatabaseService.getInstance().getGlobalSettings().recovery_retention_days).toBe('7');
  });

  it('is exposed through the settings GET projection', async () => {
    const res = await request(app).get('/api/settings').set('Cookie', adminCookie);
    expect(res.status).toBe(200);
    expect(res.body.recovery_retention_days).toBeDefined();
  });

  it('accepts a well-formed write and persists it', async () => {
    const res = await request(app)
      .post('/api/settings')
      .set('Cookie', adminCookie)
      .send({ key: 'recovery_retention_days', value: '14' });
    expect(res.status).toBe(200);
    expect(DatabaseService.getInstance().getGlobalSettings().recovery_retention_days).toBe('14');
    DatabaseService.getInstance().updateGlobalSetting('recovery_retention_days', '7');
  });

  it('rejects an out-of-range value (400) and does not write it', async () => {
    const res = await request(app)
      .post('/api/settings')
      .set('Cookie', adminCookie)
      .send({ key: 'recovery_retention_days', value: '91' });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('Validation failed');
    expect(DatabaseService.getInstance().getGlobalSettings().recovery_retention_days).not.toBe('91');
  });

  it('rejects a non-numeric value (400) and does not write it', async () => {
    const res = await request(app)
      .post('/api/settings')
      .set('Cookie', adminCookie)
      .send({ key: 'recovery_retention_days', value: 'banana' });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('Validation failed');
  });
});

describe('recovery_max_generations (cap on retained rollback generations per stack)', () => {
  it('defaults to 1 in a freshly seeded database', () => {
    expect(DatabaseService.getInstance().getGlobalSettings().recovery_max_generations).toBe('1');
    expect(DatabaseService.getInstance().getRecoveryMaxGenerations()).toBe(1);
  });

  it('is exposed through the settings GET projection', async () => {
    const res = await request(app).get('/api/settings').set('Cookie', adminCookie);
    expect(res.status).toBe(200);
    expect(res.body.recovery_max_generations).toBeDefined();
  });

  it('accepts a well-formed write and persists it', async () => {
    const res = await request(app)
      .post('/api/settings')
      .set('Cookie', adminCookie)
      .send({ key: 'recovery_max_generations', value: '3' });
    expect(res.status).toBe(200);
    expect(DatabaseService.getInstance().getGlobalSettings().recovery_max_generations).toBe('3');
    DatabaseService.getInstance().updateGlobalSetting('recovery_max_generations', '1');
  });

  it('rejects a negative value (400) and does not write it', async () => {
    const res = await request(app)
      .post('/api/settings')
      .set('Cookie', adminCookie)
      .send({ key: 'recovery_max_generations', value: '-1' });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('Validation failed');
    expect(DatabaseService.getInstance().getGlobalSettings().recovery_max_generations).not.toBe('-1');
  });

  it('rejects an out-of-range value (400) and does not write it', async () => {
    const res = await request(app)
      .post('/api/settings')
      .set('Cookie', adminCookie)
      .send({ key: 'recovery_max_generations', value: '51' });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('Validation failed');
  });
});

describe('session_sliding_refresh (keep active sessions alive)', () => {
  it('defaults to ON in a freshly seeded database', () => {
    expect(DatabaseService.getInstance().getGlobalSettings().session_sliding_refresh).toBe('1');
  });

  it('is exposed through the settings GET projection', async () => {
    const res = await request(app).get('/api/settings').set('Cookie', adminCookie);
    expect(res.status).toBe(200);
    expect(res.body.session_sliding_refresh).toBeDefined();
  });

  it('accepts a well-formed write and persists it', async () => {
    const res = await request(app)
      .post('/api/settings')
      .set('Cookie', adminCookie)
      .send({ key: 'session_sliding_refresh', value: '0' });
    expect(res.status).toBe(200);
    expect(DatabaseService.getInstance().getGlobalSettings().session_sliding_refresh).toBe('0');
    // Restore the seeded default so later suites observe the shipped behavior.
    DatabaseService.getInstance().updateGlobalSetting('session_sliding_refresh', '1');
  });

  it('rejects a non-enum value (400) and does not write it', async () => {
    const res = await request(app)
      .post('/api/settings')
      .set('Cookie', adminCookie)
      .send({ key: 'session_sliding_refresh', value: 'banana' });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('Validation failed');
    expect(DatabaseService.getInstance().getGlobalSettings().session_sliding_refresh).not.toBe('banana');
  });

  it('rejects a non-admin write with 403', async () => {
    const res = await request(app)
      .post('/api/settings')
      .set('Cookie', viewerCookie)
      .send({ key: 'session_sliding_refresh', value: '0' });
    expect(res.status).toBe(403);
  });
});

describe('prune_orphaned_scans (purge scans for deleted images/stacks)', () => {
  it('defaults to ON in a freshly seeded database', () => {
    expect(DatabaseService.getInstance().getGlobalSettings().prune_orphaned_scans).toBe('1');
  });

  it('is exposed through the settings GET projection', async () => {
    const res = await request(app).get('/api/settings').set('Cookie', adminCookie);
    expect(res.status).toBe(200);
    expect(res.body.prune_orphaned_scans).toBeDefined();
  });

  it('rejects a non-admin write with 403', async () => {
    const res = await request(app)
      .post('/api/settings')
      .set('Cookie', viewerCookie)
      .send({ key: 'prune_orphaned_scans', value: '0' });
    expect(res.status).toBe(403);
  });

  it('accepts a well-formed write and rejects a non-enum value', async () => {
    const ok = await request(app)
      .post('/api/settings')
      .set('Cookie', adminCookie)
      .send({ key: 'prune_orphaned_scans', value: '0' });
    expect(ok.status).toBe(200);
    expect(DatabaseService.getInstance().getGlobalSettings().prune_orphaned_scans).toBe('0');

    const bad = await request(app)
      .post('/api/settings')
      .set('Cookie', adminCookie)
      .send({ key: 'prune_orphaned_scans', value: 'banana' });
    expect(bad.status).toBe(400);
    expect(bad.body.error).toBe('Validation failed');
    expect(DatabaseService.getInstance().getGlobalSettings().prune_orphaned_scans).toBe('0');

    // Restore the seeded default so later suites observe the shipped behavior.
    DatabaseService.getInstance().updateGlobalSetting('prune_orphaned_scans', '1');
  });
});

describe('health gate settings', () => {
  it('seeds enabled with a 90 second window in a fresh database', () => {
    const settings = DatabaseService.getInstance().getGlobalSettings();
    expect(settings.health_gate_enabled).toBe('1');
    expect(settings.health_gate_window_seconds).toBe('90');
  });

  it('is exposed through the settings GET projection', async () => {
    const res = await request(app).get('/api/settings').set('Cookie', adminCookie);
    expect(res.status).toBe(200);
    expect(res.body.health_gate_enabled).toBeDefined();
    expect(res.body.health_gate_window_seconds).toBeDefined();
  });

  it('accepts a single-key toggle write and persists it', async () => {
    const res = await request(app)
      .post('/api/settings')
      .set('Cookie', adminCookie)
      .send({ key: 'health_gate_enabled', value: '0' });
    expect(res.status).toBe(200);
    expect(DatabaseService.getInstance().getGlobalSettings().health_gate_enabled).toBe('0');
    DatabaseService.getInstance().updateGlobalSetting('health_gate_enabled', '1');
  });

  it('accepts an in-range window via bulk PATCH alongside another key', async () => {
    const res = await request(app)
      .patch('/api/settings')
      .set('Cookie', adminCookie)
      .send({ health_gate_window_seconds: 120, health_gate_enabled: '1' });
    expect(res.status).toBe(200);
    expect(DatabaseService.getInstance().getGlobalSettings().health_gate_window_seconds).toBe('120');
    DatabaseService.getInstance().updateGlobalSetting('health_gate_window_seconds', '90');
  });

  it('rejects out-of-range windows and non-enum toggles', async () => {
    const tooShort = await request(app)
      .post('/api/settings')
      .set('Cookie', adminCookie)
      .send({ key: 'health_gate_window_seconds', value: '5' });
    expect(tooShort.status).toBe(400);

    const tooLong = await request(app)
      .post('/api/settings')
      .set('Cookie', adminCookie)
      .send({ key: 'health_gate_window_seconds', value: '9000' });
    expect(tooLong.status).toBe(400);

    const badToggle = await request(app)
      .post('/api/settings')
      .set('Cookie', adminCookie)
      .send({ key: 'health_gate_enabled', value: 'yes' });
    expect(badToggle.status).toBe(400);

    expect(DatabaseService.getInstance().getGlobalSettings().health_gate_window_seconds).toBe('90');
  });
});

describe('gitops_artifact_retry_interval_mins setting', () => {
  const KEY = 'gitops_artifact_retry_interval_mins';

  it('seeds to 5 in a fresh database', () => {
    expect(DatabaseService.getInstance().getGlobalSettings()[KEY]).toBe('5');
  });

  it('is exposed through the settings GET projection', async () => {
    const res = await request(app).get('/api/settings').set('Cookie', adminCookie);
    expect(res.status).toBe(200);
    expect(res.body[KEY]).toBeDefined();
  });

  it('accepts an in-range value and persists it', async () => {
    const res = await request(app)
      .patch('/api/settings')
      .set('Cookie', adminCookie)
      .send({ [KEY]: 30 });
    expect(res.status).toBe(200);
    expect(DatabaseService.getInstance().getGlobalSettings()[KEY]).toBe('30');
    DatabaseService.getInstance().updateGlobalSetting(KEY, '5');
  });

  it('rejects zero, a negative value, and one past the ceiling', async () => {
    // Zero is rejected rather than accepted as "off": the drift check is the
    // only thing that recovers a target whose approved identity is unresolved,
    // so disabling the retry would reintroduce the redeploy dependency.
    for (const value of [0, -1, 1441]) {
      const res = await request(app)
        .post('/api/settings')
        .set('Cookie', adminCookie)
        .send({ key: KEY, value });
      expect(res.status, `value ${value}`).toBe(400);
    }
    expect(DatabaseService.getInstance().getGlobalSettings()[KEY]).toBe('5');
  });
});

describe('notification_dispatch_retries setting', () => {
  it('seeds to "0" in a fresh database', () => {
    expect(DatabaseService.getInstance().getGlobalSettings().notification_dispatch_retries).toBe('0');
  });

  it('is exposed through the settings GET projection', async () => {
    const res = await request(app).get('/api/settings').set('Cookie', adminCookie);
    expect(res.status).toBe(200);
    expect(res.body.notification_dispatch_retries).toBe('0');
  });

  it('accepts integer number and digit-string writes via POST and PATCH', async () => {
    const postNum = await request(app)
      .post('/api/settings')
      .set('Cookie', adminCookie)
      .send({ key: 'notification_dispatch_retries', value: 2 });
    expect(postNum.status).toBe(200);
    expect(DatabaseService.getInstance().getGlobalSettings().notification_dispatch_retries).toBe('2');

    const patchStr = await request(app)
      .patch('/api/settings')
      .set('Cookie', adminCookie)
      .send({ notification_dispatch_retries: '3' });
    expect(patchStr.status).toBe(200);
    expect(DatabaseService.getInstance().getGlobalSettings().notification_dispatch_retries).toBe('3');

    DatabaseService.getInstance().updateGlobalSetting('notification_dispatch_retries', '0');
  });

  it('rejects malformed values on POST and PATCH without persisting', async () => {
    const before = DatabaseService.getInstance().getGlobalSettings().notification_dispatch_retries;

    for (const value of [null, true, false, '', ' ', '1.5', '-1', 4, '4', 'abc']) {
      const post = await request(app)
        .post('/api/settings')
        .set('Cookie', adminCookie)
        .send({ key: 'notification_dispatch_retries', value });
      expect(post.status).toBe(400);

      const patch = await request(app)
        .patch('/api/settings')
        .set('Cookie', adminCookie)
        .send({ notification_dispatch_retries: value });
      expect(patch.status).toBe(400);
    }

    expect(DatabaseService.getInstance().getGlobalSettings().notification_dispatch_retries).toBe(before);
  });

  it('rejects a non-admin write with 403', async () => {
    const res = await request(app)
      .post('/api/settings')
      .set('Cookie', viewerCookie)
      .send({ key: 'notification_dispatch_retries', value: '1' });
    expect(res.status).toBe(403);
  });
});

describe('strict numeric parsing for numeric settings', () => {
  // Every integer-shaped numeric key in the bulk schema, with a value inside
  // its range. A new numeric key belongs here so the rejection matrix keeps
  // covering the whole schema rather than one representative key.
  const INTEGER_KEYS: Array<[key: string, valid: number]> = [
    ['host_cpu_limit', 75],
    ['host_ram_limit', 75],
    ['host_disk_limit', 75],
    ['host_alert_suppression_mins', 60],
    ['metrics_retention_hours', 48],
    ['log_retention_days', 30],
    ['audit_retention_days', 120],
    ['scan_history_per_image_limit', 100],
    ['health_gate_window_seconds', 120],
    ['gitops_artifact_retry_interval_mins', 30],
    ['gitops_history_retention_days', 90],
    ['recovery_retention_days', 14],
    ['recovery_max_generations', 3],
    ['notification_dispatch_retries', 2],
  ];

  // Forms Number() turns into a number, plus values that are not numbers at
  // all. null is covered separately below because the POST path rejects it
  // before validation.
  const REJECTED_VALUES: unknown[] = [
    true,
    false,
    [14],
    [],
    { value: 14 },
    '0x10',
    '1e1',
    ' 7 ',
    '7 ',
    '',
    ' ',
  ];

  function restore(key: string, before: string | undefined): void {
    if (before !== undefined) DatabaseService.getInstance().updateGlobalSetting(key, before);
  }

  it('rejects non-decimal forms on every integer key via PATCH', async () => {
    const db = DatabaseService.getInstance();
    for (const [key] of INTEGER_KEYS) {
      const before = db.getGlobalSettings()[key];
      for (const value of [...REJECTED_VALUES, null]) {
        const res = await request(app)
          .patch('/api/settings')
          .set('Cookie', adminCookie)
          .send({ [key]: value });
        expect(res.status, `${key} with ${JSON.stringify(value)}`).toBe(400);
        expect(res.body.error, `${key} with ${JSON.stringify(value)}`).toBe('Validation failed');
        expect(db.getGlobalSettings()[key], `${key} with ${JSON.stringify(value)}`).toBe(before);
      }
    }
  });

  it('rejects the same forms on the single-key POST path', async () => {
    const db = DatabaseService.getInstance();
    const key = 'gitops_history_retention_days';
    const before = db.getGlobalSettings()[key];
    for (const value of [...REJECTED_VALUES, null]) {
      const res = await request(app)
        .post('/api/settings')
        .set('Cookie', adminCookie)
        .send({ key, value });
      expect(res.status, `POST ${JSON.stringify(value)}`).toBe(400);
      expect(db.getGlobalSettings()[key], `POST ${JSON.stringify(value)}`).toBe(before);
    }
  });

  it('accepts JSON integers and plain decimal strings on every integer key', async () => {
    const db = DatabaseService.getInstance();
    for (const [key, value] of INTEGER_KEYS) {
      const before = db.getGlobalSettings()[key];
      try {
        const asNumber = await request(app)
          .post('/api/settings')
          .set('Cookie', adminCookie)
          .send({ key, value });
        expect(asNumber.status, `${key} as JSON integer`).toBe(200);
        expect(db.getGlobalSettings()[key], `${key} as JSON integer`).toBe(String(value));

        const asString = await request(app)
          .patch('/api/settings')
          .set('Cookie', adminCookie)
          .send({ [key]: String(value) });
        expect(asString.status, `${key} as decimal string`).toBe(200);
        expect(db.getGlobalSettings()[key], `${key} as decimal string`).toBe(String(value));
      } finally {
        restore(key, before);
      }
    }
  });

  it('reports the accepted shape and range when a value is rejected', async () => {
    const res = await request(app)
      .patch('/api/settings')
      .set('Cookie', adminCookie)
      .send({ host_cpu_limit: '0x10' });
    expect(res.status).toBe(400);
    expect(res.body.details.host_cpu_limit[0]).toMatch(/whole number from 1 to 100/);
  });

  describe('docker_janitor_gb (fractional threshold)', () => {
    const KEY = 'docker_janitor_gb';

    it('accepts fractional JSON numbers and plain decimal strings', async () => {
      const db = DatabaseService.getInstance();
      const before = db.getGlobalSettings()[KEY];
      try {
        const cases: Array<[value: number | string, stored: string]> = [
          [1.5, '1.5'],
          ['2.25', '2.25'],
          [0, '0'],
          ['0.5', '0.5'],
        ];
        for (const [value, stored] of cases) {
          const res = await request(app)
            .patch('/api/settings')
            .set('Cookie', adminCookie)
            .send({ [KEY]: value });
          expect(res.status, String(value)).toBe(200);
          expect(db.getGlobalSettings()[KEY], String(value)).toBe(stored);
        }
      } finally {
        restore(KEY, before);
      }
    });

    it('stores an extreme magnitude in plain decimal and accepts it back', async () => {
      const db = DatabaseService.getInstance();
      const before = db.getGlobalSettings()[KEY];
      try {
        const write = await request(app)
          .patch('/api/settings')
          .set('Cookie', adminCookie)
          .send({ [KEY]: 1e21 });
        expect(write.status).toBe(200);
        const written = db.getGlobalSettings()[KEY];
        expect(written).toBe('1000000000000000000000');
        expect(written).not.toMatch(/e/i);

        const read = await request(app).get('/api/settings').set('Cookie', adminCookie);
        expect(read.status).toBe(200);
        expect(read.body[KEY]).toBe('1000000000000000000000');

        const rewrite = await request(app)
          .patch('/api/settings')
          .set('Cookie', adminCookie)
          .send({ [KEY]: read.body[KEY] });
        expect(rewrite.status).toBe(200);
        expect(db.getGlobalSettings()[KEY]).toBe('1000000000000000000000');
      } finally {
        restore(KEY, before);
      }
    });

    it('rejects non-decimal forms on both write paths', async () => {
      const db = DatabaseService.getInstance();
      const before = db.getGlobalSettings()[KEY];
      const malformed: unknown[] = [
        ...REJECTED_VALUES,
        null,
        '.5',
        '5.',
        '1.5.0',
        '1,5',
        '-1',
        '-0.5',
      ];
      for (const value of malformed) {
        const patch = await request(app)
          .patch('/api/settings')
          .set('Cookie', adminCookie)
          .send({ [KEY]: value });
        expect(patch.status, `PATCH ${JSON.stringify(value)}`).toBe(400);
        expect(patch.body.error, `PATCH ${JSON.stringify(value)}`).toBe('Validation failed');

        const post = await request(app)
          .post('/api/settings')
          .set('Cookie', adminCookie)
          .send({ key: KEY, value });
        expect(post.status, `POST ${JSON.stringify(value)}`).toBe(400);

        expect(db.getGlobalSettings()[KEY], String(value)).toBe(before);
      }
    });
  });
});

describe('env_block_deploy_on_missing_required setting', () => {
  it('seeds to "1" (on) in a fresh database', () => {
    expect(DatabaseService.getInstance().getGlobalSettings().env_block_deploy_on_missing_required).toBe('1');
  });

  it('is exposed through the settings GET projection', async () => {
    const res = await request(app).get('/api/settings').set('Cookie', adminCookie);
    expect(res.status).toBe(200);
    expect(res.body.env_block_deploy_on_missing_required).toBeDefined();
  });

  it('rejects a non-admin write with 403', async () => {
    const res = await request(app)
      .post('/api/settings')
      .set('Cookie', viewerCookie)
      .send({ key: 'env_block_deploy_on_missing_required', value: '1' });
    expect(res.status).toBe(403);
  });

  it('accepts a well-formed write and rejects a non-enum value', async () => {
    const ok = await request(app)
      .post('/api/settings')
      .set('Cookie', adminCookie)
      .send({ key: 'env_block_deploy_on_missing_required', value: '0' });
    expect(ok.status).toBe(200);
    expect(DatabaseService.getInstance().getGlobalSettings().env_block_deploy_on_missing_required).toBe('0');

    const bad = await request(app)
      .post('/api/settings')
      .set('Cookie', adminCookie)
      .send({ key: 'env_block_deploy_on_missing_required', value: 'banana' });
    expect(bad.status).toBe(400);
    expect(bad.body.error).toBe('Validation failed');
    expect(DatabaseService.getInstance().getGlobalSettings().env_block_deploy_on_missing_required).toBe('0');

    DatabaseService.getInstance().updateGlobalSetting('env_block_deploy_on_missing_required', '1');
  });
});

describe('auto_create_missing_external_networks setting', () => {
  it('seeds to "0" (opt-in) in a fresh database', () => {
    expect(DatabaseService.getInstance().getGlobalSettings().auto_create_missing_external_networks).toBe('0');
  });

  it('is exposed through the settings GET projection', async () => {
    const res = await request(app).get('/api/settings').set('Cookie', adminCookie);
    expect(res.status).toBe(200);
    expect(res.body.auto_create_missing_external_networks).toBeDefined();
  });

  it('rejects a non-admin write with 403', async () => {
    const res = await request(app)
      .post('/api/settings')
      .set('Cookie', viewerCookie)
      .send({ key: 'auto_create_missing_external_networks', value: '1' });
    expect(res.status).toBe(403);
  });

  it('accepts a well-formed write and rejects a non-enum value', async () => {
    const ok = await request(app)
      .post('/api/settings')
      .set('Cookie', adminCookie)
      .send({ key: 'auto_create_missing_external_networks', value: '1' });
    expect(ok.status).toBe(200);
    expect(DatabaseService.getInstance().getGlobalSettings().auto_create_missing_external_networks).toBe('1');

    const bad = await request(app)
      .post('/api/settings')
      .set('Cookie', adminCookie)
      .send({ key: 'auto_create_missing_external_networks', value: 'banana' });
    expect(bad.status).toBe(400);
    expect(bad.body.error).toBe('Validation failed');
    expect(DatabaseService.getInstance().getGlobalSettings().auto_create_missing_external_networks).toBe('1');

    DatabaseService.getInstance().updateGlobalSetting('auto_create_missing_external_networks', '0');
  });
});

describe('host_alerts_enabled toggle', () => {
  it('seeds to "0" (off) in a fresh database', () => {
    expect(DatabaseService.getInstance().getGlobalSettings().host_alerts_enabled).toBe('0');
  });

  it('is exposed through the settings GET projection', async () => {
    const res = await request(app).get('/api/settings').set('Cookie', adminCookie);
    expect(res.status).toBe(200);
    expect(res.body.host_alerts_enabled).toBeDefined();
  });

  it('accepts a single-key POST write and persists it', async () => {
    const res = await request(app)
      .post('/api/settings')
      .set('Cookie', adminCookie)
      .send({ key: 'host_alerts_enabled', value: '0' });
    expect(res.status).toBe(200);
    expect(DatabaseService.getInstance().getGlobalSettings().host_alerts_enabled).toBe('0');
    DatabaseService.getInstance().updateGlobalSetting('host_alerts_enabled', '1');
  });

  it('accepts a bulk PATCH alongside another key', async () => {
    const res = await request(app)
      .patch('/api/settings')
      .set('Cookie', adminCookie)
      .send({ host_alerts_enabled: '0', host_cpu_limit: 75 });
    expect(res.status).toBe(200);
    const settings = DatabaseService.getInstance().getGlobalSettings();
    expect(settings.host_alerts_enabled).toBe('0');
    expect(settings.host_cpu_limit).toBe('75');
    DatabaseService.getInstance().updateGlobalSetting('host_alerts_enabled', '1');
    DatabaseService.getInstance().updateGlobalSetting('host_cpu_limit', '90');
  });

  it('rejects non-enum values with 400', async () => {
    const res = await request(app)
      .post('/api/settings')
      .set('Cookie', adminCookie)
      .send({ key: 'host_alerts_enabled', value: '2' });
    expect(res.status).toBe(400);
  });

  it('rejects viewer write with 403', async () => {
    const res = await request(app)
      .post('/api/settings')
      .set('Cookie', viewerCookie)
      .send({ key: 'host_alerts_enabled', value: '0' });
    expect(res.status).toBe(403);
  });
});

describe('PATCH /api/settings (bulk update)', () => {
  it('rejects unauthenticated requests with 401', async () => {
    const res = await request(app).patch('/api/settings').send({ host_cpu_limit: 50 });
    expect(res.status).toBe(401);
  });

  it('rejects non-admin users with 403', async () => {
    const res = await request(app)
      .patch('/api/settings')
      .set('Cookie', viewerCookie)
      .send({ host_cpu_limit: 50 });
    expect(res.status).toBe(403);
  });

  it('rejects invalid values with 400 and returns field-level errors', async () => {
    const res = await request(app)
      .patch('/api/settings')
      .set('Cookie', adminCookie)
      .send({ host_cpu_limit: 9999, log_retention_days: 'not-a-number' });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('Validation failed');
    expect(res.body.details).toBeInstanceOf(Object);
  });

  it('applies a partial update atomically', async () => {
    const res = await request(app)
      .patch('/api/settings')
      .set('Cookie', adminCookie)
      .send({ host_cpu_limit: 60, host_ram_limit: 70 });
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);

    const settings = DatabaseService.getInstance().getGlobalSettings();
    expect(settings.host_cpu_limit).toBe('60');
    expect(settings.host_ram_limit).toBe('70');
  });

  it('accepts an empty body and no-ops successfully', async () => {
    const res = await request(app)
      .patch('/api/settings')
      .set('Cookie', adminCookie)
      .send({});
    expect(res.status).toBe(200);
  });

  it('rejects a PATCH with unknown or disallowed keys (400) and writes nothing', async () => {
    const before = DatabaseService.getInstance().getGlobalSettings().host_cpu_limit;
    const res = await request(app)
      .patch('/api/settings')
      .set('Cookie', adminCookie)
      .send({ host_cpu_limit: 65, auth_jwt_secret: 'pwned' });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/Invalid or disallowed setting key/);
    // Fail-closed: the allowlisted key in the same body must not be written.
    expect(DatabaseService.getInstance().getGlobalSettings().host_cpu_limit).toBe(before);
  });

  it('rejects a PATCH whose only key is a private auth secret (was a silent 200 no-op before)', async () => {
    const res = await request(app)
      .patch('/api/settings')
      .set('Cookie', adminCookie)
      .send({ auth_jwt_secret: 'pwned' });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/Invalid or disallowed setting key/);
    // The auth secret must never be written through the settings API.
    expect(DatabaseService.getInstance().getGlobalSettings().auth_jwt_secret).not.toBe('pwned');
  });
});

describe('Paid-only setting keys (audit_retention_days)', () => {
  // audit_retention_days configures the paid audit log, so its write is
  // gated by requirePaid in addition to the admin role. beforeAll mocks a
  // paid license; individual tests override the tier to simulate a Community
  // admin.
  it('allows a paid admin to write audit_retention_days', async () => {
    const res = await request(app)
      .patch('/api/settings')
      .set('Cookie', adminCookie)
      .send({ audit_retention_days: 120 });
    expect(res.status).toBe(200);
    expect(DatabaseService.getInstance().getGlobalSettings().audit_retention_days).toBe('120');
  });

  it('rejects an audit_retention_days PATCH from a Community admin (403) and does not apply it', async () => {
    const before = DatabaseService.getInstance().getGlobalSettings().audit_retention_days;
    const { LicenseService } = await import('../services/LicenseService');
    const spy = vi.spyOn(LicenseService.getInstance(), 'getTier').mockReturnValue('community');
    try {
      const res = await request(app)
        .patch('/api/settings')
        .set('Cookie', adminCookie)
        .send({ audit_retention_days: 200 });
      expect(res.status).toBe(403);
      expect(res.body.code).toBe('PAID_REQUIRED');
      expect(DatabaseService.getInstance().getGlobalSettings().audit_retention_days).toBe(before);
    } finally {
      spy.mockReturnValue('paid');
    }
  });

  it('rejects an audit_retention_days single-key POST from a Community admin (403) and does not apply it', async () => {
    const before = DatabaseService.getInstance().getGlobalSettings().audit_retention_days;
    const { LicenseService } = await import('../services/LicenseService');
    const spy = vi.spyOn(LicenseService.getInstance(), 'getTier').mockReturnValue('community');
    try {
      const res = await request(app)
        .post('/api/settings')
        .set('Cookie', adminCookie)
        .send({ key: 'audit_retention_days', value: '300' });
      expect(res.status).toBe(403);
      expect(res.body.code).toBe('PAID_REQUIRED');
      expect(DatabaseService.getInstance().getGlobalSettings().audit_retention_days).toBe(before);
    } finally {
      spy.mockReturnValue('paid');
    }
  });

  it('still lets a Community admin write non-paid keys via PATCH and POST (gate is per-key)', async () => {
    const { LicenseService } = await import('../services/LicenseService');
    const spy = vi.spyOn(LicenseService.getInstance(), 'getTier').mockReturnValue('community');
    try {
      const patchRes = await request(app)
        .patch('/api/settings')
        .set('Cookie', adminCookie)
        .send({ host_cpu_limit: 55 });
      expect(patchRes.status).toBe(200);
      const postRes = await request(app)
        .post('/api/settings')
        .set('Cookie', adminCookie)
        .send({ key: 'host_ram_limit', value: '55' });
      expect(postRes.status).toBe(200);
    } finally {
      spy.mockReturnValue('paid');
    }
  });
});

describe('retired reclaim_hero setting', () => {
  it('is neither projected nor writable, even when an old database still holds the row', async () => {
    DatabaseService.getInstance().updateGlobalSetting('reclaim_hero', '1');
    const res = await request(app).get('/api/settings').set('Cookie', adminCookie);
    expect(res.status).toBe(200);
    expect(res.body).not.toHaveProperty('reclaim_hero');

    const write = await request(app)
      .patch('/api/settings')
      .set('Cookie', adminCookie)
      .send({ reclaim_hero: '1' });
    expect(write.status).toBe(400);
    expect(DatabaseService.getInstance().getGlobalSettings().reclaim_hero).toBe('1');
  });
});

describe('template_registry_url outbound target validation', () => {
  it.each([
    ['loopback IPv4', 'http://127.0.0.1:1852/templates.json'],
    ['loopback IPv6', 'http://[::1]:1852/templates.json'],
    ['IPv4-mapped loopback IPv6', 'http://[::ffff:127.0.0.1]/templates.json'],
    ['cloud metadata IPv4', 'http://169.254.169.254/latest/meta-data/'],
    ['link-local IPv6', 'http://[fe80::1]/templates.json'],
  ])('rejects %s on PATCH and POST without persisting', async (_label, url) => {
    const db = DatabaseService.getInstance();
    const before = db.getGlobalSettings().template_registry_url ?? '';
    const beforeCpu = db.getGlobalSettings().host_cpu_limit;

    const patchRes = await withLoopbackTargetProtection(() => request(app)
      .patch('/api/settings')
      .set('Cookie', adminCookie)
      .send({ template_registry_url: url, host_cpu_limit: 42 }));
    expect(patchRes.status).toBe(400);
    expect(patchRes.body.error).toBe('Template registry URL target is not allowed');
    expect(db.getGlobalSettings().template_registry_url ?? '').toBe(before);
    expect(db.getGlobalSettings().host_cpu_limit).toBe(beforeCpu);

    const postRes = await withLoopbackTargetProtection(() => request(app)
      .post('/api/settings')
      .set('Cookie', adminCookie)
      .send({ key: 'template_registry_url', value: url }));
    expect(postRes.status).toBe(400);
    expect(postRes.body.error).toBe('Template registry URL target is not allowed');
    expect(db.getGlobalSettings().template_registry_url ?? '').toBe(before);
  });

  it('rejects malformed template_registry_url values with 400', async () => {
    const res = await request(app)
      .patch('/api/settings')
      .set('Cookie', adminCookie)
      .send({ template_registry_url: 'http://[invalid' });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('Validation failed');
  });

  it.each([
    'http://10.0.0.10:8080/templates.json',
    'http://172.16.0.10:8080/templates.json',
    'http://192.168.1.50:8080/templates.json',
  ])('allows private LAN registry %s and clearing back to empty', async (url) => {
    const db = DatabaseService.getInstance();
    const before = db.getGlobalSettings().template_registry_url ?? '';
    try {
      const saveRes = await withLoopbackTargetProtection(() => request(app)
        .patch('/api/settings')
        .set('Cookie', adminCookie)
        .send({ template_registry_url: url }));
      expect(saveRes.status).toBe(200);
      expect(db.getGlobalSettings().template_registry_url).toBe(url);

      const clearRes = await withLoopbackTargetProtection(() => request(app)
        .patch('/api/settings')
        .set('Cookie', adminCookie)
        .send({ template_registry_url: '' }));
      expect(clearRes.status).toBe(200);
      expect(db.getGlobalSettings().template_registry_url).toBe('');
    } finally {
      db.updateGlobalSetting('template_registry_url', before);
    }
  });
});
