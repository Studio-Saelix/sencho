import type { Request, Response, NextFunction, RequestHandler } from 'express';
import { DatabaseService } from '../services/DatabaseService';
import { isDebugEnabled } from '../utils/debug';
import { getAuditSummary } from '../utils/audit-summaries';
import { sanitizeForLog } from '../utils/safeLog';
import { GITOPS_HOOK_INGEST_RE, WEBHOOK_TRIGGER_RE } from '../helpers/routePatterns';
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

      // Community Support eligibility is driven only by successful,
      // user-attributed POST milestones. API tokens and machine credentials
      // (node_proxy / pilot_tunnel) are refused here, which excludes
      // background work, webhooks, scheduled runs and node-proxy actions.
      // Fire-and-forget, and guarded so a campaign failure can never break the
      // request that triggered it.
      if (
        req.method === 'POST'
        && res.statusCode >= 200
        && res.statusCode < 300
        && req.user
        && req.user.userId > 0
        && !req.user.apiToken
        && !req.machineAuthScope
      ) {
        try {
          CommunitySupportService.getInstance().recordAction(req.user.userId, req.method, `/api${apiPath}`);
        } catch (campaignErr) {
          console.error('[CommunitySupport] Audit hook failed:', campaignErr);
        }
      }
    } catch (err) {
      console.error('[Audit] Failed to write audit log:', err);
    }
  });

  next();
};
