import crypto from 'crypto';
import {
    DatabaseService,
    type CommunitySupportGithubConnectionRow,
    type CommunitySupportMilestoneKind,
    type CommunitySupportStatePatch,
    type CommunitySupportStateRow,
    type CommunitySupportStatus,
} from './DatabaseService';
import { CryptoService } from './CryptoService';
import { getErrorMessage } from '../utils/errors';

export const COMMUNITY_SUPPORT_CAMPAIGN_ID = 'community-support-2026';
export const COMMUNITY_SUPPORT_REPOSITORY_URL = 'https://github.com/Studio-Saelix/sencho';
export const COMMUNITY_SUPPORT_REPOSITORY_SLUG = 'Studio-Saelix/sencho';
export const COMMUNITY_SUPPORT_GITHUB_CLIENT_ID_ENV = 'SENCHO_COMMUNITY_GITHUB_CLIENT_ID';
export const COMMUNITY_SUPPORT_NATIVE_ENABLED_ENV = 'SENCHO_COMMUNITY_NATIVE_ENABLED';

const DAY_MS = 24 * 60 * 60 * 1000;
/** Retries and duplicate submissions inside this window count once. */
export const COMMUNITY_SUPPORT_ACTION_BUCKET_MS = 5 * 60 * 1000;
/** Cooldown for a recorded browser repository open; it never completes the campaign. */
export const COMMUNITY_SUPPORT_OPEN_COOLDOWN_MS = 60 * 1000;
/** A device-flow token is held only between authorization and the explicit star click. */
const DEVICE_TOKEN_TTL_MS = 10 * 60 * 1000;
const PROMPT_INTERVAL_DAYS = new Map<number, number>([
    [1, 7],
    [2, 21],
]);
const MAX_AUTOMATIC_PROMPTS = 3;
const JITTER_MIN = 0.8;
const JITTER_MAX = 1.2;

const GITHUB_API_BASE = 'https://api.github.com';
const GITHUB_OAUTH_BASE = 'https://github.com/login';

export type CommunitySupportStarStatus = 'starred' | 'not_starred' | 'unknown' | 'none';

export interface CommunitySupportConfig {
    campaignId: string;
    clientId: string | null;
    nativeAvailable: boolean;
    repositoryUrl: string;
}

export interface CommunitySupportStateView {
    campaignId: string;
    eligible: boolean;
    eligibleAt: number | null;
    status: CommunitySupportStatus;
    promptCount: number;
    promptDue: boolean;
    lastPromptAt: number | null;
    nextPromptAt: number | null;
    suppressionUntil: number | null;
    completedAt: number | null;
    completionSource: string | null;
    optedOutAt: number | null;
    selfReportedAt: number | null;
    revision: number;
    nativeAvailable: boolean;
    githubConnected: boolean;
    githubLogin: string | null;
    starStatus: CommunitySupportStarStatus;
    repositoryUrl: string;
    manual: boolean;
    canStar: boolean;
}

export interface CommunitySupportStarOutcome {
    outcome: 'starred' | 'completed' | 'fallback' | 'unknown';
    starStatus: CommunitySupportStarStatus;
    reason: string | null;
    login: string | null;
    state: CommunitySupportStateView;
}

export interface CommunitySupportCheckOutcome {
    outcome: 'starred' | 'not_starred' | 'unknown' | 'none' | 'expired';
    starStatus: CommunitySupportStarStatus;
    reason: string | null;
    state: CommunitySupportStateView;
}

export interface DeviceFlowStart {
    flowId: string;
    userCode: string;
    verificationUri: string;
    expiresIn: number;
    interval: number;
}

export type DeviceFlowPoll =
    | { status: 'pending'; interval: number }
    | { status: 'connected'; login: string }
    | { status: 'expired' | 'denied' | 'error' };

export class CommunitySupportNativeDisabledError extends Error {
    public readonly code = 'NATIVE_DISABLED';
    public constructor() {
        super('Native GitHub starring is not configured on this instance.');
        this.name = 'CommunitySupportNativeDisabledError';
    }
}

