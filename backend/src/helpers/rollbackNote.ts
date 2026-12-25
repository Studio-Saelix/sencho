/**
 * What a failed deployment or health check says about the automatic rollback
 * that did not bring the previous version back.
 *
 * The note is the last line of the text it is added to, so it can be taken off
 * again once a later rollback does put the previous version back.
 */
import { DATA_RESTORE_FENCE_CODE } from './dataRestoreFenceError';
import { DOCKER_ENDPOINT_PROTECTED_CODE } from './dockerEndpointError';
import { SECRET_VOLUME_PROTECTED_CODE } from './secretVolume';

const NOTE_START = 'The automatic rollback failed';
const NOTE_LINE = new RegExp(`(?:^|\\n)${NOTE_START}[^\\n]*$`);

/**
 * Failures whose message Sencho wrote. Any other can quote Docker, Compose or
 * the filesystem, and the note is stored and shown.
 */
const EXPLAINED_CODES: ReadonlySet<unknown> = new Set([
  'ROLLBACK_PROHIBITED',
  'GENERATION_CONTENT_MISSING',
  'HELD_IMAGE_MISSING',
  'RECOVERY_PROBE_FAILED',
  'project_claim_conflict',
  DATA_RESTORE_FENCE_CODE,
  DOCKER_ENDPOINT_PROTECTED_CODE,
  SECRET_VOLUME_PROTECTED_CODE,
]);

/** `changedNothing` is set when the rollback was refused before it touched the stack. */
export function rollbackNote(reason: string | null, changedNothing: boolean): string {
  const why = reason?.replace(/\s+/g, ' ').trim().replace(/\.$/, '');
  return `${NOTE_START}${why ? `: ${why}` : ''}. ${changedNothing
    ? 'The previous version was not restored.'
    : 'The previous version may not be running.'}`;
}

/** The note for the error a rollback ended with. */
export function rollbackErrorNote(error: unknown): string {
  const { code, failureClass } = (error ?? {}) as { code?: unknown; failureClass?: unknown };
  const reason = error instanceof Error && EXPLAINED_CODES.has(code) ? error.message : null;
  return rollbackNote(reason, failureClass === 'pre_mutation');
}

export function withoutRollbackNote(text: string | null): string | null {
  return text?.replace(NOTE_LINE, '') || null;
}

export function withRollbackNote(text: string | null, note: string): string {
  const rest = withoutRollbackNote(text);
  return rest ? `${rest}\n${note}` : note;
}
