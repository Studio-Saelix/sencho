import type { IncomingMessage } from 'http';
import type { Duplex } from 'stream';
import type { WebSocketServer } from 'ws';
import jwt from 'jsonwebtoken';
import crypto from 'crypto';
import { DatabaseService } from '../services/DatabaseService';
import { PilotTunnelCapacityError, PilotTunnelManager } from '../services/PilotTunnelManager';
import { PilotMetrics } from '../services/PilotMetrics';
import { PilotEnrollmentAttempts, type PilotRefusal } from '../services/PilotEnrollmentAttempts';
import { encodeJsonFrame as encodePilotJsonFrame, PROTOCOL_VERSION as PILOT_PROTOCOL_VERSION, PilotCloseCode } from '../pilot/protocol';
import { getErrorMessage } from '../utils/errors';
import { rejectUpgrade as rejectSocket } from './reject';
import { acceptUpgrade } from './accept';
import { RegistryDeliveryService } from '../services/RegistryDeliveryService';
import {
  claimLegacyHandshake,
  enforceExpiredPilotMigrations,
  noteMigrationCredentialSent,
  noteMigrationDeliveryFailed,
  noteMigrationVerified,
  noteUnverifiableLegacyCredential,
} from '../services/PilotMigrationService';
import { buildOperatorKeyringFrame, buildOperatorHandshakeFrame } from '../services/operatorAssertion/distribution';
import { HubOperatorKeyService } from '../services/operatorAssertion/hubKey';
import { warnOnUnknownReportedHubOperatorKeys } from '../services/operatorAssertion/reconcile';

/** Diagnostic reject reason for Pilot agents (never required for enroll fallback). */
type PilotRejectReason =
  | 'missing_token'
  | 'invalid_token'
  | 'bad_scope'
  | 'bad_node'
  | 'unknown_node'
  | 'enrollment_used'
  | 'identity_conflict'
  | 'server_error';

