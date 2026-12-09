import type { IncomingMessage } from 'http';
import type { Duplex } from 'stream';
import type { WebSocketServer } from 'ws';
import jwt from 'jsonwebtoken';
import crypto from 'crypto';
import { DatabaseService } from '../services/DatabaseService';
import { PilotTunnelCapacityError, PilotTunnelManager } from '../services/PilotTunnelManager';
import { PilotMetrics } from '../services/PilotMetrics';
import { PilotEnrollmentAttempts, type PilotRefusal } from '../services/PilotEnrollmentAttempts';
import { encodeJsonFrame as encodePilotJsonFrame, PROTOCOL_VERSION as PILOT_PROTOCOL_VERSION } from '../pilot/protocol';
import { getErrorMessage } from '../utils/errors';
import { rejectUpgrade as rejectSocket } from './reject';
import { RegistryDeliveryService } from '../services/RegistryDeliveryService';

/** Diagnostic reject reason for Pilot agents (never required for enroll fallback). */
type PilotRejectReason =
  | 'missing_token'
  | 'invalid_token'
  | 'bad_scope'
  | 'bad_node'
  | 'unknown_node'
  | 'enrollment_used'
  | 'server_error';

function firstHeader(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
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

  let decoded: { scope?: string; nodeId?: number; enrollNonce?: string; aud?: unknown; enrollmentGeneration?: string };
  try {
    decoded = jwt.verify(token, jwtSecret) as typeof decoded;
  } catch (error) {
    // An expired token passed the signature check first, so the claims it still carries are the hub's own.
    if (error instanceof jwt.TokenExpiredError) noteExpiredCredential(db, token);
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

  // The enrollment hash is a random, per-enrollment generation already stored
  // for this node. Replacing or deleting that row revokes reconnect tokens.
  let mintedTunnelToken: string | null = null;
  let verifiedGeneration: string | null = null;
  if (decoded.scope === 'pilot_tunnel') {
    const enrollment = db.getPilotEnrollment(decoded.nodeId);
    if (decoded.aud !== 'pilot-tunnel' || !enrollment?.used_at
      || decoded.enrollmentGeneration !== enrollment.token_hash) {
      // A credential from before the 0.98.6 purpose check carries neither the
      // audience nor the generation. Keep it distinct from a current-shaped
      // credential that no longer matches, so the fleet view can name it.
      const legacyShape = decoded.aud !== 'pilot-tunnel' || typeof decoded.enrollmentGeneration !== 'string';
      noteRefusal(decoded.nodeId, legacyShape ? 'credential_legacy' : 'credential_expired');
      return rejectPilot(socket, 401, 'Unauthorized', 'invalid_token');
    }
    verifiedGeneration = enrollment.token_hash;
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

  const agentVersion = firstHeader(req.headers['x-sencho-agent-version']);

  const socketEncrypted = (req.socket as { encrypted?: boolean }).encrypted === true;
  const forwardedProto = firstHeader(req.headers['x-forwarded-proto']);
  const peerAddress = req.socket.remoteAddress ?? undefined;
  const tunnelConfidential = RegistryDeliveryService.getInstance().isPilotTransportConfidential(
    socketEncrypted,
    forwardedProto,
    peerAddress,
  );

  pilotTunnelWss.handleUpgrade(req, socket, head, async (ws) => {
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
    } catch {
      try { ws.close(1011, 'hello failed'); } catch { /* ignore */ }
      return;
    }

    try {
      await PilotTunnelManager.getInstance().registerTunnel(
        decoded.nodeId!,
        ws,
        agentVersion,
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
