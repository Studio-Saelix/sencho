import net from 'net';
import type { Request, Response } from 'express';
import { COOKIE_NAME } from '../../helpers/constants';
import { hasRelayedCallMarker } from '../license-headers';
import { DatabaseService } from '../DatabaseService';
import type { Node } from '../DatabaseService';
import type { ProxyTarget } from '../NodeRegistry';
import { probeTargetCapability } from '../../helpers/remoteCapabilities';
import { isOperatorSessionAdminRoute } from '../../helpers/operatorSessionRoutes';
import { OP_ASSERTION_CAPABILITY } from './capability';
import { buildClaimBinding, bodyRuleFor, forwardedUrlFor, OPERATOR_ASSERTION_BODY_LIMIT_BYTES } from './binding';
import { signOperatorAssertion } from './assertion';
import { HubOperatorKeyService } from './hubKey';
import { OperatorAssertionError, type OperatorAssertionClaims, type OperatorBodyRule } from './types';
import crypto from 'crypto';

/**
 * Hub-side minting.
 *
 * One predicate, one call site. The predicate is about the *credential*: a
 * cookie session belonging to a real hub user, and nothing else. Support,
 * transport, audience and binding are separate decisions layered on top, so a
 * change to one cannot quietly widen who may mint.
 */

export type MintRefusal =
  | 'not_cookie_session'
  | 'api_token'
  | 'machine_credential'
  | 'background_call'
  | 'relayed_marker'
  | 'no_hub_user'
  | 'not_a_remote_node'
  | 'no_installation_identity'
  | 'unsupported_node'
  | 'insecure_transport'
  | 'no_body_buffer';

export type MintPredicate =
  | { ok: true; user: { userId: number; username: string; role: string } }
  | { ok: false; reason: MintRefusal };

/**
 * The minting predicate from the design, asserted in one place.
 *
 * A cookie session is required by credential kind, not by "a token arrived over
 * HTTP": an API token, a machine credential, a relayed call, a background call
 * and an unauthenticated request all fail, so no long-lived credential can ever
 * become operator authority. The resolved principal must still be a hub user
 * row, re-read here so a deleted or replaced account cannot be minted for from
 * a stale request object.
 */
export function evaluateMintPredicate(req: Request): MintPredicate {
  if (req.authKind !== 'session-cookie') return { ok: false, reason: 'not_cookie_session' };
  if (req.apiTokenScope) return { ok: false, reason: 'api_token' };
  if (req.machineAuthScope) return { ok: false, reason: 'machine_credential' };
  if (req.hubBackgroundCall === true) return { ok: false, reason: 'background_call' };
  if (hasRelayedCallMarker(req.headers)) return { ok: false, reason: 'relayed_marker' };
  if (!req.user || req.user.principalType === 'hub_operator' || req.user.userId <= 0) {
    return { ok: false, reason: 'no_hub_user' };
  }
  // The cookie must be the credential that authenticated, not merely be
  // present beside a bearer token.
  if (!req.cookies?.[COOKIE_NAME]) return { ok: false, reason: 'not_cookie_session' };

  const row = DatabaseService.getInstance().getUserById(req.user.userId);
  if (!row || row.username !== req.user.username) {
    return { ok: false, reason: 'no_hub_user' };
  }
  return { ok: true, user: { userId: row.id, username: row.username, role: row.role } };
}

const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9._:-]{8,128}$/;

/**
 * The idempotency key for a mutating hop.
 *
 * A client (or a hub retry) may name one with `Idempotency-Key`; it is reused
 * across attempts while `jti` stays fresh. An absent or malformed value gets a
 * random key, which makes that request independent rather than failing it: the
 * key only improves retry behaviour and never grants authority.
 */
function idempotencyKeyFor(req: Request, bodyRule: OperatorBodyRule): string | null {
  if (bodyRule === 'none') return null;
  if (req.operatorIdempotencyKey) return req.operatorIdempotencyKey;
  const raw = req.headers['idempotency-key'];
  const value = Array.isArray(raw) ? raw[0] : raw;
  const candidate = typeof value === 'string' ? value.trim() : '';
  const key = IDEMPOTENCY_KEY_PATTERN.test(candidate) ? candidate : crypto.randomUUID();
  req.operatorIdempotencyKey = key;
  return key;
}