export class CommunitySupportDeviceFlowError extends Error {
    public readonly code = 'GITHUB_UNAVAILABLE';
    public constructor(message: string) {
        super(message);
        this.name = 'CommunitySupportDeviceFlowError';
    }
}

export class CommunitySupportDeviceFlowNotFoundError extends Error {
    public readonly code = 'DEVICE_FLOW_NOT_FOUND';
    public constructor() {
        super('That GitHub device authorization is no longer available.');
        this.name = 'CommunitySupportDeviceFlowNotFoundError';
    }
}

export class CommunitySupportGithubIdentityConflictError extends Error {
    public readonly code = 'GITHUB_IDENTITY_IN_USE';
    public constructor() {
        super('That GitHub account is already connected to another Sencho user.');
        this.name = 'CommunitySupportGithubIdentityConflictError';
    }
}

interface DeviceFlowRecord {
    userId: number;
    deviceCode: string;
    expiresAt: number;
    interval: number;
}

interface GithubUser {
    id: number;
    login: string;
}

/**
 * Classify a successful POST route as an infrastructure milestone. Paths are
 * the full audit path (`/api/...`); background, webhook and node-proxy work
 * never reaches this function with a human user id.
 */
export function classifyCommunitySupportMilestone(method: string, path: string): CommunitySupportMilestoneKind | null {
    if (method.toUpperCase() !== 'POST') return null;
    const normalized = path.startsWith('/api/') ? path.slice(4) : path;
    if (/^\/stacks\/[^/]+\/deploy\/?$/.test(normalized)) return 'deploy';
    if (/^\/stacks\/[^/]+\/update\/?$/.test(normalized)) return 'update';
    if (/^\/auto-update\/execute(-checked)?\/?$/.test(normalized)) return 'update';
    if (/^\/stacks\/[^/]+\/(rollback|backup)\/?$/.test(normalized)) return 'recovery';
    if (/^\/blueprints\/[^/]+\/apply\/?$/.test(normalized)) return 'gitops';
    if (/^\/blueprints\/apply-local\/?$/.test(normalized)) return 'gitops';
    if (/^\/gitops\/applications\/[^/]+\/rollout\/authorize\/?$/.test(normalized)) return 'gitops';
    if (/^\/nodes\/?$/.test(normalized)) return 'fleet';
    return null;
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

function githubHeaders(token: string): Record<string, string> {
    return {
        Authorization: `Bearer ${token}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'sencho-community-support',
    };
}

/**
 * Community Support campaign state machine and optional native GitHub star
 * path. Campaign state is keyed on the authenticated Sencho user; the GitHub
 * identity is only an optional binding. No route ever accepts a user id, and
 * no token or numeric GitHub id leaves this service.
 */
export class CommunitySupportService {
    private static instance: CommunitySupportService;
    private readonly deviceFlows = new Map<string, DeviceFlowRecord>();
    private readonly userLocks = new Map<number, Promise<void>>();

    public static getInstance(): CommunitySupportService {
        if (!CommunitySupportService.instance) {
            CommunitySupportService.instance = new CommunitySupportService();
        }
        return CommunitySupportService.instance;
    }

    /** Read the native configuration. The browser path never depends on it. */
    public getConfig(): CommunitySupportConfig {
        const rawClientId = process.env[COMMUNITY_SUPPORT_GITHUB_CLIENT_ID_ENV]?.trim() ?? '';
        const switchValue = process.env[COMMUNITY_SUPPORT_NATIVE_ENABLED_ENV]?.trim().toLowerCase();
        const enabledBySwitch = switchValue !== 'false' && switchValue !== '0' && switchValue !== 'off';
        return {
            campaignId: COMMUNITY_SUPPORT_CAMPAIGN_ID,
            clientId: rawClientId.length > 0 ? rawClientId : null,
            nativeAvailable: rawClientId.length > 0 && enabledBySwitch,
            repositoryUrl: COMMUNITY_SUPPORT_REPOSITORY_URL,
        };
    }

    /**
     * Record one successful, user-attributed milestone. Called fire-and-forget
     * from the audit middleware; it must never throw into the request.
     */
    public recordAction(userId: number, method: string, path: string, now = Date.now()): void {
        try {
            if (!Number.isInteger(userId) || userId <= 0) return;
            const kind = classifyCommunitySupportMilestone(method, path);
            if (!kind) return;
            const bucket = Math.floor(now / COMMUNITY_SUPPORT_ACTION_BUCKET_MS);
            const inserted = DatabaseService.getInstance().recordCommunitySupportAction({
                userId,
                kind,
                sourceMethod: method.toUpperCase(),
                sourcePath: path,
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
        return db.ensureCommunitySupportEligible(userId, this.getConfig().campaignId, now);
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
                && row.status !== 'completed'
                && row.status !== 'opted_out'
                && row.self_reported_at === null) {
                row = this.evaluateEligibility(userId, now) ?? row;
            }
        }
        return this.buildView(userId, row, now, manual);
    }

    /** Later and dismiss share the bounded backoff: suppress until the next interval. */
    public deferPrompt(userId: number, now = Date.now()): CommunitySupportStateView {
        return this.transition(userId, now, (state) => {
            if (state.status === 'completed' || state.status === 'opted_out' || state.self_reported_at !== null) return null;
            if (state.prompt_count >= MAX_AUTOMATIC_PROMPTS) return null;
            const nextCount = state.prompt_count + 1;
            if (nextCount >= MAX_AUTOMATIC_PROMPTS) {
                return {
                    prompt_count: nextCount,
                    last_prompt_at: now,
                    next_prompt_at: null,
                    suppression_until: null,
                    status: 'suppressed',
                };
            }
            const nextPromptAt = computeNextCommunitySupportPromptAt(now, nextCount);
            if (nextPromptAt === null) return null;
            return {
                prompt_count: nextCount,
                last_prompt_at: now,
                next_prompt_at: nextPromptAt,
                suppression_until: nextPromptAt,
                status: 'suppressed',
            };
        });
    }

    /** Permanent opt-out. Durable across new milestones, reconnect and unlink. */
    public optOut(userId: number, now = Date.now()): CommunitySupportStateView {
        return this.transition(userId, now, (state) => {
            if (state.status === 'completed') {
                return state.opted_out_at === null ? { opted_out_at: now, next_prompt_at: null, suppression_until: null } : null;
            }
            if (state.status === 'opted_out' && state.opted_out_at !== null) return null;
            return {
                status: 'opted_out',
                opted_out_at: state.opted_out_at ?? now,
                next_prompt_at: null,
                suppression_until: null,
            };
        });
    }

    /**
     * Self-report is permanent prompt suppression recorded as unverified. It
     * never sets completion and never changes an already verified completion.
     */
    public selfReport(userId: number, now = Date.now()): CommunitySupportStateView {
        return this.transition(userId, now, (state) => {
            if (state.status === 'completed') {
                return state.self_reported_at === null ? { self_reported_at: now } : null;
            }
            if (state.self_reported_at !== null) return null;
            return {
                status: state.status === 'opted_out' ? 'opted_out' : 'suppressed',
                self_reported_at: now,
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

    /** Begin GitHub device authorization. Only the public client id is sent. */
    public async startDeviceFlow(userId: number, now = Date.now()): Promise<DeviceFlowStart> {
        const config = this.getConfig();
        if (!config.nativeAvailable || !config.clientId) throw new CommunitySupportNativeDisabledError();
        this.pruneDeviceFlows(now);

        let response: Response;
        try {
            response = await fetch(`${GITHUB_OAUTH_BASE}/device/code`, {
                method: 'POST',
                headers: { Accept: 'application/json', 'Content-Type': 'application/json', 'User-Agent': 'sencho-community-support' },
                body: JSON.stringify({ client_id: config.clientId }),
            });
        } catch (err) {
            throw new CommunitySupportDeviceFlowError(getErrorMessage(err, 'GitHub device authorization failed'));
        }
        const data = await this.readJson(response);
        if (!response.ok || typeof data?.device_code !== 'string' || typeof data?.user_code !== 'string') {
            throw new CommunitySupportDeviceFlowError('GitHub did not return a device authorization.');
        }
        const expiresIn = typeof data.expires_in === 'number' ? data.expires_in : 900;
        const interval = typeof data.interval === 'number' && data.interval > 0 ? data.interval : 5;
        const flowId = crypto.randomUUID();
        this.deviceFlows.set(flowId, {
            userId,
            deviceCode: data.device_code,
            expiresAt: now + expiresIn * 1000,
            interval,
        });
        return {
            flowId,
            userCode: data.user_code,
            verificationUri: typeof data.verification_uri === 'string'
                ? data.verification_uri
                : 'https://github.com/login/device',
            expiresIn,
            interval,
        };
    }

    /**
     * Poll one device authorization. The access token never leaves the server;
     * it is encrypted at rest, bounded to ten minutes, and deleted on any
     * terminal outcome.
     */
    public async pollDeviceFlow(userId: number, flowId: string, now = Date.now()): Promise<DeviceFlowPoll> {
        const config = this.getConfig();
        if (!config.nativeAvailable || !config.clientId) throw new CommunitySupportNativeDisabledError();
        this.pruneDeviceFlows(now);
        const flow = this.deviceFlows.get(flowId);
        if (!flow || flow.userId !== userId) throw new CommunitySupportDeviceFlowNotFoundError();
        if (now >= flow.expiresAt) {
            this.deviceFlows.delete(flowId);
            return { status: 'expired' };
        }

        let response: Response;
        try {
            response = await fetch(`${GITHUB_OAUTH_BASE}/oauth/access_token`, {
                method: 'POST',
                headers: { Accept: 'application/json', 'Content-Type': 'application/json', 'User-Agent': 'sencho-community-support' },
                body: JSON.stringify({
                    client_id: config.clientId,
                    device_code: flow.deviceCode,
                    grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
                }),
            });
        } catch {
            return { status: 'error' };
        }
        const data = await this.readJson(response);
        const errorCode = typeof data?.error === 'string' ? data.error : null;
        if (errorCode === 'authorization_pending') return { status: 'pending', interval: flow.interval };
        if (errorCode === 'slow_down') {
            flow.interval += 5;
            return { status: 'pending', interval: flow.interval };
        }
        if (errorCode === 'expired_token') {
            this.deviceFlows.delete(flowId);
            return { status: 'expired' };
        }
        if (errorCode === 'access_denied') {
            this.deviceFlows.delete(flowId);
            return { status: 'denied' };
        }
        const token = typeof data?.access_token === 'string' ? data.access_token : null;
        if (!response.ok || !token) {
            this.deviceFlows.delete(flowId);
            return { status: 'error' };
        }

        const user = await this.fetchGithubUser(token);
        this.deviceFlows.delete(flowId);
        if (!user) return { status: 'error' };

        const db = DatabaseService.getInstance();
        const inUse = db.getCommunitySupportConnectionByGithubId(user.id);
        if (inUse && inUse.user_id !== userId) throw new CommunitySupportGithubIdentityConflictError();

        db.upsertCommunitySupportConnection({
            userId,
            githubUserId: user.id,
            login: user.login,
            accessTokenEncrypted: CryptoService.getInstance().encrypt(token),
            tokenExpiresAt: now + DEVICE_TOKEN_TTL_MS,
            connectedAt: now,
            verifiedAt: now,
            status: 'connected',
        });
        return { status: 'connected', login: user.login };
    }

    /**
     * Explicit one-shot star. Re-verifies GET /user with the held token, requires
     * the same numeric identity, writes once, confirms with GET, records
     * completion and deletes the token. Auth failures fall back to the browser.
     */
    public async star(userId: number, now = Date.now()): Promise<CommunitySupportStarOutcome> {
        return this.runExclusive(userId, async () => {
            const config = this.getConfig();
            if (!config.nativeAvailable) throw new CommunitySupportNativeDisabledError();
            const db = DatabaseService.getInstance();
            const state = db.getCommunitySupportState(userId);
            if (state?.status === 'completed') {
                return this.starOutcome('completed', 'starred', null, null, userId, now, true);
            }
            const connection = db.getCommunitySupportGithubConnection(userId);
            const token = this.readConnectionToken(connection, now);
            if (!connection || !token) {
                if (connection) db.deleteCommunitySupportConnection(userId);
                return this.starOutcome('fallback', 'none', connection ? 'expired' : 'not_connected', null, userId, now, false);
            }

            let user: GithubUser | null;
            try {
                user = await this.fetchGithubUser(token);
            } catch {
                return this.starOutcome('unknown', 'unknown', 'github_unavailable', connection.login, userId, now, false);
            }
            if (!user) {
                // The token was rejected or the identity could not be read.
                db.deleteCommunitySupportConnection(userId);
                return this.starOutcome('fallback', 'none', 'token_rejected', connection.login, userId, now, false);
            }
            if (user.id !== connection.github_user_id) {
                db.deleteCommunitySupportConnection(userId);
                return this.starOutcome('fallback', 'none', 'identity_mismatch', null, userId, now, false);
            }

            let putStatus: number;
            try {
                const put = await fetch(`${GITHUB_API_BASE}/user/starred/${COMMUNITY_SUPPORT_REPOSITORY_SLUG}`, {
                    method: 'PUT',
                    headers: { ...githubHeaders(token), 'Content-Length': '0' },
                });
                putStatus = put.status;
            } catch {
                return this.starOutcome('unknown', 'unknown', 'github_unavailable', user.login, userId, now, false);
            }
            if (putStatus === 401 || putStatus === 403) {
                db.deleteCommunitySupportConnection(userId);
                return this.starOutcome('fallback', 'none', 'token_rejected', user.login, userId, now, false);
            }
            if (putStatus !== 204) {
                return this.starOutcome('fallback', 'unknown', `github_${putStatus}`, user.login, userId, now, false);
            }

            let confirmStatus: number;
            try {
                const confirm = await fetch(`${GITHUB_API_BASE}/user/starred/${COMMUNITY_SUPPORT_REPOSITORY_SLUG}`, {
                    method: 'GET',
                    headers: githubHeaders(token),
                });
                confirmStatus = confirm.status;
            } catch {
                db.deleteCommunitySupportConnection(userId);
                return this.starOutcome('fallback', 'unknown', 'confirmation_unavailable', user.login, userId, now, false);
            }
            if (confirmStatus !== 204) {
                db.deleteCommunitySupportConnection(userId);
                return this.starOutcome('fallback', confirmStatus === 404 ? 'not_starred' : 'unknown', 'not_confirmed', user.login, userId, now, false);
            }

            this.markCompleted(userId, 'github_star', now);
            db.deleteCommunitySupportConnection(userId);
            return this.starOutcome('starred', 'starred', null, user.login, userId, now, true);
        });
    }

    /**
     * Explicit authorized status check. 204 is starred, 404 is confirmed not
     * starred, everything else is unknown. Never runs in the background.
     */
    public async check(userId: number, now = Date.now()): Promise<CommunitySupportCheckOutcome> {
        return this.runExclusive(userId, async () => {
            const db = DatabaseService.getInstance();
            const state = db.getCommunitySupportState(userId);
            if (state?.status === 'completed') {
                return this.checkOutcome('starred', 'starred', null, userId, now);
            }
            const connection = db.getCommunitySupportGithubConnection(userId);
            const token = this.readConnectionToken(connection, now);
            if (!connection || !token) {
                if (connection) db.deleteCommunitySupportConnection(userId);
                return this.checkOutcome('none', 'none', 'not_connected', userId, now);
            }

            let status: number;
            try {
                const response = await fetch(`${GITHUB_API_BASE}/user/starred/${COMMUNITY_SUPPORT_REPOSITORY_SLUG}`, {
                    method: 'GET',
                    headers: githubHeaders(token),
                });
                status = response.status;
            } catch {
                db.setCommunitySupportConnectionStatus(userId, 'unknown');
                return this.checkOutcome('unknown', 'unknown', 'github_unavailable', userId, now);
            }
            if (status === 204) {
                this.markCompleted(userId, 'github_check', now);
                db.deleteCommunitySupportConnection(userId);
                return this.checkOutcome('starred', 'starred', null, userId, now);
            }
            if (status === 404) {
                db.setCommunitySupportConnectionStatus(userId, 'not_starred');
                return this.checkOutcome('not_starred', 'not_starred', null, userId, now);
            }
            if (status === 401 || status === 403) {
                db.deleteCommunitySupportConnection(userId);
                return this.checkOutcome('unknown', 'unknown', 'token_rejected', userId, now);
            }
            db.setCommunitySupportConnectionStatus(userId, 'unknown');
            return this.checkOutcome('unknown', 'unknown', `github_${status}`, userId, now);
        });
    }

    /** Test hook: clear in-memory device authorizations. */
    public resetDeviceFlowsForTests(): void {
        this.deviceFlows.clear();
    }

    private buildView(userId: number, row: CommunitySupportStateRow | undefined, now: number, manual: boolean): CommunitySupportStateView {
        const db = DatabaseService.getInstance();
        const config = this.getConfig();
        const eligible = row?.eligible_at !== null && row?.eligible_at !== undefined;
        const completed = row?.status === 'completed' || (row?.completed_at !== null && row?.completed_at !== undefined);
        const optedOut = row?.status === 'opted_out' || (row?.opted_out_at !== null && row?.opted_out_at !== undefined);
        const selfReported = row?.self_reported_at !== null && row?.self_reported_at !== undefined;
        const connection = db.getCommunitySupportGithubConnection(userId);
        const tokenUsable = this.hasUsableToken(connection, now);

        let status: CommunitySupportStatus = 'eligible';
        if (row) {
            if (completed) status = 'completed';
            else if (optedOut) status = 'opted_out';
            else if (!eligible) status = 'eligible';
            else if (selfReported || row.prompt_count >= MAX_AUTOMATIC_PROMPTS) status = 'suppressed';
            else if (row.suppression_until !== null && now < row.suppression_until) status = 'suppressed';
            else if (row.prompt_count === 0) status = 'eligible';
            else status = 'active';
        }

        const promptDue = Boolean(
            row
            && eligible
            && !completed
            && !optedOut
            && !selfReported
            && row.prompt_count < MAX_AUTOMATIC_PROMPTS
            && row.next_prompt_at !== null
            && now >= row.next_prompt_at
            && (row.suppression_until === null || now >= row.suppression_until),
        );

        let starStatus: CommunitySupportStarStatus = 'none';
        if (completed) {
            starStatus = 'starred';
        } else if (connection && tokenUsable) {
            if (connection.status === 'not_starred') starStatus = 'not_starred';
            else if (connection.status === 'starred') starStatus = 'starred';
            else starStatus = 'unknown';
        }

        return {
            campaignId: row?.campaign_id ?? config.campaignId,
            eligible,
            eligibleAt: row?.eligible_at ?? null,
            status,
            promptCount: row?.prompt_count ?? 0,
            promptDue,
            lastPromptAt: row?.last_prompt_at ?? null,
            nextPromptAt: row?.next_prompt_at ?? null,
            suppressionUntil: row?.suppression_until ?? null,
            completedAt: row?.completed_at ?? null,
            completionSource: row?.completion_source ?? null,
            optedOutAt: row?.opted_out_at ?? null,
            selfReportedAt: row?.self_reported_at ?? null,
            revision: row?.revision ?? 0,
            nativeAvailable: config.nativeAvailable,
            githubConnected: Boolean(connection && tokenUsable),
            githubLogin: connection && tokenUsable ? connection.login : null,
            starStatus,
            repositoryUrl: config.repositoryUrl,
            manual,
            canStar: config.nativeAvailable && Boolean(connection && tokenUsable) && !completed,
        };
    }

    private starOutcome(
        outcome: CommunitySupportStarOutcome['outcome'],
        starStatus: CommunitySupportStarStatus,
        reason: string | null,
        login: string | null,
        userId: number,
        now: number,
        manual: boolean,
    ): CommunitySupportStarOutcome {
        return { outcome, starStatus, reason, login, state: this.getState(userId, { evaluate: false, now, manual }) };
    }

    private checkOutcome(
        outcome: CommunitySupportCheckOutcome['outcome'],
        starStatus: CommunitySupportStarStatus,
        reason: string | null,
        userId: number,
        now: number,
    ): CommunitySupportCheckOutcome {
        return { outcome, starStatus, reason, state: this.getState(userId, { evaluate: false, now }) };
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

    private markCompleted(userId: number, source: string, now: number): void {
        const db = DatabaseService.getInstance();
        for (let attempt = 0; attempt < 5; attempt += 1) {
            const state = db.getCommunitySupportState(userId);
            if (!state) {
                // A manual Settings star can verify before any milestone made the
                // user eligible. Completion is durable, but eligibility is not
                // fabricated by a star.
                db.insertCommunitySupportCompletedState(userId, this.getConfig().campaignId, source, now);
                return;
            }
            if (state.status === 'completed') return;
            const ok = db.updateCommunitySupportState(userId, state.revision, {
                status: 'completed',
                completion_source: source,
                completed_at: now,
                next_prompt_at: null,
                suppression_until: null,
            }, now);
            if (ok) return;
        }
    }

    private readConnectionToken(connection: CommunitySupportGithubConnectionRow | undefined, now: number): string | null {
        if (!connection || !connection.access_token_encrypted) return null;
        if (connection.token_expires_at === null || connection.token_expires_at <= now) return null;
        try {
            return CryptoService.getInstance().decrypt(connection.access_token_encrypted);
        } catch {
            return null;
        }
    }

    private hasUsableToken(connection: CommunitySupportGithubConnectionRow | undefined, now: number): boolean {
        return Boolean(
            connection
            && connection.access_token_encrypted
            && connection.token_expires_at !== null
            && connection.token_expires_at > now,
        );
    }

    private async fetchGithubUser(token: string): Promise<GithubUser | null> {
        let response: Response;
        try {
            response = await fetch(`${GITHUB_API_BASE}/user`, { method: 'GET', headers: githubHeaders(token) });
        } catch {
            return null;
        }
        if (!response.ok) return null;
        const data = await this.readJson(response);
        if (!data || typeof data.id !== 'number' || typeof data.login !== 'string') return null;
        return { id: data.id, login: data.login };
    }

    private async readJson(response: Response): Promise<Record<string, unknown> | null> {
        try {
            const parsed = await response.json() as unknown;
            return parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> : null;
        } catch {
            return null;
        }
    }

    private pruneDeviceFlows(now: number): void {
        for (const [flowId, flow] of this.deviceFlows) {
            if (now >= flow.expiresAt) this.deviceFlows.delete(flowId);
        }
    }

    /**
     * Serialize star/check attempts per user so duplicate clicks and
     * simultaneous tabs converge on one outcome. The lock is in-process; the
     * GitHub PUT is idempotent and SQLite serializes the state writes.
     */
    private async runExclusive<T>(userId: number, task: () => Promise<T>): Promise<T> {
        const previous = this.userLocks.get(userId) ?? Promise.resolve();
        let release: () => void = () => {};
        const gate = new Promise<void>((resolve) => { release = resolve; });
        const queued = previous.then(() => gate, () => gate);
        this.userLocks.set(userId, queued);
        await previous.catch(() => undefined);
        try {
            return await task();
        } finally {
            release();
            if (this.userLocks.get(userId) === queued) this.userLocks.delete(userId);
        }
    }
}
