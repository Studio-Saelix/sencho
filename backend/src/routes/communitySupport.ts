import { Router, type Request, type Response } from 'express';
import { authMiddleware } from '../middleware/auth';
import { rejectApiTokenScope } from '../middleware/apiTokenScope';
import { CommunitySupportService } from '../services/CommunitySupportService';
import { getErrorMessage } from '../utils/errors';

const API_TOKEN_MESSAGE = 'Community Support campaign state cannot be managed by API tokens.';

/**
 * Resolve the campaign user from the session. No route accepts a user id, and
 * machine credentials are refused before any persistence access.
 */
function resolveCampaignUser(req: Request, res: Response): number | null {
    if (!req.user) {
        res.status(401).json({ error: 'Authentication required' });
        return null;
    }
    if (req.machineAuthScope || req.user.userId <= 0) {
        res.status(403).json({ error: 'Community Support is per-user state and cannot be managed by machine credentials.', code: 'SCOPE_DENIED' });
        return null;
    }
    if (rejectApiTokenScope(req, res, API_TOKEN_MESSAGE)) return null;
    return req.user.userId;
}

function readState(req: Request, res: Response, manual: boolean): void {
    const userId = resolveCampaignUser(req, res);
    if (userId === null) return;
    try {
        res.json(CommunitySupportService.getInstance().getState(userId, { manual }));
    } catch (err) {
        console.error('[CommunitySupport] State read failed:', getErrorMessage(err, 'unknown'));
        res.status(500).json({ error: 'Failed to read Community Support campaign state' });
    }
}

export const communitySupportRouter = Router();

communitySupportRouter.use(authMiddleware);

communitySupportRouter.get('/state', (req: Request, res: Response): void => {
    const manual = req.query.manual === '1' || req.query.manual === 'true';
    readState(req, res, manual);
});

/**
 * Manual Settings entry. It returns the same state and never advances a prompt
 * count, next prompt, suppression, opt-out or self-report.
 */
communitySupportRouter.post('/open', (req: Request, res: Response): void => {
    readState(req, res, true);
});

communitySupportRouter.post('/later', (req: Request, res: Response): void => {
    const userId = resolveCampaignUser(req, res);
    if (userId === null) return;
    try {
        res.json({ ok: true, state: CommunitySupportService.getInstance().deferPrompt(userId) });
    } catch (err) {
        console.error('[CommunitySupport] Later transition failed:', getErrorMessage(err, 'unknown'));
        res.status(500).json({ error: 'Failed to defer the Community Support prompt' });
    }
});

communitySupportRouter.post('/dismiss', (req: Request, res: Response): void => {
    const userId = resolveCampaignUser(req, res);
    if (userId === null) return;
    try {
        res.json({ ok: true, state: CommunitySupportService.getInstance().deferPrompt(userId) });
    } catch (err) {
        console.error('[CommunitySupport] Dismiss transition failed:', getErrorMessage(err, 'unknown'));
        res.status(500).json({ error: 'Failed to dismiss the Community Support prompt' });
    }
});

communitySupportRouter.post('/opt-out', (req: Request, res: Response): void => {
    const userId = resolveCampaignUser(req, res);
    if (userId === null) return;
    try {
        res.json({ ok: true, state: CommunitySupportService.getInstance().optOut(userId) });
    } catch (err) {
        console.error('[CommunitySupport] Opt-out transition failed:', getErrorMessage(err, 'unknown'));
        res.status(500).json({ error: 'Failed to opt out of the Community Support campaign' });
    }
});

communitySupportRouter.post('/self-report', (req: Request, res: Response): void => {
    const userId = resolveCampaignUser(req, res);
    if (userId === null) return;
    try {
        res.json({ ok: true, state: CommunitySupportService.getInstance().selfReport(userId) });
    } catch (err) {
        console.error('[CommunitySupport] Self-report transition failed:', getErrorMessage(err, 'unknown'));
        res.status(500).json({ error: 'Failed to record the Community Support self-report' });
    }
});

communitySupportRouter.post('/open-repo', (req: Request, res: Response): void => {
    const userId = resolveCampaignUser(req, res);
    if (userId === null) return;
    try {
        const result = CommunitySupportService.getInstance().recordRepoOpened(userId);
        res.json({ ok: true, cooldownUntil: result.cooldownUntil, state: result.state });
    } catch (err) {
        console.error('[CommunitySupport] Repository open failed:', getErrorMessage(err, 'unknown'));
        res.status(500).json({ error: 'Failed to record the repository open' });
    }
});
