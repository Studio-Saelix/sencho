import type { Node, PilotEnrollment } from './DatabaseService';
import { DatabaseService } from './DatabaseService';
import { PilotEnrollmentAttempts, type PilotRefusalRecord } from './PilotEnrollmentAttempts';
import { PilotTunnelManager } from './PilotTunnelManager';

/**
 * How a Pilot's tunnel credential stands relative to the 0.98.6 migration.
 *
 * `verified` is the only state the hub can prove from a connection: the agent
 * reconnected with a credential that carried the current enrollment generation
 * and the `pilot-tunnel` audience. The others describe what the hub knows when
 * that has not happened, and none of them is inferred from a status code alone.
 */
export type PilotCredentialState = 'legacy' | 'pending' | 'verified' | 'failed' | 'offline';

export interface PilotCredentialReading {
  /** False for a node this workflow does not apply to (local or proxy mode). */
  eligible: boolean;
  state: PilotCredentialState | 'not_applicable';
  /** First characters of the enrollment generation; never the credential itself. */
  generationPrefix: string | null;
  /** When the hub last accepted a current-generation credential, epoch ms. */
  verifiedAt: number | null;
  /** Last tunnel contact the hub recorded, epoch ms. */
  lastSeen: number | null;
  /** Version the agent announced on its last tunnel, informational only. */
  agentVersion: string | null;
  /** Set while an unused enrollment token is waiting to be applied. */
  pendingExpiresAt: number | null;
  /** Why a pending token can no longer be applied, or null while it is usable. */
  pendingReason: 'expired' | null;
  /** The last refusal the hub attributed to this node, when it is the newest evidence. */
  lastFailure: PilotRefusalRecord | null;
}

const GENERATION_PREFIX_LENGTH = 8;

/** Safe to show: the prefix of the token hash, not the token the operator holds. */
export function generationPrefix(tokenHash: string | null | undefined): string | null {
  if (!tokenHash) return null;
  return tokenHash.slice(0, GENERATION_PREFIX_LENGTH);
}

/**
 * Derive the state from stored facts alone. Exported so the rules can be
 * tested without a database or an active tunnel.
 *
 * Order matters:
 *   1. A current generation the hub verified is either connected (verified)
 *      or was connected and is not now (offline).
 *   2. An operator-minted enrollment that has not been verified is pending,
 *      whether its token is still unused or the node already consumed it and
 *      has not completed the tunnel handshake.
 *   3. A refusal newer than the last verification is failed, except a refused
 *      legacy credential, which keeps its own name.
 *   4. A used enrollment row that predates this tracking is the pre-migration
 *      state.
 */
export function derivePilotCredential(
  node: Pick<Node, 'type' | 'mode' | 'pilot_credential_verified_at' | 'pilot_credential_generation' | 'pilot_reenrollment_requested_at' | 'pilot_last_seen' | 'pilot_agent_version'>,
  enrollment: Pick<PilotEnrollment, 'token_hash' | 'expires_at' | 'used_at'> | undefined,
  active: boolean,
  refusal: PilotRefusalRecord | null,
  now: number,
): PilotCredentialReading {
  const lastSeen = node.pilot_last_seen ?? null;
  if (node.type !== 'remote' || node.mode !== 'pilot_agent') {
    return {
      eligible: false,
      state: 'not_applicable',
      generationPrefix: enrollment ? generationPrefix(enrollment.token_hash) : null,
      verifiedAt: null,
      lastSeen,
      agentVersion: node.pilot_agent_version ?? null,
      pendingExpiresAt: null,
      pendingReason: null,
      lastFailure: null,
    };
  }

  const verifiedAt = node.pilot_credential_verified_at ?? null;
  const verifiedGeneration = node.pilot_credential_generation ?? null;
  const verifiedCurrent = Boolean(verifiedAt && enrollment && verifiedGeneration === enrollment.token_hash);
  const requestedAt = node.pilot_reenrollment_requested_at ?? null;
  const pending = Boolean(enrollment && enrollment.used_at == null);
  const awaitingReconnect = Boolean(requestedAt && !verifiedCurrent);
  const pendingExpiresAt = pending && enrollment ? enrollment.expires_at : null;
  const pendingReason: 'expired' | null = pending && enrollment && enrollment.expires_at <= now ? 'expired' : null;
  const lastFailure = refusal && (!verifiedAt || refusal.at > verifiedAt) ? refusal : null;

  let state: PilotCredentialState;
  if (verifiedCurrent) {
    state = active ? 'verified' : 'offline';
  } else if (pending) {
    state = 'pending';
  } else if (awaitingReconnect) {
    // The token was applied and consumed, but no tunnel with this generation
    // has been accepted. A named refusal is failed; otherwise it is still
    // waiting, not a legacy credential.
    state = lastFailure && lastFailure.reason !== 'credential_legacy' ? 'failed' : 'pending';
  } else if (lastFailure) {
    state = lastFailure.reason === 'credential_legacy' ? 'legacy' : 'failed';
  } else if (enrollment && enrollment.used_at != null) {
    // A used row on a node that never connected is a brand-new enrollment in
    // progress, not a pre-0.98.6 credential. One that connected before this
    // column existed is the migration case.
    state = node.pilot_last_seen == null ? 'pending' : 'legacy';
  } else {
    // No enrollment row: a newly created Pilot that has not been minted yet.
    state = 'pending';
  }

  return {
    eligible: true,
    state,
    generationPrefix: enrollment ? generationPrefix(enrollment.token_hash) : null,
    verifiedAt,
    lastSeen,
    agentVersion: node.pilot_agent_version ?? null,
    pendingExpiresAt,
    pendingReason,
    lastFailure,
  };
}

/** The same reading for a stored node, with the hub's live tunnel and refusal state. */
export function readPilotCredential(node: Node, now: number = Date.now()): PilotCredentialReading {
  const db = DatabaseService.getInstance();
  return derivePilotCredential(
    node,
    db.getPilotEnrollment(node.id),
    PilotTunnelManager.getInstance().hasActiveTunnel(node.id),
    PilotEnrollmentAttempts.getInstance().lastRefusal(node.id),
    now,
  );
}
