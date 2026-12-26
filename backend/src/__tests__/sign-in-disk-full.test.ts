/**
 * Every way of getting a session writes a session record first. When the disk
 * is full that write fails, the sign-in is refused, and the answer says so.
 * A refused attempt leaves nothing behind: no cookie, no account, no used-up
 * code, no changed password. Signing out writes the record too, and says the
 * same when it cannot.
 *
 * The failure is raised inside SQLite, on the session write itself, so each
 * test goes through the public route and the real transaction.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import { spawn } from 'child_process';
import { once } from 'events';
import path from 'path';
import request from 'supertest';
import Database from 'better-sqlite3';
import { OTP } from 'otplib';
import { setupTestDb, cleanupTestDb, seedMfaUser, TEST_JWT_SECRET, TEST_USERNAME, TEST_PASSWORD } from './helpers/setupTestDb';
import { signTestSession } from './helpers/sessionToken';

const authenticator = new OTP({ strategy: 'totp' });
const DISK_FULL = 'Sencho\'s disk is full, so it cannot sign you in or save account changes. '
  + 'Free up space on the disk that holds Sencho\'s data, then try again.';

let tmpDir: string;
let app: import('express').Express;
let db: import('../services/DatabaseService').DatabaseService;
let DatabaseService: typeof import('../services/DatabaseService').DatabaseService;
let SSOService: typeof import('../services/SSOService').SSOService;
let CryptoService: typeof import('../services/CryptoService').CryptoService;
let failureCode = 'SQLITE_FULL';

beforeAll(async () => {
  tmpDir = await setupTestDb();
  ({ DatabaseService } = await import('../services/DatabaseService'));
  ({ SSOService } = await import('../services/SSOService'));
  ({ CryptoService } = await import('../services/CryptoService'));
  ({ app } = await import('../index'));
  db = DatabaseService.getInstance();
  db.getDb().function('refuse_write', () => {
    throw new Database.SqliteError('database or disk is full', failureCode);
  });
});

afterAll(() => cleanupTestDb(tmpDir));

afterEach(() => {
  freeSpace();
  vi.restoreAllMocks();
});

/** Make recording a session, a challenge or a renewed expiry fail. */
function fillDisk(code = 'SQLITE_FULL'): void {
  failureCode = code;
  db.getDb().exec(`
    CREATE TEMP TRIGGER refuse_session_insert BEFORE INSERT ON user_sessions BEGIN SELECT refuse_write(); END;
    CREATE TEMP TRIGGER refuse_session_extend BEFORE UPDATE OF expires_at ON user_sessions BEGIN SELECT refuse_write(); END;
  `);
}

function freeSpace(): void {
  db.getDb().exec('DROP TRIGGER IF EXISTS refuse_session_end; DROP TRIGGER IF EXISTS refuse_session_insert; DROP TRIGGER IF EXISTS refuse_session_extend;');
}

/** Let every write of the next transaction through, then fail it as a full disk does at commit. */
function failNextCommit(): void {
  const transaction = DatabaseService.prototype.transaction;
  vi.spyOn(db, 'transaction').mockImplementationOnce(<T>(work: () => T): T =>
    transaction.call(db, () => {
      work();
      throw new Database.SqliteError('database or disk is full', 'SQLITE_FULL');
    }) as T);
}

/**
 * Hold the database's write lock from a second process for `ms`, as one of the
 * command-line tools does while it writes. Resolves once the lock is held.
 */
async function lockFromAnotherProcess(ms: number): Promise<void> {
  const script = `
    const db = require('better-sqlite3')(process.argv[1]);
    db.exec('BEGIN IMMEDIATE');
    process.stdout.write('locked');
    setTimeout(() => db.exec('COMMIT'), ${ms});
  `;
  const holder = spawn(process.execPath, ['-e', script, path.join(tmpDir, 'sencho.db')], { stdio: ['ignore', 'pipe', 'inherit'] });
  await once(holder.stdout, 'data');
}

