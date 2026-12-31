/**
 * What a rollback says about the content it replaced in files a service mounts.
 * It lives in its own module so the file service, the recovery store and the
 * routes can all use it without importing each other.
 */
const REPLACED_LEAD = 'Sencho kept content that the rollback replaced, in the stack folder: ';
/** For a rollback that was undone: these are the files it had put in place, and not the ones from before it. */
const UNDONE_LEAD = 'Sencho took the files that the rollback had restored out of their normal place, '
  + 'and kept them, with everything written to them since, in the stack folder: ';
/** How a note starts, as a pattern. The leads hold no character that a pattern gives a meaning. */
export const KEPT_FILES_NOTE_LEAD = `(?:${REPLACED_LEAD}|${UNDONE_LEAD})`;

/**
 * For a rollback that did not go through. A container follows the file it was
 * started with until its next start, so the order of the steps matters: what it
 * writes before it is stopped is in the kept file, and nowhere else.
 */
const MAY_BE_IN_USE = 'Containers that were running may still be writing to the kept files, so do not delete them. '
  + 'To go on with what they hold, first stop the stack (do not restart it), then save a copy of the file in its normal place, '
  + 'copy the kept file over it, and start the stack.';

const MAX_NAMES = 5;
const QUOTED = '"(?:[^"\\\\\\n]|\\\\.)*"';
const FILES = `${QUOTED}(?:, ${QUOTED}){0,${MAX_NAMES - 1}}(?: and \\d+ more)?\\.`;
/** The sentences as `keptFilesNote` puts them together: one of either kind, or both in this order. */
const NOTE = new RegExp(`${REPLACED_LEAD}${FILES}(?: ${UNDONE_LEAD}${FILES})?|${UNDONE_LEAD}${FILES}`, 'g');

/** Whether a kept file is one that a rollback had restored before it was undone. */
function isUndoneFile(file: string): boolean {
  return /^rollback-kept\/[^/]+-undone\//.test(file) || /\.before-rollback-[^/]+-undone$/.test(file);
}

/** One sentence of the note. `names` are quoted, and `total` can be higher than their number. */
function filesSentence(lead: string, names: readonly string[], total: number, shown = MAX_NAMES): string {
  const named = names.slice(0, shown);
  if (named.length === 0) return `${lead}${total} file${total === 1 ? '' : 's'}.`;
  const rest = total - named.length;
  return `${lead}${named.join(', ')}${rest > 0 ? ` and ${rest} more` : ''}.`;
}

function filesNote(lead: string, files: readonly string[]): string {
  return files.length === 0 ? '' : filesSentence(lead, files.map((file) => JSON.stringify(file)), files.length);
}

/**
 * The text that names the kept files, by path relative to the stack folder.
 * Empty when there are none. `hasFailed` is for a rollback that did not go
 * through, which can leave containers running on the kept files.
 */
export function keptFilesNote(files: readonly string[] | undefined, hasFailed = false): string {
  if (!files || files.length === 0) return '';
  const undone = files.filter(isUndoneFile);
  return [
    filesNote(REPLACED_LEAD, files.filter((file) => !isUndoneFile(file))),
    filesNote(UNDONE_LEAD, undone),
    hasFailed || undone.length > 0 ? MAY_BE_IN_USE : '',
  ].filter(Boolean).join(' ');
}

/**
 * The whole note `text` holds and nothing else, so it can be repeated from another
 * node's answer. Empty when there is none. The last one counts: Sencho adds its
 * note to the end, and what stands before it can quote a registry or a container.
 */
export function keptFilesNoteIn(text: string | null | undefined): string {
  const found = [...(text ?? '').matchAll(NOTE)].at(-1);
  if (!text || !found) return '';
  const end = found.index + found[0].length;
  return text.startsWith(` ${MAY_BE_IN_USE}`, end) ? `${found[0]} ${MAY_BE_IN_USE}` : found[0];
}

/**
 * The note `text` holds, in at most `max` characters: when it is longer it names
 * fewer files and counts the others, and what to do with them stays. Empty when
 * there is none.
 */
export function keptFilesNoteWithin(text: string, max: number): string {
  const note = keptFilesNoteIn(text);
  const steps = note.endsWith(MAY_BE_IN_USE) ? MAY_BE_IN_USE : '';
  const parts = [...note.matchAll(new RegExp(`${KEPT_FILES_NOTE_LEAD}${FILES}`, 'g'))].map(([part]) => {
    const lead = part.startsWith(UNDONE_LEAD) ? UNDONE_LEAD : REPLACED_LEAD;
    const names = part.match(new RegExp(QUOTED, 'g')) ?? [];
    return { lead, names, total: names.length + Number(/ and (\d+) more\.$/.exec(part)?.[1] ?? 0) };
  });
  let fitting = note;
  for (let shown = MAX_NAMES - 1; fitting.length > max && shown >= 0; shown -= 1) {
    fitting = [...parts.map(({ lead, names, total }) => filesSentence(lead, names, total, shown)), steps].filter(Boolean).join(' ');
  }
  return fitting;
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
