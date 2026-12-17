/**
 * Browser-first Community Support route tests: prompt display identity,
 * atomic reservation, deferred consumption, durable pre-eligibility
 * preferences, expected-identity guards, cross-user isolation and the absence
 * of any native route or star claim.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import request from 'supertest';
import { setupTestDb, cleanupTestDb, TEST_JWT_SECRET } from './helpers/setupTestDb';
import { signTestSession } from './helpers/sessionToken';

/**
 * Fixed, test-only API token with a valid `sen_sk_` checksum, and its
 * precomputed SHA-256 hex. Hashing a generated token at runtime in the test
 * needlessly trips CodeQL's password-hash heuristic, so both values are
 * constants here; production hashing is unchanged.
 */
const TEST_API_TOKEN = 'sen_sk_Zfnz38vFCBCTAAcu2lU64s83Dic1HgApF5Z9WZO9VJgAlL6Ny';
const TEST_API_TOKEN_HASH = '2c19ca3138ca64d101368834ca23fc14255eb6cbf3a7a08f4437edd55c2fdd5a';

let tmpDir: string;
let app: import('express').Express;
let DatabaseService: typeof import('../services/DatabaseService').DatabaseService;
let service: import('../services/CommunitySupportService').CommunitySupportService;
let extension: import('../services/CommunitySupportService').CommunitySupportNativeStarringExtension;
let db: import('../services/DatabaseService').DatabaseService;
let userA: number;
let tokenA: string;
let tokenB: string;

function auth(token: string): { Authorization: string } {
    return { Authorization: `Bearer ${token}` };
}

function makeUser(username: string, role: 'viewer' | 'admin' = 'viewer'): { id: number; token: string } {
    const id = db.addUser({ username, password_hash: 'x', role });
    const user = db.getUser(id)!;
    const token = signTestSession({ username, role: user.role, tv: user.token_version }, TEST_JWT_SECRET, { expiresIn: '10m' });
    return { id, token };
}

function createApiToken(userId: number): string {
    // Keep the helper repeatable in one file: the fixed hash is unique.
    db.getDb().prepare('DELETE FROM api_tokens WHERE token_hash = ?').run(TEST_API_TOKEN_HASH);
    db.addApiToken({
        token_hash: TEST_API_TOKEN_HASH,
        name: `community-test-${Date.now()}`,
        scope: 'read-only',
        user_id: userId,
        created_at: Date.now(),
        expires_at: null,
    });
    return TEST_API_TOKEN;
}

function recordMilestones(userId: number, now = Date.now() - 5000): void {
    service.recordMilestone(userId, 'deploy', 'POST', '/api/stacks/web/deploy', now);
    service.recordMilestone(userId, 'update', 'POST', '/api/stacks/web/update', now + 1);
}

async function show(token: string): Promise<{ promptId: string; promptCount: number }> {
    const res = await request(app).post('/api/community-support/shown').set(auth(token)).expect(200);
    return res.body.state as { promptId: string; promptCount: number };
}

beforeAll(async () => {
    tmpDir = await setupTestDb();
    ({ DatabaseService } = await import('../services/DatabaseService'));
    const mod = await import('../services/CommunitySupportService');
    service = mod.CommunitySupportService.getInstance();
    extension = mod.COMMUNITY_SUPPORT_NATIVE_EXTENSION;
    ({ app } = await import('../index'));
    db = DatabaseService.getInstance();
    ({ id: userA, token: tokenA } = makeUser('cs-user-a'));
    ({ token: tokenB } = makeUser('cs-user-b'));
});

afterAll(() => {
    cleanupTestDb(tmpDir);
});

beforeEach(() => {
    db.getDb().prepare('DELETE FROM community_support_state').run();
    db.getDb().prepare('DELETE FROM community_support_actions').run();
});

afterEach(() => {
    vi.restoreAllMocks();
    delete process.env.SENCHO_COMMUNITY_SUPPORT_DISABLED;
});

