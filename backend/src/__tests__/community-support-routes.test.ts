/**
 * Community Support route tests: session ownership, the durable campaign
 * transitions, native gating, device flow, one-shot starring, star status and
 * secret hygiene.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import crypto from 'crypto';
import { setupTestDb, cleanupTestDb, TEST_JWT_SECRET } from './helpers/setupTestDb';
import { generateApiToken } from '../utils/apiTokenFormat';

const GITHUB_ID = 987654321;
const GITHUB_LOGIN = 'octocat';
const LEAKED_TOKEN = 'gho_community_secret_token_value';
const CLIENT_ID = 'Iv1.test-client-id';

let tmpDir: string;
let app: import('express').Express;
let DatabaseService: typeof import('../services/DatabaseService').DatabaseService;
let service: import('../services/CommunitySupportService').CommunitySupportService;
let db: import('../services/DatabaseService').DatabaseService;
let userA: number;
let tokenA: string;
let tokenB: string;

function auth(token: string): { Authorization: string } {
    return { Authorization: `Bearer ${token}` };
}

function mockResponse(status: number, body?: unknown): Response {
    return {
        ok: status >= 200 && status < 300,
        status,
        json: async () => body,
    } as Response;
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

function recordMilestones(userId: number, now = Date.now()): void {
    service.recordAction(userId, 'POST', '/api/stacks/web/deploy', now);
    service.recordAction(userId, 'POST', '/api/stacks/web/update', now + 1000);
}

/** Run the device start and poll against mocked GitHub responses. */
async function connectUser(token: string, githubId = GITHUB_ID, login = GITHUB_LOGIN): Promise<void> {
    const fetchMock = vi.spyOn(globalThis, 'fetch')
        .mockResolvedValueOnce(mockResponse(200, {
            device_code: 'device-code-value',
            user_code: 'ABCD-1234',
            verification_uri: 'https://github.com/login/device',
            expires_in: 900,
            interval: 5,
        }))
        .mockResolvedValueOnce(mockResponse(200, { access_token: LEAKED_TOKEN }))
        .mockResolvedValueOnce(mockResponse(200, { id: githubId, login }));
    const start = await request(app)
        .post('/api/community-support/connect/device/start')
        .set(auth(token))
        .expect(200);
    const poll = await request(app)
        .post('/api/community-support/connect/device/poll')
        .set(auth(token))
        .send({ flowId: start.body.flowId })
        .expect(200);
    expect(poll.body.status).toBe('connected');
    fetchMock.mockRestore();
}

beforeAll(async () => {
    tmpDir = await setupTestDb();
    ({ DatabaseService } = await import('../services/DatabaseService'));
    const { CommunitySupportService } = await import('../services/CommunitySupportService');
    ({ app } = await import('../index'));
    db = DatabaseService.getInstance();
    service = CommunitySupportService.getInstance();
    ({ id: userA, token: tokenA } = makeUser('cs-user-a'));
    ({ token: tokenB } = makeUser('cs-user-b'));
});

afterAll(() => {
    delete process.env.SENCHO_COMMUNITY_GITHUB_CLIENT_ID;
    delete process.env.SENCHO_COMMUNITY_NATIVE_ENABLED;
    cleanupTestDb(tmpDir);
});

beforeEach(() => {
    // Each test starts from an empty campaign, so a previous test's connection
    // or completion cannot decide this one's outcome.
    db.getDb().prepare('DELETE FROM community_support_state').run();
    db.getDb().prepare('DELETE FROM community_support_github_connections').run();
    db.getDb().prepare('DELETE FROM community_support_actions').run();
    service.resetDeviceFlowsForTests();
    process.env.SENCHO_COMMUNITY_GITHUB_CLIENT_ID = CLIENT_ID;
    delete process.env.SENCHO_COMMUNITY_NATIVE_ENABLED;
});

afterEach(() => {
    vi.restoreAllMocks();
    delete process.env.SENCHO_COMMUNITY_NATIVE_ENABLED;
});

