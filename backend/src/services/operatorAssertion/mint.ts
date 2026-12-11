import net from 'net';
import type { Request, Response } from 'express';
import { COOKIE_NAME } from '../../helpers/constants';
import { hasRelayedCallMarker } from '../license-headers';
import { DatabaseService } from '../DatabaseService';
import type { Node } from '../DatabaseService';
import type { ProxyTarget } from '../NodeRegistry';
import { CacheService } from '../CacheService';
import { probeTargetCapability } from '../../helpers/remoteCapabilities';
import type { RemoteCapabilityProbe } from '../../helpers/remoteCapabilities';
import {
  isOperatorGrantedTokenAdminRoute,
  isOperatorLocalSessionAdminRoute,
  isOperatorPersonOnlyAdminRoute,
  isOperatorSessionAdminRoute,
  OPERATOR_LOCAL_SESSION_REQUIRED_CODE,
  OPERATOR_LOCAL_SESSION_REQUIRED_MESSAGE,
  OPERATOR_PERSON_SESSION_REQUIRED_MESSAGE,
  OPERATOR_SESSION_REQUIRED_CODE,
  OPERATOR_SESSION_REQUIRED_MESSAGE,
} from '../../helpers/operatorSessionRoutes';
import { isApiTokenNodeAdministrationEnabled } from '../apiTokenNodeAdministration';
import { REMOTE_READ_FAILURE_HEADER } from '../../proxy/interactiveRemoteRead';
import {
  OP_ASSERTION_CAPABILITY,
  OP_ASSERTION_V2_CACHE_NAMESPACE,
  OP_ASSERTION_V2_CAPABILITY,
} from './capability';
import { buildClaimBinding, bodyRuleFor, forwardedUrlFor, OPERATOR_ASSERTION_BODY_LIMIT_BYTES } from './binding';
import { signOperatorAssertion } from './assertion';
import { HubOperatorKeyService } from './hubKey';
import { OperatorAssertionError, type OperatorAssertionClaims, type OperatorBodyRule } from './types';
import crypto from 'crypto';

/**
 * Hub-side minting.
 *
 * One predicate, one call site. The predicate is about the *credential*: a
 * cookie session belonging to a real hub user, or an API token an administrator
 * has explicitly enabled for node administration with a full-admin scope and a
 * live admin owner. Support, transport, audience, route and binding are separate
 * decisions layered on top, so a change to one cannot quietly widen who may
 * mint.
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
  | 'no_body_buffer'
  | 'token_missing'
  | 'token_flag_off'
  | 'token_scope'
  | 'token_owner'
  | 'not_gated_route'
  | 'person_only_route';

/** Which credential authorizes this hop. */
export type MintCredential =
  | { kind: 'session' }
  | { kind: 'api_token'; tokenId: number; tokenName: string };

export type MintPredicate =
  | { ok: true; user: { userId: number; username: string; role: string }; credential: MintCredential }
  | { ok: false; reason: MintRefusal };

/**
 * The token half of the minting predicate.
 *
 * Every clause is re-read from the token row and the owner row at mint time, so
 * a revoked or expired token, a cleared flag, a renamed token or a demoted owner
 * stops the next hop. A row that cannot be read refuses rather than falling back
 * to the token's scope or to the request's earlier auth result.
 */
function evaluateApiTokenMint(req: Request): MintPredicate {
  if (!isOperatorSessionAdminRoute(req.method, req.path)) {
    return { ok: false, reason: 'not_gated_route' };
  }
  // Person-only routes are outside the grant even when every other clause is
  // satisfied. Refuse them in the predicate as well as at the hub gate, so a
  // direct call cannot mint a version 2 assertion for a restore or a security
  // write.
  if (!isOperatorGrantedTokenAdminRoute(req.method, req.path)) {
    return { ok: false, reason: 'person_only_route' };
  }
  if (typeof req.apiTokenId !== 'number' || !Number.isSafeInteger(req.apiTokenId) || req.apiTokenId <= 0) {
    return { ok: false, reason: 'token_missing' };
  }

  let row;
  try {
    row = DatabaseService.getInstance().getApiTokenById(req.apiTokenId);
  } catch {
    return { ok: false, reason: 'token_missing' };
  }
  if (!row) return { ok: false, reason: 'token_missing' };
  if (row.revoked_at) return { ok: false, reason: 'token_missing' };
  if (row.expires_at && row.expires_at < Date.now()) return { ok: false, reason: 'token_missing' };
  if (row.scope !== 'full-admin') return { ok: false, reason: 'token_scope' };
  // A NULL or missing flag is off, never on.
  if (!isApiTokenNodeAdministrationEnabled(row)) return { ok: false, reason: 'token_flag_off' };

  let owner;
  try {
    owner = DatabaseService.getInstance().getUserById(row.user_id);
  } catch {
    return { ok: false, reason: 'token_owner' };
  }
  if (!owner || owner.role !== 'admin') return { ok: false, reason: 'token_owner' };

  return {
    ok: true,
    user: { userId: owner.id, username: owner.username, role: owner.role },
    credential: { kind: 'api_token', tokenId: row.id, tokenName: row.name },
  };
}

