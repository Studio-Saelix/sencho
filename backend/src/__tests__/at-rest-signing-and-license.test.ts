/**
 * The instance signing secret and the license key are sealed at rest with the
 * instance data key. Every scenario boots the real DatabaseService against a
 * data directory on disk, so the boot migration itself is what is under test.
 *
 * The baseline database stands for one written before this change: it holds
 * the signing secret in plaintext and has no data key.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import Database from 'better-sqlite3';
import { describe, it, expect, afterEach, vi } from 'vitest';
import { BASELINE_DB_PATH, TEST_JWT_SECRET } from './helpers/testConstants';
import { testSessionId } from './helpers/sessionToken';

const LICENSE_KEY = 'TEST-LICENSE-KEY-0000-AAAA';
const dirs: string[] = [];

function newDataDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sencho-atrest-'));
  dirs.push(dir);
  fs.mkdirSync(path.join(dir, 'compose'), { recursive: true });
  return dir;
}

/** A pre-upgrade data directory: plaintext signing secret, optional plaintext license key, no data key. */
function legacyDataDir(opts: { licenseKey?: string } = {}): string {
  const dir = newDataDir();
  fs.copyFileSync(BASELINE_DB_PATH, path.join(dir, 'sencho.db'));
  if (opts.licenseKey) {
    const raw = new Database(path.join(dir, 'sencho.db'));
    raw.prepare("INSERT OR REPLACE INTO system_state (key, value) VALUES ('license_key', ?)").run(opts.licenseKey);
    raw.close();
  }
  return dir;
}

/** Boot a fresh module graph against `dir`, the way a process start does. */
async function boot(dir: string) {
  process.env.DATA_DIR = dir;
  process.env.COMPOSE_DIR = path.join(dir, 'compose');
  vi.resetModules();
  const { DatabaseService } = await import('../services/DatabaseService');
  return { DatabaseService, db: DatabaseService.getInstance() };
}

function rawValue(dir: string, table: 'global_settings' | 'system_state', key: string): string | undefined {
  const raw = new Database(path.join(dir, 'sencho.db'), { readonly: true });
  try {
    return (raw.prepare(`SELECT value FROM ${table} WHERE key = ?`).get(key) as { value: string } | undefined)?.value;
  } finally {
    raw.close();
  }
}

/**
 * A session token signed with `secret`. With `db`, its session row is recorded
 * in that (freshly booted) database, which is the one the app under test reads.
 */
function sessionToken(secret: string, db?: Parameters<typeof testSessionId>[2]): string {
  const sid = db ? testSessionId('testadmin', false, db) : 'unrecorded-session';
  return jwt.sign({ username: 'testadmin', role: 'admin', tv: 1, remember: false, sid }, secret, { expiresIn: 3600 });
}

const closeDb = (db: { getDb(): Database.Database }) => db.getDb().close();

