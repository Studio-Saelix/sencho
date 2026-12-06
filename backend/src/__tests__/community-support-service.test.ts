/**
 * Community Support campaign service tests: milestone classification,
 * attribution/dedup, eligibility thresholds, the prompt state machine and its
 * durable terminal states.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import { setupTestDb, cleanupTestDb } from './helpers/setupTestDb';

const DAY = 24 * 60 * 60 * 1000;

let tmpDir: string;
let DatabaseService: typeof import('../services/DatabaseService').DatabaseService;
let CommunitySupportService: typeof import('../services/CommunitySupportService').CommunitySupportService;
let classify: typeof import('../services/CommunitySupportService').classifyCommunitySupportMilestone;
let computeNextPromptAt: typeof import('../services/CommunitySupportService').computeNextCommunitySupportPromptAt;
let auditLog: typeof import('../middleware/authGate').auditLog;
let service: import('../services/CommunitySupportService').CommunitySupportService;
let db: import('../services/DatabaseService').DatabaseService;

function createUser(username: string): number {
    return db.addUser({ username, password_hash: 'x', role: 'viewer' });
}

function record(userId: number, path: string, now: number, method = 'POST'): void {
    service.recordAction(userId, method, path, now);
}

/** Insert an action without running eligibility (used to prove manual reads are read-only). */
function insertAction(userId: number, kind: string, now: number): void {
    db.recordCommunitySupportAction({
        userId,
        kind,
        sourceMethod: 'POST',
        sourcePath: `/api/${kind}`,
        dedupKey: `${userId}:${kind}:${now}`,
        createdAt: now,
    });
}

beforeAll(async () => {
    tmpDir = await setupTestDb();
    ({ DatabaseService } = await import('../services/DatabaseService'));
    ({
        CommunitySupportService,
        classifyCommunitySupportMilestone: classify,
        computeNextCommunitySupportPromptAt: computeNextPromptAt,
    } = await import('../services/CommunitySupportService'));
    ({ auditLog } = await import('../middleware/authGate'));
    db = DatabaseService.getInstance();
    service = CommunitySupportService.getInstance();
});

afterAll(() => {
    cleanupTestDb(tmpDir);
});

afterEach(() => {
    vi.restoreAllMocks();
});

describe('milestone classification', () => {
    it('maps every policy milestone route and ignores everything else', () => {
        expect(classify('POST', '/api/stacks/web/deploy')).toBe('deploy');
        expect(classify('POST', '/api/stacks/web/update')).toBe('update');
        expect(classify('POST', '/api/auto-update/execute')).toBe('update');
        expect(classify('POST', '/api/auto-update/execute-checked')).toBe('update');
        expect(classify('POST', '/api/stacks/web/rollback')).toBe('recovery');
        expect(classify('POST', '/api/stacks/web/backup')).toBe('recovery');
        expect(classify('POST', '/api/blueprints/7/apply')).toBe('gitops');
        expect(classify('POST', '/api/blueprints/apply-local')).toBe('gitops');
        expect(classify('POST', '/api/gitops/applications/7/rollout/authorize')).toBe('gitops');
        expect(classify('POST', '/api/nodes')).toBe('fleet');

        expect(classify('GET', '/api/stacks/web/deploy')).toBeNull();
        expect(classify('POST', '/api/nodes/bootstrap/preflight')).toBeNull();
        expect(classify('POST', '/api/scheduled-tasks/1/run')).toBeNull();
        expect(classify('POST', '/api/webhooks/1/trigger')).toBeNull();
        expect(classify('POST', '/api/stacks/web/update-preview')).toBeNull();
        expect(classify('POST', '/api/stacks/web/services/app/update')).toBeNull();
    });
});