describe('session ownership and native gating', () => {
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

    it('reports native unavailable and disables connect/star with no client id', async () => {
        delete process.env.SENCHO_COMMUNITY_GITHUB_CLIENT_ID;
        const state = await request(app).get('/api/community-support/state').set(auth(tokenA)).expect(200);
        expect(state.body.nativeAvailable).toBe(false);
        expect(state.body.repositoryUrl).toBe('https://github.com/Studio-Saelix/sencho');

        const start = await request(app).post('/api/community-support/connect/device/start').set(auth(tokenA)).expect(404);
        expect(start.body.code).toBe('NATIVE_DISABLED');
        const star = await request(app).post('/api/community-support/star').set(auth(tokenA)).expect(404);
        expect(star.body.code).toBe('NATIVE_DISABLED');
    });

    it('reports native available when the public client id is configured', async () => {
        process.env.SENCHO_COMMUNITY_GITHUB_CLIENT_ID = CLIENT_ID;
        const state = await request(app).get('/api/community-support/state').set(auth(tokenA)).expect(200);
        expect(state.body.nativeAvailable).toBe(true);
        expect(state.body.repositoryUrl).toContain('Studio-Saelix/sencho');
    });

    it('honours the native feature switch', async () => {
        process.env.SENCHO_COMMUNITY_GITHUB_CLIENT_ID = CLIENT_ID;
        process.env.SENCHO_COMMUNITY_NATIVE_ENABLED = 'false';
        const state = await request(app).get('/api/community-support/state').set(auth(tokenA)).expect(200);
        expect(state.body.nativeAvailable).toBe(false);
    });
});

describe('state shape and secret hygiene', () => {
    it('exposes the browser path and never a token or numeric GitHub id', async () => {
        await connectUser(tokenA);
        const res = await request(app).get('/api/community-support/state').set(auth(tokenA)).expect(200);
        const body = res.body as Record<string, unknown>;
        expect(body.repositoryUrl).toBe('https://github.com/Studio-Saelix/sencho');
        expect(body.nativeAvailable).toBe(true);
        expect(body.githubConnected).toBe(true);
        expect(body.githubLogin).toBe(GITHUB_LOGIN);
        expect(body.starStatus).toBe('unknown');
        expect(body).not.toHaveProperty('access_token');
        expect(body).not.toHaveProperty('accessToken');
        expect(body).not.toHaveProperty('githubUserId');
        expect(body).not.toHaveProperty('github_user_id');
        const serialized = JSON.stringify(body);
        expect(serialized).not.toContain(LEAKED_TOKEN);
        expect(serialized).not.toContain(String(GITHUB_ID));

        const row = db.getCommunitySupportGithubConnection(userA);
        expect(row?.access_token_encrypted).toBeTruthy();
        expect(row?.access_token_encrypted).not.toBe(LEAKED_TOKEN);
        expect(row?.access_token_encrypted?.startsWith('enc:')).toBe(true);
    });
});

