import type { Request, Response, NextFunction, RequestHandler } from 'express';
import { DatabaseService } from '../services/DatabaseService';
import { isDebugEnabled } from '../utils/debug';
import { getAuditSummary } from '../utils/audit-summaries';
import { sanitizeForLog } from '../utils/safeLog';
import { GITOPS_HOOK_INGEST_RE, WEBHOOK_TRIGGER_RE } from '../helpers/routePatterns';
import {
  isPotentialCommunitySupportActionPath,
  readCommunitySupportMilestone,
} from '../helpers/communitySupportMilestone';
import { CommunitySupportService } from '../services/CommunitySupportService';
import { authMiddleware } from './auth';

/**
 * `/api/*` auth gate. Mounted at `/api`, so paths it sees are already
 * stripped of the `/api` prefix. Exempts `/auth/*` (setup, login, SSO:
 * handled by their own routes) and webhook triggers (authenticated via
 * HMAC, not session).
 */
export const authGate: RequestHandler = (req: Request, res: Response, next: NextFunction): void => {
  if (
    req.path.startsWith('/auth/')
    || WEBHOOK_TRIGGER_RE.test(req.path)
    || GITOPS_HOOK_INGEST_RE.test(req.path)
  ) {
    next();
    return;
  }
  authMiddleware(req, res, next);
};

/**
 * Audit-logging middleware. Records every mutating `/api/*` action for
 * Admiral accountability. Mounted at `/api`. Uses `res.on('finish')` to
 * capture the final status code.
 */
export const auditLog: RequestHandler = (req: Request, res: Response, next: NextFunction): void => {
  if (!['POST', 'PUT', 'DELETE', 'PATCH'].includes(req.method)) {
    next();
    return;
  }

  const username = req.user?.username || 'unknown';
  // 0 marks a request this instance served with no local node row (sealed secrets).
  const nodeId = req.nodeId > 0 ? req.nodeId : null;
  const forwarded = req.headers['x-forwarded-for'];
  const xff = typeof forwarded === 'string' ? forwarded.split(',')[0].trim() : '';
  const ip = req.ip || xff || '';
  const apiPath = req.path;

  // Campaign actions are attributed only to the signed-in person. API tokens
  // and machine credentials never qualify. The in-flight mark starts before
  // the action runs, so the card is hidden while a deploy, recovery or other
  // value action is still in progress.
  const campaignUserId = req.method === 'POST'
    && req.user
    && req.user.userId > 0
    && !req.user.apiToken
    && !req.machineAuthScope
    ? req.user.userId
    : null;
  const campaignCandidate = campaignUserId !== null
    && isPotentialCommunitySupportActionPath(req.method, `/api${apiPath}`);
  if (campaignUserId !== null && campaignCandidate) {
    CommunitySupportService.getInstance().beginAction(campaignUserId);
  }

  res.on('finish', () => {
    try {
      if (isDebugEnabled()) {
        console.log(`[Audit:diag] ${sanitizeForLog(req.method)} /api${sanitizeForLog(apiPath)} by=${sanitizeForLog(username)} status=${res.statusCode} node=${nodeId ?? 'local'} ip=${sanitizeForLog(ip)}`);
      }
      DatabaseService.getInstance().insertAuditLog({
        timestamp: Date.now(),
        username,
        method: req.method,
        path: `/api${apiPath}`,
        status_code: res.statusCode,
        node_id: nodeId,
        ip_address: ip,
        summary: getAuditSummary(req.method, apiPath, res.statusCode, req.body),
      });
    } catch (err) {
      console.error('[Audit] Failed to write audit log:', err);
    }

    // Community Support eligibility is driven only by an explicit route
    // marker set after a genuine value action completed. A 2xx response with
    // no marker (disabled, skipped, queued-only or failed dispatch) records
    // nothing. The end mark is always released, and a campaign failure can
    // never break the request.
    if (campaignUserId !== null && campaignCandidate) {
      const campaign = CommunitySupportService.getInstance();
      campaign.endAction(campaignUserId);
      try {
        const milestone = readCommunitySupportMilestone(res);
        if (milestone && res.statusCode >= 200 && res.statusCode < 300) {
          campaign.recordMilestone(campaignUserId, milestone, req.method, `/api${apiPath}`);
        }
      } catch (campaignErr) {
        console.error('[CommunitySupport] Audit hook failed:', campaignErr);
      }
    }
  });

  next();
};
