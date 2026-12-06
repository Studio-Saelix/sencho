/**
 * Community Support campaign service tests: explicit milestone markers,
 * attribution/dedup, eligibility thresholds, prompt display identity, the
 * bounded backoff and durable preferences.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import http from 'node:http';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { setupTestDb, cleanupTestDb } from './helpers/setupTestDb';
import {
    isPotentialCommunitySupportActionPath,
    markCommunitySupportMilestone,
} from '../helpers/communitySupportMilestone';

const DAY = 24 * 60 * 60 * 1000;

let tmpDir: string;
let DatabaseService: typeof import('../services/DatabaseService').DatabaseService;
let CommunitySupportService: typeof import('../services/CommunitySupportService').CommunitySupportService;
let computeNextPromptAt: typeof import('../services/CommunitySupportService').computeNextCommunitySupportPromptAt;
let auditLog: typeof import('../middleware/authGate').auditLog;
let service: import('../services/CommunitySupportService').CommunitySupportService;
let db: import('../services/DatabaseService').DatabaseService;

type Kind = import('../services/DatabaseService').CommunitySupportMilestoneKind;

function createUser(username: string): number {
    return db.addUser({ username, password_hash: 'x', role: 'viewer' });
}

function record(userId: number, kind: Kind, now: number): void {
    service.recordMilestone(userId, kind, 'POST', `/api/${kind}`, now);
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

function eligibleUser(name: string, now: number): number {
    const userId = createUser(name);
    // Both actions in the same instant: the second one persists eligibility with
    // next_prompt_at = now, so the first prompt is due immediately.
    record(userId, 'deploy', now);
    record(userId, 'update', now);
    return userId;
}

beforeAll(async () => {
    tmpDir = await setupTestDb();
    ({ DatabaseService } = await import('../services/DatabaseService'));
    ({
        CommunitySupportService,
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
    delete process.env.SENCHO_COMMUNITY_SUPPORT_DISABLED;
});

describe('potential action paths (in-flight hint only)', () => {
    it('recognises every policy route and nothing else', () => {
        expect(isPotentialCommunitySupportActionPath('POST', '/api/stacks/web/deploy')).toBe(true);
        expect(isPotentialCommunitySupportActionPath('POST', '/api/stacks/web/update')).toBe(true);
        expect(isPotentialCommunitySupportActionPath('POST', '/api/auto-update/execute')).toBe(true);
        expect(isPotentialCommunitySupportActionPath('POST', '/api/auto-update/execute-checked')).toBe(true);
        expect(isPotentialCommunitySupportActionPath('POST', '/api/stacks/web/rollback')).toBe(true);
        expect(isPotentialCommunitySupportActionPath('POST', '/api/stacks/web/backup')).toBe(true);
        expect(isPotentialCommunitySupportActionPath('POST', '/api/blueprints/7/apply')).toBe(true);
        expect(isPotentialCommunitySupportActionPath('POST', '/api/blueprints/apply-local')).toBe(true);
        expect(isPotentialCommunitySupportActionPath('POST', '/api/gitops/applications/7/rollout/authorize')).toBe(true);
        expect(isPotentialCommunitySupportActionPath('POST', '/api/nodes')).toBe(true);

        expect(isPotentialCommunitySupportActionPath('GET', '/api/stacks/web/deploy')).toBe(false);
        expect(isPotentialCommunitySupportActionPath('POST', '/api/nodes/bootstrap/preflight')).toBe(false);
        expect(isPotentialCommunitySupportActionPath('POST', '/api/scheduled-tasks/1/run')).toBe(false);
        expect(isPotentialCommunitySupportActionPath('POST', '/api/webhooks/1/trigger')).toBe(false);
        expect(isPotentialCommunitySupportActionPath('POST', '/api/stacks/web/update-preview')).toBe(false);
        expect(isPotentialCommunitySupportActionPath('POST', '/api/stacks/web/services/app/update')).toBe(false);
    });
});

describe('eligibility truth and attribution', () => {
    function auditApp(
        subject: Record<string, unknown> | undefined,
        options: { status?: number; mark?: boolean; path?: string } = {},
    ): express.Express {
        const status = options.status ?? 200;
        const routePath = options.path ?? '/api/stacks/:stack/deploy';
        const app = express();
        app.use(express.json());
        app.use('/api', (req, _res, next) => {
            req.nodeId = 1;
            if (subject) req.user = subject as never;
            next();
        });
        app.use('/api', auditLog);
        app.post(routePath, (_req, res) => {
            if (options.mark && status < 300) markCommunitySupportMilestone(res, 'deploy');
            res.status(status).json({ ok: status < 400 });
        });
        app.get(routePath, (_req, res) => { res.json({ ok: true }); });
        return app;
    }

    it('records a marked, successful user action once per time bucket', async () => {
        const userId = createUser('truth-marked');
        const app = auditApp({ username: 'truth-marked', role: 'viewer', userId }, { mark: true });
        await request(app).post('/api/stacks/web/deploy').expect(200);
        await request(app).post('/api/stacks/web/deploy').expect(200);
        const summary = db.getCommunitySupportActionSummary(userId);
        expect(summary.total).toBe(1);
        expect(summary.deploys).toBe(1);
    });

    it('does not count an unmarked 2xx (disabled or skipped) or a failed marked request', async () => {
        const skipped = createUser('truth-skipped');
        await request(auditApp({ username: 'truth-skipped', role: 'viewer', userId: skipped }, { mark: false }))
            .post('/api/stacks/web/deploy').expect(200);
        expect(db.getCommunitySupportActionSummary(skipped).total).toBe(0);

        const failed = createUser('truth-failed');
        await request(auditApp({ username: 'truth-failed', role: 'viewer', userId: failed }, { mark: true, status: 500 }))
            .post('/api/stacks/web/deploy').expect(500);
        expect(db.getCommunitySupportActionSummary(failed).total).toBe(0);
    });

    it('excludes machine users, API tokens, GETs and non-milestone paths', async () => {
        const userA = createUser('truth-excluded');
        await request(auditApp({ username: 'node-proxy', role: 'admin', userId: 0 }, { mark: true }))
            .post('/api/stacks/web/deploy').expect(200);
        await request(auditApp({ username: 'api', role: 'admin', userId: userA, apiToken: true }, { mark: true }))
            .post('/api/stacks/web/deploy').expect(200);
        await request(auditApp({ username: 'truth-excluded', role: 'viewer', userId: userA }, { mark: true }))
            .get('/api/stacks/web/deploy').expect(200);
        await request(auditApp({ username: 'truth-excluded', role: 'viewer', userId: userA }, { mark: true, path: '/api/scheduled-tasks/:id/run' }))
            .post('/api/scheduled-tasks/1/run').expect(200);

        expect(db.getCommunitySupportActionSummary(userA).total).toBe(0);
        expect(db.getCommunitySupportActionSummary(0).total).toBe(0);
    });

    it('does not attribute a request carrying a machine auth scope', async () => {
        const userId = createUser('truth-machine');
        const app = express();
        app.use(express.json());
        app.use('/api', (req, _res, next) => {
            req.nodeId = 1;
            req.user = { username: 'truth-machine', role: 'viewer', userId } as never;
            req.machineAuthScope = 'node_proxy';
            next();
        });
        app.use('/api', auditLog);
        app.post('/api/stacks/:stack/deploy', (_req, res) => {
            markCommunitySupportMilestone(res, 'deploy');
            res.json({ ok: true });
        });
        await request(app).post('/api/stacks/web/deploy').expect(200);
        expect(db.getCommunitySupportActionSummary(userId).total).toBe(0);
    });
});

describe('eligibility thresholds', () => {
    it('requires at least one deploy and two distinct kinds', () => {
        const userId = createUser('threshold-kinds');
        const t = Date.UTC(2026, 0, 1, 10);
        record(userId, 'deploy', t);
        expect(service.getState(userId, { now: t }).eligible).toBe(false);
        record(userId, 'update', t + 60_000);
        const state = service.getState(userId, { now: t + 60_000 });
        expect(state.eligible).toBe(true);
        expect(state.promptDue).toBe(true);
        expect(state.promptCount).toBe(0);
    });

    it('does not count duplicate deploy kind toward two distinct kinds', () => {
        const userId = createUser('threshold-same-kind');
        const t = Date.UTC(2026, 0, 1, 10);
        record(userId, 'deploy', t);
        record(userId, 'deploy', t + 60_000);
        record(userId, 'deploy', t + 120_000);
        expect(db.getCommunitySupportActionSummary(userId).kinds).toBe(1);
        expect(service.getState(userId, { now: t + 120_000 }).eligible).toBe(false);
    });

    it('accepts three value actions on two calendar days without a deploy', () => {
        const userId = createUser('threshold-days');
        const day1 = Date.UTC(2026, 0, 1, 10);
        const day1Later = Date.UTC(2026, 0, 1, 12);
        const day2 = Date.UTC(2026, 0, 2, 10);
        record(userId, 'update', day1);
        record(userId, 'recovery', day1Later);
        expect(service.getState(userId, { now: day1Later }).eligible).toBe(false);
        record(userId, 'gitops', day2);
        expect(service.getState(userId, { now: day2 }).eligible).toBe(true);
    });

    it('requires two calendar days when the third action is on the same day', () => {
        const userId = createUser('threshold-one-day');
        const day1 = Date.UTC(2026, 0, 1, 8);
        record(userId, 'update', day1);
        record(userId, 'update', day1 + 60 * 60 * 1000);
        record(userId, 'update', day1 + 2 * 60 * 60 * 1000);
        const summary = db.getCommunitySupportActionSummary(userId);
        expect(summary.total).toBe(3);
        expect(summary.days).toBe(1);
        expect(service.getState(userId, { now: day1 }).eligible).toBe(false);
    });

    it('deduplicates retries and duplicate submissions inside one bucket', () => {
        const userId = createUser('threshold-dedup');
        const t = Date.UTC(2026, 0, 1, 10);
        record(userId, 'deploy', t);
        record(userId, 'deploy', t + 1000);
        record(userId, 'deploy', t + 2000);
        expect(db.getCommunitySupportActionSummary(userId).total).toBe(1);
        record(userId, 'deploy', t + 5 * 60 * 1000);
        expect(db.getCommunitySupportActionSummary(userId).total).toBe(2);
    });

    it('keeps users isolated', () => {
        const userA = createUser('threshold-a');
        const userB = createUser('threshold-b');
        const t = Date.UTC(2026, 0, 1, 10);
        record(userA, 'deploy', t);
        record(userA, 'update', t + 1000);
        expect(service.getState(userA, { now: t }).eligible).toBe(true);
        expect(service.getState(userB, { now: t }).eligible).toBe(false);
        expect(db.getCommunitySupportActionSummary(userB).total).toBe(0);
    });
});

describe('prompt display identity and budget', () => {
    it('shows the first prompt at eligibility without spending it on a read', () => {
        const now = Date.UTC(2026, 0, 10, 10);
        const userId = eligibleUser('identity-first', now);
        for (let i = 0; i < 4; i += 1) {
            const state = service.getState(userId, { now });
            expect(state.promptDue).toBe(true);
            expect(state.promptCount).toBe(0);
            expect(state.promptActive).toBe(false);
            expect(state.promptId).toBeNull();
        }
    });

    it('reserves one display for four mounts and reloads the same prompt', () => {
        const now = Date.UTC(2026, 0, 10, 10);
        const userId = eligibleUser('identity-reserve', now);
        const views = [1, 2, 3, 4].map(() => service.reservePrompt(userId, now));
        expect(views.every((view) => view.promptCount === 1)).toBe(true);
        expect(views.every((view) => view.promptActive)).toBe(true);
        expect(new Set(views.map((view) => view.promptId)).size).toBe(1);
        expect(views[0].promptId).toBe(`community-support-2026:${views[0].eligibleAt}:1`);

        const main = service.getState(userId, { now });
        expect(main.promptCount).toBe(1);
        expect(main.promptActive).toBe(true);
        expect(main.promptId).toBe(views[0].promptId);
        expect(service.reservePrompt(userId, now).promptCount).toBe(1);
    });

    it('advances 7 then 21 days only after the active prompt is deferred', () => {
        const now = Date.UTC(2026, 0, 10, 10);
        const userId = eligibleUser('identity-backoff', now);

        const first = service.reservePrompt(userId, now);
        const deferredFirst = service.deferPrompt(userId, first.promptId, now);
        expect(deferredFirst.promptActive).toBe(false);
        expect(deferredFirst.promptId).toBeNull();
        expect(deferredFirst.promptCount).toBe(1);
        expect(deferredFirst.status).toBe('suppressed');
        expect(deferredFirst.nextPromptAt!).toBeGreaterThanOrEqual(now + Math.round(7 * DAY * 0.8));
        expect(deferredFirst.nextPromptAt!).toBeLessThanOrEqual(now + Math.round(7 * DAY * 1.2));

        const atSecond = deferredFirst.nextPromptAt!;
        expect(service.getState(userId, { now: atSecond }).promptDue).toBe(true);
        const second = service.reservePrompt(userId, atSecond);
        expect(second.promptCount).toBe(2);
        expect(second.promptId).toBe(`community-support-2026:${second.eligibleAt}:2`);
        const deferredSecond = service.deferPrompt(userId, second.promptId, atSecond);
        expect(deferredSecond.promptCount).toBe(2);
        expect(deferredSecond.nextPromptAt!).toBeGreaterThanOrEqual(atSecond + Math.round(21 * DAY * 0.8));
        expect(deferredSecond.nextPromptAt!).toBeLessThanOrEqual(atSecond + Math.round(21 * DAY * 1.2));

        const atThird = deferredSecond.nextPromptAt!;
        const third = service.reservePrompt(userId, atThird);
        expect(third.promptCount).toBe(3);
        expect(third.promptActive).toBe(true);
        const deferredThird = service.deferPrompt(userId, third.promptId, atThird);
        expect(deferredThird.promptCount).toBe(3);
        expect(deferredThird.promptActive).toBe(false);
        expect(deferredThird.nextPromptAt).toBeNull();
        expect(deferredThird.suppressionUntil).toBeNull();
        expect(deferredThird.promptDue).toBe(false);

        // No fourth display is due, and a new reservation cannot spend one.
        const later = service.getState(userId, { now: atThird + 365 * DAY });
        expect(later.promptDue).toBe(false);
        expect(service.reservePrompt(userId, atThird + 365 * DAY).promptCount).toBe(3);
    });

    it('ignores a wrong or stale promptId without changing state', () => {
        const now = Date.UTC(2026, 0, 10, 10);
        const userId = eligibleUser('identity-stale', now);
        const active = service.reservePrompt(userId, now);

        const wrong = service.deferPrompt(userId, 'not-the-active-prompt', now + 1000);
        expect(wrong.promptActive).toBe(true);
        expect(wrong.promptId).toBe(active.promptId);
        expect(wrong.promptCount).toBe(1);
        expect(wrong.nextPromptAt).toBeNull();
        expect(wrong.revision).toBe(active.revision);

        const missing = service.deferPrompt(userId, null, now + 2000);
        expect(missing.promptActive).toBe(true);
        expect(missing.revision).toBe(active.revision);

        const first = service.deferPrompt(userId, active.promptId, now + 3000);
        const stale = service.deferPrompt(userId, active.promptId, now + 4000);
        expect(stale.promptActive).toBe(false);
        expect(stale.nextPromptAt).toBe(first.nextPromptAt);
        expect(stale.revision).toBe(first.revision);
    });

    it('treats three simultaneous later calls for one prompt as one deferral', () => {
        const now = Date.UTC(2026, 0, 10, 10);
        const userId = eligibleUser('identity-triple-later', now);
        const active = service.reservePrompt(userId, now);
        const one = service.deferPrompt(userId, active.promptId, now);
        const two = service.deferPrompt(userId, active.promptId, now);
        const three = service.deferPrompt(userId, active.promptId, now);
        for (const state of [two, three]) {
            expect(state.promptCount).toBe(1);
            expect(state.nextPromptAt).toBe(one.nextPromptAt);
            expect(state.revision).toBe(one.revision);
        }
    });

    it('keeps jitter inside 20 percent at both random extremes', () => {
        const now = 1_000_000;
        expect(computeNextPromptAt(now, 1, () => 0)).toBe(now + Math.round(7 * DAY * 0.8));
        expect(computeNextPromptAt(now, 1, () => 0.999999)).toBeLessThanOrEqual(now + Math.round(7 * DAY * 1.2));
        expect(computeNextPromptAt(now, 2, () => 0)).toBe(now + Math.round(21 * DAY * 0.8));
        expect(computeNextPromptAt(now, 3, () => 0.5)).toBeNull();
        expect(computeNextPromptAt(now, 4, () => 0.5)).toBeNull();
    });
});

describe('durable preferences and manual entry', () => {
    it('persists opt-out before eligibility and blocks a later re-arm', () => {
        const now = Date.UTC(2026, 0, 10, 10);
        const userId = createUser('durable-opt-out-first');
        const optedOut = service.optOut(userId, now);
        expect(optedOut.status).toBe('opted_out');
        expect(optedOut.optedOutAt).toBe(now);
        expect(optedOut.eligible).toBe(false);
        expect(db.getCommunitySupportState(userId)?.eligible_at).toBeNull();

        record(userId, 'deploy', now + DAY);
        record(userId, 'update', now + DAY + 1);
        const after = service.getState(userId, { now: now + 2 * DAY });
        expect(after.status).toBe('opted_out');
        expect(after.optedOutAt).toBe(now);
        expect(after.eligible).toBe(false);
        expect(after.promptDue).toBe(false);
        expect(after.promptCount).toBe(0);
        expect(db.getCommunitySupportState(userId)?.eligible_at).toBeNull();
    });

    it('persists self-report before eligibility and blocks a later re-arm', () => {
        const now = Date.UTC(2026, 0, 10, 10);
        const userId = createUser('durable-self-report-first');
        const reported = service.selfReport(userId, now);
        expect(reported.status).toBe('suppressed');
        expect(reported.selfReportedAt).toBe(now);
        expect(reported.eligible).toBe(false);

        record(userId, 'deploy', now + DAY);
        record(userId, 'update', now + DAY + 1);
        const after = service.getState(userId, { now: now + 2 * DAY });
        expect(after.status).toBe('suppressed');
        expect(after.selfReportedAt).toBe(now);
        expect(after.eligible).toBe(false);
        expect(after.promptDue).toBe(false);
        expect(db.getCommunitySupportState(userId)?.eligible_at).toBeNull();
    });

    it('self-report and opt-out after eligibility survive new milestones', () => {
        const now = Date.UTC(2026, 0, 10, 10);
        const reportedUser = eligibleUser('durable-self-report', now);
        const reported = service.selfReport(reportedUser, now);
        record(reportedUser, 'deploy', now + DAY);
        record(reportedUser, 'update', now + DAY);
        const afterReport = service.getState(reportedUser, { now: now + 2 * DAY });
        expect(afterReport.status).toBe('suppressed');
        expect(afterReport.selfReportedAt).toBe(reported.selfReportedAt);
        expect(afterReport.promptDue).toBe(false);

        const optedUser = eligibleUser('durable-opt-out', now);
        const opted = service.optOut(optedUser, now);
        record(optedUser, 'deploy', now + DAY);
        record(optedUser, 'update', now + DAY);
        const afterOptOut = service.getState(optedUser, { now: now + 2 * DAY });
        expect(afterOptOut.status).toBe('opted_out');
        expect(afterOptOut.optedOutAt).toBe(opted.optedOutAt);
        expect(afterOptOut.promptDue).toBe(false);
    });

    it('never changes prompt identity or terminal state from a manual open', () => {
        const now = Date.UTC(2026, 0, 10, 10);
        const userId = eligibleUser('durable-manual', now);
        const active = service.reservePrompt(userId, now);
        const manual = service.getState(userId, { manual: true, now });
        expect(manual.manual).toBe(true);
        expect(manual.promptCount).toBe(active.promptCount);
        expect(manual.promptActive).toBe(active.promptActive);
        expect(manual.promptId).toBe(active.promptId);
        expect(manual.nextPromptAt).toBe(active.nextPromptAt);
        expect(manual.revision).toBe(active.revision);

        const optedOut = service.optOut(userId, now);
        const manualAfterOptOut = service.getState(userId, { manual: true, now });
        expect(manualAfterOptOut.status).toBe('opted_out');
        expect(manualAfterOptOut.optedOutAt).toBe(optedOut.optedOutAt);
        expect(manualAfterOptOut.revision).toBe(optedOut.revision);
    });

    it('does not create eligibility state from a manual open', () => {
        const now = Date.UTC(2026, 0, 10, 10);
        const userId = createUser('durable-manual-no-create');
        insertAction(userId, 'deploy', now);
        insertAction(userId, 'update', now);
        expect(db.getCommunitySupportState(userId)).toBeUndefined();
        const manual = service.getState(userId, { manual: true, now });
        expect(manual.eligible).toBe(false);
        expect(db.getCommunitySupportState(userId)).toBeUndefined();
        const normal = service.getState(userId, { now });
        expect(normal.eligible).toBe(true);
        expect(normal.promptCount).toBe(0);
        expect(db.getCommunitySupportState(userId)).toBeDefined();
    });

    it('records a repository open without changing prompt or terminal state', () => {
        const now = Date.UTC(2026, 0, 10, 10);
        const userId = eligibleUser('durable-open-repo', now);
        const before = service.getState(userId, { now });
        const opened = service.recordRepoOpened(userId, now);
        expect(opened.cooldownUntil).toBeGreaterThan(now);
        expect(opened.state.status).toBe(before.status);
        expect(opened.state.promptCount).toBe(before.promptCount);
        expect(opened.state.promptActive).toBe(before.promptActive);
        expect(opened.state.nextPromptAt).toBe(before.nextPromptAt);
        service.recordRepoOpened(userId, now + 1000);
        const rows = db.getDb().prepare("SELECT COUNT(*) AS n FROM community_support_actions WHERE user_id = ? AND kind = 'repo_opened'")
            .get(userId) as { n: number };
        expect(rows.n).toBe(1);
    });

    it('stops prompting when an operator disables the campaign', () => {
        const now = Date.UTC(2026, 0, 11, 10);
        const userId = eligibleUser('durable-operator-disabled', now);
        process.env.SENCHO_COMMUNITY_SUPPORT_DISABLED = '1';
        const state = service.getState(userId, { now });
        expect(state.enabled).toBe(false);
        expect(state.eligible).toBe(true);
        expect(state.promptDue).toBe(false);
        expect(service.reservePrompt(userId, now).promptCount).toBe(0);
        delete process.env.SENCHO_COMMUNITY_SUPPORT_DISABLED;
        const enabled = service.getState(userId, { now });
        expect(enabled.enabled).toBe(true);
        expect(enabled.promptDue).toBe(true);
    });
});

describe('in-flight settlement on every terminal path', () => {
    function lifecycleApp(
        userId: number,
        handler: (req: express.Request, res: express.Response) => void | Promise<void>,
    ): express.Express {
        const app = express();
        app.use(express.json());
        // The authenticated user must exist before the audit middleware runs.
        app.use('/api', (req, _res, next) => {
            req.nodeId = 1;
            req.user = { username: `lifecycle-${userId}`, role: 'viewer', userId } as never;
            next();
        });
        app.use('/api', auditLog);
        app.post('/api/stacks/:stack/deploy', handler);
        return app;
    }

    async function until(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
        const deadline = Date.now() + timeoutMs;
        while (!predicate()) {
            if (Date.now() > deadline) throw new Error('condition not met in time');
            await new Promise((resolve) => setTimeout(resolve, 10));
        }
    }

    it('releases once and records once for a normal marked 2xx', async () => {
        const userId = createUser('lifecycle-normal');
        const endAction = vi.spyOn(service, 'endAction');
        const app = lifecycleApp(userId, (_req, res) => {
            markCommunitySupportMilestone(res, 'deploy');
            res.json({ ok: true });
        });

        await request(app).post('/api/stacks/web/deploy').expect(200);

        expect(endAction).toHaveBeenCalledTimes(1);
        expect(endAction).toHaveBeenCalledWith(userId);
        expect(service.isActionInFlight(userId)).toBe(false);
        expect(db.getCommunitySupportActionSummary(userId).total).toBe(1);
    });

    it('releases once and records nothing for a marked 500', async () => {
        const userId = createUser('lifecycle-500');
        const endAction = vi.spyOn(service, 'endAction');
        const app = lifecycleApp(userId, (_req, res) => {
            markCommunitySupportMilestone(res, 'deploy');
            res.status(500).json({ error: 'failed' });
        });

        await request(app).post('/api/stacks/web/deploy').expect(500);

        expect(endAction).toHaveBeenCalledTimes(1);
        expect(service.isActionInFlight(userId)).toBe(false);
        expect(db.getCommunitySupportActionSummary(userId).total).toBe(0);
    });

    it('does not release while the handler is still running after a raw close', async () => {
        const userId = createUser('lifecycle-close');
        let handlerStarted: () => void = () => {};
        const started = new Promise<void>((resolve) => { handlerStarted = resolve; });
        let releaseHandler: () => void = () => {};
        const app = lifecycleApp(userId, async (_req, res) => {
            handlerStarted();
            await new Promise<void>((resolve) => { releaseHandler = resolve; });
            res.json({ ok: true });
        });

        const server = app.listen(0);
        await once(server, 'listening');
        const port = (server.address() as AddressInfo).port;
        const client = http.request({
            port,
            path: '/api/stacks/web/deploy',
            method: 'POST',
            headers: { 'content-type': 'application/json' },
        }, (response) => response.resume());
        client.on('error', () => {});
        client.end('{}');

        await started;
        expect(service.isActionInFlight(userId)).toBe(true);
        client.destroy();

        // The connection close alone must not settle the running operation.
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(service.isActionInFlight(userId)).toBe(true);

        releaseHandler();
        await until(() => !service.isActionInFlight(userId));
        expect(db.getCommunitySupportActionSummary(userId).total).toBe(0);
        server.close();
    });

    it('settles once when the handler completes a destroyed response', async () => {
        const userId = createUser('lifecycle-destroyed');
        const endAction = vi.spyOn(service, 'endAction');
        const app = lifecycleApp(userId, async (_req, res) => {
            // Simulate the client having gone away before the handler finished.
            res.destroy();
            await new Promise((resolve) => setTimeout(resolve, 20));
            res.status(500).end();
        });

        await request(app).post('/api/stacks/web/deploy').catch(() => undefined);

        await until(() => !service.isActionInFlight(userId));
        expect(endAction).toHaveBeenCalledTimes(1);
        expect(db.getCommunitySupportActionSummary(userId).total).toBe(0);
    });
});
