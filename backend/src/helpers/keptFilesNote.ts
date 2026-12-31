/**
 * What a rollback says about the content it replaced in files a service mounts.
 * It lives in its own module so the file service, the recovery store and the
 * routes can all use it without importing each other.
 */
const REPLACED_LEAD = 'Sencho kept content that the rollback replaced, in the stack folder: ';
/** For a rollback that was undone: these are the files it had restored, and not the ones from before it. */
const UNDONE_LEAD = 'Sencho put the files from before the rollback back in their place. '
  + 'It kept the restored ones, with everything written to them since, in the stack folder: ';
/** How a note starts, as a pattern. */
export const KEPT_FILES_NOTE_LEAD = `(?:${REPLACED_LEAD}|${UNDONE_LEAD.replaceAll('.', '\\.')})`;

/** What became of the containers that wrote to kept files after a rollback that did not go through. Holds container ids. */
export interface KeptFileUse {
  restarted: boolean;
  /** Stopped for the restart and not started again. */
  stopped: string[];
  /** Still running on a kept file. */
  writing: string[];
  /** It could not be told whether one still writes. */
  unchecked: boolean;
}

const RESTARTED = 'The containers that wrote to the kept files were restarted and use the files in their normal place again.';
const stoppedNote = (ids: string): string =>
  `Containers that wrote to the kept files did not start again and are stopped (container ids: ${ids}).`;
const writingNote = (ids: string): string =>
  `Running containers still write to the kept files (container ids: ${ids}), so do not delete these files. `
  + 'Restart those containers to bring them back to the files in their normal place. '
  + 'If a file is missing there, stop them first and copy the kept one there.';
const UNCHECKED = 'Sencho could not check whether running containers still write to the kept files, so do not delete these files. '
  + 'Restart the stack to bring its containers back to the files in their normal place. '
  + 'If a file is missing there, stop the stack first and copy the kept one there.';

const MAX_NAMES = 5;
const QUOTED = '"(?:[^"\\\\\\n]|\\\\.)*"';
const IDS = '[0-9a-f]{1,12}(?:, [0-9a-f]{1,12})*';
/** A fixed sentence as a pattern; `ids` stands where it lists container ids. */
const pattern = (sentence: string): string => sentence.replace(/[.()]/g, '\\$&').replace('<ids>', IDS);
const USE = [RESTARTED, stoppedNote('<ids>'), writingNote('<ids>'), UNCHECKED].map(pattern).join('|');
const FILES = `${KEPT_FILES_NOTE_LEAD}${QUOTED}(?:, ${QUOTED}){0,${MAX_NAMES - 1}}(?: and \\d+ more)?\\.`;
/** The whole note and nothing else, so a caller can repeat it from another node's answer. */
const NOTE = new RegExp(`${FILES}(?: (?:${FILES}|${USE}))*`);

/** Whether a kept file is one that a rollback had restored before it was undone. */
export function isUndoneFile(file: string): boolean {
  return /^rollback-kept\/[^/]+-undone\//.test(file) || /\.before-rollback-[^/]+-undone$/.test(file);
}

function filesNote(lead: string, files: readonly string[]): string {
  if (files.length === 0) return '';
  const names = files.slice(0, MAX_NAMES).map((file) => JSON.stringify(file)).join(', ');
  const rest = files.length - MAX_NAMES;
  return `${lead}${names}${rest > 0 ? ` and ${rest} more` : ''}.`;
}

function useNote({ restarted, stopped, writing, unchecked }: KeptFileUse): string {
  const ids = (list: readonly string[]): string => list.map((id) => id.slice(0, 12)).join(', ');
  return [
    restarted ? RESTARTED : '',
    stopped.length > 0 ? stoppedNote(ids(stopped)) : '',
    writing.length > 0 ? writingNote(ids(writing)) : '',
    unchecked ? UNCHECKED : '',
  ].filter(Boolean).join(' ');
}

/** The text that names the kept files, by path relative to the stack folder, and what still uses them. Empty when there are none. */
export function keptFilesNote(files: readonly string[] | undefined, use?: KeptFileUse): string {
  if (!files || files.length === 0) return '';
  return [
    filesNote(REPLACED_LEAD, files.filter((file) => !isUndoneFile(file))),
    filesNote(UNDONE_LEAD, files.filter(isUndoneFile)),
    use ? useNote(use) : '',
  ].filter(Boolean).join(' ');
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