describe('session ownership and browser-only surface', () => {
    it('requires a session and refuses API tokens', async () => {
        await request(app).get('/api/community-support/state').expect(401);
        const apiToken = createApiToken(userA);
        const res = await request(app)
            .get('/api/community-support/state')
            .set('Authorization', `Bearer ${apiToken}`)
            .expect(403);
        expect(res.body.code).toBe('SCOPE_DENIED');
    });

    it('keeps each user campaign separate and never accepts a user id', async () => {
        recordMilestones(userA);
        const a = await request(app).get('/api/community-support/state').set(auth(tokenA)).expect(200);
        const b = await request(app).get('/api/community-support/state').set(auth(tokenB)).expect(200);
        expect(a.body.eligible).toBe(true);
        expect(b.body.eligible).toBe(false);

        const spoofed = await request(app)
            .get('/api/community-support/state?userId=' + userA)
            .set(auth(tokenB))
            .expect(200);
        expect(spoofed.body.eligible).toBe(false);
    });

    it('exposes prompt identity and display count with no native or star fields', async () => {
        recordMilestones(userA);
        const shown = await show(tokenA);
        expect(shown.promptCount).toBe(1);
        const res = await request(app).get('/api/community-support/state').set(auth(tokenA)).expect(200);
        const body = res.body as Record<string, unknown>;
        expect(body.userId).toBe(userA);
        expect(body.repositoryUrl).toBe('https://github.com/Studio-Saelix/sencho');
        expect(body.eligible).toBe(true);
        expect(body.promptCount).toBe(1);
        expect(body.displayCount).toBe(1);
        expect(body.promptActive).toBe(true);
        expect(body.promptId).toBe(shown.promptId);
        expect(body.promptDue).toBe(true);
        expect(body.manual).toBe(false);

        for (const key of ['nativeAvailable', 'githubConnected', 'githubLogin', 'starStatus', 'canStar', 'completedAt', 'completionSource']) {
            expect(body).not.toHaveProperty(key);
        }
        const serialized = JSON.stringify(body).toLowerCase();
        expect(serialized).not.toContain('starred');
        expect(serialized).not.toContain('completed');
        expect(serialized).not.toContain('token');
    });

    it('has no native route and records the deferred extension point only', async () => {
        expect(extension).toEqual({
            available: false,
            reason: 'deferred',
            storesCredentials: false,
            routesExposed: false,
        });
        await request(app).post('/api/community-support/connect/device/start').set(auth(tokenA)).expect(404);
        await request(app)
            .post('/api/community-support/connect/device/poll')
            .set(auth(tokenA))
            .send({ flowId: 'anything' })
            .expect(404);
        await request(app).post('/api/community-support/star').set(auth(tokenA)).expect(404);
        await request(app).post('/api/community-support/check').set(auth(tokenA)).expect(404);
    });
});

describe('prompt display identity', () => {
    it('reserves one display for four simultaneous mounts and reloads it unchanged', async () => {
        recordMilestones(userA);
        const results = await Promise.all([
            request(app).post('/api/community-support/shown').set(auth(tokenA)),
            request(app).post('/api/community-support/shown').set(auth(tokenA)),
            request(app).post('/api/community-support/shown').set(auth(tokenA)),
            request(app).post('/api/community-support/shown').set(auth(tokenA)),
        ]);
        expect(results.every((result) => result.status === 200)).toBe(true);
        const counts = new Set(results.map((result) => result.body.state.promptCount));
        const ids = new Set(results.map((result) => result.body.state.promptId));
        expect(counts).toEqual(new Set([1]));
        expect(ids.size).toBe(1);
        expect([...ids][0]).toBeTruthy();

        const reload = await request(app).get('/api/community-support/state').set(auth(tokenA)).expect(200);
        expect(reload.body.promptCount).toBe(1);
        expect(reload.body.promptActive).toBe(true);
        expect(reload.body.promptId).toBe([...ids][0]);
    });

    it('consumes a prompt with Later once for three simultaneous clicks', async () => {
        recordMilestones(userA);
        const active = await show(tokenA);
        const results = await Promise.all([
            request(app).post('/api/community-support/later').set(auth(tokenA)).send({ promptId: active.promptId }),
            request(app).post('/api/community-support/later').set(auth(tokenA)).send({ promptId: active.promptId }),
            request(app).post('/api/community-support/later').set(auth(tokenA)).send({ promptId: active.promptId }),
        ]);
        expect(results.every((result) => result.status === 200)).toBe(true);
        const states = results.map((result) => result.body.state);
        expect(states.every((state) => state.promptCount === 1)).toBe(true);
        expect(states.every((state) => state.promptActive === false)).toBe(true);
        expect(new Set(states.map((state) => state.nextPromptAt)).size).toBe(1);
        expect(new Set(states.map((state) => state.revision)).size).toBe(1);
        expect(states[0].nextPromptAt).toBeGreaterThan(Date.now());
    });

    it('ignores a wrong or stale promptId and keeps the active prompt', async () => {
        recordMilestones(userA);
        const active = await show(tokenA);

        const wrong = await request(app).post('/api/community-support/later').set(auth(tokenA)).send({ promptId: 'stale' }).expect(200);
        expect(wrong.body.state.promptActive).toBe(true);
        expect(wrong.body.state.promptId).toBe(active.promptId);
        expect(wrong.body.state.promptCount).toBe(1);

        const missing = await request(app).post('/api/community-support/dismiss').set(auth(tokenA)).send({}).expect(200);
        expect(missing.body.state.promptActive).toBe(true);
        expect(missing.body.state.promptCount).toBe(1);

        const consumed = await request(app).post('/api/community-support/dismiss').set(auth(tokenA)).send({ promptId: active.promptId }).expect(200);
        const stale = await request(app).post('/api/community-support/dismiss').set(auth(tokenA)).send({ promptId: active.promptId }).expect(200);
        expect(stale.body.state.promptActive).toBe(false);
        expect(stale.body.state.nextPromptAt).toBe(consumed.body.state.nextPromptAt);
        expect(stale.body.state.revision).toBe(consumed.body.state.revision);
    });

    it('has no next interval or fourth display after the third prompt', async () => {
        recordMilestones(userA);
        let active = await show(tokenA);
        for (let count = 1; count <= 2; count += 1) {
            const deferred = await request(app).post('/api/community-support/later').set(auth(tokenA)).send({ promptId: active.promptId }).expect(200);
            expect(deferred.body.state.promptCount).toBe(count);
            // Move the scheduled interval into the past to reach the next display.
            db.getDb().prepare('UPDATE community_support_state SET next_prompt_at = ?, suppression_until = ? WHERE user_id = ?')
                .run(Date.now() - 1000, Date.now() - 1000, userA);
            const next = await request(app).get('/api/community-support/state').set(auth(tokenA)).expect(200);
            expect(next.body.promptDue).toBe(true);
            active = await show(tokenA);
            expect(active.promptCount).toBe(count + 1);
        }
        expect(active.promptCount).toBe(3);
        const deferredThird = await request(app).post('/api/community-support/later').set(auth(tokenA)).send({ promptId: active.promptId }).expect(200);
        expect(deferredThird.body.state.promptCount).toBe(3);
        expect(deferredThird.body.state.nextPromptAt).toBeNull();
        expect(deferredThird.body.state.promptDue).toBe(false);

        const fourth = await request(app).post('/api/community-support/shown').set(auth(tokenA)).expect(200);
        expect(fourth.body.state.promptCount).toBe(3);
        expect(fourth.body.state.promptActive).toBe(false);
        expect(fourth.body.state.promptDue).toBe(false);
    });
});

