/**
 * Client-side pre-validation for stack label names.
 *
 * Mirrors the backend rules in `backend/src/routes/labels.ts`
 * (`/^[a-zA-Z0-9 -]+$/`, 1-30 characters). Server validation remains
 * authoritative.
 */
export const MAX_LABEL_NAME_LENGTH = 30;
export const LABEL_NAME_PATTERN = /^[a-zA-Z0-9 -]+$/;
export const LABEL_NAME_HINT = `Letters, numbers, spaces, and hyphens (max ${MAX_LABEL_NAME_LENGTH}).`;

export type LabelNameValidation =
  | { valid: true; trimmed: string; error: null }
  | { valid: false; trimmed: string; error: string | null };

/**
 * Validate the trimmed label name that the client submits.
 *
 * Returns `error: null` when the trimmed input is empty so blank forms keep
 * submit disabled without showing a premature validation error.
 */
export function validateLabelName(raw: string): LabelNameValidation {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return { valid: false, trimmed, error: null };
  }
  if (trimmed.length > MAX_LABEL_NAME_LENGTH) {
    return {
      valid: false,
      trimmed,
      error: `Must be ${MAX_LABEL_NAME_LENGTH} characters or fewer.`,
    };
  }
  if (!LABEL_NAME_PATTERN.test(trimmed)) {
    return {
      valid: false,
      trimmed,
      error: 'Only letters, numbers, spaces, and hyphens are allowed.',
    };
  }
  return { valid: true, trimmed, error: null };
}
