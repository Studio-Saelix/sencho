import {
    DatabaseService,
    type CommunitySupportMilestoneKind,
    type CommunitySupportStatePatch,
    type CommunitySupportStateRow,
    type CommunitySupportStatus,
} from './DatabaseService';
import { getErrorMessage } from '../utils/errors';

export const COMMUNITY_SUPPORT_CAMPAIGN_ID = 'community-support-2026';
export const COMMUNITY_SUPPORT_REPOSITORY_URL = 'https://github.com/Studio-Saelix/sencho';

const DAY_MS = 24 * 60 * 60 * 1000;
/** Retries and duplicate submissions inside this window count once. */
export const COMMUNITY_SUPPORT_ACTION_BUCKET_MS = 5 * 60 * 1000;
/** Cooldown for a recorded browser repository open; it never completes the campaign. */
export const COMMUNITY_SUPPORT_OPEN_COOLDOWN_MS = 60 * 1000;
const PROMPT_INTERVAL_DAYS = new Map<number, number>([
    [1, 7],
    [2, 21],
]);
const MAX_AUTOMATIC_PROMPTS = 3;
const JITTER_MIN = 0.8;
const JITTER_MAX = 1.2;

/**
 * Reserved extension point for a separate, owner-approved native starring
 * delivery. This build exposes no native route, stores no GitHub credential
 * and makes no star claim; the browser link is the whole support path.
 */
export interface CommunitySupportNativeStarringExtension {
    readonly available: false;
    readonly reason: 'deferred';
    readonly storesCredentials: false;
    readonly routesExposed: false;
}

export const COMMUNITY_SUPPORT_NATIVE_EXTENSION: CommunitySupportNativeStarringExtension = Object.freeze({
    available: false,
    reason: 'deferred',
    storesCredentials: false,
    routesExposed: false,
});

export interface CommunitySupportStateView {
    /** Owning account id. A browser tab may only apply state for its own
     *  authenticated account; the field lets the client enforce that. */
    userId: number;
    campaignId: string;
    enabled: boolean;
    eligible: boolean;
    eligibleAt: number | null;
    status: CommunitySupportStatus;
    promptCount: number;
    /** Alias of promptCount: the number of displays this campaign has spent. */
    displayCount: number;
    promptActive: boolean;
    promptId: string | null;
    promptDue: boolean;
    lastPromptAt: number | null;
    nextPromptAt: number | null;
    suppressionUntil: number | null;
    optedOutAt: number | null;
    selfReportedAt: number | null;
    revision: number;
    repositoryUrl: string;
    manual: boolean;
}

/**
 * Delay before the next automatic prompt. Prompt 1 is due at eligibility;
 * after it is deferred, prompt 2 follows in 7 days and prompt 3 in 21. There
 * is no fourth prompt, so no interval is returned for a fourth count.
 */
export function computeNextCommunitySupportPromptAt(
    now: number,
    promptNumber: number,
    random: () => number = Math.random,
): number | null {
    const days = PROMPT_INTERVAL_DAYS.get(promptNumber);
    if (days === undefined) return null;
    // random() is [0, 1); the factor stays inside [0.8, 1.2).
    const factor = JITTER_MIN + random() * (JITTER_MAX - JITTER_MIN);
    return now + Math.round(days * DAY_MS * factor);
}

/**
 * Browser-first Community Support campaign state machine. Campaign state is
 * keyed on the authenticated Sencho user; a browser click records an opened
 * outcome only, never a star.
 */
export class CommunitySupportService {
    private static instance: CommunitySupportService;
    private readonly inFlight = new Map<number, number>();

    public static getInstance(): CommunitySupportService {
        if (!CommunitySupportService.instance) {
            CommunitySupportService.instance = new CommunitySupportService();
        }
        return CommunitySupportService.instance;
    }

    /**
     * Mark a milestone request as in flight for this user. The card is hidden
     * while a deploy, recovery or other value action is running, so it cannot
     * interrupt work or recoveries.
     */
    public beginAction(userId: number): void {
        this.inFlight.set(userId, (this.inFlight.get(userId) ?? 0) + 1);
    }

    public endAction(userId: number): void {
        const next = (this.inFlight.get(userId) ?? 0) - 1;
        if (next <= 0) this.inFlight.delete(userId);
        else this.inFlight.set(userId, next);
    }

    public isActionInFlight(userId: number): boolean {
        return (this.inFlight.get(userId) ?? 0) > 0;
    }