function firstHeader(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

/**
 * Whether two key id lists name the same set, ignoring order and duplicates.
 *
 * The hub compares the set a node reports with the trusted set it holds. An
 * exact match means the node is up to date; anything else (a missing active
 * key, an extra retired id, a foreign id) means the keyring carries something
 * the node does not have yet.
 */
function sameKeyIdSet(left: readonly string[], right: readonly string[]): boolean {
  const leftSet = new Set(left);
  const rightSet = new Set(right);
  if (leftSet.size !== rightSet.size) return false;
  for (const kid of rightSet) {
    if (!leftSet.has(kid)) return false;
  }
  return true;
}

function rejectPilot(
  socket: Duplex,
  status: number,
  message: string,
  reason: PilotRejectReason,
): void {
  rejectSocket(socket, status, message, {
    'X-Sencho-Pilot-Reject': reason,
    Connection: 'close',
  });
}

/**
 * Record a refusal for the node. Not while the node's tunnel is up: a refused attempt then is a stale or duplicate agent,
 * and it says nothing about why the node's own Pilot would be disconnected later.
 */
function noteRefusal(nodeId: number, reason: PilotRefusal): void {
  if (PilotTunnelManager.getInstance().hasActiveTunnel(nodeId)) return;
  PilotEnrollmentAttempts.getInstance().recordRefusal(nodeId, reason);
}

/** Remember that a Pilot of a known node presented a credential the hub signed and that has since expired. */
function noteExpiredCredential(db: DatabaseService, token: string): void {
  const claims = jwt.decode(token);
  if (!claims || typeof claims !== 'object') return;
  const { scope, nodeId } = claims as { scope?: unknown; nodeId?: unknown };
  if (typeof nodeId !== 'number') return;
  const node = db.getNode(nodeId);
  if (!node || node.type !== 'remote' || node.mode !== 'pilot_agent') return;
  if (scope === 'pilot_enroll') noteRefusal(nodeId, 'enrollment_expired');
  else if (scope === 'pilot_tunnel') noteRefusal(nodeId, 'credential_expired');
}

/**
 * A legacy-shaped credential whose signature no longer verifies cannot be
 * migrated. The claim is read without verification only to name the node, and
 * the service refuses to act unless that node's armed window was recorded with
 * a different signing secret. Nothing is granted and no state moves otherwise.
 */
function maybeNoteUnverifiableLegacy(db: DatabaseService, token: string): void {
  const claims = jwt.decode(token);
  if (!claims || typeof claims !== 'object') return;
  const { scope, nodeId, aud, enrollmentGeneration } = claims as {
    scope?: unknown;
    nodeId?: unknown;
    aud?: unknown;
    enrollmentGeneration?: unknown;
  };
  if (scope !== 'pilot_tunnel' || typeof nodeId !== 'number') return;
  const currentShape = aud === 'pilot-tunnel' && typeof enrollmentGeneration === 'string';
  if (currentShape) return;
  const node = db.getNode(nodeId);
  if (!node || node.type !== 'remote' || node.mode !== 'pilot_agent') return;
  noteUnverifiableLegacyCredential(nodeId);
}

/**
 * Handle an inbound pilot-agent tunnel upgrade. Accepts either:
 *   - pilot_enroll (15m, one-time): consume the enrollment row, mint a
 *     long-lived pilot_tunnel token, send it back in a ctrl enroll_ack frame.
 *   - pilot_tunnel (365d): accept the socket directly.
 *
 * In both cases the accepted WebSocket is handed to `PilotTunnelManager`.
 * Handled independently of user/session auth because these are machine
 * credentials and carry no cookies.
 */
export async function handlePilotTunnel(
  req: IncomingMessage,
  socket: Duplex,
  head: Buffer,
  pilotTunnelWss: WebSocketServer,
): Promise<void> {
  const authHeader = firstHeader(req.headers['authorization']);
  const token = authHeader?.startsWith('Bearer ') ? authHeader.slice(7) : null;
  if (!token) return rejectPilot(socket, 401, 'Unauthorized', 'missing_token');

  const db = DatabaseService.getInstance();
  const jwtSecret = db.getGlobalSettings().auth_jwt_secret;
  if (!jwtSecret) return rejectPilot(socket, 500, 'Internal Server Error', 'server_error');

  let decoded: { scope?: string; nodeId?: number; enrollNonce?: string; aud?: unknown; enrollmentGeneration?: string; iat?: number };
  try {
    decoded = jwt.verify(token, jwtSecret) as typeof decoded;
  } catch (error) {
    // An expired token passed the signature check first, so the claims it still carries are the hub's own.
    if (error instanceof jwt.TokenExpiredError) noteExpiredCredential(db, token);
    else if (error instanceof jwt.JsonWebTokenError) maybeNoteUnverifiableLegacy(db, token);
    return rejectPilot(socket, 401, 'Unauthorized', 'invalid_token');
  }

  if (decoded.scope !== 'pilot_enroll' && decoded.scope !== 'pilot_tunnel') {
    return rejectPilot(socket, 403, 'Forbidden', 'bad_scope');
  }
  if (typeof decoded.nodeId !== 'number') return rejectPilot(socket, 400, 'Bad Request', 'bad_node');

  const node = db.getNode(decoded.nodeId);
  if (!node || node.type !== 'remote' || node.mode !== 'pilot_agent') {
    return rejectPilot(socket, 404, 'Not Found', 'unknown_node');
  }

  const agentVersion = firstHeader(req.headers['x-sencho-agent-version']) ?? null;
  const peerAddress = (req.socket as { remoteAddress?: string } | undefined)?.remoteAddress ?? null;

  // The node presents its per-installation identity on every authenticated
  // connect. The first presentation binds it; a later value that differs stops
  // minting until an operator confirms a re-bind, and an identity already bound
  // to another node is refused as a clone.
  const presentedIdentity = firstHeader(req.headers['x-sencho-installation-id'])?.trim();
  if (presentedIdentity !== undefined && presentedIdentity !== '') {
    if (!/^[A-Za-z0-9-]{8,128}$/.test(presentedIdentity)) {
      return rejectPilot(socket, 400, 'Bad installation identity', 'identity_conflict');
    }
    const binding = db.bindNodeOperatorIdentity(decoded.nodeId, presentedIdentity);
    if (!binding.ok) {
      if (binding.reason === 'already_bound') {
        // A changed identity is recorded as pending and never auto-bound. The
        // stored binding stays visible, minting is stopped while the pending
        // value exists, and a reconnect cannot walk it in: only the refresh
        // route's explicit confirmation can.
        const pending = db.recordNodeOperatorIdentityPending(decoded.nodeId, presentedIdentity);
        if (!pending.ok) {
          return rejectPilot(socket, 409, 'Installation identity conflict', 'identity_conflict');
        }
        console.warn('[Pilot] A node presented a different installation identity; operator minting is stopped until it is confirmed.');
      }
      return rejectPilot(socket, 409, 'Installation identity conflict', 'identity_conflict');
    }
  }

  // The enrollment hash is a random, per-enrollment generation already stored
  // for this node. Replacing or deleting that row revokes reconnect tokens.
  let mintedTunnelToken: string | null = null;
  let verifiedGeneration: string | null = null;
  let migrationDelivery: { token: string; generationPrefix: string } | null = null;
  if (decoded.scope === 'pilot_tunnel') {
    const enrollment = db.getPilotEnrollment(decoded.nodeId);
    // A credential from before the 0.98.6 purpose check carries neither the
    // audience nor the generation.
    const legacyShape = decoded.aud !== 'pilot-tunnel' || typeof decoded.enrollmentGeneration !== 'string';
    if (legacyShape) {
      // Workflow A, placed deliberately after the node and mode checks and
      // after the installation-identity bind above, so a changed identity
      // stops with 409 before the claim or its one-use window is touched. Only
      // an armed node reaches the claim, the window and the one-handshake rule
      // are enforced in the database, and every other node keeps refusing
      // legacy credentials below.
      enforceExpiredPilotMigrations();
      const claim = claimLegacyHandshake({
        nodeId: decoded.nodeId,
        token,
        iat: typeof decoded.iat === 'number' ? decoded.iat : undefined,
        peerAddress,
        agentVersion,
      });
      if (!claim.ok) {
        noteRefusal(decoded.nodeId, 'credential_legacy');
        return rejectPilot(socket, 401, 'Unauthorized', 'invalid_token');
      }
      migrationDelivery = { token: claim.token, generationPrefix: claim.generationPrefix };
    } else {
      if (decoded.aud !== 'pilot-tunnel' || !enrollment?.used_at
        || decoded.enrollmentGeneration !== enrollment.token_hash) {
        // A current-shaped credential that no longer matches the row belongs
        // to a replaced generation, so the fleet view names it differently
        // from a credential that never had the new shape.
        noteRefusal(decoded.nodeId, 'credential_expired');
        return rejectPilot(socket, 401, 'Unauthorized', 'invalid_token');
      }
      verifiedGeneration = enrollment.token_hash;
    }
  }

  if (decoded.scope === 'pilot_enroll') {
    const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
    const row = db.consumePilotEnrollment(tokenHash);
    if (!row || row.node_id !== decoded.nodeId) {
      noteRefusal(decoded.nodeId, 'enrollment_used');
      return rejectPilot(socket, 401, 'Unauthorized', 'enrollment_used');
    }
    mintedTunnelToken = jwt.sign(
      { scope: 'pilot_tunnel', nodeId: decoded.nodeId, enrollmentGeneration: row.token_hash },
      jwtSecret,
      { expiresIn: '365d', audience: 'pilot-tunnel' },
    );
    PilotMetrics.increment('enroll_acks');
  }

  const socketEncrypted = (req.socket as { encrypted?: boolean } | undefined)?.encrypted === true;
  const forwardedProto = firstHeader(req.headers['x-forwarded-proto']);
  const tunnelConfidential = RegistryDeliveryService.getInstance().isPilotTransportConfidential(
    socketEncrypted,
    forwardedProto,
    peerAddress ?? undefined,
  );

  // The key ids the node already trusts, as reported on this connect. The
  // header is absent on an agent that does not support operator assertions, and
  // empty when the node has no pins. Either way the report belongs to this
  // connect: null means "not reported", an empty list means "no pins".
  const reportedKidsHeader = firstHeader(req.headers['x-sencho-keyring-kids']);
  const reportedKids = reportedKidsHeader === undefined
    ? null
    : reportedKidsHeader.split(',').map((kid) => kid.trim()).filter(Boolean);
  // Pins the node holds but has retired. A newer agent sends this even when it
  // is empty, which tells the hub that an empty trusted report really means no
  // pins. An older agent omits it and does not mark retirements, so it reports
  // any retired pin as trusted and an empty trusted report there genuinely
  // means no pins, which keeps the old first-use meaning.
  const reportedRetiredKidsHeader = firstHeader(req.headers['x-sencho-keyring-retired-kids']);
  const reportedRetiredKids = reportedRetiredKidsHeader === undefined
    ? null
    : reportedRetiredKidsHeader.split(',').map((kid) => kid.trim()).filter(Boolean);

  // One bounded warning per connect when the node names a key this hub does not
  // hold. The check is advisory and never changes the handshake or minting
  // decision; a store error is logged without breaking the connect.
  try {
    warnOnUnknownReportedHubOperatorKeys(decoded.nodeId, reportedKids);
  } catch (error) {
    console.warn('[Pilot] Could not check the reported operator key ids:', getErrorMessage(error, 'unknown'));
  }

  acceptUpgrade(pilotTunnelWss, req, socket, head, async (ws) => {
    // Taken with the keyring below, before anything is awaited: the hub reads it
    // back as the moment that decides which keys this connect delivered.
    const reportedAt = Date.now();
    // Persist the key ids this connect reported, for the hub's advisory pin
    // state. The values stay on the row after disconnect, matching
    // `pilot_last_seen`; a later connect that sends no header clears them.
    const storeKeyReport = () => {
      try {
        db.updateNode(decoded.nodeId!, {
          operator_reported_key_ids: reportedKids === null ? null : reportedKids.join(','),
          operator_reported_at: reportedKids === null ? null : reportedAt,
          // Null beside a reported trusted list is meaningful: the agent sent
          // no retired header, so it cannot enforce retirement.
          operator_reported_retired_key_ids: reportedKids === null || reportedRetiredKids === null
            ? null
            : reportedRetiredKids.join(','),
        });
      } catch (error) {
        console.error('[Pilot] Failed to persist reported operator key ids:', getErrorMessage(error, 'unknown'));
      }
    };
    try {
      ws.send(encodePilotJsonFrame({
        t: 'hello',
        version: PILOT_PROTOCOL_VERSION,
        role: 'primary',
      }));
      if (mintedTunnelToken) {
        ws.send(encodePilotJsonFrame({
          t: 'ctrl',
          op: 'enroll_ack',
          payload: { token: mintedTunnelToken, nodeId: decoded.nodeId },
        }));
      }
      if (migrationDelivery) {
        ws.send(encodePilotJsonFrame({
          t: 'ctrl',
          op: 'enroll_ack',
          payload: { token: migrationDelivery.token, nodeId: decoded.nodeId },
        }));
        noteMigrationCredentialSent({
          nodeId: decoded.nodeId!,
          generationPrefix: migrationDelivery.generationPrefix,
          peerAddress,
          agentVersion,
        });
        // The legacy-authenticated connection is not the node's tunnel and is
        // not verification. Close it so the agent reconnects with the new
        // credential; only that reconnect can prove the migration worked.
        try { ws.close(PilotCloseCode.MigrationAccepted, 'credential migration accepted'); } catch { /* ignore */ }
        return;
      }
      // Deliver the hub keyring over the authenticated tunnel, then prove
      // possession of the active key with a fresh nonce. An enrolled node
      // verifies the keyring against its pinned key and the handshake against
      // the key it just installed; a node with no pins installs on first use
      // only over a confidential transport. The keyring is also the only
      // carrier of a retirement proof, so it is sent whenever the node's
      // reported id set is not exactly the hub's trusted set.
      if (firstHeader(req.headers['x-sencho-supports-operator-assertion']) === '1') {
        const hub = HubOperatorKeyService.getInstance();
        const activeKid = hub.getActiveKeyId();
        const trustedKids = hub.listPublicKeys().map((key) => key.kid);
        const reportedTrustedKids = reportedKids ?? [];
        const pinsRetiredOnly = reportedTrustedKids.length === 0 && (reportedRetiredKids?.length ?? 0) > 0;
        // A node can verify the proof when it already pins the active key, or
        // when this transport is confidential and the keyring just sent is
        // verifiable: first use with no pins at all, or an older trusted (not
        // retired) pin that signed the keyring carrying the new key. A node
        // whose only pins are retired can never verify the proof, on any
        // transport: it still receives the keyring for the retirement notice,
        // stays reachable, and advertises no assertion capability.
        const holdsNoPins = reportedTrustedKids.length === 0
          && (reportedRetiredKids === null || reportedRetiredKids.length === 0);
        const canVerifyHandshake = !pinsRetiredOnly && (
          reportedTrustedKids.includes(activeKid)
          || (tunnelConfidential
            && (holdsNoPins || reportedTrustedKids.some((kid) => hub.isTrustedKeyId(kid)))));
        // A node that reports exactly the trusted set already holds every key
        // and every retirement notice, so it gets nothing. Any difference is
        // sent the keyring: a node missing the active key, a node still
        // reporting a retired id the hub has dropped, or a node naming a
        // foreign id. The comparison ignores order and duplicates, and it is
        // made once per connect from that connect's report, so a frame cannot
        // trigger another connect or a delivery retry loop.
        if (reportedKids === null || !sameKeyIdSet(reportedKids, trustedKids)) {
          ws.send(encodePilotJsonFrame(buildOperatorKeyringFrame()));
        }
        // Send the handshake only when the agent can verify it, after the
        // keyring frame so a first-use or rollover install has already
        // happened. Without that ordering the proof would fail with
        // unknown_key, and the real agent would close the tunnel.
        if (canVerifyHandshake) {
          ws.send(encodePilotJsonFrame(buildOperatorHandshakeFrame()));
        }
      }
    } catch {
      if (migrationDelivery) {
        try {
          noteMigrationDeliveryFailed(decoded.nodeId!);
        } catch (error) {
          console.error('[Pilot] Failed to record the credential delivery failure:', getErrorMessage(error, 'unknown'));
        }
      } else {
        // The keyring may have gone out before the frame that failed.
        storeKeyReport();
      }
      try { ws.close(1011, 'hello failed'); } catch { /* ignore */ }
      return;
    }

    // Stored whether or not the tunnel registers: the node has the keyring now.
    storeKeyReport();

    try {
      await PilotTunnelManager.getInstance().registerTunnel(
        decoded.nodeId!,
        ws,
        agentVersion ?? undefined,
        tunnelConfidential,
      );
      // Only a registered tunnel makes an earlier refusal history; one that hit the capacity limit did not connect.
      PilotEnrollmentAttempts.getInstance().clear(decoded.nodeId!);
      // Verification is this connection and nothing else: the credential the
      // hub just accepted carried the current generation and the pilot-tunnel
      // audience. Persist that so an offline node keeps reading as current.
      if (verifiedGeneration) {
        try {
          db.updateNode(decoded.nodeId!, {
            pilot_credential_verified_at: Date.now(),
            pilot_credential_generation: verifiedGeneration,
          });
        } catch (error) {
          // A busy database must not tear down a tunnel the hub just accepted;
          // the next reconnect writes the same evidence.
          console.error('[Pilot] Failed to persist credential verification:', getErrorMessage(error, 'unknown'));
        }
        // A migration succeeds only here: the new generation was actually
        // exercised on a reconnect. A mismatch inside the window is a race
        // signal and is recorded as a failure by the service.
        noteMigrationVerified({
          nodeId: decoded.nodeId!,
          generation: verifiedGeneration,
          peerAddress,
          agentVersion,
        });
      }
    } catch (err) {
      if (err instanceof PilotTunnelCapacityError) {
        // 1013 (Try Again Later) signals the agent to back off rather than
        // tight-loop reconnect on a saturated gateway.
        try { ws.close(1013, 'pilot tunnel cap reached'); } catch { /* ignore */ }
        return;
      }
      console.error('[Pilot] Failed to register tunnel:', getErrorMessage(err, 'unknown'));
      try { ws.close(1011, 'registration failed'); } catch { /* ignore */ }
    }
  });
}