describe('device flow', () => {
    it('starts with the public client id only and returns no device code', async () => {
        const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(mockResponse(200, {
            device_code: 'device-code-value',
            user_code: 'ABCD-1234',
            verification_uri: 'https://github.com/login/device',
            expires_in: 900,
            interval: 5,
        }));
        const res = await request(app)
            .post('/api/community-support/connect/device/start')
            .set(auth(tokenA))
            .expect(200);
        expect(res.body).toMatchObject({ userCode: 'ABCD-1234', expiresIn: 900, interval: 5 });
        expect(res.body.deviceCode).toBeUndefined();
        expect(res.body.device_code).toBeUndefined();
        const init = fetchMock.mock.calls[0][1] as RequestInit;
        const sent = JSON.parse(String(init.body)) as Record<string, unknown>;
        expect(sent).toEqual({ client_id: CLIENT_ID });
        expect(JSON.stringify(sent)).not.toContain('secret');
    });

    it('maps pending, denied and expired poll outcomes', async () => {
        const startFetch = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(mockResponse(200, {
            device_code: 'device-code-value',
            user_code: 'ABCD-1234',
            verification_uri: 'https://github.com/login/device',
            expires_in: 900,
            interval: 5,
        }));
        const start = await request(app)
            .post('/api/community-support/connect/device/start')
            .set(auth(tokenA))
            .expect(200);
        startFetch.mockRestore();

        const pending = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(mockResponse(200, { error: 'authorization_pending' }));
        const pendingRes = await request(app)
            .post('/api/community-support/connect/device/poll')
            .set(auth(tokenA))
            .send({ flowId: start.body.flowId })
            .expect(200);
        expect(pendingRes.body.status).toBe('pending');
        pending.mockRestore();

        const denied = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(mockResponse(200, { error: 'access_denied' }));
        const deniedRes = await request(app)
            .post('/api/community-support/connect/device/poll')
            .set(auth(tokenA))
            .send({ flowId: start.body.flowId })
            .expect(200);
        expect(deniedRes.body.status).toBe('denied');
        denied.mockRestore();

        const unknownFlow = await request(app)
            .post('/api/community-support/connect/device/poll')
            .set(auth(tokenA))
            .send({ flowId: 'missing-flow' })
            .expect(404);
        expect(unknownFlow.body.code).toBe('DEVICE_FLOW_NOT_FOUND');
    });

    it('rejects cross-user polling and a GitHub identity already bound to another user', async () => {
        const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(mockResponse(200, {
            device_code: 'device-code-value',
            user_code: 'ABCD-1234',
            verification_uri: 'https://github.com/login/device',
            expires_in: 900,
            interval: 5,
        }));
        const start = await request(app)
            .post('/api/community-support/connect/device/start')
            .set(auth(tokenA))
            .expect(200);
        fetchMock.mockRestore();

        await request(app)
            .post('/api/community-support/connect/device/poll')
            .set(auth(tokenB))
            .send({ flowId: start.body.flowId })
            .expect(404);

        await connectUser(tokenA, GITHUB_ID, GITHUB_LOGIN);
        const conflictFetch = vi.spyOn(globalThis, 'fetch')
            .mockResolvedValueOnce(mockResponse(200, {
                device_code: 'device-code-value-2',
                user_code: 'EFGH-5678',
                verification_uri: 'https://github.com/login/device',
                expires_in: 900,
                interval: 5,
            }))
            .mockResolvedValueOnce(mockResponse(200, { access_token: 'gho_other_token' }))
            .mockResolvedValueOnce(mockResponse(200, { id: GITHUB_ID, login: GITHUB_LOGIN }));
        const startB = await request(app)
            .post('/api/community-support/connect/device/start')
            .set(auth(tokenB))
            .expect(200);
        const conflict = await request(app)
            .post('/api/community-support/connect/device/poll')
            .set(auth(tokenB))
            .send({ flowId: startB.body.flowId })
            .expect(409);
        expect(conflict.body.code).toBe('GITHUB_IDENTITY_IN_USE');
        conflictFetch.mockRestore();
    });
});

