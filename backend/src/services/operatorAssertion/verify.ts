import type { Request } from 'express';
import { isDebugEnabled } from '../../utils/debug';
import { sanitizeForLog } from '../../utils/safeLog';
import { isPermissionAction } from '../../middleware/permissions';
import {
  PROXY_ROLE_HEADER,
  PROXY_SCOPED_NODE_ACTIONS_HEADER,
  PROXY_SCOPED_STACK_ACTIONS_HEADER,
  PROXY_SCOPED_STACK_NAME_HEADER,
  splitProxyRoleHeader,
} from '../license-headers';
import { parseScopedNodeActionsHeader } from '../../helpers/remoteRouteAuth';
import { parseScopedStackActionsHeader } from '../../helpers/stackRouteAuth';
import { checkAssertionLifetime, verifyOperatorAssertionSignature } from './assertion';
import { verifyClaimBinding } from './binding';
import { NodeInstallationIdentity, NodeOperatorKeyring } from './nodeIdentity';
import { getOperatorJtiStore } from './jtiStore';
import { getActiveCapabilities } from '../CapabilityRegistry';
import { OP_ASSERTION_V2_CAPABILITY } from './capability';
import {
  OPERATOR_ASSERTION_HEADER,
  OPERATOR_USER_ID,
  OperatorAssertionError,
  type HubOperatorIdentity,
  type OperatorAssertionClaims,
  type OperatorAssertionFailure,
} from './types';

/**
 * Node-side verification.
 *
 * The caller (authMiddleware) has already established that this request
 * authenticated as the node's own machine credential. This module refuses in
 * every other case, and when it refuses it never falls through to another
 * principal: there is no unsigned fallback, no background default and no local
 * session adoption.
 */

export type OperatorHeaderRead =
  | { kind: 'absent' }
  | { kind: 'present'; token: string }
  | { kind: 'invalid'; reason: 'duplicate' | 'joined' | 'whitespace' | 'empty' | 'not_string' };

/**
 * Read the assertion header strictly.
 *
 * Node collapses duplicate headers into a comma-joined string, so an array, a
 * comma or any whitespace is a refusal rather than a value to trim: a sender
 * that produced two assertions, or a proxy that joined them, is not one the
 * node can bind.
 */
export function readOperatorAssertionHeader(req: Request): OperatorHeaderRead {
  const raw = req.headers[OPERATOR_ASSERTION_HEADER];
  if (raw === undefined) return { kind: 'absent' };
  if (Array.isArray(raw)) return { kind: 'invalid', reason: 'duplicate' };
  if (typeof raw !== 'string') return { kind: 'invalid', reason: 'not_string' };
  if (raw.length === 0) return { kind: 'invalid', reason: 'empty' };
  if (raw.includes(',')) return { kind: 'invalid', reason: 'joined' };
  // Control characters and any whitespace, including a stray space or newline.
  if (/\s/.test(raw)) return { kind: 'invalid', reason: 'whitespace' };
  return { kind: 'present', token: raw };
}

export interface OperatorVerificationSuccess {
  ok: true;
  claims: OperatorAssertionClaims;
  principal: HubOperatorIdentity;
}

export interface OperatorVerificationRefusal {
  ok: false;
  status: 403 | 503;
  code: 'OPERATOR_ASSERTION_REJECTED' | 'OPERATOR_ASSERTION_PRESSURE';
  reason: OperatorAssertionFailure;
}

export type OperatorVerification = OperatorVerificationSuccess | OperatorVerificationRefusal;

function refuse(reason: OperatorAssertionFailure, status: 403 | 503 = 403): OperatorVerificationRefusal {
  return {
    ok: false,
    status,
    code: status === 503 ? 'OPERATOR_ASSERTION_PRESSURE' : 'OPERATOR_ASSERTION_REJECTED',
    reason,
  };
}

function asFailure(error: unknown): OperatorAssertionFailure {
  return error instanceof OperatorAssertionError ? error.reason : 'malformed';
}

/**
 * Consistency check between the assertion and the role/evidence headers the
 * same hop carries. The assertion is authoritative: a header may restate it,
 * never raise it. A mismatch is a refusal, not a correction.
 */
