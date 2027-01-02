/**
 * What a rollback says about the content it replaced in files a service mounts.
 * It lives in its own module so the file service, the recovery store and the
 * routes can all use it without importing each other.
 */
/** Before the paths. A link of the stack can lead to a file outside its folder, and that is then kept beside it. */
const PLACE = 'at paths relative to the stack folder: ';
/** The same as a pattern. Notes that are stored, or come from a node on an earlier build, have the second wording. */
const ANY_PLACE = `(?:${PLACE}|in the stack folder: )`;
const REPLACED_START = 'Sencho kept content that the rollback replaced, ';
/** For a rollback that was undone: these are the files it had put in place, and not the ones from before it. */
const UNDONE_REST = 'the files that the rollback had restored out of their normal place, '
  + 'and kept them, with everything written to them since, ';
const UNDONE_START = `Sencho took ${UNDONE_REST}`;
/** After the other sentence. Its own words show that the two are one note, and the first is not a text that Compose printed. */
const ALSO_UNDONE_START = `Sencho also took ${UNDONE_REST}`;
/** How a note starts, as a pattern. The texts hold no character that a pattern gives a meaning. */
export const KEPT_FILES_NOTE_LEAD = `(?:${REPLACED_START}|${UNDONE_START})${ANY_PLACE}`;

/** For a file that an undo of several tries kept each time: its place can hold a new file at every try. */
const KEPT_TWICE = 'If a file is there more than once, the name with the highest number after "-undone" is the latest version.';

/** While an undo is not done: a later try moves files again, also one that the user has put in the normal place. */
const NOT_DONE_YET = 'Sencho has not finished undoing the rollback. It tries again by itself, and its log says what is in the way. '
  + 'A later try can put a kept file back, and can move a copy that you made in the normal place to a new kept name.';
/** The same without what `UNDO_PENDING_NOTE` says too, for a note that is too long for an alert. */
const NOT_DONE_YET_SHORT = 'A later try can move a copy that you made in the normal place to a new kept name.';

/**
 * For a rollback that did not go through. A container follows the file it was
 * started with until its next start, so the order of the steps matters: what it
 * writes before it is stopped is in the kept file, and nowhere else.
 */
const MAY_BE_IN_USE = 'Containers that were running may still be writing to the kept files, so do not delete them. '
  + 'To go on with what they hold, first stop the stack (do not restart it), then save a copy of the file in its normal place, '
  + 'copy the kept file over it, and start the stack.';

/**
 * For a rollback whose undo is not done: it writes back what was there before
 * the rollback, also over a later edit. It ends the note on kept files, or
 * stands alone when there is none to name.
 */
export const UNDO_PENDING_NOTE = 'Sencho finishes undoing the rollback by itself, usually within a few minutes. '
  + 'An edit to the stack files before that can be lost.';

const MAX_NAMES = 5;
const QUOTED = '"(?:[^"\\\\\\n]|\\\\.)*"';
const FILES = `${QUOTED}(?:, ${QUOTED}){0,${MAX_NAMES - 1}}(?: and \\d+ more)?\\.`;
/** The sentences as `keptFilesNote` puts them together: one of either kind, or both in this order. */
const NOTE = new RegExp(
  `${REPLACED_START}${ANY_PLACE}${FILES}(?: ${ALSO_UNDONE_START}${ANY_PLACE}${FILES})?|${UNDONE_START}${ANY_PLACE}${FILES}`,
  'g',
);
/** What can follow them, in this order. */
const ADVICE = [KEPT_TWICE, NOT_DONE_YET, MAY_BE_IN_USE, UNDO_PENDING_NOTE];

/** Whether a kept file is one that a rollback had restored before it was undone. */
function isUndoneFile(file: string): boolean {
  return /^rollback-kept\/[^/]+-undone(?:-\d+)?\//.test(file) || /\.before-rollback-[^/]+-undone(?:-\d+)?$/.test(file);
}

/** The name of a kept file without the number that a later try of the undo gave it, and that number. */
function versionOf(file: string): { name: string; nth: number } {
  const inFolder = /^(rollback-kept\/[^/]+-undone)-(\d+)(\/.*)$/s.exec(file);
  if (inFolder) return { name: inFolder[1] + inFolder[3], nth: Number(inFolder[2]) };
  const beside = file.startsWith('rollback-kept/') ? null : /\.before-rollback-[^/]+-undone-(\d+)$/.exec(file);
  return beside ? { name: file.slice(0, -beside[1].length - 1), nth: Number(beside[1]) } : { name: file, nth: 1 };
}

/** The latest version of each file first, so that a note that cannot name them all leaves out older ones. */
function latestFirst(files: readonly string[]): string[] {
  const latest = new Map<string, number>();
  for (const { name, nth } of files.map(versionOf)) latest.set(name, Math.max(nth, latest.get(name) ?? 0));
  const isLatest = (file: string) => latest.get(versionOf(file).name) === versionOf(file).nth;
  return [...files.filter(isLatest), ...files.filter((file) => !isLatest(file))];
}