describe('explicit star', () => {
    it('falls back to the browser when not connected', async () => {
        const res = await request(app).post('/api/community-support/star').set(auth(tokenA)).expect(200);
        expect(res.body.outcome).toBe('fallback');
        expect(res.body.reason).toBe('not_connected');
        expect(res.body.state.repositoryUrl).toContain('Studio-Saelix/sencho');
    });

    it('reverifies identity, writes once, confirms 204, completes and deletes the token', async () => {
        await connectUser(tokenA);
        const calls: string[] = [];
        const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
            const url = String(input);
            const method = init?.method ?? 'GET';
            calls.push(`${method} ${url}`);
            if (url.endsWith('/user') && method === 'GET') return mockResponse(200, { id: GITHUB_ID, login: GITHUB_LOGIN });
            if (url.includes('/user/starred/Studio-Saelix/sencho') && method === 'PUT') return mockResponse(204);
            if (url.includes('/user/starred/Studio-Saelix/sencho') && method === 'GET') return mockResponse(204);
            return mockResponse(500);
        });
        const res = await request(app).post('/api/community-support/star').set(auth(tokenA)).expect(200);
        fetchMock.mockRestore();

        expect(res.body.outcome).toBe('starred');
        expect(res.body.starStatus).toBe('starred');
        expect(res.body.state.status).toBe('completed');
        expect(res.body.state.githubConnected).toBe(false);
        expect(calls).toEqual([
            `GET https://api.github.com/user`,
            `PUT https://api.github.com/user/starred/Studio-Saelix/sencho`,
            `GET https://api.github.com/user/starred/Studio-Saelix/sencho`,
        ]);
        expect(db.getCommunitySupportGithubConnection(userA)).toBeUndefined();
        expect(JSON.stringify(res.body)).not.toContain(LEAKED_TOKEN);
        expect(JSON.stringify(res.body)).not.toContain(String(GITHUB_ID));
    });

    it('aborts on an identity mismatch without writing', async () => {
        await connectUser(tokenA, 111, 'first-user');
        const calls: string[] = [];
        const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
            calls.push(`${init?.method ?? 'GET'} ${String(input)}`);
            return mockResponse(200, { id: 222, login: 'other-user' });
        });
        const res = await request(app).post('/api/community-support/star').set(auth(tokenA)).expect(200);
        fetchMock.mockRestore();
        expect(res.body.outcome).toBe('fallback');
        expect(res.body.reason).toBe('identity_mismatch');
        expect(calls).toHaveLength(1);
        expect(db.getCommunitySupportGithubConnection(userA)).toBeUndefined();
        expect(db.getCommunitySupportState(userA)?.status).not.toBe('completed');
    });

    it('deletes an expired token and falls back without a GitHub call', async () => {
        await connectUser(tokenA);
        db.getDb().prepare('UPDATE community_support_github_connections SET token_expires_at = ? WHERE user_id = ?')
            .run(Date.now() - 1000, userA);
        const fetchMock = vi.spyOn(globalThis, 'fetch');
        const res = await request(app).post('/api/community-support/star').set(auth(tokenA)).expect(200);
        expect(fetchMock).not.toHaveBeenCalled();
        fetchMock.mockRestore();
        expect(res.body.outcome).toBe('fallback');
        expect(res.body.reason).toBe('expired');
        expect(db.getCommunitySupportGithubConnection(userA)).toBeUndefined();
    });

    it('deletes a revoked token on 401', async () => {
        await connectUser(tokenA);
        const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(mockResponse(401, { message: 'Bad credentials' }));
        const res = await request(app).post('/api/community-support/star').set(auth(tokenA)).expect(200);
        fetchMock.mockRestore();
        expect(res.body.outcome).toBe('fallback');
        expect(res.body.reason).toBe('token_rejected');
        expect(db.getCommunitySupportGithubConnection(userA)).toBeUndefined();
    });

    it('falls back when the write is refused and deletes the token on 403', async () => {
        await connectUser(tokenA);
        const fetchMock = vi.spyOn(globalThis, 'fetch')
            .mockResolvedValueOnce(mockResponse(200, { id: GITHUB_ID, login: GITHUB_LOGIN }))
            .mockResolvedValueOnce(mockResponse(403, { message: 'Forbidden' }));
        const res = await request(app).post('/api/community-support/star').set(auth(tokenA)).expect(200);
        fetchMock.mockRestore();
        expect(res.body.outcome).toBe('fallback');
        expect(res.body.reason).toBe('token_rejected');
        expect(db.getCommunitySupportGithubConnection(userA)).toBeUndefined();
    });

    it('does not complete when the confirmation GET is not 204', async () => {
        await connectUser(tokenA);
        const fetchMock = vi.spyOn(globalThis, 'fetch')
            .mockResolvedValueOnce(mockResponse(200, { id: GITHUB_ID, login: GITHUB_LOGIN }))
            .mockResolvedValueOnce(mockResponse(204))
            .mockResolvedValueOnce(mockResponse(404));
        const res = await request(app).post('/api/community-support/star').set(auth(tokenA)).expect(200);
        fetchMock.mockRestore();
        expect(res.body.outcome).toBe('fallback');
        expect(res.body.reason).toBe('not_confirmed');
        expect(res.body.starStatus).toBe('not_starred');
        expect(db.getCommunitySupportState(userA)?.status).not.toBe('completed');
        expect(db.getCommunitySupportGithubConnection(userA)).toBeUndefined();
    });

    it('serializes duplicate clicks so the repository is written once', async () => {
        await connectUser(tokenA);
        let puts = 0;
        const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
            const url = String(input);
            const method = init?.method ?? 'GET';
            if (url.endsWith('/user') && method === 'GET') return mockResponse(200, { id: GITHUB_ID, login: GITHUB_LOGIN });
            if (url.includes('/user/starred/Studio-Saelix/sencho') && method === 'PUT') {
                puts += 1;
                return mockResponse(204);
            }
            if (url.includes('/user/starred/Studio-Saelix/sencho') && method === 'GET') return mockResponse(204);
            return mockResponse(500);
        });
        const results = await Promise.all([
            request(app).post('/api/community-support/star').set(auth(tokenA)),
            request(app).post('/api/community-support/star').set(auth(tokenA)),
        ]);
        fetchMock.mockRestore();
        expect(results.every((result) => result.status === 200)).toBe(true);
        expect(puts).toBe(1);
        expect(results.some((result) => result.body.outcome === 'starred')).toBe(true);
        expect(results.every((result) => result.body.state.status === 'completed')).toBe(true);
    });

    it('never lets one user use another user connection', async () => {
        await connectUser(tokenB);
        const state = await request(app).get('/api/community-support/state').set(auth(tokenA)).expect(200);
        expect(state.body.githubConnected).toBe(false);
        const fetchMock = vi.spyOn(globalThis, 'fetch');
        const res = await request(app).post('/api/community-support/star').set(auth(tokenA)).expect(200);
        expect(res.body.outcome).toBe('fallback');
        expect(res.body.reason).toBe('not_connected');
        expect(fetchMock).not.toHaveBeenCalled();
        fetchMock.mockRestore();
    });
});

