/**
 * Browser-first Community Support route tests: session ownership, the durable
 * campaign transitions, manual entry, opened-repo recording, concurrency and
 * the absence of any native starring route or star claim.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import crypto from 'crypto';
import { setupTestDb, cleanupTestDb, TEST_JWT_SECRET } from './helpers/setupTestDb';
import { generateApiToken } from '../utils/apiTokenFormat';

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

function makeUser(username: string): { id: number; token: string } {
    const id = db.addUser({ username, password_hash: 'x', role: 'viewer' });
    const user = db.getUser(id)!;
    const token = jwt.sign({ username, role: user.role, tv: user.token_version }, TEST_JWT_SECRET, { expiresIn: '10m' });
    return { id, token };
}

function createApiToken(userId: number): string {
    const raw = generateApiToken();
    db.addApiToken({
        token_hash: crypto.createHash('sha256').update(raw).digest('hex'),
        name: `community-test-${Date.now()}`,
        scope: 'read-only',
        user_id: userId,
        created_at: Date.now(),
        expires_at: null,
    });
    return raw;
}

function recordMilestones(userId: number, now = Date.now() - 5000): void {
    service.recordAction(userId, 'POST', '/api/stacks/web/deploy', now);
    service.recordAction(userId, 'POST', '/api/stacks/web/update', now + 1000);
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
    // Each test starts from an empty campaign, so a previous test's eligibility
    // or terminal state cannot decide this one's outcome.
    db.getDb().prepare('DELETE FROM community_support_state').run();
    db.getDb().prepare('DELETE FROM community_support_actions').run();
});

afterEach(() => {
    vi.restoreAllMocks();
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

        // A client-supplied id is ignored: the route still reads the session user.
        const spoofed = await request(app)
            .get('/api/community-support/state?userId=' + userA)
            .set(auth(tokenB))
            .expect(200);
        expect(spoofed.body.eligible).toBe(false);
    });

    it('exposes the browser campaign state with no native or star fields', async () => {
        recordMilestones(userA);
        const res = await request(app).get('/api/community-support/state').set(auth(tokenA)).expect(200);
        const body = res.body as Record<string, unknown>;
        expect(body.repositoryUrl).toBe('https://github.com/Studio-Saelix/sencho');
        expect(body.eligible).toBe(true);
        expect(body.status).toBe('eligible');
        expect(body.promptCount).toBe(0);
        expect(body.promptDue).toBe(true);
        expect(body.manual).toBe(false);

        for (const key of ['nativeAvailable', 'githubConnected', 'githubLogin', 'starStatus', 'canStar', 'completedAt', 'completionSource']) {
            expect(body).not.toHaveProperty(key);
        }
        const serialized = JSON.stringify(body).toLowerCase();
        expect(serialized).not.toContain('starred');
        expect(serialized).not.toContain('completed');
        expect(serialized).not.toContain('token');
        expect(serialized).not.toContain('starr');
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

describe('transitions', () => {
    it('Later, dismiss, opt-out and self-report return durable browser state', async () => {
        const userId = makeUser('cs-transitions').id;
        const token = jwt.sign({ username: 'cs-transitions', role: 'viewer', tv: db.getUser(userId)!.token_version }, TEST_JWT_SECRET, { expiresIn: '10m' });
        recordMilestones(userId);

        const later = await request(app).post('/api/community-support/later').set(auth(token)).expect(200);
        expect(later.body.state.promptCount).toBe(1);
        expect(later.body.state.status).toBe('suppressed');

        const dismiss = await request(app).post('/api/community-support/dismiss').set(auth(token)).expect(200);
        expect(dismiss.body.state.promptCount).toBe(2);

        const third = await request(app).post('/api/community-support/later').set(auth(token)).expect(200);
        expect(third.body.state.promptCount).toBe(3);
        expect(third.body.state.nextPromptAt).toBeNull();

        const open = await request(app).post('/api/community-support/open').set(auth(token)).expect(200);
        expect(open.body.promptCount).toBe(3);
        expect(open.body.nextPromptAt).toBeNull();
        expect(open.body.manual).toBe(true);

        const optOut = await request(app).post('/api/community-support/opt-out').set(auth(token)).expect(200);
        expect(optOut.body.state.status).toBe('opted_out');
        expect(optOut.body.state.optedOutAt).toBeTruthy();

        const freshUser = makeUser('cs-self-report').id;
        const freshToken = jwt.sign({ username: 'cs-self-report', role: 'viewer', tv: db.getUser(freshUser)!.token_version }, TEST_JWT_SECRET, { expiresIn: '10m' });
        recordMilestones(freshUser);
        const selfReport = await request(app).post('/api/community-support/self-report').set(auth(freshToken)).expect(200);
        expect(selfReport.body.state.status).toBe('suppressed');
        expect(selfReport.body.state.selfReportedAt).toBeTruthy();
        expect(JSON.stringify(selfReport.body).toLowerCase()).not.toContain('starred');
        expect(JSON.stringify(selfReport.body).toLowerCase()).not.toContain('completed');
    });

    it('manual opens never change prompt count, schedule, suppression or opt-out', async () => {
        const userId = makeUser('cs-manual').id;
        const token = jwt.sign({ username: 'cs-manual', role: 'viewer', tv: db.getUser(userId)!.token_version }, TEST_JWT_SECRET, { expiresIn: '10m' });
        recordMilestones(userId);
        const later = await request(app).post('/api/community-support/later').set(auth(token)).expect(200);

        const manualPost = await request(app).post('/api/community-support/open').set(auth(token)).expect(200);
        const manualGet = await request(app).get('/api/community-support/state?manual=1').set(auth(token)).expect(200);
        for (const view of [manualPost.body, manualGet.body]) {
            expect(view.manual).toBe(true);
            expect(view.promptCount).toBe(later.body.state.promptCount);
            expect(view.nextPromptAt).toBe(later.body.state.nextPromptAt);
            expect(view.suppressionUntil).toBe(later.body.state.suppressionUntil);
            expect(view.revision).toBe(later.body.state.revision);
        }

        const optedOut = await request(app).post('/api/community-support/opt-out').set(auth(token)).expect(200);
        const manualAfterOptOut = await request(app).post('/api/community-support/open').set(auth(token)).expect(200);
        expect(manualAfterOptOut.body.status).toBe('opted_out');
        expect(manualAfterOptOut.body.optedOutAt).toBe(optedOut.body.state.optedOutAt);
        expect(manualAfterOptOut.body.revision).toBe(optedOut.body.state.revision);
    });

    it('records a browser repository open without completing or re-arming', async () => {
        const userId = makeUser('cs-open-repo').id;
        const token = jwt.sign({ username: 'cs-open-repo', role: 'viewer', tv: db.getUser(userId)!.token_version }, TEST_JWT_SECRET, { expiresIn: '10m' });
        recordMilestones(userId);
        const later = await request(app).post('/api/community-support/later').set(auth(token)).expect(200);

        const opened = await request(app).post('/api/community-support/open-repo').set(auth(token)).expect(200);
        expect(opened.body.ok).toBe(true);
        expect(opened.body.cooldownUntil).toBeGreaterThan(Date.now());
        expect(opened.body.state.promptCount).toBe(later.body.state.promptCount);
        expect(opened.body.state.nextPromptAt).toBe(later.body.state.nextPromptAt);
        expect(opened.body.state.status).toBe(later.body.state.status);
        expect(JSON.stringify(opened.body).toLowerCase()).not.toContain('starred');
        expect(JSON.stringify(opened.body).toLowerCase()).not.toContain('completed');

        // Duplicate clicks inside the cooldown record one opened action and
        // never make the user eligible by themselves.
        await request(app).post('/api/community-support/open-repo').set(auth(token)).expect(200);
        const rows = db.getDb().prepare("SELECT COUNT(*) AS n FROM community_support_actions WHERE user_id = ? AND kind = 'repo_opened'")
            .get(userId) as { n: number };
        expect(rows.n).toBe(1);
    });

    it('serializes simultaneous Later clicks without losing a transition', async () => {
        const userId = makeUser('cs-concurrent').id;
        const token = jwt.sign({ username: 'cs-concurrent', role: 'viewer', tv: db.getUser(userId)!.token_version }, TEST_JWT_SECRET, { expiresIn: '10m' });
        recordMilestones(userId);

        const results = await Promise.all([
            request(app).post('/api/community-support/later').set(auth(token)),
            request(app).post('/api/community-support/later').set(auth(token)),
        ]);
        expect(results.every((result) => result.status === 200)).toBe(true);
        const state = db.getCommunitySupportState(userId)!;
        expect(state.prompt_count).toBe(2);
        expect(state.revision).toBeGreaterThanOrEqual(3);
    });
});
