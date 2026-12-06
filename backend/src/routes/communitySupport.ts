import { Router, type Request, type Response } from 'express';
import { authMiddleware } from '../middleware/auth';
import { rejectApiTokenScope } from '../middleware/apiTokenScope';
import {
    CommunitySupportDeviceFlowError,
    CommunitySupportDeviceFlowNotFoundError,
    CommunitySupportGithubIdentityConflictError,
    CommunitySupportNativeDisabledError,
    CommunitySupportService,
} from '../services/CommunitySupportService';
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

function respondNativeDisabled(res: Response): void {
    res.status(404).json({
        error: 'Native GitHub starring is not configured on this instance. Use the browser repository link instead.',
        code: 'NATIVE_DISABLED',
    });
}

export const communitySupportRouter = Router();

communitySupportRouter.use(authMiddleware);

communitySupportRouter.get('/state', (req: Request, res: Response): void => {
    const userId = resolveCampaignUser(req, res);
    if (userId === null) return;
    try {
        const manual = req.query.manual === '1' || req.query.manual === 'true';
        res.json(CommunitySupportService.getInstance().getState(userId, { manual }));
    } catch (err) {
        console.error('[CommunitySupport] State read failed:', getErrorMessage(err, 'unknown'));
        res.status(500).json({ error: 'Failed to read Community Support campaign state' });
    }
});

/**
 * Manual Settings entry. It returns the same state and never advances a prompt
 * count, next prompt, suppression, opt-out or completion.
 */
communitySupportRouter.post('/open', (req: Request, res: Response): void => {
    const userId = resolveCampaignUser(req, res);
    if (userId === null) return;
    try {
        res.json(CommunitySupportService.getInstance().getState(userId, { manual: true }));
    } catch (err) {
        console.error('[CommunitySupport] Manual open failed:', getErrorMessage(err, 'unknown'));
        res.status(500).json({ error: 'Failed to read Community Support campaign state' });
    }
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

communitySupportRouter.post('/connect/device/start', async (req: Request, res: Response): Promise<void> => {
    const userId = resolveCampaignUser(req, res);
    if (userId === null) return;
    try {
        res.json(await CommunitySupportService.getInstance().startDeviceFlow(userId));
    } catch (err) {
        if (err instanceof CommunitySupportNativeDisabledError) {
            respondNativeDisabled(res);
            return;
        }
        if (err instanceof CommunitySupportDeviceFlowError) {
            console.error('[CommunitySupport] Device authorization failed:', err.message);
            res.status(502).json({ error: 'GitHub device authorization is unavailable right now.', code: 'GITHUB_UNAVAILABLE' });
            return;
        }
        console.error('[CommunitySupport] Device authorization failed:', getErrorMessage(err, 'unknown'));
        res.status(500).json({ error: 'Failed to start GitHub device authorization' });
    }
});

communitySupportRouter.post('/connect/device/poll', async (req: Request, res: Response): Promise<void> => {
    const userId = resolveCampaignUser(req, res);
    if (userId === null) return;
    const flowId = (req.body ?? {}).flowId;
    if (typeof flowId !== 'string' || flowId.length === 0) {
        res.status(400).json({ error: 'flowId is required' });
        return;
    }
    try {
        res.json(await CommunitySupportService.getInstance().pollDeviceFlow(userId, flowId));
    } catch (err) {
        if (err instanceof CommunitySupportNativeDisabledError) {
            respondNativeDisabled(res);
            return;
        }
        if (err instanceof CommunitySupportDeviceFlowNotFoundError) {
            res.status(404).json({ error: err.message, code: err.code });
            return;
        }
        if (err instanceof CommunitySupportGithubIdentityConflictError) {
            res.status(409).json({ error: err.message, code: err.code });
            return;
        }
        console.error('[CommunitySupport] Device authorization poll failed:', getErrorMessage(err, 'unknown'));
        res.status(500).json({ error: 'Failed to poll GitHub device authorization' });
    }
});

communitySupportRouter.post('/star', async (req: Request, res: Response): Promise<void> => {
    const userId = resolveCampaignUser(req, res);
    if (userId === null) return;
    try {
        res.json(await CommunitySupportService.getInstance().star(userId));
    } catch (err) {
        if (err instanceof CommunitySupportNativeDisabledError) {
            respondNativeDisabled(res);
            return;
        }
        console.error('[CommunitySupport] Star action failed:', getErrorMessage(err, 'unknown'));
        res.status(500).json({ error: 'Failed to star the repository' });
    }
});

communitySupportRouter.post('/check', async (req: Request, res: Response): Promise<void> => {
    const userId = resolveCampaignUser(req, res);
    if (userId === null) return;
    try {
        res.json(await CommunitySupportService.getInstance().check(userId));
    } catch (err) {
        console.error('[CommunitySupport] Star check failed:', getErrorMessage(err, 'unknown'));
        res.status(500).json({ error: 'Failed to check the repository star' });
    }
});