/**
 * The minting predicate from the design, asserted in one place.
 *
 * A cookie session is the baseline credential, not "a request arrived over
 * HTTP": a machine credential, a relayed call, a background call and an
 * unauthenticated request all fail. An API token is eligible only on the
 * `person-or-granted-token` subset of the administrative route table, with the
 * explicit flag, a full-admin scope and a live admin owner. A `person-only`
 * entry never mints, even for a granted token. The resolved principal is always
 * re-read here,
 * so a deleted or replaced account cannot be minted for from a stale request
 * object.
 */
export function evaluateMintPredicate(req: Request): MintPredicate {
  if (req.machineAuthScope) return { ok: false, reason: 'machine_credential' };
  if (req.hubBackgroundCall === true) return { ok: false, reason: 'background_call' };
  if (hasRelayedCallMarker(req.headers)) return { ok: false, reason: 'relayed_marker' };
  if (req.apiTokenScope) return evaluateApiTokenMint(req);
  if (req.authKind !== 'session-cookie') return { ok: false, reason: 'not_cookie_session' };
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
  return {
    ok: true,
    user: { userId: row.id, username: row.username, role: row.role },
    credential: { kind: 'session' },
  };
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

  const credential = predicate.credential;
  // The route predicate is the single decision point for version 2. A token
  // hop that was selected outside it (or a session hop marked version 2) is a
  // refusal, never a downgrade to a version 1 token assertion.
  if (credential.kind === 'api_token' && req.proxyOperatorAssertionVersion !== 2) return null;
  if (credential.kind === 'api_token' && !isOperatorGrantedTokenAdminRoute(req.method, req.path)) return null;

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
  if (credential.kind === 'api_token') {
    // A version 2 assertion always carries the credential kind and the row id.
    // `sub` stays the owner user id, so the person accountable is never lost.
    claims.cred = 'api_token';
    claims.token_id = String(credential.tokenId);
    req.operatorTokenName = credential.tokenName;
  }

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
 * How long a node's version 2 capability answer is reused. The answer is read
 * from the node's own /api/meta; a node that has just been upgraded can keep
 * answering "v1 only" until this window expires, which is why the refusal below
 * gives the operator a retry instruction rather than a generic failure.
 */
export const OPERATOR_ASSERTION_V2_CACHE_TTL_MS = 3 * 60 * 1000;

function v2SupportCacheKey(node: Node, target: ProxyTarget): string {
  const fingerprint = crypto.createHash('sha256')
    .update(`${target.apiUrl}|${target.trustedLoopback ? 'loopback' : 'network'}`)
    .digest('hex');
  return `${OP_ASSERTION_V2_CACHE_NAMESPACE}:${node.id}:${fingerprint}`;
}

/**
 * The node's answer for whether it can parse the version 2 claim set, cached for
 * the metadata TTL. An unreachable answer is never cached: an outage is not a
 * capability verdict.
 */
export async function probeOperatorAssertionV2Support(
  node: Node,
  target: ProxyTarget,
): Promise<RemoteCapabilityProbe> {
  const cache = CacheService.getInstance();
  const key = v2SupportCacheKey(node, target);
  const cached = cache.get<RemoteCapabilityProbe>(key);
  if (cached) return cached;
  const probe = await probeTargetCapability(target, OP_ASSERTION_V2_CAPABILITY);
  if (probe.kind !== 'unreachable') cache.set(key, probe, OPERATOR_ASSERTION_V2_CACHE_TTL_MS);
  return probe;
}

/** Test-only: forget cached version 2 capability answers. */
export function resetOperatorAssertionV2SupportCacheForTest(): void {
  CacheService.getInstance().invalidateNamespace(OP_ASSERTION_V2_CACHE_NAMESPACE);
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
  // An API token that passed the node-administration predicate is treated like
  // a person session here: its assertion carries the same body binding, so a
  // plain-HTTP proxy hop would expose it. A token that did not pass never
  // reaches this check.
  if (!req.user || req.machineAuthScope) return false;
  if (node.mode === 'pilot_agent' || isConfidentialOperatorTarget(target)) return false;
  return isOperatorSessionAdminRoute(req.method, req.path);
}

/**
 * Named refusal for a flagged token whose target cannot yet take a version 2
 * assertion. The capability answer is cached, so an operator who has just
 * upgraded the node can see this until the cache window expires.
 */
export const OPERATOR_ASSERTION_V2_UNAVAILABLE_CODE = 'OPERATOR_ASSERTION_V2_UNAVAILABLE';

export function operatorAssertionV2UnavailableMessage(nodeName: string): string {
  return `Remote node "${nodeName}" does not advertise operator-assertion-v2, or has no bound installation identity, so this API token's node administration cannot be delegated to it yet. A node that was just upgraded can be refused for up to three minutes while the capability answer is cached; retry after that, and if it persists upgrade the node or bind its installation identity.`;
}

export async function prepareOperatorAssertionHop(
  req: Request,
  res: Response,
  node: Node,
  target: ProxyTarget,
): Promise<boolean> {
  req.proxyOperatorAssertion = false;
  req.proxyOperatorAssertionVersion = undefined;
  const predicate = evaluateMintPredicate(req);
  if (!predicate.ok) {
    // A token that reached this point passed the gate, so a predicate failure
    // here means the row changed between the two reads (revoked, demoted,
    // expired or cleared). Refuse rather than let the hop fall back to the
    // machine credential on a route the token was selected for.
    if (req.apiTokenScope && isOperatorSessionAdminRoute(req.method, req.path)) {
      const localOnly = isOperatorLocalSessionAdminRoute(req.method, req.path);
      const personOnly = isOperatorPersonOnlyAdminRoute(req.method, req.path);
      res.status(403).json({
        error: localOnly
          ? OPERATOR_LOCAL_SESSION_REQUIRED_MESSAGE
          : personOnly
            ? OPERATOR_PERSON_SESSION_REQUIRED_MESSAGE
            : OPERATOR_SESSION_REQUIRED_MESSAGE,
        code: localOnly
          ? OPERATOR_LOCAL_SESSION_REQUIRED_CODE
          : OPERATOR_SESSION_REQUIRED_CODE,
      });
      return false;
    }
    return true;
  }

  if (predicate.credential.kind === 'api_token') {
    // The #2455 gate has already narrowed this to a flagged full-admin token on
    // a session-gated route. Version 2 is the only shape that may carry it.
    if (operatorSessionPlainHttpRefusal(req, node, target)) {
      res.setHeader(REMOTE_READ_FAILURE_HEADER, 'operator-tls-required');
      res.status(403).json({
        error: 'Operator administration of this node requires HTTPS. Use an HTTPS node URL or a Pilot tunnel.',
        code: 'OPERATOR_ASSERTION_TLS_REQUIRED',
      });
      return false;
    }
    if (!isConfidentialOperatorTarget(target)) {
      // A Pilot loopback target is confidential by construction; anything else
      // on a clear transport is refused above.
      res.setHeader(REMOTE_READ_FAILURE_HEADER, 'operator-tls-required');
      res.status(403).json({
        error: 'Operator administration of this node requires HTTPS. Use an HTTPS node URL or a Pilot tunnel.',
        code: 'OPERATOR_ASSERTION_TLS_REQUIRED',
      });
      return false;
    }
    if (!node.operator_installation_id) {
      res.setHeader(REMOTE_READ_FAILURE_HEADER, 'operator-v2-unavailable');
      res.locals.auditSummary = `Refused node administration: "${node.name}" has no bound installation identity (${OPERATOR_ASSERTION_V2_UNAVAILABLE_CODE})`;
      res.status(403).json({
        error: operatorAssertionV2UnavailableMessage(node.name),
        code: OPERATOR_ASSERTION_V2_UNAVAILABLE_CODE,
        retryable: true,
      });
      return false;
    }

    const probe = await probeOperatorAssertionV2Support(node, target);
    if (probe.kind === 'unreachable') {
      res.setHeader(REMOTE_READ_FAILURE_HEADER, 'unverified');
      res.status(503).json({
        error: `Remote node "${node.name}" did not answer its capability check for operator-assertion-v2. Check that it is online, then retry.`,
        code: probe.detail === 'transport_failure' ? 'remote_unreachable' : 'remote_unverified',
        retryable: true,
      });
      return false;
    }
    if (probe.kind === 'unsupported') {
      res.setHeader(REMOTE_READ_FAILURE_HEADER, 'operator-v2-unavailable');
      res.locals.auditSummary = `Refused node administration: "${node.name}" does not advertise operator-assertion-v2 (${OPERATOR_ASSERTION_V2_UNAVAILABLE_CODE})`;
      res.status(403).json({
        error: operatorAssertionV2UnavailableMessage(node.name),
        code: OPERATOR_ASSERTION_V2_UNAVAILABLE_CODE,
        retryable: true,
      });
      return false;
    }

    req.proxyOperatorAssertion = true;
    req.proxyOperatorAssertionVersion = 2;
    return true;
  }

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
  req.proxyOperatorAssertionVersion = 1;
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
