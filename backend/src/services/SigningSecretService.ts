import crypto from 'crypto';
import { DatabaseService } from './DatabaseService';

/** The global-settings key that carries this instance's signing secret. */
export const SIGNING_SECRET_SETTING_KEY = 'auth_jwt_secret';

/** The operator-visible consequences of a successful rotation. */
export const SIGNING_SECRET_ROTATION_CONSEQUENCES: readonly string[] = [
  'Everyone is signed out and must sign in again.',
  'Node tokens this instance issued must be replaced on each proxy node.',
  'Every Pilot node must re-enroll.',
  'API tokens are database rows and are unaffected.',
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
 * the failure. Neither the value nor the new value is returned or logged.
 */
export function rotateSigningSecret(db: DatabaseService = DatabaseService.getInstance()): void {
  const previous = db.getGlobalSettings()[SIGNING_SECRET_SETTING_KEY];
  if (!previous) {
    throw new Error('The instance signing secret is not configured.');
  }
  const next = generateSigningSecret();
  try {
    db.updateGlobalSetting(SIGNING_SECRET_SETTING_KEY, next);
  } catch (error) {
    // The single statement is transactional, so a normal failure leaves the
    // previous value in place. Restore it explicitly if a writer replaced it
    // before raising, so a failed action never leaves a half-rotated key.
    try {
      if (db.getGlobalSettingFresh(SIGNING_SECRET_SETTING_KEY) !== previous) {
        db.updateGlobalSetting(SIGNING_SECRET_SETTING_KEY, previous);
      }
    } catch {
      // Report the original failure. Neither value is logged.
    }
    throw error;
  }
}