export interface MintedAssertion {
  token: string;
  claims: OperatorAssertionClaims;
}

/**
 * Mint for one hop. Returns null when any condition is not met; callers never
 * fall back to an unsigned role header on a path that expected an assertion.
 */
export function mintOperatorAssertion(
  req: Request,
  binding: { method: string; forwardedUrl: string; bodyRule: OperatorBodyRule; rawBody?: Buffer },
): MintedAssertion | null {
  if (req.proxyOperatorAssertion !== true) return null;
  const predicate = evaluateMintPredicate(req);
  if (!predicate.ok) return null;

  const db = DatabaseService.getInstance();
  const node = db.getNode(req.nodeId);
  if (!node || node.type !== 'remote') return null;
  // A pending identity means a node presented a changed value and no operator
  // has confirmed it. Minting stays stopped for that node.
  if (node.operator_pending_installation_id) return null;
  const audience = node.operator_installation_id;
  if (!audience) return null;

  let claimBinding;
  try {
    claimBinding = buildClaimBinding(binding.method, binding.forwardedUrl, binding.bodyRule, binding.rawBody);
  } catch {
    return null;
  }

  const keyService = HubOperatorKeyService.getInstance();
  const material = keyService.getSigningMaterial();
  const now = Math.floor(Date.now() / 1000);
  const role = req.proxyElevatedRole ?? predicate.user.role;
  const stackEvidence = req.proxyScopedStackEvidence && req.proxyScopedStackEvidence.actions.length > 0
    ? [{
        stack: req.proxyScopedStackEvidence.stackName,
        actions: [...req.proxyScopedStackEvidence.actions],
      }]
    : [];
  const nodeEvidence = req.proxyScopedNodeEvidence ? [...req.proxyScopedNodeEvidence] : [];

  const claims: OperatorAssertionClaims = {
    iss: keyService.getInstanceId(),
    kid: material.kid,
    aud: audience,
    sub: String(predicate.user.userId),
    username: predicate.user.username,
    role: role as OperatorAssertionClaims['role'],
    stack_evidence: stackEvidence,
    node_evidence: nodeEvidence,
    htm: claimBinding.htm,
    htu: claimBinding.htu,
    body_rule: claimBinding.body_rule,
    body_sha256: claimBinding.body_sha256,
    idem: idempotencyKeyFor(req, claimBinding.body_rule),
    jti: crypto.randomUUID(),
    iat: now,
    exp: now + 60,
    corr: crypto.randomUUID(),
  };

  let token: string;
  try {
    token = signOperatorAssertion(claims, material.privateKeyPem);
  } catch {
    return null;
  }
  req.operatorCorrelationId = claims.corr;
  return { token, claims };
}

/**
 * The support half of the gate: should this hop carry an assertion at all?
 *
 * The capability probe is the mixed-fleet rule. A node that does not advertise
 * support is left alone (it keeps its own version's behaviour), and nothing
 * falls back to restoring forwarded-role authority. The transport rule is
 * checked too: an assertion-bearing proxy hop requires TLS, while a Pilot rides
 * the authenticated tunnel and is allowed.
 */
const supportCache = new Map<string, { supported: boolean; at: number }>();
const SUPPORT_CACHE_TTL_MS = 60_000;

function supportCacheKey(node: Node, target: ProxyTarget): string {
  return `${node.id}:${target.apiUrl}:${target.trustedLoopback ? 'loopback' : 'network'}`;
}

export async function supportsOperatorAssertion(node: Node, target: ProxyTarget): Promise<boolean> {
  const key = supportCacheKey(node, target);
  const cached = supportCache.get(key);
  if (cached && Date.now() - cached.at < SUPPORT_CACHE_TTL_MS) return cached.supported;

  const probe = await probeTargetCapability(target, OP_ASSERTION_CAPABILITY);
  const supported = probe.kind === 'supported';
  supportCache.set(key, { supported, at: Date.now() });
  return supported;
}

