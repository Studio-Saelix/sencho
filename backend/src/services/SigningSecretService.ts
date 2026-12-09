import crypto from 'crypto';
import { DatabaseService } from './DatabaseService';
import { PilotTunnelManager } from './PilotTunnelManager';
import { PilotCloseCode } from '../pilot/protocol';

/** The global-settings key that carries this instance's signing secret. */
export const SIGNING_SECRET_SETTING_KEY = 'auth_jwt_secret';

/** The operator-visible consequences of a successful rotation. */
export const SIGNING_SECRET_ROTATION_CONSEQUENCES: readonly string[] = [
  'Every user is signed out for new requests. An open console or exec WebSocket authenticated with an old session keeps working until it closes.',
  'Node tokens this instance issued are invalid. Replace them where they are used: on the parent hub that manages this instance as a node. A node token for a proxy-mode remote is issued by that remote and is unaffected. A live mesh stream authenticated with an old node token keeps working until it closes.',
  'Pilot tunnel credentials are invalid for the next handshake, live Pilot tunnels are closed now, and every Pilot must re-enroll.',
  'Registry delivery and image-update attestations signed with the old secret are invalidated. Each is re-issued automatically on next use, with no operator action.',
  'Opaque API tokens are database rows and are unaffected.',
];

/** A new secret has the shape first-run setup already uses: 32 random bytes as 64 hex characters. */
export function generateSigningSecret(): string {
  return crypto.randomBytes(32).toString('hex');
}

/**
 * Rotate the instance signing secret in one atomic write.
 *
 * The secret lives in `global_settings`, and `updateGlobalSettings` writes a
 * single SQLite transaction. A failed write rolls back, so the previous value
 * keeps signing sessions and machine credentials; the caller only has to report
 * the failure. A successful write then closes every live Pilot tunnel, because
 * a tunnel is authenticated only at its upgrade and would otherwise keep
 * working with the replaced value. Neither secret value is returned or logged.
 */
export function rotateSigningSecret(db: DatabaseService = DatabaseService.getInstance()): void {
  if (!db.getGlobalSettings()[SIGNING_SECRET_SETTING_KEY]) {
    throw new Error('The instance signing secret is not configured.');
  }
  db.updateGlobalSetting(SIGNING_SECRET_SETTING_KEY, generateSigningSecret());
  PilotTunnelManager.getInstance().closeAll(
    PilotCloseCode.SigningSecretRotated,
    'signing secret rotated',
  );
}