describe('audit attribution and exclusions', () => {
    function auditApp(subject: Record<string, unknown> | undefined, status = 200): express.Express {
        const app = express();
        app.use(express.json());
        app.use('/api', (req, _res, next) => {
            req.nodeId = 1;
            if (subject) req.user = subject as never;
            next();
        });
        app.use('/api', auditLog);
        app.post('/api/stacks/:stack/deploy', (_req, res) => { res.status(status).json({ ok: status < 400 }); });
        app.post('/api/scheduled-tasks/:id/run', (_req, res) => { res.status(status).json({ ok: status < 400 }); });
        app.post('/api/webhooks/:id/trigger', (_req, res) => { res.status(status).json({ ok: status < 400 }); });
        app.get('/api/stacks/:stack/deploy', (_req, res) => { res.json({ ok: true }); });
        return app;
    }

    it('records a successful user deploy once per time bucket', async () => {
        const userId = createUser('attr-once');
        const app = auditApp({ username: 'attr-once', role: 'viewer', userId });
        await request(app).post('/api/stacks/web/deploy').expect(200);
        await request(app).post('/api/stacks/web/deploy').expect(200);
        const summary = db.getCommunitySupportActionSummary(userId);
        expect(summary.total).toBe(1);
        expect(summary.deploys).toBe(1);
    });

    it('excludes failed requests, GETs, machine users, API tokens and webhook callers', async () => {
        const userA = createUser('attr-fail');
        await request(auditApp({ username: 'attr-fail', role: 'viewer', userId: userA }, 500)).post('/api/stacks/web/deploy').expect(500);
        await request(auditApp({ username: 'attr-fail', role: 'viewer', userId: userA })).get('/api/stacks/web/deploy').expect(200);
        await request(auditApp({ username: 'node-proxy', role: 'admin', userId: 0 })).post('/api/stacks/web/deploy').expect(200);
        await request(auditApp({ username: 'api', role: 'admin', userId: userA, apiToken: true })).post('/api/stacks/web/deploy').expect(200);
        await request(auditApp({ username: 'attr-fail', role: 'viewer', userId: userA })).post('/api/webhooks/1/trigger').expect(200);

        expect(db.getCommunitySupportActionSummary(userA).total).toBe(0);
        expect(db.getCommunitySupportActionSummary(0).total).toBe(0);
    });

    it('does not count a scheduled or background route even when a user is present', async () => {
        const userId = createUser('attr-scheduled');
        await request(auditApp({ username: 'attr-scheduled', role: 'viewer', userId })).post('/api/scheduled-tasks/1/run').expect(200);
        expect(db.getCommunitySupportActionSummary(userId).total).toBe(0);
    });

    it('does not attribute a request carrying a machine auth scope', async () => {
        const userId = createUser('attr-machine');
        const app = express();
        app.use(express.json());
        app.use('/api', (req, _res, next) => {
            req.nodeId = 1;
            req.user = { username: 'attr-machine', role: 'viewer', userId } as never;
            req.machineAuthScope = 'node_proxy';
            next();
        });
        app.use('/api', auditLog);
        app.post('/api/stacks/:stack/deploy', (_req, res) => { res.json({ ok: true }); });
        await request(app).post('/api/stacks/web/deploy').expect(200);
        expect(db.getCommunitySupportActionSummary(userId).total).toBe(0);
    });
});