afterEach(() => {
  vi.restoreAllMocks();
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

describe('signing secret at rest', () => {
  it('seals a legacy plaintext secret on boot and serves the same value from memory', async () => {
    const dir = legacyDataDir();
    const logged: string[] = [];
    for (const m of ['log', 'info', 'warn', 'error'] as const) {
      vi.spyOn(console, m).mockImplementation((...a: unknown[]) => { logged.push(a.map(String).join(' ')); });
    }

    const changedAtBefore = rawValue(dir, 'system_state', 'auth_jwt_secret_changed_at');

    const { db } = await boot(dir);
    const stored = rawValue(dir, 'global_settings', 'auth_jwt_secret')!;
    expect(stored.startsWith('enc:')).toBe(true);
    expect(stored).not.toContain(TEST_JWT_SECRET);
    expect(db.getGlobalSettings().auth_jwt_secret).toBe(TEST_JWT_SECRET);
    expect(logged.join('\n')).not.toContain(TEST_JWT_SECRET);
    // Sealing is not a rotation: the changed-at marker is left alone.
    expect(rawValue(dir, 'system_state', 'auth_jwt_secret_changed_at')).toBe(changedAtBefore);
    closeDb(db);
  });

  it('keeps a session signed before the upgrade valid after it, through the real auth path', async () => {
    const dir = legacyDataDir();

    const { db } = await boot(dir);
    // Signed with the plaintext secret the instance held before the upgrade.
    // The session row is recorded in the booted database, which is where the
    // session check looks it up.
    const preUpgradeSession = sessionToken(TEST_JWT_SECRET, db);
    const { app } = await import('../index');
    const res = await request(app).get('/api/auth/check').set('Cookie', `sencho_token=${preUpgradeSession}`);
    expect(res.status).toBe(200);
    expect(rawValue(dir, 'global_settings', 'auth_jwt_secret')!.startsWith('enc:')).toBe(true);
    closeDb(db);
  });

  it('is idempotent: a second boot leaves the sealed value as it is', async () => {
    const dir = legacyDataDir();
    closeDb((await boot(dir)).db);
    const first = rawValue(dir, 'global_settings', 'auth_jwt_secret');

    const { db } = await boot(dir);
    expect(rawValue(dir, 'global_settings', 'auth_jwt_secret')).toBe(first);
    expect(db.getGlobalSettings().auth_jwt_secret).toBe(TEST_JWT_SECRET);
    closeDb(db);
  });

  it('writes a rotated secret sealed, keeps it across a restart, and retires the old sessions', async () => {
    const dir = legacyDataDir();
    const { db } = await boot(dir);
    const { rotateSigningSecret } = await import('../services/SigningSecretService');
    const oldSession = sessionToken(TEST_JWT_SECRET);
    const changedAtBefore = rawValue(dir, 'system_state', 'auth_jwt_secret_changed_at');
    await new Promise((r) => setTimeout(r, 5));

    rotateSigningSecret(db);
    const rotated = db.getGlobalSettings().auth_jwt_secret;
    expect(rotated).not.toBe(TEST_JWT_SECRET);
    expect(rotated).toMatch(/^[0-9a-f]{64}$/);
    const stored = rawValue(dir, 'global_settings', 'auth_jwt_secret')!;
    expect(stored.startsWith('enc:')).toBe(true);
    expect(stored).not.toContain(rotated);
    expect(rawValue(dir, 'system_state', 'auth_jwt_secret_changed_at')).not.toBe(changedAtBefore);
    closeDb(db);

    const restarted = await boot(dir);
    expect(restarted.db.getGlobalSettings().auth_jwt_secret).toBe(rotated);
    expect(() => jwt.verify(oldSession, restarted.db.getGlobalSettings().auth_jwt_secret)).toThrow();
    expect(() => jwt.verify(sessionToken(rotated), restarted.db.getGlobalSettings().auth_jwt_secret)).not.toThrow();
    closeDb(restarted.db);
  });

  it('reads the secret from memory after the first read, not from disk per request', async () => {
    const dir = legacyDataDir();
    const { db } = await boot(dir);
    const { CryptoService } = await import('../services/CryptoService');
    db.getGlobalSettings();
    const decrypt = vi.spyOn(CryptoService.getInstance(), 'decrypt');
    for (let i = 0; i < 50; i++) db.getGlobalSettings();
    expect(decrypt).not.toHaveBeenCalled();
    closeDb(db);
  });

  it('finishes a half-done migration: sealed secret next to a plaintext license key', async () => {
    const dir = legacyDataDir({ licenseKey: LICENSE_KEY });
    // First boot seals both; put the license key back to plaintext to mimic an interrupted run.
    closeDb((await boot(dir)).db);
    const raw = new Database(path.join(dir, 'sencho.db'));
    raw.prepare("UPDATE system_state SET value = ? WHERE key = 'license_key'").run(LICENSE_KEY);
    raw.close();

    const { db } = await boot(dir);
    expect(rawValue(dir, 'system_state', 'license_key')!.startsWith('enc:')).toBe(true);
    expect(db.getLicenseKey()).toBe(LICENSE_KEY);
    expect(db.getGlobalSettings().auth_jwt_secret).toBe(TEST_JWT_SECRET);
    closeDb(db);
  });

  it('opens from a copied data directory that includes encryption.key', async () => {
    const dir = legacyDataDir();
    closeDb((await boot(dir)).db);
    const restored = newDataDir();
    fs.copyFileSync(path.join(dir, 'sencho.db'), path.join(restored, 'sencho.db'));
    fs.copyFileSync(path.join(dir, 'encryption.key'), path.join(restored, 'encryption.key'));

    const { db } = await boot(restored);
    expect(db.getGlobalSettings().auth_jwt_secret).toBe(TEST_JWT_SECRET);
    const { app } = await import('../index');
    const res = await request(app).get('/api/auth/check').set('Cookie', `sencho_token=${sessionToken(TEST_JWT_SECRET, db)}`);
    expect(res.status).toBe(200);
    closeDb(db);
  });

  it('refuses to start from a copied database without its encryption.key', async () => {
    const dir = legacyDataDir();
    closeDb((await boot(dir)).db);
    const keyless = newDataDir();
    fs.copyFileSync(path.join(dir, 'sencho.db'), path.join(keyless, 'sencho.db'));

    await expect(boot(keyless)).rejects.toThrow(/cannot be opened with the current encryption\.key/);
    // Nothing was rewritten: the sealed value is untouched and no new secret was invented.
    expect(rawValue(keyless, 'global_settings', 'auth_jwt_secret')).toBe(rawValue(dir, 'global_settings', 'auth_jwt_secret'));
  });

  it('fails closed for an older build: the stored value never verifies a real session', async () => {
    const dir = legacyDataDir();
    closeDb((await boot(dir)).db);
    const stored = rawValue(dir, 'global_settings', 'auth_jwt_secret')!;

    // An older build uses the stored string itself as the HMAC key.
    expect(() => jwt.verify(sessionToken(TEST_JWT_SECRET), stored)).toThrow();
    // Restoring the pre-upgrade data directory is the way back; its plaintext secret verifies again.
    expect(() => jwt.verify(sessionToken(TEST_JWT_SECRET), TEST_JWT_SECRET)).not.toThrow();
  });
});

describe('license key at rest', () => {
  it('seals a legacy plaintext key on boot and returns the clear key to entitlement callers', async () => {
    const dir = legacyDataDir({ licenseKey: LICENSE_KEY });
    const { db } = await boot(dir);
    const stored = rawValue(dir, 'system_state', 'license_key')!;
    expect(stored.startsWith('enc:')).toBe(true);
    expect(stored).not.toContain(LICENSE_KEY);
    expect(db.getLicenseKey()).toBe(LICENSE_KEY);
    closeDb(db);
  });

  it('is idempotent across boots', async () => {
    const dir = legacyDataDir({ licenseKey: LICENSE_KEY });
    closeDb((await boot(dir)).db);
    const first = rawValue(dir, 'system_state', 'license_key');
    const { db } = await boot(dir);
    expect(rawValue(dir, 'system_state', 'license_key')).toBe(first);
    expect(db.getLicenseKey()).toBe(LICENSE_KEY);
    closeDb(db);
  });

  it('stores a newly set key sealed and shows only the last four characters', async () => {
    const dir = legacyDataDir();
    const { db } = await boot(dir);
    db.setLicenseKey(LICENSE_KEY);
    expect(rawValue(dir, 'system_state', 'license_key')!.startsWith('enc:')).toBe(true);

    const { LicenseService } = await import('../services/LicenseService');
    const info = LicenseService.getInstance().getLicenseInfo();
    expect(info.maskedKey).toBe('****-****-****-AAAA');
    expect(JSON.stringify(info)).not.toContain(LICENSE_KEY);
    closeDb(db);
  });

  it('sends the clear key to the entitlement service on validate', async () => {
    const dir = legacyDataDir({ licenseKey: LICENSE_KEY });
    const post = vi.fn().mockResolvedValue({ data: { valid: false } });
    vi.doMock('axios', () => ({
      default: { post, isAxiosError: () => false },
      isAxiosError: () => false,
    }));
    const { db } = await boot(dir);
    db.setSystemState('license_instance_id', 'ls-instance');

    const { LicenseService } = await import('../services/LicenseService');
    await LicenseService.getInstance().validate();
    expect(post).toHaveBeenCalled();
    expect(post.mock.calls[0][1]).toMatchObject({ license_key: LICENSE_KEY });
    vi.doUnmock('axios');
    closeDb(db);
  });

  it('treats a key that cannot be opened as absent instead of sending ciphertext', async () => {
    const dir = legacyDataDir({ licenseKey: LICENSE_KEY });
    closeDb((await boot(dir)).db);
    // Same database, a different data key: the signing secret is dropped from the
    // copy so this boot gets as far as the license read.
    const keyless = newDataDir();
    fs.copyFileSync(path.join(dir, 'sencho.db'), path.join(keyless, 'sencho.db'));
    const raw = new Database(path.join(keyless, 'sencho.db'));
    raw.prepare("UPDATE global_settings SET value = ? WHERE key = 'auth_jwt_secret'").run(TEST_JWT_SECRET);
    raw.close();

    const { db } = await boot(keyless);
    expect(db.getLicenseKey()).toBeNull();
    closeDb(db);
  });
});