    /**
     * Record one genuine, user-attributed value action. The kind is supplied by
     * the route that actually completed the action; a skipped, disabled or
     * failed 2xx response never sets a marker and therefore never reaches here.
     */
    public recordMilestone(
        userId: number,
        kind: CommunitySupportMilestoneKind,
        sourceMethod: string,
        sourcePath: string,
        now = Date.now(),
    ): void {
        try {
            if (!Number.isInteger(userId) || userId <= 0) return;
            const bucket = Math.floor(now / COMMUNITY_SUPPORT_ACTION_BUCKET_MS);
            const inserted = DatabaseService.getInstance().recordCommunitySupportAction({
                userId,
                kind,
                sourceMethod: sourceMethod.toUpperCase(),
                sourcePath,
                dedupKey: `${userId}:${kind}:${bucket}`,
                createdAt: now,
            });
            if (inserted) this.evaluateEligibility(userId, now);
        } catch (err) {
            console.error('[CommunitySupport] Failed to record action:', getErrorMessage(err, 'unknown'));
        }
    }

    /** Evaluate the milestone thresholds and persist eligibility once reached. */
    public evaluateEligibility(userId: number, now = Date.now()): CommunitySupportStateRow | undefined {
        const db = DatabaseService.getInstance();
        const summary = db.getCommunitySupportActionSummary(userId);
        const thresholdMet = (summary.deploys >= 1 && summary.kinds >= 2)
            || (summary.total >= 3 && summary.days >= 2);
        if (!thresholdMet) return db.getCommunitySupportState(userId);
        return db.ensureCommunitySupportEligible(userId, COMMUNITY_SUPPORT_CAMPAIGN_ID, now);
    }

    /**
     * Read the campaign state. A normal read may record `eligible_at` from the
     * already-recorded actions; it never advances the prompt counter or alters
     * suppression. A manual Settings open (`manual: true`) is strictly
     * read-only.
     */
    public getState(
        userId: number,
        options: { manual?: boolean; evaluate?: boolean; now?: number } = {},
    ): CommunitySupportStateView {
        const now = options.now ?? Date.now();
        const manual = options.manual === true;
        let row = DatabaseService.getInstance().getCommunitySupportState(userId);
        if (!manual && options.evaluate !== false) {
            if (!row) {
                row = this.evaluateEligibility(userId, now);
            } else if (row.eligible_at === null
                && row.status !== 'opted_out'
                && row.self_reported_at === null) {
                row = this.evaluateEligibility(userId, now) ?? row;
            }
        }
        return this.buildView(userId, row, now, manual);
    }

    /**
     * Reserve one display for the prompt currently due. Atomic at the database
     * layer, so four simultaneous mounts reserve exactly one display.
     */
    public reservePrompt(userId: number, now = Date.now()): CommunitySupportStateView {
        try {
            if (this.isEnabled() && !this.isActionInFlight(userId)) {
                this.evaluateEligibility(userId, now);
                DatabaseService.getInstance().reserveCommunitySupportPrompt(userId, COMMUNITY_SUPPORT_CAMPAIGN_ID, now);
            }
        } catch (err) {
            console.error('[CommunitySupport] Failed to reserve a prompt display:', getErrorMessage(err, 'unknown'));
        }
        return this.getState(userId, { evaluate: false, now });
    }

    /**
     * Later and dismiss consume the active prompt only. The supplied id must
     * match the prompt currently on screen; a stale, missing or repeated id is
     * a no-op and never advances the interval again.
     */
    public deferPrompt(userId: number, promptId: string | null, now = Date.now()): CommunitySupportStateView {
        if (!promptId) return this.getState(userId, { evaluate: false, now });
        return this.transition(userId, now, (state) => {
            if (state.prompt_active !== 1 || state.prompt_id !== promptId) return null;
            if (state.status === 'opted_out' || state.self_reported_at !== null) return null;
            if (state.prompt_count > MAX_AUTOMATIC_PROMPTS) return null;
            const nextPromptAt = state.prompt_count >= MAX_AUTOMATIC_PROMPTS
                ? null
                : computeNextCommunitySupportPromptAt(now, state.prompt_count);
            return {
                prompt_active: 0,
                prompt_id: null,
                next_prompt_at: nextPromptAt,
                suppression_until: nextPromptAt,
                status: 'suppressed',
            };
        });
    }

    /** Permanent opt-out. Durable across new milestones and later browser opens. */
    public optOut(userId: number, now = Date.now()): CommunitySupportStateView {
        const db = DatabaseService.getInstance();
        if (!db.getCommunitySupportState(userId)) {
            db.insertCommunitySupportPreferenceState(userId, COMMUNITY_SUPPORT_CAMPAIGN_ID, 'opted_out', now);
            return this.getState(userId, { evaluate: false, now });
        }
        return this.transition(userId, now, (state) => {
            if (state.status === 'opted_out' && state.opted_out_at !== null) return null;
            return {
                status: 'opted_out',
                opted_out_at: state.opted_out_at ?? now,
                prompt_active: 0,
                prompt_id: null,
                next_prompt_at: null,
                suppression_until: null,
            };
        });
    }