describe('eligibility thresholds', () => {
    it('requires at least one deploy and two distinct kinds', () => {
        const userId = createUser('threshold-kinds');
        const t = Date.UTC(2026, 0, 1, 10);
        record(userId, '/api/stacks/a/deploy', t);
        expect(service.getState(userId, { now: t }).eligible).toBe(false);
        record(userId, '/api/stacks/a/update', t + 60_000);
        const state = service.getState(userId, { now: t + 60_000 });
        expect(state.eligible).toBe(true);
        expect(state.promptDue).toBe(true);
    });

    it('does not count duplicate deploy kind toward two distinct kinds', () => {
        const userId = createUser('threshold-same-kind');
        const t = Date.UTC(2026, 0, 1, 10);
        record(userId, '/api/stacks/a/deploy', t);
        record(userId, '/api/stacks/b/deploy', t + 60_000);
        record(userId, '/api/stacks/a/deploy', t + 120_000);
        expect(db.getCommunitySupportActionSummary(userId).kinds).toBe(1);
        expect(service.getState(userId, { now: t + 120_000 }).eligible).toBe(false);
    });

    it('accepts three value actions on two calendar days without a deploy', () => {
        const userId = createUser('threshold-days');
        const day1 = Date.UTC(2026, 0, 1, 10);
        const day1Later = Date.UTC(2026, 0, 1, 12);
        const day2 = Date.UTC(2026, 0, 2, 10);
        record(userId, '/api/stacks/a/update', day1);
        record(userId, '/api/stacks/a/rollback', day1Later);
        expect(service.getState(userId, { now: day1Later }).eligible).toBe(false);
        record(userId, '/api/blueprints/1/apply', day2);
        expect(service.getState(userId, { now: day2 }).eligible).toBe(true);
    });

    it('requires two calendar days when the third action is on the same day', () => {
        const userId = createUser('threshold-one-day');
        const day1 = Date.UTC(2026, 0, 1, 8);
        record(userId, '/api/stacks/a/update', day1);
        record(userId, '/api/stacks/b/update', day1 + 60 * 60 * 1000);
        record(userId, '/api/stacks/c/update', day1 + 2 * 60 * 60 * 1000);
        const summary = db.getCommunitySupportActionSummary(userId);
        expect(summary.total).toBe(3);
        expect(summary.days).toBe(1);
        expect(service.getState(userId, { now: day1 }).eligible).toBe(false);
    });

    it('deduplicates retries and duplicate submissions inside one bucket', () => {
        const userId = createUser('threshold-dedup');
        const t = Date.UTC(2026, 0, 1, 10);
        record(userId, '/api/stacks/a/deploy', t);
        record(userId, '/api/stacks/a/deploy', t + 1000);
        record(userId, '/api/stacks/a/deploy', t + 2000);
        expect(db.getCommunitySupportActionSummary(userId).total).toBe(1);
        record(userId, '/api/stacks/a/deploy', t + 5 * 60 * 1000);
        expect(db.getCommunitySupportActionSummary(userId).total).toBe(2);
    });

    it('keeps users isolated', () => {
        const userA = createUser('threshold-a');
        const userB = createUser('threshold-b');
        const t = Date.UTC(2026, 0, 1, 10);
        record(userA, '/api/stacks/a/deploy', t);
        record(userA, '/api/stacks/a/update', t + 1000);
        expect(service.getState(userA, { now: t }).eligible).toBe(true);
        expect(service.getState(userB, { now: t }).eligible).toBe(false);
        expect(db.getCommunitySupportActionSummary(userB).total).toBe(0);
    });
});

