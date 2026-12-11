import type { Request, Response, NextFunction, RequestHandler } from 'express';
import { DatabaseService } from '../DatabaseService';
import { OPERATOR_ASSERTION_HEADER } from './types';
import { PROXY_ROLE_HEADER, PROXY_SCOPED_NODE_ACTIONS_HEADER, PROXY_SCOPED_STACK_ACTIONS_HEADER, PROXY_SCOPED_STACK_NAME_HEADER } from '../license-headers';

/**
 * Redaction for the assertion and every header derived from it.
 *
 * The assertion is a bearer-grade value for one hop: it must never be logged,
 * echoed in an error body, or written into an audit summary. Logging paths that
 * already run text through `redactSensitiveText` also get the explicit header
 * names here, so a future debug line that prints a header map still cannot
 * leak one.
 */

const DERIVED_HEADERS = [
  OPERATOR_ASSERTION_HEADER,
  PROXY_ROLE_HEADER,
  PROXY_SCOPED_STACK_NAME_HEADER,
  PROXY_SCOPED_STACK_ACTIONS_HEADER,
  PROXY_SCOPED_NODE_ACTIONS_HEADER,
] as const;

const HEADER_LINE = new RegExp(
  `((?:${DERIVED_HEADERS.map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})["']?\\s*[:=]\\s*["']?)([^\\s,;"'}]+)`,
  'gi',
);

const COMPACT_JWS = /(?<![A-Za-z0-9_-])[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}(?![A-Za-z0-9_-])/g;

export function redactOperatorProtocolText(value: unknown): string {
  const text = typeof value === 'string' ? value : String(value);
  return text
    .replace(HEADER_LINE, '$1[redacted]')
    .replace(COMPACT_JWS, '[redacted-operator-assertion]');
}

/**
 * Log a hub operator's administrative read.
 *
 * The existing audit middleware records mutations only. Reads on a node are new
 * volume, so this is a separate middleware gated on the operator principal: it
 * never touches a local user's reads. Fields keep the hub user in its own
 * columns; the local `user_id` column is not written at all.
 */
export const operatorReadAudit: RequestHandler = (req: Request, res: Response, next: NextFunction): void => {
  const principal = req.operatorPrincipal;
  const isRead = req.method === 'GET' || req.method === 'HEAD';
  const hubRead = !principal && isRead && (
    typeof req.operatorCorrelationId === 'string' || res.locals.operatorRefusal === true
  );
  if (!isRead || (!principal && !hubRead)) {
    next();
    return;
  }

  // Capture the path before the request enters the route's nested router.
  // Express rewrites req.url on the way in, so reading req.path in the finish
  // handler records the deepest mount's relative URL ("/api/") instead of the
  // route the client asked for.
  const apiPath = `/api${req.path}`;

  res.on('finish', () => {
    try {
      const operatorName = principal?.username ?? req.user?.username ?? 'unknown';
      const hubTokenId = !principal && req.proxyOperatorAssertion === true && req.apiTokenId
        ? String(req.apiTokenId)
        : null;
      DatabaseService.getInstance().insertAuditLog({
        timestamp: Date.now(),
        username: operatorName,
        method: req.method,
        path: apiPath,
        status_code: res.statusCode,
        node_id: req.nodeId > 0 ? req.nodeId : null,
        ip_address: req.ip || '',
        summary: principal
          ? 'Operator read'
          : (typeof res.locals.auditSummary === 'string' ? res.locals.auditSummary : 'Operator read refused'),
        // A node row names the hub instance and the operator; the hub's own row
        // keeps the person in `username` and only the signed correlation id, so
        // the two rows pair without inventing a local operator identity.
        acting_as: principal ? `hub:${principal.hubInstanceId}` : null,
        operator_username: principal?.username ?? null,
        operator_id: principal ? String(principal.userId) : null,
        operator_hub_instance: principal?.hubInstanceId ?? null,
        correlation_id: principal?.correlationId ?? req.operatorCorrelationId,
        // A version 2 token hop names the credential and the token row id on
        // both the hub and the node row. The hub also records the name it held
        // at the time; a later rename does not change the id.
        operator_credential: principal?.credential ?? (hubTokenId ? 'api_token' : null),
        operator_token_id: principal?.tokenId !== undefined && principal?.tokenId !== null
          ? String(principal.tokenId)
          : hubTokenId,
        operator_token_name: hubTokenId ? req.operatorTokenName ?? null : null,
      });
    } catch (error) {
      console.error('[OperatorAudit] Failed to write operator read:', error instanceof Error ? error.message : 'unknown');
    }
  });

  next();
};
