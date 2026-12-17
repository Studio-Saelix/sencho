import express, { type Request, type Response, type NextFunction, type RequestHandler } from 'express';
import { NodeRegistry } from '../services/NodeRegistry';
import { isProxyExemptPath } from '../helpers/proxyExemptPaths';
import { resolveNodeId } from '../helpers/resolveNodeId';
import { GITOPS_HOOK_INGEST_RE, GITOPS_HOOK_INTERNAL_RE } from '../helpers/routePatterns';
import { SYNC_BODY_LIMIT, SYNC_ERROR_CODES, SYNC_PATH_PREFIX } from '../services/fleetSyncConstants';
import { PROVIDER_WEBHOOK_BODY_LIMIT } from '../services/gitops/providerWebhooks/types';
import { FLEET_SNAPSHOT_APPLY_BODY_LIMIT } from '../utils/snapshot-capture';

// `rawBody` is part of the Express.Request augmentation (see types/express.ts);
// the cast is required because body-parser's `verify` signature types `req` as
// Node's IncomingMessage, not Express's Request.
function jsonWithRawBody(limit?: string | number): RequestHandler {
  return express.json({
    ...(limit === undefined ? {} : { limit }),
    verify: (req, _res, buf) => {
      (req as unknown as Request).rawBody = buf;
    },
  });
}

const jsonParser = jsonWithRawBody();

// Invoke only after the proxy has selected a capable hub-owned POST handler.
// Passthrough requests must retain their unread stream, including older nodes.
export const hubImageUpdateJsonParser = jsonWithRawBody();

// Larger-limit parser for the fleet sync receive endpoint. A control instance
// can push up to MAX_SYNC_ROWS rows in a single payload; the default 100 KB
// limit is too tight for that.
const fleetSyncJsonParser = jsonWithRawBody(SYNC_BODY_LIMIT);

// Combined compose.yaml + .env restore payload; sized for two snapshot files.
const fleetSnapshotApplyJsonParser = jsonWithRawBody(FLEET_SNAPSHOT_APPLY_BODY_LIMIT);

const FLEET_SNAPSHOT_APPLY_PATH = /^\/api\/stacks\/[^/]+\/fleet-snapshot-apply$/;

// A Git-managed Blueprint apply carries its compose file (up to 96 KiB) and its
// environment files (up to 128 KiB together) base64-encoded in one body. Scoped
// to that one route; every other body keeps the default limit.
const BLUEPRINT_APPLY_LOCAL_PATH = '/api/blueprints/apply-local';
const BLUEPRINT_APPLY_LOCAL_BODY_LIMIT = '512kb';
const blueprintApplyLocalJsonParser = jsonWithRawBody(BLUEPRINT_APPLY_LOCAL_BODY_LIMIT);

function isGitProviderHookJsonPath(path: string): boolean {
  const stripped = path.startsWith('/api') ? path.slice(4) : path;
  return GITOPS_HOOK_INGEST_RE.test(stripped) || GITOPS_HOOK_INTERNAL_RE.test(stripped);
}

const gitProviderHookJsonParser = jsonWithRawBody(PROVIDER_WEBHOOK_BODY_LIMIT);

/**
 * Parse JSON on local requests but preserve the raw stream for remote proxy
 * forwarding.
 *
 * `express.json()` drains the IncomingMessage into `req.body`. `http-proxy`
 * then tries to pipe the already-ended stream to the upstream Sencho; Node
 * schedules the destination `.end()` on `process.nextTick`, which fires before
 * the `proxyReq` socket event, so any attempt to write the body later errors
 * with "write after end" and the request hangs. Skipping JSON parsing for
 * remote-targeted `/api/` paths keeps the stream intact.
 *
 * The target node is resolved via `resolveNodeId` (header, then `?nodeId=`,
 * then the default node) rather than only the header, so this bypass agrees
 * with `nodeContextMiddleware` on every proxyable `/api/` request, not just
 * header-targeted ones. A proxy-exempt path is always parsed here and needs no
 * node lookup.
 */
export const conditionalJsonParser: RequestHandler = (req: Request, res: Response, next: NextFunction): void => {
  // The node is looked up only for a request that could be proxied: a path
  // served on this instance whatever node it names (the sealed secret routes
  // among them) must not depend on reading the default node's record.
  if (req.path.startsWith('/api/') && !isProxyExemptPath(req.path)
    && NodeRegistry.getInstance().getNode(resolveNodeId(req))?.type === 'remote') {
    next();
    return;
  }
  // Fleet sync receive endpoint accepts larger payloads (up to MAX_SYNC_ROWS).
  // The 100 KB default would 413 long before the row-count check runs. Translate
  // body-parser's PayloadTooLargeError into a structured response with a
  // sync-specific code so the control's retry logic can distinguish it from
  // generic 413s.
  if (req.path.startsWith(SYNC_PATH_PREFIX)) {
    fleetSyncJsonParser(req, res, (err?: unknown) => {
      if (err && (err as { type?: string })?.type === 'entity.too.large') {
        res.status(413).json({
          error: 'Sync payload too large. Reduce policy or suppression count and retry.',
          code: SYNC_ERROR_CODES.payloadTooLarge,
        });
        return;
      }
      next(err);
    });
    return;
  }
  if (FLEET_SNAPSHOT_APPLY_PATH.test(req.path)) {
    fleetSnapshotApplyJsonParser(req, res, next);
    return;
  }
  if (req.method === 'POST' && req.path === BLUEPRINT_APPLY_LOCAL_PATH) {
    blueprintApplyLocalJsonParser(req, res, next);
    return;
  }
  if (isGitProviderHookJsonPath(req.path)) {
    gitProviderHookJsonParser(req, res, (err?: unknown) => {
      if (err && (err as { type?: string })?.type === 'entity.too.large') {
        res.status(413).json({ error: 'Payload too large' });
        return;
      }
      next(err);
    });
    return;
  }
  jsonParser(req, res, next);
};