describe('eligibility truth from real routes', () => {
    it('does not count a skipped or disabled auto-update 200', async () => {
        const { id: adminId, token: adminToken } = makeUser('cs-admin-auto-update', 'admin');

        const skipped = await request(app)
            .post('/api/auto-update/execute')
            .set(auth(adminToken))
            .send({ target: '*' })
            .expect(200);
        expect(String(skipped.body.result)).toMatch(/skipped/i);
        expect(db.getCommunitySupportActionSummary(adminId).total).toBe(0);

        db.updateGlobalSetting('image_update_checks_enabled', '0');
        try {
            const disabled = await request(app)
                .post('/api/auto-update/execute')
                .set(auth(adminToken))
                .send({ target: 'web' })
                .expect(200);
            expect(String(disabled.body.result)).toMatch(/disabled/i);
            expect(db.getCommunitySupportActionSummary(adminId).total).toBe(0);
        } finally {
            db.updateGlobalSetting('image_update_checks_enabled', '1');
        }
    });
});

describe('durable preferences and guards', () => {
    it('persists opt-out before eligibility and blocks a later prompt', async () => {
        const res = await request(app).post('/api/community-support/opt-out').set(auth(tokenA)).expect(200);
        expect(res.body.state.status).toBe('opted_out');
        expect(res.body.state.eligible).toBe(false);
        expect(res.body.state.optedOutAt).toBeTruthy();

        recordMilestones(userA);
        const state = await request(app).get('/api/community-support/state').set(auth(tokenA)).expect(200);
        expect(state.body.status).toBe('opted_out');
        expect(state.body.eligible).toBe(false);
        expect(state.body.promptDue).toBe(false);
        expect(state.body.promptCount).toBe(0);
        expect(db.getCommunitySupportState(userA)?.eligible_at).toBeNull();
    });

    it('persists self-report before eligibility and blocks a later prompt', async () => {
        const res = await request(app).post('/api/community-support/self-report').set(auth(tokenA)).expect(200);
        expect(res.body.state.status).toBe('suppressed');
        expect(res.body.state.selfReportedAt).toBeTruthy();
        expect(res.body.state.eligible).toBe(false);

        recordMilestones(userA);
        const state = await request(app).get('/api/community-support/state').set(auth(tokenA)).expect(200);
        expect(state.body.status).toBe('suppressed');
        expect(state.body.selfReportedAt).toBe(res.body.state.selfReportedAt);
        expect(state.body.promptDue).toBe(false);
        expect(db.getCommunitySupportState(userA)?.eligible_at).toBeNull();
    });

    it('rejects a mismatched expectedUserId with 409 and changes nothing', async () => {
        recordMilestones(userA);
        const active = await show(tokenA);
        const before = await request(app).get('/api/community-support/state').set(auth(tokenA)).expect(200);

        const res = await request(app)
            .post('/api/community-support/later')
            .set(auth(tokenA))
            .send({ promptId: active.promptId, expectedUserId: userA + 1 })
            .expect(409);
        expect(res.body.error).toBe('IDENTITY_CHANGED');

        const after = await request(app).get('/api/community-support/state').set(auth(tokenA)).expect(200);
        expect(after.body.promptActive).toBe(true);
        expect(after.body.promptId).toBe(before.body.promptId);
        expect(after.body.revision).toBe(before.body.revision);

        await request(app)
            .post('/api/community-support/shown')
            .set(auth(tokenA))
            .send({ expectedUserId: userA + 1 })
            .expect(409);
        expect((await request(app).get('/api/community-support/state').set(auth(tokenA))).body.promptCount).toBe(1);
    });

    it('refuses a state read whose expectedUserId does not match the session', async () => {
        recordMilestones(userA);
        await show(tokenA);

        const mismatch = await request(app)
            .get('/api/community-support/state')
            .query({ expectedUserId: userA + 1 })
            .set(auth(tokenA))
            .expect(409);
        expect(mismatch.body.error).toBe('IDENTITY_CHANGED');
        expect(mismatch.body).not.toHaveProperty('promptId');
        expect(mismatch.body).not.toHaveProperty('eligible');

        const own = await request(app)
            .get('/api/community-support/state')
            .query({ expectedUserId: userA })
            .set(auth(tokenA))
            .expect(200);
        expect(own.body.userId).toBe(userA);
        expect(own.body.promptActive).toBe(true);

        // The manual Settings read accepts the same guard.
        await request(app)
            .get('/api/community-support/state?manual=1')
            .query({ expectedUserId: userA + 1 })
            .set(auth(tokenA))
            .expect(409);
    });

    it('manual opens never change prompt identity, suppression or opt-out', async () => {
        recordMilestones(userA);
        const active = await show(tokenA);
        const later = await request(app).post('/api/community-support/later').set(auth(tokenA)).send({ promptId: active.promptId }).expect(200);

        for (const res of [
            await request(app).post('/api/community-support/open').set(auth(tokenA)).expect(200),
            await request(app).get('/api/community-support/state?manual=1').set(auth(tokenA)).expect(200),
        ]) {
            expect(res.body.manual).toBe(true);
            expect(res.body.promptCount).toBe(later.body.state.promptCount);
            expect(res.body.promptActive).toBe(false);
            expect(res.body.promptId).toBeNull();
            expect(res.body.nextPromptAt).toBe(later.body.state.nextPromptAt);
            expect(res.body.suppressionUntil).toBe(later.body.state.suppressionUntil);
            expect(res.body.revision).toBe(later.body.state.revision);
        }

        const optedOut = await request(app).post('/api/community-support/opt-out').set(auth(tokenA)).expect(200);
        const manualAfterOptOut = await request(app).post('/api/community-support/open').set(auth(tokenA)).expect(200);
        expect(manualAfterOptOut.body.status).toBe('opted_out');
        expect(manualAfterOptOut.body.optedOutAt).toBe(optedOut.body.state.optedOutAt);
        expect(manualAfterOptOut.body.revision).toBe(optedOut.body.state.revision);
    });

    it('records a browser repository open without changing prompt state', async () => {
        recordMilestones(userA);
        const active = await show(tokenA);
        const opened = await request(app).post('/api/community-support/open-repo').set(auth(tokenA)).expect(200);
        expect(opened.body.ok).toBe(true);
        expect(opened.body.cooldownUntil).toBeGreaterThan(Date.now());
        expect(opened.body.state.promptCount).toBe(1);
        expect(opened.body.state.promptActive).toBe(true);
        expect(opened.body.state.promptId).toBe(active.promptId);
        expect(JSON.stringify(opened.body).toLowerCase()).not.toContain('starred');
        expect(JSON.stringify(opened.body).toLowerCase()).not.toContain('completed');
    });

    it('reserves nothing while the campaign is disabled', async () => {
        recordMilestones(userA);
        process.env.SENCHO_COMMUNITY_SUPPORT_DISABLED = '1';
        const state = await request(app).get('/api/community-support/state').set(auth(tokenA)).expect(200);
        expect(state.body.enabled).toBe(false);
        expect(state.body.promptDue).toBe(false);
        const shown = await request(app).post('/api/community-support/shown').set(auth(tokenA)).expect(200);
        expect(shown.body.state.promptCount).toBe(0);
        expect(shown.body.state.promptActive).toBe(false);
    });
});