type Reply = { status: number; body: unknown; headers: Record<string, unknown> };

/** Cookies the response sets to a value. Clearing one sets it to nothing. */
function issuedCookies(res: Reply): string[] {
  const entries = (res.headers['set-cookie'] ?? []) as string[];
  return entries.filter((c) => /^sencho_(token|mfa_pending)=[^;]/.test(c));
}

function expectDiskFull(res: Reply): void {
  expect(res.status).toBe(507);
  expect(res.body).toEqual({ error: DISK_FULL });
  expect(res.headers['set-cookie']).toBeUndefined();
}

const login = (username: string, password: string) => request(app).post('/api/auth/login').send({ username, password });
const count = (table: 'user_sessions' | 'users') =>
  (db.getDb().prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;

/** Pass the password step and return the pending challenge cookie. */
async function startChallenge(username: string, password: string): Promise<string> {
  const res = await login(username, password);
  expect(res.body).toEqual({ success: true, mfaRequired: true });
  return issuedCookies(res)[0].split(';')[0];
}

const submitCode = (cookie: string, code: string, isBackupCode = false) =>
  request(app).post('/api/auth/login/mfa').set('Cookie', cookie).send({ code, isBackupCode });

function sessionFor(username: string, expiresIn: '1h' | '30s' | '12h' = '12h'): string {
  const user = db.getUserByUsername(username)!;
  return signTestSession({ username, role: user.role, tv: user.token_version }, TEST_JWT_SECRET, { expiresIn });
}

describe('password sign-in', () => {
  it('says the disk is full and issues nothing, then works once there is space', async () => {
    fillDisk();
    const before = count('user_sessions');
    expectDiskFull(await login(TEST_USERNAME, TEST_PASSWORD));
    expect(count('user_sessions')).toBe(before);

    freeSpace();
    const retry = await login(TEST_USERNAME, TEST_PASSWORD);
    expect(retry.status).toBe(200);
    expect(issuedCookies(retry)).toHaveLength(1);
  });

  it('still answers a wrong password with invalid credentials', async () => {
    fillDisk();
    const res = await login(TEST_USERNAME, 'not-the-password');
    expect(res.status).toBe(401);
    expect(res.body).toEqual({ error: 'Invalid credentials' });
  });

  it('keeps the generic answer for any other failure', async () => {
    fillDisk('SQLITE_IOERR');
    const res = await login(TEST_USERNAME, TEST_PASSWORD);
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ error: 'Login failed' });
    expect(res.headers['set-cookie']).toBeUndefined();
  });

  it('says the disk is full when the two-factor challenge cannot be recorded', async () => {
    await seedMfaUser('full-pending', 'full-pending-pass');
    fillDisk();
    expectDiskFull(await login('full-pending', 'full-pending-pass'));
  });
});

describe('two-factor step', () => {
  it('does not use up the authenticator code or the challenge', async () => {
    const { userId, secret } = await seedMfaUser('full-totp', 'full-totp-pass');
    const cookie = await startChallenge('full-totp', 'full-totp-pass');
    const code = await authenticator.generate({ secret });
    db.recordMfaFailure(userId);

    fillDisk();
    expectDiskFull(await submitCode(cookie, code));
    // Neither counted as a failed attempt nor cleared the earlier one.
    expect(db.getUserMfa(userId)!.failed_attempts).toBe(1);

    freeSpace();
    const retry = await submitCode(cookie, code);
    expect(retry.status).toBe(200);
    expect(issuedCookies(retry)).toHaveLength(1);
    expect((await submitCode(cookie, code)).status).toBe(401);
  });

  it('does not use up a backup code', async () => {
    const { userId, backupCodes } = await seedMfaUser('full-backup', 'full-backup-pass');
    const cookie = await startChallenge('full-backup', 'full-backup-pass');
    const stored = db.getUserMfa(userId)!.backup_codes_json;

    fillDisk();
    expectDiskFull(await submitCode(cookie, backupCodes[0], true));
    expect(db.getUserMfa(userId)!.backup_codes_json).toBe(stored);

    freeSpace();
    expect((await submitCode(cookie, backupCodes[0], true)).status).toBe(200);
    expect(JSON.parse(db.getUserMfa(userId)!.backup_codes_json!)).toHaveLength(backupCodes.length - 1);
  });

  it('issues no cookie when the disk fills only as the sign-in is committed', async () => {
    const { secret } = await seedMfaUser('full-commit', 'full-commit-pass');
    const cookie = await startChallenge('full-commit', 'full-commit-pass');
    const code = await authenticator.generate({ secret });

    failNextCommit();
    expectDiskFull(await submitCode(cookie, code));

    expect((await submitCode(cookie, code)).status).toBe(200);
  });
});