/** Test-only: forget cached capability answers. */
export function resetOperatorAssertionSupportCacheForTest(): void {
  supportCache.clear();
}

/**
 * Whether the hop's transport protects the assertion. HTTPS/WSS is the network
 * rule; a Pilot loopback and a loopback proxy target are local and carry no
 * network transit, the same trust boundary as the bridge.
 *
 * Loopback is matched as a literal, never by resolving the name here: this
 * predicate runs per hop from two gates, and a check-then-connect DNS decision
 * would add latency and a rebinding window. A hostname such as
 * `127.0.0.1.nip.io` is not a loopback literal and is refused as a network
 * target.
 */
export function isConfidentialOperatorTarget(target: ProxyTarget): boolean {
  const protocol = target.apiUrl.slice(0, target.apiUrl.indexOf(':')).toLowerCase();
  if (protocol === 'https' || protocol === 'wss' || target.trustedLoopback) return true;
  try {
    const host = new URL(target.apiUrl).hostname.toLowerCase();
    // Node keeps the brackets on an IPv6 hostname: new URL('http://[::1]').hostname === '[::1]'.
    const literal = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
    if (literal === 'localhost' || literal === '::1') return true;
    return net.isIP(literal) === 4 && literal.startsWith('127.');
  } catch {
    return false;
  }
}

/**
 * Whether this is a person's session-gated administration hop to a network
 * proxy node over plain HTTP. Such a hop cannot carry an assertion, so the
 * gateway refuses it with a TLS-specific code instead of letting the node answer
 * a generic SESSION_REQUIRED. Shared by the dispatch gate and the legacy-node
 * gate.
 */
export function operatorSessionPlainHttpRefusal(req: Request, node: Node, target: ProxyTarget): boolean {
  if (!req.user || req.apiTokenScope || req.machineAuthScope) return false;
  if (node.mode === 'pilot_agent' || isConfidentialOperatorTarget(target)) return false;
  return isOperatorSessionAdminRoute(req.method, req.path);
}

export async function prepareOperatorAssertionHop(
  req: Request,
  res: Response,
  node: Node,
  target: ProxyTarget,
): Promise<boolean> {
  req.proxyOperatorAssertion = false;
  const predicate = evaluateMintPredicate(req);
  if (!predicate.ok) return true;
  if (operatorSessionPlainHttpRefusal(req, node, target)) {
    res.status(403).json({
      error: 'Operator administration of this node requires HTTPS. Use an HTTPS node URL or a Pilot tunnel.',
      code: 'OPERATOR_ASSERTION_TLS_REQUIRED',
    });
    return false;
  }
  if (!isConfidentialOperatorTarget(target)) return true;
  if (!node.operator_installation_id) return true;

  const supported = await supportsOperatorAssertion(node, target);
  if (!supported) return true;
  req.proxyOperatorAssertion = true;
  return true;
}

/** The body rule this hop would carry. Exported so the proxy gate buffers exactly when minting will hash. */
export function hopBodyRule(req: Request): OperatorBodyRule {
  return bodyRuleFor(req.method, req.headers['content-type'] as string | undefined);
}

/** The exact forwarded URL the assertion will name. */
export function hopForwardedUrl(req: Request): string {
  return forwardedUrlFor(req);
}

/**
 * Refuse a declared body larger than the assertion cap before reading it.
 *
 * The streaming buffer also refuses at the cap, but a declared length can be
 * rejected without allocating. Both paths answer 413; a breach is never a
 * fallback to an unhashed body.
 */
export function refuseOversizedOperatorBody(req: Request, res: Response): boolean {
  if (req.proxyOperatorAssertion !== true || hopBodyRule(req) !== 'sha256') return false;
  const raw = req.headers['content-length'];
  const declared = typeof raw === 'string' ? Number(raw) : NaN;
  if (!Number.isFinite(declared) || declared <= OPERATOR_ASSERTION_BODY_LIMIT_BYTES) return false;
  res.status(413).json({
    error: 'Request body too large for operator authorization',
    code: 'entity_too_large',
  });
  return true;
}

export { OperatorAssertionError };
