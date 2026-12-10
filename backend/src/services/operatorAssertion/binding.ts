import type { Request } from 'express';
import { hopPath } from '../../proxy/hopPath';
import { sha256Hex } from './crypto';
import { OperatorAssertionError, type OperatorAssertionClaims, type OperatorBodyRule } from './types';

/**
 * Request binding: what an assertion authorises, per surface.
 *
 * Reads bind method, path and query. Buffered JSON mutations additionally bind a
 * SHA-256 of the exact forwarded bytes. Streamed bodies bind the credential
 * channel and the request line only; that residual is stated in the PR and in
 * the operator docs rather than hidden.
 */

/**
 * The assertion body cap. It sits strictly inside the node's JSON parser limit
 * (100 KiB), so a body the hub hashed is always a body the node accepts. The
 * two move together or neither does.
 */
export const OPERATOR_ASSERTION_BODY_LIMIT_BYTES = 96 * 1024;

export function isReadMethod(method: string): boolean {
  return method === 'GET' || method === 'HEAD';
}

export function bodyRuleFor(method: string, contentType: string | undefined): OperatorBodyRule {
  if (isReadMethod(method)) return 'none';
  if (typeof contentType === 'string' && /^application\/(?:[a-z0-9.+-]*\+)?json\b/i.test(contentType.trim())) {
    return 'sha256';
  }
  return 'channel';
}

/** The exact path and query bytes this hop sends, with no decoding or normalisation. */
export function forwardedUrlFor(req: Request): string {
  // http-proxy sends `target.path + rewritten path`: a network proxy node
  // configured with a base path (https://host/sencho) receives /sencho/api/...,
  // so the signed URL must include it. A Pilot loopback target's pathname is
  // the bridge's secret base path, which the agent strips before the node sees
  // the request; signing it would make the node compare /api/... with
  // /<secret>/api/... and refuse. The rewritten path must be built from
  // `req.url` (which still carries the query at this point), exactly as
  // pathRewrite will build it.
  const rewritten = hopPath(req.url, req);
  let base = '';
  if (req.proxyTarget && !req.proxyTarget.trustedLoopback) {
    try {
      const pathname = new URL(req.proxyTarget.apiUrl).pathname.replace(/\/+$/, '');
      if (pathname !== '' && pathname !== '/') base = pathname;
    } catch {
      // A malformed target is refused before a hop is created; no base path.
    }
  }
  if (!base) return rewritten;
  const [pathname, ...query] = rewritten.split('?');
  const joined = `${base}${pathname}`.replace(/\/+/g, '/');
  return query.length > 0 ? `${joined}?${query.join('?')}` : joined;
}

export interface ClaimBinding {
  htm: string;
  htu: string;
  body_rule: OperatorBodyRule;
  body_sha256: string | null;
}

/** Build the binding fields the hub signs for a hop. */
export function buildClaimBinding(
  method: string,
  forwardedUrl: string,
  bodyRule: OperatorBodyRule,
  rawBody: Buffer | undefined,
): ClaimBinding {
  if (bodyRule === 'sha256') {
    if (!rawBody) {
      throw new Error('a hashed body rule requires the buffered body');
    }
    return { htm: method, htu: forwardedUrl, body_rule: bodyRule, body_sha256: sha256Hex(rawBody) };
  }
  return { htm: method, htu: forwardedUrl, body_rule: bodyRule, body_sha256: null };
}

/**
 * Compare the signed binding against the request the node actually received.
 *
 * `req.originalUrl` is used verbatim: Express routing is case-insensitive and
 * `req.path` has already dropped the query, so either would let a re-encoded or
 * differently-cased request satisfy a signature that named another one.
 */
export function verifyClaimBinding(claims: OperatorAssertionClaims, req: Request): void {
  if (claims.htm !== req.method) {
    throw new OperatorAssertionError('bad_method', 'assertion method does not match the request');
  }
  if (claims.htu !== req.originalUrl) {
    throw new OperatorAssertionError('bad_path', 'assertion path does not match the request');
  }

  if (claims.body_rule === 'none') {
    if (!isReadMethod(req.method)) {
      throw new OperatorAssertionError('bad_body', 'a read binding cannot authorise a mutating request');
    }
    return;
  }

  if (claims.body_rule === 'sha256') {
    if (isReadMethod(req.method)) {
      throw new OperatorAssertionError('bad_body', 'a hashed binding cannot authorise a read');
    }
    // The node's JSON parser records the bytes it received before this runs. A
    // missing buffer is a refusal unless the request declares no body at all:
    // body-parser does not invoke its verify callback for an empty payload, and
    // an empty mutation still has the fixed hash of zero bytes.
    let rawBody = req.rawBody;
    if (!rawBody) {
      const declaredLength = req.headers['content-length'];
      const declaresEmpty = (declaredLength === '0' || declaredLength === undefined)
        && req.headers['transfer-encoding'] === undefined;
      if (!declaresEmpty) {
        throw new OperatorAssertionError('bad_body', 'the request body was not buffered for binding');
      }
      rawBody = Buffer.alloc(0);
    }
    if (rawBody.length > OPERATOR_ASSERTION_BODY_LIMIT_BYTES) {
      throw new OperatorAssertionError('bad_body', 'the request body exceeds the assertion body cap');
    }
    if (sha256Hex(rawBody) !== claims.body_sha256) {
      throw new OperatorAssertionError('bad_body', 'assertion body digest does not match the request');
    }
    return;
  }

  // `channel`: method, path, query, jti and the credential channel are bound;
  // the body is authenticated by the transport, not the assertion. That is the
  // documented residual for streamed bodies (restore, snapshot apply, uploads).
  if (isReadMethod(req.method)) {
    throw new OperatorAssertionError('bad_body', 'a streamed binding cannot authorise a read');
  }
}
