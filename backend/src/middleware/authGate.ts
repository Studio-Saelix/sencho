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
  const operator = req.operatorPrincipal;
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
  const tracksCampaign = campaignUserId !== null && campaignCandidate;
  if (tracksCampaign) {
    CommunitySupportService.getInstance().beginAction(campaignUserId);
  }

  // The in-flight mark is owned by operation completion, not by the socket
  // lifecycle. `finish` fires only when the response was fully flushed, so a
  // client that disconnects before that would otherwise leave the mark set
  // forever. `res.end` is the point where the handler itself finishes the
  // response, whether or not the connection survived to flush it. A raw
  // socket `close` is deliberately NOT a release trigger: it can arrive while
  // the handler is still doing work.
  let settled = false;
  const settle = (): void => {
    if (settled) return;
    settled = true;
    if (!tracksCampaign) return;
    const campaign = CommunitySupportService.getInstance();
    try {
      campaign.endAction(campaignUserId);
      // Eligibility follows only an explicit route marker set after a genuine
      // value action completed, and only on a 2xx response. A failed request
      // writes no marker; a disconnected one may still have completed and
      // marked, in which case its success stands.
      const milestone = readCommunitySupportMilestone(res);
      if (milestone && res.statusCode >= 200 && res.statusCode < 300) {
        campaign.recordMilestone(campaignUserId, milestone, req.method, `/api${apiPath}`);
      }
    } catch (campaignErr) {
      console.error('[CommunitySupport] Audit hook failed:', campaignErr);
    }
  };

  if (tracksCampaign) {
    const originalEnd = res.end.bind(res) as Response['end'];
    res.end = ((...args: Parameters<Response['end']>) => {
      const result = originalEnd(...args);
      settle();
      return result;
    }) as Response['end'];
  }

  res.on('finish', () => {
    try {
      // A hub-side version 2 token hop: the token row id and name are
      // attribution for the row this hub writes. Read at finish because the
      // proxy sets the mint flags after this middleware is entered.
      const hubTokenId = !operator && req.proxyOperatorAssertion === true && req.apiTokenId
        ? String(req.apiTokenId)
        : null;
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
        // A gateway refusal can name its stable reason code; the route table's
        // generic summary cannot know why the proxy stopped the request.
        summary: typeof res.locals.auditSummary === 'string'
          ? res.locals.auditSummary
          : getAuditSummary(req.method, apiPath, res.statusCode, req.body),
        // A hub operator is recorded in its own fields and `acting_as`, never by
        // reusing a node-local user id. The signed correlation id pairs this row
        // with the hub's.
        acting_as: operator ? `hub:${operator.hubInstanceId}` : null,
        operator_username: operator?.username ?? null,
        operator_id: operator ? String(operator.userId) : null,
        operator_hub_instance: operator?.hubInstanceId ?? null,
        correlation_id: operator?.correlationId ?? req.operatorCorrelationId ?? null,
        operator_credential: operator?.credential ?? (hubTokenId ? 'api_token' : null),
        operator_token_id: operator?.tokenId !== undefined && operator?.tokenId !== null
          ? String(operator.tokenId)
          : hubTokenId,
        operator_token_name: hubTokenId ? req.operatorTokenName ?? null : null,
      });
    } catch (err) {
      console.error('[Audit] Failed to write audit log:', err);
    }

    settle();
  });

  next();
};
