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
  if (!principal || (req.method !== 'GET' && req.method !== 'HEAD')) {
    next();
    return;
  }

  res.on('finish', () => {
    try {
      DatabaseService.getInstance().insertAuditLog({
        timestamp: Date.now(),
        username: principal.username,
        method: req.method,
        path: `/api${req.path}`,
        status_code: res.statusCode,
        node_id: req.nodeId > 0 ? req.nodeId : null,
        ip_address: req.ip || '',
        summary: 'Operator read',
        acting_as: `hub:${principal.hubInstanceId}`,
        operator_username: principal.username,
        operator_id: String(principal.userId),
        operator_hub_instance: principal.hubInstanceId,
        correlation_id: principal.correlationId,
      });
    } catch (error) {
      console.error('[OperatorAudit] Failed to write operator read:', error instanceof Error ? error.message : 'unknown');
    }
  });

  next();
};
