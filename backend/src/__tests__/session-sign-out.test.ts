/**
 * Signing out ends the session on the server.
 *
 * A session token carries the id (sid) of a row in user_sessions. Sign out
 * revokes the row the presented token names, so every copy and every refresh
 * generation of that session stops working, while the user's other sessions
 * (other devices) keep working. A token without a sid, which is what earlier
 * builds minted, is refused. The pending two-factor challenge is a session of
 * its own and ends the same way.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcrypt';
import { OTP } from 'otplib';
import {
  setupTestDb,
  cleanupTestDb,
  seedMfaUser,
  TEST_USERNAME,
  TEST_PASSWORD,
  TEST_JWT_SECRET,
} from './helpers/setupTestDb';
import { createTestApiToken } from './helpers/apiTokenTestHelper';

const authenticator = new OTP({ strategy: 'totp' });
const TOTP_PARAMS = { algorithm: 'sha1' as const, digits: 6, period: 30 };

let tmpDir: string;
let app: import('express').Express;
let DatabaseService: typeof import('../services/DatabaseService').DatabaseService;
let userSession: typeof import('../helpers/userSession');
let constants: typeof import('../helpers/constants');

beforeAll(async () => {
  tmpDir = await setupTestDb();
  ({ DatabaseService } = await import('../services/DatabaseService'));
  userSession = await import('../helpers/userSession');
  constants = await import('../helpers/constants');
  ({ app } = await import('../index'));
});

afterAll(() => cleanupTestDb(tmpDir));

function tokenFrom(setCookie: string | string[] | undefined, name = 'sencho_token'): string {
  const entries = Array.isArray(setCookie) ? setCookie : setCookie ? [setCookie] : [];
  const entry = entries.find((c) => c.startsWith(`${name}=`));
  if (!entry) throw new Error(`no ${name} cookie in response`);
  return entry.split(';')[0].slice(name.length + 1);
}

async function signIn(username = TEST_USERNAME, password = TEST_PASSWORD, remember = false): Promise<string> {
  const res = await request(app).post('/api/auth/login').send({ username, password, remember });
  expect(res.status).toBe(200);
  return tokenFrom(res.headers['set-cookie']);
}

function sidOf(token: string): string {
  const claims = jwt.verify(token, TEST_JWT_SECRET) as { sid?: string };
  if (!claims.sid) throw new Error('token carries no sid');
  return claims.sid;
}

const check = (token: string) => request(app).get('/api/auth/check').set('Cookie', `sencho_token=${token}`);
const checkBearer = (token: string) => request(app).get('/api/auth/check').set('Authorization', `Bearer ${token}`);
const signOut = (token: string) => request(app).post('/api/auth/logout').set('Cookie', `sencho_token=${token}`);

async function addUser(username: string, password: string, role: 'admin' | 'viewer' = 'viewer'): Promise<number> {
  const hash = await bcrypt.hash(password, 1);
  return DatabaseService.getInstance().addUser({ username, password_hash: hash, role });
}

describe('sign out ends the presented session', () => {
  it('refuses a replay of the cookie and of the same token as Bearer', async () => {
    const token = await signIn();
    expect((await check(token)).status).toBe(200);

    const res = await signOut(token);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true, message: 'Logged out successfully' });

    expect((await check(token)).status).toBe(401);
    expect((await checkBearer(token)).status).toBe(401);
  });

  it('keeps the same user signed in on another device', async () => {
    const deviceA = await signIn();
    const deviceB = await signIn();
    expect(sidOf(deviceA)).not.toBe(sidOf(deviceB));

    await signOut(deviceA);

    expect((await check(deviceA)).status).toBe(401);
    expect((await check(deviceB)).status).toBe(200);
  });

  it('applies the same rule to "stay signed in" sessions', async () => {
    const rememberedA = await signIn(TEST_USERNAME, TEST_PASSWORD, true);
    const rememberedB = await signIn(TEST_USERNAME, TEST_PASSWORD, true);
    const row = DatabaseService.getInstance().getUserSession(sidOf(rememberedA))!;
    expect(row.remember).toBe(1);
    expect(row.expires_at - Date.now()).toBeGreaterThan(29 * 24 * 60 * 60 * 1000);

    await signOut(rememberedA);

    expect((await check(rememberedA)).status).toBe(401);
    expect((await check(rememberedB)).status).toBe(200);
  });

  it('ends every refresh generation, because they share the sid', async () => {
    const original = await signIn();
    const sid = sidOf(original);
    // A copy of the same session that is inside the refresh window.
    const nearExpiry = jwt.sign(
      { username: TEST_USERNAME, role: 'admin', tv: 1, remember: false, sid },
      TEST_JWT_SECRET,
      { expiresIn: '30s' },
    );
    const refreshRes = await check(nearExpiry);
    expect(refreshRes.status).toBe(200);
    const refreshed = tokenFrom(refreshRes.headers['set-cookie']);
    expect(sidOf(refreshed)).toBe(sid);

    await signOut(refreshed);

    expect((await check(original)).status).toBe(401);
    expect((await check(nearExpiry)).status).toBe(401);
    expect((await check(refreshed)).status).toBe(401);
  });

  it('keeps the sid through the reissue after a password change', async () => {
    await addUser('pwchange-user', 'first-password-123');
    const before = await signIn('pwchange-user', 'first-password-123');
    const res = await request(app)
      .put('/api/auth/password')
      .set('Cookie', `sencho_token=${before}`)
      .send({ oldPassword: 'first-password-123', newPassword: 'second-password-456' });
    expect(res.status).toBe(200);
    const reissued = tokenFrom(res.headers['set-cookie']);
    expect(sidOf(reissued)).toBe(sidOf(before));
    expect((await check(reissued)).status).toBe(200);

    await signOut(reissued);

    expect((await check(reissued)).status).toBe(401);
  });

  it('can be ended with an expired copy of the token', async () => {
    const live = await signIn();
    const claims = jwt.verify(live, TEST_JWT_SECRET) as Record<string, unknown>;
    const expiredCopy = jwt.sign(
      { username: claims.username, role: claims.role, tv: claims.tv, remember: false, sid: claims.sid, exp: Math.floor(Date.now() / 1000) - 60 },
      TEST_JWT_SECRET,
    );

    const res = await signOut(expiredCopy);
    expect(res.status).toBe(200);

    expect((await check(live)).status).toBe(401);
  });

  it('writes one audit row with the session creation time and never the sid', async () => {
    const token = await signIn();
    const sid = sidOf(token);
    const createdAt = DatabaseService.getInstance().getUserSession(sid)!.created_at;

    await signOut(token);
    // A second sign out of the same session ends nothing and audits nothing.
    await signOut(token);

    DatabaseService.getInstance().flushAuditLogBuffer();
    const rows = DatabaseService.getInstance().getDb()
      .prepare("SELECT * FROM audit_log WHERE path = '/api/auth/logout' AND summary LIKE ?")
      .all(`%${new Date(createdAt).toISOString()}%`) as { username: string; summary: string; status_code: number }[];
    expect(rows).toHaveLength(1);
    expect(rows[0].username).toBe(TEST_USERNAME);
    expect(rows[0].summary).toBe(`Signed out (session started ${new Date(createdAt).toISOString()})`);
    expect(rows[0].summary).not.toContain(sid);
  });
});

describe('sign out with nothing to end', () => {
  it.each([
    ['no credential', (r: request.Test) => r],
    ['a garbage cookie', (r: request.Test) => r.set('Cookie', 'sencho_token=not-a-jwt')],
    ['a token signed by another secret', (r: request.Test) => r.set('Cookie', `sencho_token=${jwt.sign({ username: TEST_USERNAME, sid: 'x' }, 'other-secret')}`)],
    ['a node token', (r: request.Test) => r.set('Authorization', `Bearer ${jwt.sign({ scope: 'node_proxy' }, TEST_JWT_SECRET)}`)],
  ])('answers 200 with the same body for %s and ends no other session', async (_label, present) => {
    const bystander = await signIn();
    const res = await present(request(app).post('/api/auth/logout'));
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true, message: 'Logged out successfully' });
    expect((await check(bystander)).status).toBe(200);
  });
});

describe('tokens the session rule refuses', () => {
  it('refuses a token minted the earlier way, without a sid', async () => {
    const legacy = jwt.sign({ username: TEST_USERNAME, role: 'admin', tv: 1, remember: false }, TEST_JWT_SECRET, { expiresIn: '1h' });
    const legacyNoTv = jwt.sign({ username: TEST_USERNAME, role: 'admin' }, TEST_JWT_SECRET, { expiresIn: '1h' });
    expect((await check(legacy)).status).toBe(401);
    expect((await checkBearer(legacyNoTv)).status).toBe(401);
  });

  it('refuses an unknown sid, another user\'s sid, an expired row and a revoked row', async () => {
    const db = DatabaseService.getInstance();
    const otherId = await addUser('sid-owner', 'owner-password-123');
    const otherSid = userSession.startUserSession(otherId, 'session', false, Date.now() + 60_000);
    const admin = db.getUserByUsername(TEST_USERNAME)!;
    const expiredSid = userSession.startUserSession(admin.id, 'session', false, Date.now() + 60_000);
    db.getDb().prepare('UPDATE user_sessions SET expires_at = ? WHERE id = ?').run(Date.now() - 1, expiredSid);
    const revokedSid = userSession.startUserSession(admin.id, 'session', false, Date.now() + 60_000);
    userSession.endUserSession(revokedSid);
    const pendingSid = userSession.startUserSession(admin.id, 'mfa_pending', false, Date.now() + 60_000);

    for (const sid of ['no-such-session', otherSid, expiredSid, revokedSid, pendingSid]) {
      const token = jwt.sign({ username: TEST_USERNAME, role: 'admin', tv: admin.token_version, sid }, TEST_JWT_SECRET, { expiresIn: '1h' });
      expect((await check(token)).status, sid).toBe(401);
    }
  });

  it('still refuses a valid sid after the token version moves', async () => {
    const userId = await addUser('bumped-user', 'bumped-password-123');
    const token = await signIn('bumped-user', 'bumped-password-123');
    DatabaseService.getInstance().bumpTokenVersion(userId);
    expect((await check(token)).status).toBe(401);
  });
});

describe('machine credentials are not sessions', () => {
  it('keeps node tokens and API tokens working after the user signs out', async () => {
    const token = await signIn();
    const admin = DatabaseService.getInstance().getUserByUsername(TEST_USERNAME)!;
    const apiToken = createTestApiToken({ db: DatabaseService, scope: 'read-only', userId: admin.id, name: `signout-${Date.now()}` });
    const nodeToken = jwt.sign({ scope: 'node_proxy' }, TEST_JWT_SECRET, { expiresIn: '1h' });

    await signOut(token);

    expect((await request(app).get('/api/stacks').set('Authorization', `Bearer ${nodeToken}`)).status).toBe(200);
    expect((await request(app).get('/api/stacks').set('Authorization', `Bearer ${apiToken}`)).status).toBe(200);
  });
});

describe('the pending two-factor challenge', () => {
  async function startChallenge(username: string, password: string): Promise<string> {
    const res = await request(app).post('/api/auth/login').send({ username, password });
    expect(res.status).toBe(200);
    expect(res.body.mfaRequired).toBe(true);
    return tokenFrom(res.headers['set-cookie'], 'sencho_mfa_pending');
  }

  it('cannot be completed with a copy after sign out', async () => {
    const { secret } = await seedMfaUser('mfa-signout', 'mfa-password-123');
    const pending = await startChallenge('mfa-signout', 'mfa-password-123');
    expect((await request(app).get('/api/auth/status').set('Cookie', `sencho_mfa_pending=${pending}`)).body.mfaPending).toBe(true);

    const out = await request(app).post('/api/auth/logout').set('Cookie', `sencho_mfa_pending=${pending}`);
    expect(out.status).toBe(200);

    expect((await request(app).get('/api/auth/status').set('Cookie', `sencho_mfa_pending=${pending}`)).body.mfaPending).toBe(false);
    const res = await request(app)
      .post('/api/auth/login/mfa')
      .set('Cookie', `sencho_mfa_pending=${pending}`)
      .send({ code: await authenticator.generate({ secret, ...TOTP_PARAMS }) });
    expect(res.status).toBe(401);
  });

  it('can be completed once, and the session it creates signs out like any other', async () => {
    const { secret, backupCodes } = await seedMfaUser('mfa-once', 'mfa-password-123');
    const pending = await startChallenge('mfa-once', 'mfa-password-123');
    const first = await request(app)
      .post('/api/auth/login/mfa')
      .set('Cookie', `sencho_mfa_pending=${pending}`)
      .send({ code: await authenticator.generate({ secret, ...TOTP_PARAMS }) });
    expect(first.status).toBe(200);
    const session = tokenFrom(first.headers['set-cookie']);
    expect(sidOf(session)).not.toBe((jwt.decode(pending) as { sid: string }).sid);

    const replay = await request(app)
      .post('/api/auth/login/mfa')
      .set('Cookie', `sencho_mfa_pending=${pending}`)
      .send({ code: backupCodes[0], isBackupCode: true });
    expect(replay.status).toBe(401);

    await signOut(session);
    expect((await check(session)).status).toBe(401);
  });

  it('refuses a pending token without a sid', async () => {
    const { userId, secret } = await seedMfaUser('mfa-legacy', 'mfa-password-123');
    const legacyPending = jwt.sign(
      { scope: 'mfa_pending', user_id: userId, username: 'mfa-legacy', sso: false, remember: false },
      TEST_JWT_SECRET,
      { expiresIn: '5m' },
    );
    const res = await request(app)
      .post('/api/auth/login/mfa')
      .set('Cookie', `sencho_mfa_pending=${legacyPending}`)
      .send({ code: await authenticator.generate({ secret, ...TOTP_PARAMS }) });
    expect(res.status).toBe(401);
  });
});

describe('session rows', () => {
  it('caps the active sessions of one user and ends the least recently refreshed', async () => {
    const db = DatabaseService.getInstance();
    const userId = await addUser('capped-user', 'capped-password-123');
    const cap = constants.MAX_ACTIVE_SESSIONS_PER_USER;
    const sids: string[] = [];
    for (let i = 0; i < cap; i += 1) {
      sids.push(userSession.startUserSession(userId, 'session', false, Date.now() + 60_000));
      // Distinct refresh times so "least recently refreshed" is well defined.
      db.getDb().prepare('UPDATE user_sessions SET last_refreshed_at = ? WHERE id = ?').run(1_000 + i, sids[i]);
    }
    const { SessionConnectionRegistry } = await import('../services/SessionConnectionRegistry');
    let oldestClosed = false;
    SessionConnectionRegistry.getInstance().register(sids[0], () => { oldestClosed = true; });

    const newest = userSession.startUserSession(userId, 'session', false, Date.now() + 60_000);

    const active = db.getDb()
      .prepare("SELECT id FROM user_sessions WHERE user_id = ? AND kind = 'session' AND revoked_at IS NULL")
      .all(userId) as { id: string }[];
    expect(active).toHaveLength(cap);
    expect(db.getUserSession(sids[0])!.revoked_at).not.toBeNull();
    expect(db.getUserSession(sids[1])!.revoked_at).toBeNull();
    expect(db.getUserSession(newest)!.revoked_at).toBeNull();
    expect(oldestClosed).toBe(true);
  });

  it('prunes expired rows at sign-in and deletes a user\'s rows with the user', async () => {
    const db = DatabaseService.getInstance();
    const userId = await addUser('pruned-user', 'pruned-password-123');
    const stale = userSession.startUserSession(userId, 'session', false, Date.now() + 60_000);
    db.getDb().prepare('UPDATE user_sessions SET expires_at = ? WHERE id = ?').run(Date.now() - 1, stale);
    const kept = userSession.startUserSession(userId, 'session', false, Date.now() + 60_000);
    expect(db.getUserSession(stale)).toBeUndefined();
    expect(db.getUserSession(kept)).toBeDefined();

    db.deleteUser(userId);
    expect(db.getUserSession(kept)).toBeUndefined();
  });
});

describe('sign out edge cases', () => {
  it('ends the cookie\'s session even when a stray Bearer header comes with it', async () => {
    const token = await signIn();
    const res = await request(app)
      .post('/api/auth/logout')
      .set('Authorization', 'Bearer not-a-session')
      .set('Cookie', `sencho_token=${token}`);
    expect(res.status).toBe(200);
    expect((await check(token)).status).toBe(401);
  });

  it('answers 500 and keeps the cookies when the session cannot be ended', async () => {
    const token = await signIn();
    const db = DatabaseService.getInstance();
    const spy = vi.spyOn(db, 'revokeUserSession').mockImplementation(() => { throw new Error('database is locked'); });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const res = await signOut(token);
      expect(res.status).toBe(500);
      const cleared = (res.headers['set-cookie'] as unknown as string[] | undefined) ?? [];
      expect(cleared.some((c) => c.startsWith('sencho_token='))).toBe(false);
    } finally {
      spy.mockRestore();
      vi.mocked(console.error).mockRestore();
    }
    expect((await check(token)).status).toBe(200);
  });

  it('writes nothing to the session row on an ordinary request', async () => {
    const token = await signIn();
    const db = DatabaseService.getInstance();
    db.getDb().prepare('UPDATE user_sessions SET last_refreshed_at = 1 WHERE id = ?').run(sidOf(token));
    expect((await check(token)).status).toBe(200);
    expect(db.getUserSession(sidOf(token))!.last_refreshed_at).toBe(1);
  });

  it('issues no cookie for a session that ended while its request was in flight', async () => {
    const token = await signIn();
    const sid = sidOf(token);
    userSession.endUserSession(sid);
    const { issueSessionCookie } = await import('../middleware/auth');
    const cookie = vi.fn();
    const fakeRes = { cookie, getHeader: () => undefined, setHeader: () => undefined } as unknown as import('express').Response;
    const fakeReq = { secure: false, headers: {} } as unknown as import('express').Request;
    const admin = DatabaseService.getInstance().getUserByUsername(TEST_USERNAME)!;
    issueSessionCookie(fakeRes, fakeReq, admin, TEST_JWT_SECRET, false, sid);
    expect(cookie).not.toHaveBeenCalled();
  });

  it('lets only one of two concurrent completions of one two-factor challenge through', async () => {
    const { backupCodes } = await seedMfaUser('mfa-race', 'mfa-password-123');
    const res = await request(app).post('/api/auth/login').send({ username: 'mfa-race', password: 'mfa-password-123' });
    const pending = tokenFrom(res.headers['set-cookie'], 'sencho_mfa_pending');
    const complete = (code: string) => request(app)
      .post('/api/auth/login/mfa')
      .set('Cookie', `sencho_mfa_pending=${pending}`)
      .send({ code, isBackupCode: true });

    const [a, b] = await Promise.all([complete(backupCodes[0]), complete(backupCodes[1])]);

    expect([a.status, b.status].sort()).toEqual([200, 401]);
  });

  it('starts no session when a token-version reissue runs without a session', async () => {
    const { reissueSessionAfterTokenBump } = await import('../middleware/auth');
    const db = DatabaseService.getInstance();
    const admin = db.getUserByUsername(TEST_USERNAME)!;
    const rows = () => (db.getDb().prepare('SELECT COUNT(*) AS n FROM user_sessions WHERE user_id = ?').get(admin.id) as { n: number }).n;
    const before = rows();
    const cookie = vi.fn();
    const fakeRes = { cookie, getHeader: () => undefined, setHeader: () => undefined } as unknown as import('express').Response;
    const fakeReq = { secure: false, headers: {} } as unknown as import('express').Request;

    reissueSessionAfterTokenBump(fakeReq, fakeRes, admin.id);

    expect(cookie).not.toHaveBeenCalled();
    expect(rows()).toBe(before);
  });

  it('does not renew a session that has expired', async () => {
    const db = DatabaseService.getInstance();
    const admin = db.getUserByUsername(TEST_USERNAME)!;
    const sid = userSession.startUserSession(admin.id, 'session', false, Date.now() + 60_000);
    db.getDb().prepare('UPDATE user_sessions SET expires_at = ? WHERE id = ?').run(Date.now() - 1, sid);
    expect(db.extendUserSession(sid, Date.now() + 60_000)).toBe(false);
  });
});