describe('prompt state machine', () => {
    function eligibleUser(name: string, now: number): number {
        const userId = createUser(name);
        record(userId, '/api/stacks/a/deploy', now);
        record(userId, '/api/stacks/a/update', now);
        return userId;
    }

    it('shows the first prompt at eligibility', () => {
        const now = Date.UTC(2026, 0, 10, 10);
        const userId = eligibleUser('prompt-first', now);
        const state = service.getState(userId, { now });
        expect(state.eligible).toBe(true);
        expect(state.status).toBe('eligible');
        expect(state.promptCount).toBe(0);
        expect(state.nextPromptAt).toBe(now);
        expect(state.promptDue).toBe(true);
    });

    it('schedules 7 then 21 days with bounded jitter and no fourth prompt', () => {
        const now = Date.UTC(2026, 0, 10, 10);
        const userId = eligibleUser('prompt-backoff', now);

        const first = service.deferPrompt(userId, now);
        expect(first.promptCount).toBe(1);
        expect(first.status).toBe('suppressed');
        expect(first.promptDue).toBe(false);
        expect(first.nextPromptAt).not.toBeNull();
        expect(first.nextPromptAt!).toBeGreaterThanOrEqual(now + Math.round(7 * DAY * 0.8));
        expect(first.nextPromptAt!).toBeLessThanOrEqual(now + Math.round(7 * DAY * 1.2));

        const atSecond = first.nextPromptAt!;
        expect(service.getState(userId, { now: atSecond }).promptDue).toBe(true);
        const second = service.deferPrompt(userId, atSecond);
        expect(second.promptCount).toBe(2);
        expect(second.nextPromptAt!).toBeGreaterThanOrEqual(atSecond + Math.round(21 * DAY * 0.8));
        expect(second.nextPromptAt!).toBeLessThanOrEqual(atSecond + Math.round(21 * DAY * 1.2));

        const atThird = second.nextPromptAt!;
        expect(service.getState(userId, { now: atThird }).promptDue).toBe(true);
        const third = service.deferPrompt(userId, atThird);
        expect(third.promptCount).toBe(3);
        expect(third.nextPromptAt).toBeNull();
        expect(third.suppressionUntil).toBeNull();
        expect(third.status).toBe('suppressed');
        expect(third.promptDue).toBe(false);

        const after = service.deferPrompt(userId, atThird + DAY);
        expect(after.promptCount).toBe(3);
        expect(after.nextPromptAt).toBeNull();
        expect(after.promptDue).toBe(false);
    });

    it('keeps jitter inside 20 percent at both random extremes', () => {
        const now = 1_000_000;
        expect(computeNextPromptAt(now, 1, () => 0)).toBe(now + Math.round(7 * DAY * 0.8));
        expect(computeNextPromptAt(now, 1, () => 0.999999)).toBeLessThanOrEqual(now + Math.round(7 * DAY * 1.2));
        expect(computeNextPromptAt(now, 2, () => 0)).toBe(now + Math.round(21 * DAY * 0.8));
        expect(computeNextPromptAt(now, 3, () => 0.5)).toBeNull();
        expect(computeNextPromptAt(now, 4, () => 0.5)).toBeNull();
    });

    it('makes Later and dismiss behave as the same bounded suppression', () => {
        const now = Date.UTC(2026, 0, 10, 10);
        const userA = eligibleUser('prompt-later', now);
        const userB = eligibleUser('prompt-dismiss', now);
        const later = service.deferPrompt(userA, now);
        const dismiss = service.deferPrompt(userB, now);
        expect(later.promptCount).toBe(dismiss.promptCount);
        for (const state of [later, dismiss]) {
            expect(state.nextPromptAt).not.toBeNull();
            expect(state.nextPromptAt!).toBeGreaterThanOrEqual(now + Math.round(7 * DAY * 0.8));
            expect(state.nextPromptAt!).toBeLessThanOrEqual(now + Math.round(7 * DAY * 1.2));
        }
    });

    it('self-report suppresses prompts permanently without completing', () => {
        const now = Date.UTC(2026, 0, 10, 10);
        const userId = eligibleUser('prompt-self-report', now);
        const state = service.selfReport(userId, now);
        expect(state.selfReportedAt).toBe(now);
        expect(state.status).toBe('suppressed');
        expect(state.completedAt).toBeNull();
        expect(state.promptDue).toBe(false);
        expect(state.nextPromptAt).toBeNull();
        // A star is never counted as a milestone or a verified completion.
        record(userId, '/api/stacks/b/deploy', now + DAY);
        record(userId, '/api/stacks/b/update', now + DAY);
        const after = service.getState(userId, { now: now + DAY });
        expect(after.selfReportedAt).toBe(now);
        expect(after.promptDue).toBe(false);
        expect(after.completedAt).toBeNull();
    });

    it('opt-out is permanent and survives new milestones', () => {
        const now = Date.UTC(2026, 0, 10, 10);
        const userId = eligibleUser('prompt-opt-out', now);
        const state = service.optOut(userId, now);
        expect(state.status).toBe('opted_out');
        expect(state.optedOutAt).toBe(now);
        expect(state.promptDue).toBe(false);
        record(userId, '/api/stacks/b/deploy', now + DAY);
        record(userId, '/api/stacks/b/update', now + DAY);
        const after = service.getState(userId, { now: now + 2 * DAY });
        expect(after.status).toBe('opted_out');
        expect(after.optedOutAt).toBe(now);
        expect(after.promptCount).toBe(state.promptCount);
        expect(after.promptDue).toBe(false);
    });

    it('completion is durable across new actions and never re-arms', () => {
        const now = Date.UTC(2026, 0, 10, 10);
        const userId = eligibleUser('prompt-complete', now);
        const before = db.getCommunitySupportState(userId)!;
        const completed = db.updateCommunitySupportState(userId, before.revision, {
            status: 'completed',
            completion_source: 'test',
            completed_at: now,
            next_prompt_at: null,
            suppression_until: null,
        }, now);
        expect(completed).toBe(true);
        service.deferPrompt(userId, now + 1000);
        record(userId, '/api/stacks/b/deploy', now + DAY);
        record(userId, '/api/stacks/b/update', now + DAY);
        const after = service.getState(userId, { now: now + 2 * DAY });
        expect(after.status).toBe('completed');
        expect(after.completedAt).toBe(now);
        expect(after.promptDue).toBe(false);
        expect(after.nextPromptAt).toBeNull();
    });

    it('never advances prompt state or durable terminal state from a manual open', () => {
        const now = Date.UTC(2026, 0, 10, 10);
        const userId = eligibleUser('prompt-manual', now);
        const deferred = service.deferPrompt(userId, now);
        const manual = service.getState(userId, { manual: true, now });
        expect(manual.promptCount).toBe(deferred.promptCount);
        expect(manual.nextPromptAt).toBe(deferred.nextPromptAt);
        expect(manual.suppressionUntil).toBe(deferred.suppressionUntil);
        expect(manual.status).toBe('suppressed');
        expect(manual.revision).toBe(deferred.revision);
        expect(manual.manual).toBe(true);

        const optedOut = service.optOut(userId, now);
        const manualAfterOptOut = service.getState(userId, { manual: true, now });
        expect(manualAfterOptOut.status).toBe('opted_out');
        expect(manualAfterOptOut.optedOutAt).toBe(now);
        expect(manualAfterOptOut.promptCount).toBe(optedOut.promptCount);
        expect(manualAfterOptOut.revision).toBe(optedOut.revision);
    });

    it('does not create eligibility state from a manual open', () => {
        const now = Date.UTC(2026, 0, 10, 10);
        const userId = createUser('prompt-manual-no-create');
        insertAction(userId, 'deploy', now);
        insertAction(userId, 'update', now);
        expect(db.getCommunitySupportState(userId)).toBeUndefined();
        const manual = service.getState(userId, { manual: true, now });
        expect(manual.eligible).toBe(false);
        expect(db.getCommunitySupportState(userId)).toBeUndefined();
        // A normal read may persist eligibility once, but never a prompt count.
        const normal = service.getState(userId, { now });
        expect(normal.eligible).toBe(true);
        expect(normal.promptCount).toBe(0);
        expect(db.getCommunitySupportState(userId)).toBeDefined();
    });

    it('records a repository open without completing or changing prompts', () => {
        const now = Date.UTC(2026, 0, 10, 10);
        const userId = eligibleUser('prompt-open-repo', now);
        const before = service.getState(userId, { now });
        const opened = service.recordRepoOpened(userId, now);
        expect(opened.cooldownUntil).toBeGreaterThan(now);
        expect(opened.state.status).toBe(before.status);
        expect(opened.state.promptCount).toBe(before.promptCount);
        expect(opened.state.nextPromptAt).toBe(before.nextPromptAt);
        expect(opened.state.completedAt).toBeNull();
        // Duplicate clicks inside the cooldown record one action.
        service.recordRepoOpened(userId, now + 1000);
        const rows = db.getDb().prepare("SELECT COUNT(*) AS n FROM community_support_actions WHERE user_id = ? AND kind = 'repo_opened'")
            .get(userId) as { n: number };
        expect(rows.n).toBe(1);
    });
});