function assertHeadersAgree(req: Request, claims: OperatorAssertionClaims): void {
  const roleHeader = req.headers[PROXY_ROLE_HEADER];
  const roleValue = Array.isArray(roleHeader) ? roleHeader.join(',') : roleHeader;
  if (roleValue !== undefined) {
    const { role, carriesNodeEvidence } = splitProxyRoleHeader(roleValue);
    if (role !== claims.role) {
      throw new OperatorAssertionError('role_mismatch', 'assertion role does not match the role header');
    }
    if (carriesNodeEvidence !== (claims.node_evidence.length > 0)) {
      throw new OperatorAssertionError('evidence_mismatch', 'assertion node evidence does not match the role marker');
    }
  }

  const stackNameRaw = req.headers[PROXY_SCOPED_STACK_NAME_HEADER];
  const stackActionsRaw = req.headers[PROXY_SCOPED_STACK_ACTIONS_HEADER];
  // The hub always writes the stack-name header when it stashed evidence, even
  // when the scoped action set is empty; a node treats an empty action list as
  // "no evidence", and so does this check.
  const usableStackHeader = typeof stackNameRaw === 'string' && stackNameRaw.trim() !== ''
    && typeof stackActionsRaw === 'string' && stackActionsRaw.trim() !== '';
  const hasStackHeader = stackNameRaw !== undefined || stackActionsRaw !== undefined;
  const claimStack = claims.stack_evidence[0];
  if (hasStackHeader) {
    if (!claimStack) {
      if (usableStackHeader) {
        throw new OperatorAssertionError('evidence_mismatch', 'stack evidence header has no matching claim');
      }
    } else {
      if (!usableStackHeader) {
        throw new OperatorAssertionError('evidence_mismatch', 'stack evidence header is incomplete');
      }
      const headerActions = parseScopedStackActionsHeader(stackActionsRaw as string);
      const claimActions = new Set(claimStack.actions);
      if (
        stackNameRaw !== claimStack.stack
        || !headerActions
        || headerActions.length !== claimActions.size
        || headerActions.some((action) => !claimActions.has(action))
      ) {
        throw new OperatorAssertionError('evidence_mismatch', 'stack evidence header does not match the assertion');
      }
    }
  } else if (claimStack) {
    throw new OperatorAssertionError('evidence_mismatch', 'assertion carries stack evidence the request does not');
  }

  const nodeActionsRaw = req.headers[PROXY_SCOPED_NODE_ACTIONS_HEADER];
  const usableNodeHeader = typeof nodeActionsRaw === 'string' && nodeActionsRaw.trim() !== '';
  if (usableNodeHeader) {
    const actions = parseScopedNodeActionsHeader(nodeActionsRaw);
    const claimSet = new Set(claims.node_evidence);
    if (
      !actions
      || actions.length !== claimSet.size
      || actions.some((action) => !claimSet.has(action))
    ) {
      throw new OperatorAssertionError('evidence_mismatch', 'node evidence header does not match the assertion');
    }
  } else if (claims.node_evidence.length > 0) {
    throw new OperatorAssertionError('evidence_mismatch', 'assertion carries node evidence the request does not');
  }
}