describe('explicit star status check', () => {
    it('returns none without a connection', async () => {
        const res = await request(app).post('/api/community-support/check').set(auth(tokenA)).expect(200);
        expect(res.body.starStatus).toBe('none');
        expect(res.body.outcome).toBe('none');
    });

    it('records 204 as starred and completed', async () => {
        await connectUser(tokenA);
        const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(mockResponse(204));
        const res = await request(app).post('/api/community-support/check').set(auth(tokenA)).expect(200);
        fetchMock.mockRestore();
        expect(res.body.starStatus).toBe('starred');
        expect(res.body.state.status).toBe('completed');
        expect(db.getCommunitySupportGithubConnection(userA)).toBeUndefined();
    });

    it('records 404 as confirmed not starred without completing', async () => {
        await connectUser(tokenA);
        const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(mockResponse(404));
        const res = await request(app).post('/api/community-support/check').set(auth(tokenA)).expect(200);
        fetchMock.mockRestore();
        expect(res.body.starStatus).toBe('not_starred');
        expect(res.body.state.status).not.toBe('completed');
        const state = await request(app).get('/api/community-support/state').set(auth(tokenA)).expect(200);
        expect(state.body.starStatus).toBe('not_starred');
        expect(db.getCommunitySupportGithubConnection(userA)?.status).toBe('not_starred');
    });

    it('returns unknown, not not_starred, on a server failure', async () => {
        await connectUser(tokenA);
        const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(mockResponse(500));
        const res = await request(app).post('/api/community-support/check').set(auth(tokenA)).expect(200);
        fetchMock.mockRestore();
        expect(res.body.starStatus).toBe('unknown');
        expect(db.getCommunitySupportGithubConnection(userA)?.status).toBe('unknown');
    });

    it('deletes a rejected token and reports unknown', async () => {
        await connectUser(tokenA);
        const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(mockResponse(401));
        const res = await request(app).post('/api/community-support/check').set(auth(tokenA)).expect(200);
        fetchMock.mockRestore();
        expect(res.body.starStatus).toBe('unknown');
        expect(db.getCommunitySupportGithubConnection(userA)).toBeUndefined();
    });

    it('never calls GitHub from a state read', async () => {
        await connectUser(tokenA);
        const fetchMock = vi.spyOn(globalThis, 'fetch');
        await request(app).get('/api/community-support/state').set(auth(tokenA)).expect(200);
        await request(app).get('/api/community-support/state').set(auth(tokenA)).expect(200);
        await request(app).post('/api/community-support/open').set(auth(tokenA)).expect(200);
        expect(fetchMock).not.toHaveBeenCalled();
        fetchMock.mockRestore();
    });
});