describe('sessions a refused sign-in would have ended', () => {
  it('keep their live connections until a sign-in really replaces them', async () => {
    const { userId, secret } = await seedMfaUser('full-cap', 'full-cap-pass');
    const { startUserSession } = await import('../helpers/userSession');
    const { MAX_ACTIVE_SESSIONS_PER_USER } = await import('../helpers/constants');
    const { SessionConnectionRegistry } = await import('../services/SessionConnectionRegistry');
    const oldest = startUserSession(userId, 'session', false, Date.now() + 60_000);
    db.getDb().prepare('UPDATE user_sessions SET last_refreshed_at = 1 WHERE id = ?').run(oldest);
    for (let i = 1; i < MAX_ACTIVE_SESSIONS_PER_USER; i += 1) startUserSession(userId, 'session', false, Date.now() + 60_000);
    const close = vi.fn();
    SessionConnectionRegistry.getInstance().register(oldest, close);
    const cookie = await startChallenge('full-cap', 'full-cap-pass');
    const code = await authenticator.generate({ secret });

    failNextCommit();
    expectDiskFull(await submitCode(cookie, code));
    expect(close).not.toHaveBeenCalled();
    expect(db.getUserSession(oldest)!.revoked_at).toBeNull();

    expect((await submitCode(cookie, code)).status).toBe(200);
    expect(close).toHaveBeenCalledTimes(1);
  });
});

describe('directory and single sign-on', () => {
  const profile = (name: string) => ({
    success: true as const,
    user: { providerId: `id-${name}`, preferredUsername: name, email: `${name}@example.com`, role: 'viewer' as const },
  });

  it('directory sign-in says the disk is full and creates no account', async () => {
    vi.spyOn(SSOService.getInstance(), 'authenticateLDAP').mockResolvedValue(profile('full-ldap'));
    const signIn = () => request(app).post('/api/auth/sso/ldap').send({ username: 'full-ldap', password: 'any-password' });

    fillDisk();
    expectDiskFull(await signIn());
    expect(db.getUserByUsername('full-ldap')).toBeUndefined();

    freeSpace();
    const retry = await signIn();
    expect(retry.status).toBe(200);
    expect(issuedCookies(retry)).toHaveLength(1);
    expect(db.getUserByUsername('full-ldap')).toBeDefined();
  });

  it('single sign-on returns to the sign-in screen with the message and creates no account', async () => {
    vi.spyOn(SSOService.getInstance(), 'handleOIDCCallback').mockResolvedValue(profile('full-oidc'));
    const state = CryptoService.getInstance().encrypt(JSON.stringify({ state: 's', codeVerifier: 'v', provider: 'oidc_custom' }));
    const signIn = () => request(app)
      .get('/api/auth/sso/oidc/oidc_custom/callback')
      .query({ code: 'c', state: 's' })
      .set('Cookie', `sencho_sso_state=${encodeURIComponent(state)}`);

    fillDisk();
    const res = await signIn();
    expect(res.status).toBe(302);
    expect(new URL(res.headers.location, 'http://localhost').searchParams.get('sso_error')).toBe(DISK_FULL);
    expect(issuedCookies(res)).toEqual([]);
    expect(db.getUserByUsername('full-oidc')).toBeUndefined();

    freeSpace();
    const retry = await signIn();
    expect(retry.headers.location).toBe('/');
    expect(issuedCookies(retry)).toHaveLength(1);
  });

  it('says the disk is full when an enforced two-factor challenge cannot be recorded', async () => {
    const user = SSOService.getInstance().provisionUser({ authProvider: 'ldap', ...profile('full-enforced').user });
    db.upsertUserMfa(user.id, { enabled: true, sso_enforce_mfa: true });
    vi.spyOn(SSOService.getInstance(), 'authenticateLDAP').mockResolvedValue(profile('full-enforced'));
    fillDisk();
    expectDiskFull(await request(app).post('/api/auth/sso/ldap').send({ username: 'full-enforced', password: 'any-password' }));
  });
});

