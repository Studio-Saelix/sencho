import crypto from 'crypto';

/** system_state key: when this instance last changed its signing secret. */
export const SIGNING_SECRET_CHANGED_AT_KEY = 'auth_jwt_secret_changed_at';

/**
 * A short, one-way fingerprint of the instance signing secret.
 *
 * The value exists to notice that the secret changed between the enrollment
 * that produced a legacy Pilot credential and the moment an operator asks to
 * migrate it. A rotated secret means the old credential can no longer verify,
 * so the migration must refuse instead of running a window that can only fail.
 * The secret itself is never stored or returned.
 */
export function pilotSecretFingerprint(secret: string | null | undefined): string | null {
  if (!secret) return null;
  return crypto.createHash('sha256').update(secret).digest('hex').slice(0, 32);
}