    /**
     * Self-report ("I starred it") is permanent prompt suppression recorded as
     * unverified. It never counts as a confirmed star and never completes the
     * campaign. A preference chosen before eligibility is persisted the same
     * way, so later milestones cannot re-arm prompts.
     */
    public selfReport(userId: number, now = Date.now()): CommunitySupportStateView {
        const db = DatabaseService.getInstance();
        if (!db.getCommunitySupportState(userId)) {
            db.insertCommunitySupportPreferenceState(userId, COMMUNITY_SUPPORT_CAMPAIGN_ID, 'suppressed', now);
            return this.getState(userId, { evaluate: false, now });
        }
        return this.transition(userId, now, (state) => {
            if (state.self_reported_at !== null) return null;
            return {
                status: state.status === 'opted_out' ? 'opted_out' : 'suppressed',
                self_reported_at: now,
                prompt_active: 0,
                prompt_id: null,
                next_prompt_at: null,
                suppression_until: null,
            };
        });
    }

    /**
     * Record a browser repository open. It has a short cooldown for duplicate
     * clicks and never completes the campaign or changes prompt state.
     */
    public recordRepoOpened(userId: number, now = Date.now()): { cooldownUntil: number; state: CommunitySupportStateView } {
        const bucket = Math.floor(now / COMMUNITY_SUPPORT_OPEN_COOLDOWN_MS);
        try {
            DatabaseService.getInstance().recordCommunitySupportAction({
                userId,
                kind: 'repo_opened',
                sourceMethod: 'POST',
                sourcePath: '/api/community-support/open-repo',
                dedupKey: `${userId}:repo_opened:${bucket}`,
                createdAt: now,
            });
        } catch (err) {
            console.error('[CommunitySupport] Failed to record repository open:', getErrorMessage(err, 'unknown'));
        }
        return {
            cooldownUntil: (bucket + 1) * COMMUNITY_SUPPORT_OPEN_COOLDOWN_MS,
            state: this.getState(userId, { evaluate: false, now }),
        };
    }

    private isEnabled(): boolean {
        return process.env.SENCHO_COMMUNITY_SUPPORT_DISABLED !== '1';
    }

    private buildView(
        userId: number,
        row: CommunitySupportStateRow | undefined,
        now: number,
        manual: boolean,
    ): CommunitySupportStateView {
        const enabled = this.isEnabled();
        const eligible = row?.eligible_at !== null && row?.eligible_at !== undefined;
        const optedOut = row?.status === 'opted_out' || (row?.opted_out_at !== null && row?.opted_out_at !== undefined);
        const selfReported = row?.self_reported_at !== null && row?.self_reported_at !== undefined;
        const promptActive = row?.prompt_active === 1;

        let status: CommunitySupportStatus = 'eligible';
        if (row) {
            if (optedOut) status = 'opted_out';
            else if (selfReported) status = 'suppressed';
            else if (!eligible) status = 'eligible';
            else if (promptActive) status = 'active';
            else if (row.prompt_count >= MAX_AUTOMATIC_PROMPTS) status = 'suppressed';
            else if (row.suppression_until !== null && now < row.suppression_until) status = 'suppressed';
            else if (row.prompt_count === 0) status = 'eligible';
            else status = 'active';
        }

        const promptDue = Boolean(
            enabled
            && row
            && !this.isActionInFlight(row.user_id)
            && eligible
            && !optedOut
            && !selfReported
            && (
                promptActive
                || (
                    row.prompt_count < MAX_AUTOMATIC_PROMPTS
                    && row.next_prompt_at !== null
                    && now >= row.next_prompt_at
                    && (row.suppression_until === null || now >= row.suppression_until)
                )
            ),
        );

        return {
            userId,
            campaignId: row?.campaign_id ?? COMMUNITY_SUPPORT_CAMPAIGN_ID,
            enabled,
            eligible,
            eligibleAt: row?.eligible_at ?? null,
            status,
            promptCount: row?.prompt_count ?? 0,
            displayCount: row?.prompt_count ?? 0,
            promptActive,
            promptId: promptActive ? row?.prompt_id ?? null : null,
            promptDue,
            lastPromptAt: row?.last_prompt_at ?? null,
            nextPromptAt: row?.next_prompt_at ?? null,
            suppressionUntil: row?.suppression_until ?? null,
            optedOutAt: row?.opted_out_at ?? null,
            selfReportedAt: row?.self_reported_at ?? null,
            revision: row?.revision ?? 0,
            repositoryUrl: COMMUNITY_SUPPORT_REPOSITORY_URL,
            manual,
        };
    }

    private transition(
        userId: number,
        now: number,
        mutate: (state: CommunitySupportStateRow) => CommunitySupportStatePatch | null,
    ): CommunitySupportStateView {
        const db = DatabaseService.getInstance();
        for (let attempt = 0; attempt < 5; attempt += 1) {
            const state = db.getCommunitySupportState(userId);
            if (!state) return this.getState(userId, { evaluate: false, now });
            const patch = mutate(state);
            if (patch === null) return this.getState(userId, { evaluate: false, now });
            if (db.updateCommunitySupportState(userId, state.revision, patch, now)) {
                return this.getState(userId, { evaluate: false, now });
            }
        }
        return this.getState(userId, { evaluate: false, now });
    }
}
