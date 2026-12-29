/**
 * What a rollback says about the content it replaced in files a service mounts.
 * It lives in its own module so the file service, the recovery store and the
 * routes can all use it without importing each other.
 */
export const KEPT_FILES_NOTE_LEAD = 'Sencho kept content that the rollback replaced, in the stack folder: ';
const MAX_NAMES = 5;
const QUOTED = '"(?:[^"\\\\\\n]|\\\\.)*"';
/** The whole note and nothing else, so a caller can repeat it from another node's answer. */
const NOTE = new RegExp(`${KEPT_FILES_NOTE_LEAD}${QUOTED}(?:, ${QUOTED}){0,${MAX_NAMES - 1}}(?: and \\d+ more)?\\.`);

/** The sentence that names the kept copies, by path relative to the stack folder. Empty when there are none. */
export function keptFilesNote(files: readonly string[] | undefined): string {
  if (!files || files.length === 0) return '';
  const names = files.slice(0, MAX_NAMES).map((file) => JSON.stringify(file)).join(', ');
  const rest = files.length - MAX_NAMES;
  return `${KEPT_FILES_NOTE_LEAD}${names}${rest > 0 ? ` and ${rest} more` : ''}.`;
}

/** The note `text` holds, or an empty string. */
export function keptFilesNoteIn(text: string | null | undefined): string {
  return text?.match(NOTE)?.[0] ?? '';
}

/** `value` as a list of kept paths when it is one; an answer can come from another node. */
export function keptFilesOf(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string' && item !== '') : [];
}

export const ROLLBACK_COPY_FAILED_CODE = 'rollback_copy_failed';

const REASONS: Readonly<Record<string, string>> = {
  ENOSPC: 'the disk is full',
  EDQUOT: 'the disk quota is used up',
  EACCES: 'Sencho may not write there',
  EPERM: 'Sencho may not write there',
  EROFS: 'the folder is read-only',
  ENOTDIR: 'something else is in the place of the folder for the copies',
};

/** Refuses a rollback that cannot keep what it would replace. Thrown while every file is still as it was. */
export class RollbackCopyError extends Error {
  readonly code = ROLLBACK_COPY_FAILED_CODE;

  /** `relPath` is relative to the stack folder. */
  constructor(relPath: string, cause: unknown) {
    const code = (cause as NodeJS.ErrnoException | null)?.code ?? '';
    super(
      `Sencho could not keep a copy of ${JSON.stringify(relPath)}, which a service mounts and the rollback would replace: `
      + `${REASONS[code] ?? `the copy failed${code ? ` with ${code}` : ''}`}. No files were changed.`,
      { cause },
    );
    this.name = 'RollbackCopyError';
  }
}