describe('changes that renew the current session', () => {
  it('a password change is refused whole: the old password and session still work', async () => {
    const { userId } = await seedMfaUser('full-change', 'old-password');
    db.deleteUserMfa(userId);
    const token = sessionFor('full-change');
    const storedHash = db.getGlobalSettings().auth_password_hash;

    fillDisk();
    expectDiskFull(await request(app).put('/api/auth/password').set('Authorization', `Bearer ${token}`)
      .send({ oldPassword: 'old-password', newPassword: 'new-password' }));
    expect(db.getGlobalSettings().auth_password_hash).toBe(storedHash);

    freeSpace();
    expect((await request(app).get('/api/auth/check').set('Authorization', `Bearer ${token}`)).status).toBe(200);
    expect((await login('full-change', 'new-password')).status).toBe(401);
    expect((await login('full-change', 'old-password')).status).toBe(200);
  });

  it('two-factor does not switch on, and the same setup can be confirmed later', async () => {
    const { userId, secret } = await seedMfaUser('full-enrol', 'full-enrol-pass');
    db.upsertUserMfa(userId, { enabled: false, backup_codes_json: null });
    const token = sessionFor('full-enrol');
    const confirm = async () => request(app).post('/api/auth/mfa/enroll/confirm').set('Authorization', `Bearer ${token}`)
      .send({ code: await authenticator.generate({ secret }) });

    fillDisk();
    expectDiskFull(await confirm());
    expect(db.getUserMfa(userId)).toMatchObject({ enabled: 0, backup_codes_json: null });

    freeSpace();
    expect((await confirm()).status).toBe(200);
  });

  it('two-factor stays on when it cannot be switched off', async () => {
    const { userId, secret } = await seedMfaUser('full-disable', 'full-disable-pass');
    const token = sessionFor('full-disable');
    fillDisk();
    expectDiskFull(await request(app).post('/api/auth/mfa/disable').set('Authorization', `Bearer ${token}`)
      .send({ code: await authenticator.generate({ secret }) }));
    expect(db.getUserMfa(userId)!.enabled).toBe(1);
  });

  it('a session due for renewal keeps working and gets no new cookie', async () => {
    const token = sessionFor(TEST_USERNAME, '30s');
    fillDisk();
    const res = await request(app).get('/api/auth/check').set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(200);
    expect(issuedCookies(res)).toEqual([]);
  });
});