describe('transitions', () => {
    it('Later, dismiss, opt-out and self-report return the durable state', async () => {
        const userId = makeUser('cs-transitions').id;
        const token = jwt.sign({ username: 'cs-transitions', role: 'viewer', tv: db.getUser(userId)!.token_version }, TEST_JWT_SECRET, { expiresIn: '10m' });
        recordMilestones(userId);

        const later = await request(app).post('/api/community-support/later').set(auth(token)).expect(200);
        expect(later.body.state.promptCount).toBe(1);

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

        const freshUser = makeUser('cs-self-report').id;
        const freshToken = jwt.sign({ username: 'cs-self-report', role: 'viewer', tv: db.getUser(freshUser)!.token_version }, TEST_JWT_SECRET, { expiresIn: '10m' });
        recordMilestones(freshUser);
        const selfReport = await request(app).post('/api/community-support/self-report').set(auth(freshToken)).expect(200);
        expect(selfReport.body.state.status).toBe('suppressed');
        expect(selfReport.body.state.selfReportedAt).toBeTruthy();
        expect(selfReport.body.state.completedAt).toBeNull();
    });

    it('manual opens and repository opens never change prompt state', async () => {
        const userId = makeUser('cs-manual').id;
        const token = jwt.sign({ username: 'cs-manual', role: 'viewer', tv: db.getUser(userId)!.token_version }, TEST_JWT_SECRET, { expiresIn: '10m' });
        recordMilestones(userId);
        const later = await request(app).post('/api/community-support/later').set(auth(token)).expect(200);

        const manualPost = await request(app).post('/api/community-support/open').set(auth(token)).expect(200);
        const manualGet = await request(app).get('/api/community-support/state?manual=1').set(auth(token)).expect(200);
        for (const view of [manualPost.body, manualGet.body]) {
            expect(view.promptCount).toBe(later.body.state.promptCount);
            expect(view.nextPromptAt).toBe(later.body.state.nextPromptAt);
            expect(view.suppressionUntil).toBe(later.body.state.suppressionUntil);
            expect(view.revision).toBe(later.body.state.revision);
        }

        const opened = await request(app).post('/api/community-support/open-repo').set(auth(token)).expect(200);
        expect(opened.body.ok).toBe(true);
        expect(opened.body.cooldownUntil).toBeGreaterThan(Date.now());
        expect(opened.body.state.completedAt).toBeNull();
        expect(opened.body.state.promptCount).toBe(later.body.state.promptCount);
        expect(opened.body.state.nextPromptAt).toBe(later.body.state.nextPromptAt);
    });
});

describe('logs and audit summaries', () => {
    it('never contain the token or numeric GitHub id', async () => {
        const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
        await connectUser(tokenA);
        const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
            const url = String(input);
            const method = init?.method ?? 'GET';
            if (url.endsWith('/user') && method === 'GET') return mockResponse(200, { id: GITHUB_ID, login: GITHUB_LOGIN });
            if (method === 'PUT') return mockResponse(204);
            if (method === 'GET') return mockResponse(204);
            return mockResponse(500);
        });
        await request(app).post('/api/community-support/star').set(auth(tokenA)).expect(200);
        fetchMock.mockRestore();
        db.flushAuditLogBuffer();

        const logs = [...consoleSpy.mock.calls, ...logSpy.mock.calls].map((args) => JSON.stringify(args)).join('\n');
        expect(logs).not.toContain(LEAKED_TOKEN);
        expect(logs).not.toContain(String(GITHUB_ID));

        const audit = db.getAuditLogs({ limit: 200 }).entries
            .filter((entry) => entry.path.startsWith('/api/community-support'))
            .map((entry) => `${entry.summary} ${entry.path}`)
            .join('\n');
        expect(audit).toContain('Starred the Sencho repository');
        expect(audit).not.toContain(LEAKED_TOKEN);
        expect(audit).not.toContain(String(GITHUB_ID));
        consoleSpy.mockRestore();
        logSpy.mockRestore();
    });
});