/** One sentence of the note. `names` are quoted, and `total` can be higher than their number. */
function filesSentence(lead: string, names: readonly string[], total: number, shown = MAX_NAMES): string {
  const named = names.slice(0, shown);
  if (named.length === 0) return `${lead}${total} file${total === 1 ? '' : 's'}.`;
  const rest = total - named.length;
  return `${lead}${named.join(', ')}${rest > 0 ? ` and ${rest} more` : ''}.`;
}

function filesNote(start: string, files: readonly string[]): string {
  return files.length === 0 ? '' : filesSentence(start + PLACE, files.map((file) => JSON.stringify(file)), files.length);
}

/**
 * The text that names the kept files, by path relative to the stack folder.
 * Empty when there are none. `hasFailed` is for a rollback that did not go
 * through, which can leave containers running on the kept files, and
 * `isUndoPending` for one whose undo Sencho tries again.
 */
export function keptFilesNote(files: readonly string[] | undefined, hasFailed = false, isUndoPending = false): string {
  if (!files || files.length === 0) return '';
  const undone = files.filter(isUndoneFile);
  const replaced = files.filter((file) => !isUndoneFile(file));
  return [
    filesNote(REPLACED_START, replaced),
    filesNote(replaced.length > 0 ? ALSO_UNDONE_START : UNDONE_START, latestFirst(undone)),
    undone.some((file) => versionOf(file).nth > 1) ? KEPT_TWICE : '',
    isUndoPending ? NOT_DONE_YET : '',
    hasFailed || undone.length > 0 ? MAY_BE_IN_USE : '',
    isUndoPending ? UNDO_PENDING_NOTE : '',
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
  return ADVICE.reduce((note, advice) => (
    text.startsWith(` ${advice}`, found.index + note.length) ? `${note} ${advice}` : note
  ), found[0]);
}

/**
 * The note on kept files that `text` holds, or the one on an undo that is not
 * done when that stands alone. The last one counts here too. Empty when there is neither.
 */
export function undoNoteIn(text: string | null | undefined): string {
  const kept = keptFilesNoteIn(text);
  const keptEnd = kept ? (text ?? '').lastIndexOf(kept) + kept.length : 0;
  return (text ?? '').includes(UNDO_PENDING_NOTE, keptEnd) ? UNDO_PENDING_NOTE : kept;
}

/** A note with each file name passed through `change`, for one that can hold a secret. */
export function withNoteNames(note: string, change: (name: string) => string): string {
  const files = note.match(NOTE)?.[0] ?? '';
  return files.replace(new RegExp(QUOTED, 'g'), (name) => `"${change(name.slice(1, -1))}"`) + note.slice(files.length);
}

/**
 * The note `undoNoteIn` finds, in at most `max` characters: when it is longer it
 * says nothing twice, then names fewer files and counts the others. What to do
 * with them stays. Empty when there is none.
 */
export function keptFilesNoteWithin(text: string, max: number): string {
  const note = undoNoteIn(text);
  const files = note.match(NOTE)?.[0] ?? '';
  const parts = [...files.matchAll(new RegExp(`((?:${REPLACED_START}|${ALSO_UNDONE_START}|${UNDONE_START})${ANY_PLACE})${FILES}`, 'g'))].map(([part, lead]) => {
    const names = part.match(new RegExp(QUOTED, 'g')) ?? [];
    return { lead, names, total: names.length + Number(/ and (\d+) more\.$/.exec(part)?.[1] ?? 0) };
  });
  const advice = note.slice(files.length);
  const shortAdvice = note.endsWith(UNDO_PENDING_NOTE) ? advice.replace(NOT_DONE_YET, NOT_DONE_YET_SHORT) : advice;
  let fitting = note.length > max ? files + shortAdvice : note;
  for (let shown = MAX_NAMES - 1; fitting.length > max && shown >= 0; shown -= 1) {
    fitting = parts.map(({ lead, names, total }) => filesSentence(lead, names, total, shown)).join(' ') + shortAdvice;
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

/**
 * Refuses a rollback that cannot keep what it would replace. Thrown before the
 * first restore write, and every file is as it was unless `restoreRevertFailed`.
 */
export class RollbackCopyError extends Error {
  readonly code = ROLLBACK_COPY_FAILED_CODE;
  /** A file that was already kept is not proven to be back. */
  readonly restoreRevertFailed: boolean;

  /** `relPath` is relative to the stack folder. */
  constructor(relPath: string, cause: unknown, areKeptFilesBack = true) {
    const code = (cause as NodeJS.ErrnoException | null)?.code ?? '';
    super(
      `Sencho could not keep a copy of ${JSON.stringify(relPath)}, which a service mounts and the rollback would replace: `
      + `${REASONS[code] ?? `the copy failed${code ? ` with ${code}` : ''}`}. ${areKeptFilesBack
        ? 'No files were changed.'
        : 'A file that it had already kept was gone when it put the files back, so check the files that the services mount.'}`,
      { cause },
    );
    this.name = 'RollbackCopyError';
    this.restoreRevertFailed = !areKeptFilesBack;
  }
}
