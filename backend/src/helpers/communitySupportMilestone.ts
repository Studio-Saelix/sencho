import type { Response } from 'express';
import type { CommunitySupportMilestoneKind } from '../services/DatabaseService';

const MARKER = 'communitySupportMilestone';

/**
 * Response-local milestone marker. A route sets this only after the action it
 * reports actually completed. The audit hook records a campaign action from
 * this marker, never from the status code or the path alone, so a 2xx skipped,
 * disabled, queued-only or failed-dispatch response cannot create eligibility.
 */
export function markCommunitySupportMilestone(res: Response, kind: CommunitySupportMilestoneKind): void {
    res.locals[MARKER] = kind;
}

export function readCommunitySupportMilestone(res: Response): CommunitySupportMilestoneKind | null {
    const value = res.locals?.[MARKER];
    return value === 'deploy' || value === 'update' || value === 'recovery' || value === 'gitops' || value === 'fleet'
        ? value
        : null;
}

/**
 * Whether a request may become a value action, used only to hide the card while
 * the request is in flight. This never grants eligibility: recording requires
 * the explicit response marker above.
 */
export function isPotentialCommunitySupportActionPath(method: string, path: string): boolean {
    if (method.toUpperCase() !== 'POST') return false;
    const normalized = path.startsWith('/api/') ? path.slice(4) : path;
    return /^\/stacks\/[^/]+\/deploy\/?$/.test(normalized)
        || /^\/stacks\/[^/]+\/update\/?$/.test(normalized)
        || /^\/auto-update\/execute(-checked)?\/?$/.test(normalized)
        || /^\/stacks\/[^/]+\/(rollback|backup)\/?$/.test(normalized)
        || /^\/blueprints\/[^/]+\/apply\/?$/.test(normalized)
        || /^\/blueprints\/apply-local\/?$/.test(normalized)
        || /^\/gitops\/applications\/[^/]+\/rollout\/authorize\/?$/.test(normalized)
        || /^\/nodes\/?$/.test(normalized);
}