/** Build the principal the rest of the request uses. */
export function applyOperatorPrincipal(req: Request, claims: OperatorAssertionClaims): HubOperatorIdentity {
  const hubUserId = Number(claims.sub);
  if (!Number.isSafeInteger(hubUserId) || hubUserId <= 0) {
    throw new OperatorAssertionError('bad_claims', 'subject is not a hub user id');
  }
  const credential = claims.cred ?? 'session';
  const tokenId = credential === 'api_token' && claims.token_id ? Number(claims.token_id) : null;
  if (credential === 'api_token' && (!Number.isSafeInteger(tokenId) || (tokenId as number) <= 0)) {
    throw new OperatorAssertionError('bad_claims', 'token id is not a token row id');
  }

  req.user = {
    username: claims.username,
    role: claims.role,
    // Never 0: 0 is the machine marker. A negative value makes every local
    // table lookup keyed by user id miss, so the operator sees no local grants.
    userId: OPERATOR_USER_ID,
    principalType: 'hub_operator',
  };
  const principal: HubOperatorIdentity = {
    hubInstanceId: claims.iss,
    userId: hubUserId,
    username: claims.username,
    keyId: claims.kid,
    jti: claims.jti,
    correlationId: claims.corr,
    credential,
    tokenId,
  };
  req.operatorPrincipal = principal;
  req.operatorCorrelationId = claims.corr;
  req.operatorIdempotencyKey = claims.idem;
  req.operatorIdempotencyDigest = claims.body_sha256 ?? claims.body_rule;
  // A person who arrived on a node credential is not a machine principal.
  req.machineAuthScope = undefined;
  req.hubBackgroundCall = false;

  if (claims.stack_evidence.length > 0) {
    const first = claims.stack_evidence[0];
    const actions = first.actions.filter(isPermissionAction);
    req.scopedStackEvidence = { stackName: first.stack, actions: new Set(actions) };
  } else {
    req.scopedStackEvidence = undefined;
  }
  req.scopedNodeEvidence = claims.node_evidence.length > 0
    ? new Set(claims.node_evidence.filter(isPermissionAction))
    : undefined;

  return principal;
}

/**
 * Verify one inbound assertion. The request must already be authenticated with
 * this node's machine credential; that precondition is the caller's.
 */
export function verifyInboundOperatorAssertion(req: Request, token: string, nowMs = Date.now()): OperatorVerification {
  const keyring = NodeOperatorKeyring.getInstance();
  const installationId = NodeInstallationIdentity.getInstance().getInstallationId();

  let claims: OperatorAssertionClaims;
  try {
    // Signature, key id, fixed header and claim set, then the issuer carried by
    // the pinned key. An unknown kid never falls back to trying other keys.
    ({ claims } = verifyOperatorAssertionSignature(token, (kid) => {
      const pinState = keyring.getPinState(kid, nowMs);
      if (pinState === 'retired') {
        // Named separately from an unknown id so an operator can tell a
        // retirement gap from a malformed or foreign assertion.
        throw new OperatorAssertionError('retired_key', 'assertion key id is retired');
      }
      return pinState === 'ok' ? keyring.getPin(kid, nowMs) : null;
    }));
  } catch (error) {
    return refuse(asFailure(error));
  }

  try {
    if (claims.aud !== installationId) {
      throw new OperatorAssertionError('wrong_audience', 'assertion audience is another node');
    }
    // A token assertion is version 2 by shape. This node accepts it only while
    // it advertises the capability it told the hub about. A node that has it
    // switched off refuses rather than acting on a shape it did not advertise.
    if (claims.cred === 'api_token'
      && !getActiveCapabilities().includes(OP_ASSERTION_V2_CAPABILITY)) {
      throw new OperatorAssertionError('bad_claims', 'node does not advertise operator-assertion-v2');
    }
    checkAssertionLifetime(claims, nowMs);

    // GET and HEAD are idempotent and exempt from consumption; the method, path
    // and lifetime binding still apply to them.
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      const outcome = getOperatorJtiStore().consume(claims.jti, nowMs);
      if (outcome === 'replay') throw new OperatorAssertionError('replayed', 'assertion id was already consumed');
      if (outcome === 'pressure') return refuse('store_pressure', 503);
    }

    verifyClaimBinding(claims, req);
    assertHeadersAgree(req, claims);

    const principal = applyOperatorPrincipal(req, claims);
    if (isDebugEnabled()) {
      console.log(
        '[OperatorAssertion:diag] accepted',
        sanitizeForLog(claims.htm),
        sanitizeForLog(claims.htu),
        'role:', sanitizeForLog(claims.role),
        'hub:', sanitizeForLog(claims.iss),
        'corr:', sanitizeForLog(claims.corr),
      );
    }
    return { ok: true, claims, principal };
  } catch (error) {
    const reason = asFailure(error);
    if (isDebugEnabled()) {
      console.warn('[OperatorAssertion:diag] refused:', reason, sanitizeForLog(req.method), sanitizeForLog(req.originalUrl));
    }
    return refuse(reason);
  }
}