describe('signing out', () => {
  const SIGN_OUT_FULL = 'Sencho\'s disk is full, so it cannot sign you out. '
    + 'Free up space on the disk that holds Sencho\'s data, then try again.';
  const signOut = (cookie: string) => request(app).post('/api/auth/logout').set('Cookie', cookie);

  function refuseEnding(): void {
    db.getDb().exec('CREATE TEMP TRIGGER refuse_session_end BEFORE UPDATE OF revoked_at ON user_sessions BEGIN SELECT refuse_write(); END;');
  }

  it('says the disk is full, keeps the session, and ends it once there is space', async () => {
    failureCode = 'SQLITE_FULL';
    const cookie = issuedCookies(await login(TEST_USERNAME, TEST_PASSWORD))[0].split(';')[0];
    const check = () => request(app).get('/api/auth/check').set('Cookie', cookie);

    refuseEnding();
    const res = await signOut(cookie);
    expect(res.status).toBe(507);
    expect(res.body).toEqual({ error: SIGN_OUT_FULL });
    expect(res.headers['set-cookie']).toBeUndefined();
    expect((await check()).status).toBe(200);

    freeSpace();
    expect((await signOut(cookie)).status).toBe(200);
    expect((await check()).status).toBe(401);
  });

  it('says the same when a two-factor challenge cannot be cancelled', async () => {
    failureCode = 'SQLITE_FULL';
    const { secret } = await seedMfaUser('full-cancel', 'full-cancel-pass');
    const cookie = await startChallenge('full-cancel', 'full-cancel-pass');
    refuseEnding();
    const res = await signOut(cookie);
    expect(res.status).toBe(507);
    expect(res.body).toEqual({ error: SIGN_OUT_FULL });
    expect(res.headers['set-cookie']).toBeUndefined();

    freeSpace();
    expect((await submitCode(cookie, await authenticator.generate({ secret }))).status).toBe(200);
  });
});

describe('while another process is writing to the database', () => {
  it('a directory sign-in waits and succeeds', async () => {
    vi.spyOn(SSOService.getInstance(), 'authenticateLDAP').mockImplementation(async () => {
      await lockFromAnotherProcess(400);
      return { success: true, user: { providerId: 'id-locked', preferredUsername: 'locked-ldap', email: 'locked@example.com', role: 'viewer' } };
    });
    const res = await request(app).post('/api/auth/sso/ldap').send({ username: 'locked-ldap', password: 'any-password' });
    expect(res.body).toEqual({ success: true, message: 'Login successful' });
    expect(issuedCookies(res)).toHaveLength(1);
  });

  it('confirming two-factor waits and succeeds', async () => {
    const { userId, secret } = await seedMfaUser('locked-enrol', 'locked-enrol-pass');
    db.upsertUserMfa(userId, { enabled: false, backup_codes_json: null });
    const token = sessionFor('locked-enrol');
    // The last step before the writes, so the lock is held when they start.
    const { MfaService } = await import('../services/MfaService');
    const hashBackupCodes = MfaService.hashBackupCodes.bind(MfaService);
    vi.spyOn(MfaService, 'hashBackupCodes').mockImplementation(async (codes) => {
      const hashes = await hashBackupCodes(codes);
      await lockFromAnotherProcess(400);
      return hashes;
    });
    const res = await request(app).post('/api/auth/mfa/enroll/confirm').set('Authorization', `Bearer ${token}`)
      .send({ code: await authenticator.generate({ secret }) });
    expect(res.status).toBe(200);
    expect(db.getUserMfa(userId)!.enabled).toBe(1);
  });
});

// Last: it empties the instance back to first start.
describe('first account setup', () => {
  it('leaves the instance ready to be set up again', async () => {
    db.getDb().exec("DELETE FROM user_sessions; DELETE FROM user_mfa; DELETE FROM users; DELETE FROM global_settings WHERE key LIKE 'auth_%';");
    db.updateGlobalSetting('developer_mode', '0'); // Drops the settings cache.
    const needsSetup = async () => (await request(app).get('/api/auth/status')).body.needsSetup;
    const setup = () => request(app).post('/api/auth/setup')
      .send({ username: 'first-admin', password: 'first-password', confirmPassword: 'first-password' });
    expect(await needsSetup()).toBe(true);

    fillDisk();
    expectDiskFull(await setup());
    expect(count('users')).toBe(0);
    expect(await needsSetup()).toBe(true);

    freeSpace();
    const retry = await setup();
    expect(retry.status).toBe(200);
    expect(issuedCookies(retry)).toHaveLength(1);
    expect(await needsSetup()).toBe(false);
  });
});
