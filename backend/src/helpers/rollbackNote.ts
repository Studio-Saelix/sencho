/**
 * What a failed deployment or health check says about the automatic rollback
 * that did not bring the previous version back, or not all of it.
 *
 * The note is stored and notified, so it holds only Sencho's own words. A
 * restore's message is not that: most of its sentences carry a Compose, Docker
 * or filesystem error, which can quote a value from the project, and a node on
 * another version writes its own. The code therefore picks a fixed sentence,
 * and a message is repeated only when all of it has a known shape.
 *
 * It tells what the automatic rollback did, not what runs now: a later rollback
 * this instance never hears of must not make it untrue.
 *
 * The note is the last line of the text it is added to, so it can be taken off
 * again once a rollback does put the previous version back.
 */
import { DATA_RESTORE_FENCE_CODE } from './dataRestoreFenceError';
import { DOCKER_ENDPOINT_PROTECTED_CODE } from './dockerEndpointError';
import { KEPT_FILES_NOTE_LEAD, ROLLBACK_COPY_FAILED_CODE, keptFilesNote, keptFilesNoteIn, undoNoteIn } from './keptFilesNote';
import { isRollbackPolicyBlock } from './policyGate';
import { RESTORE_LINK_REFUSED_CODE } from './restoreLinkRefusal';
import { SECRET_VOLUME_PROTECTED_CODE } from './secretVolume';

const NOTE_START = 'The automatic rollback failed';
/** For a restore that worked, but that left out services the restored files do not define. */
const INCOMPLETE_START = 'The rollback is incomplete';
/** For a restore that worked, but that left services stopped, as they were when the recovery point was taken. */
const LEFT_STOPPED_START = 'The automatic rollback left stopped what was not running when the recovery point was taken';
/** For a restore that may have worked: its answer or the record of it was lost. */
export const UNCONFIRMED_ROLLBACK_NOTE = 'Sencho could not confirm the automatic rollback.';
/** Stands before a note that is older than the text above it. */
const EARLIER = 'Earlier: ';
const NOTE_LINE = new RegExp(`(?:^|\\n)(?:${EARLIER})?(?:(?:${NOTE_START}|${INCOMPLETE_START}|${LEFT_STOPPED_START}|${KEPT_FILES_NOTE_LEAD})[^\\n]*|${UNCONFIRMED_ROLLBACK_NOTE.replace('.', '\\.')})$`);

/** The code of a rollback that left the previous version running under its earlier project name. */
export const PREVIOUS_VERSION_RUNS = 'PREVIOUS_VERSION_RUNS';

/** What a rollback on this node throws when it ran to its end without bringing back all that ran before. */
export const INCOMPLETE_ROLLBACK_CODES: ReadonlySet<unknown> = new Set([
  'NO_PREVIOUS_VERSION',
  'SERVICES_NOT_RESTORED',
  PREVIOUS_VERSION_RUNS,
]);

const FIXED_REASONS: ReadonlyMap<unknown, string> = new Map([
  [DOCKER_ENDPOINT_PROTECTED_CODE, 'the check that protects the Docker connection of this node refused it'],
  [SECRET_VOLUME_PROTECTED_CODE, 'the check that protects volumes holding secrets refused it'],
  ['project_claim_conflict', 'the check that no other folder uses this Compose project refused it'],
  [DATA_RESTORE_FENCE_CODE, 'a data restore stood in its way'],
  [RESTORE_LINK_REFUSED_CODE, 'a link in the stack leads somewhere a rollback must not write'],
  [ROLLBACK_COPY_FAILED_CODE, 'Sencho could not keep a copy of a file that a service mounts and the rollback would replace'],
  ['self_stack_protected', 'the stack is the running Sencho instance'],
  ['GENERATION_CONTENT_MISSING', 'the files of the rollback point are missing or incomplete'],
  ['HELD_IMAGE_MISSING', 'an image held for the rollback is missing'],
  ['NO_PREVIOUS_VERSION', 'the stack had no running containers under its project name before, so there was no version to bring back'],
  [PREVIOUS_VERSION_RUNS, 'the version before the project name changed still runs under its earlier name, so it was left alone'],
  ['RECOVERY_PROBE_FAILED', 'the restored containers did not pass the check after the start'],
  ['NO_RECOVERY_POINT', 'the node holds no rollback point for this stack'],
  ['RECOVERY_POINT_MISMATCH', 'the rollback point on the node is not proven to hold the version to go back to'],
  ['RESTORE_NOT_SENT', 'Sencho could not send the request to the node'],
  ['STACK_NOT_FOUND', 'the stack is not on the node'],
  ['STACK_BUSY', 'another operation was running on the stack'],
  ['stack_op_in_progress', 'another operation was running on the stack'],
  ['PERMISSION_DENIED', 'the node did not allow it'],
]);

/** The reasons of a restore that one of these stopped when files had been kept already. It had not restored any file. */
const REASONS_AFTER_KEEP: ReadonlyMap<unknown, string> = new Map([
  [RESTORE_LINK_REFUSED_CODE, 'a link in the stack leads somewhere a rollback must not write, '
    + 'and files that services mount had already been replaced with copies of themselves'],
  [ROLLBACK_COPY_FAILED_CODE, 'Sencho could not keep a copy of a file that a service mounts and the rollback would replace, '
    + 'and a file that it had already kept was gone, so check the files that the services mount'],
]);

const UNCONFIRMED_CODES: ReadonlySet<unknown> = new Set(['NODE_UNREACHABLE', 'RECOVERY_POINT_UNCONFIRMED']);

/** Refusals under `ROLLBACK_PROHIBITED` that are not the policy's. */
const PROHIBITED_MESSAGES: readonly RegExp[] = [
  /^Rollback is prohibited for this generation$/,
  /^Recovery generation has malformed services state; refusing rollback$/,
  /^Recovery generation has no held image references for running services$/,
  /^The held image for service "[\w.-]+" could not be checked$/,
  /^The held image for service "[\w.-]+" is no longer the one this rollback point captured\. Deploy the version you want again$/,
  /^There is nothing to roll back to: this recovery point recorded no running containers\. Nothing was changed; the next deploy or update of the running stack records a new recovery point$/,
  /^This recovery point cannot bring back the previous version: its files do not define (?:a service that was running when it was taken|the services? "[\w.-]+"(?:, "[\w.-]+")*, which ran when it was taken)\. The rollback changed nothing\. To go back, put the earlier Compose files back with an image version that worked \(the same tag may name a newer image now\), and deploy$/,
  /^The current files select another Compose project than this recovery point, and containers of this stack run under it\. Sencho has no record of whether its last deploy started them, so it cannot tell whether a rollback may replace them \(container ids: [0-9a-f]{12}(?:, [0-9a-f]{12})*\)\. (?:Nothing was changed|No container was changed, but the files of the recovery point are in place now)\. If nobody needs them, (?:remove them on the host|stop them(?:, with Stop on the stack or)? on the host), then roll back again$/,
  /^This recovery point does not say which Compose project it was taken from, and its files select a project name that differs from the stack name, so Sencho cannot tell whether it holds the previous version\. (?:Nothing was changed|No container was changed, but the files of the recovery point are in place now); the next deploy or update records a new recovery point$/,
  /^The rollback would remove the container of (?:a service|service "[\w.-]+"), because it was not running when this recovery point was taken, and (?:a service|service "[\w.-]+") cannot start without that container: it uses its network, processes, memory or volumes\. (?:Nothing was changed|No container was changed, but the files of the recovery point are in place now)\. To go back, put the earlier Compose files back with an image version that worked \(the same tag may name a newer image now\), and deploy$/,
  /^The rollback would remove a container of (?:a service|service "[\w.-]+"), because fewer of its containers ran when this recovery point was taken, and with it the use of a volume that has no name: the next deploy would start with an empty one\. (?:Nothing was changed|No container was changed, but the files of the recovery point are in place now)\. To go back, put the earlier Compose files back with an image version that worked \(the same tag may name a newer image now\), and deploy$/,
  /^Sencho could not check whether the rollback would remove a container that holds data, so the rollback did not start\. (?:Nothing was changed|No container was changed, but the files of the recovery point are in place now)$/,
  /^Sencho could not read which images the pre_start hooks of this stack would run, so the rollback did not start\. (?:Nothing was changed|No container was changed, but the files of the recovery point are in place now)$/,
];

/** What a restore that left services out says first; the rest of its message is advice. */
const LEFT_OUT = /^The previous version is back without (?:one or more services that|the services? "[\w.-]+"(?:, "[\w.-]+")*, which) ran before: its files do not define (?:it|them)(?=\.)/;

/** What a restore under a changed project name says first about the volumes. */
const OTHER_VOLUMES = 'The previous version runs under the changed project name, which has its own volumes';

/** What a restore says first about containers it left running under another project name. */
const LEFT_RUNNING = 'Containers from this stack\'s folder still run under another project name';

/** What a restore says when it kept the containers of the version it replaced. */
const KEPT_REPLACED = 'Sencho kept the stopped containers of the replaced version, because '
  + 'a container of the previous version restarted or stopped shortly after the start';
const KEPT_UNCHECKED = 'Sencho kept the stopped containers of the replaced version, because '
  + 'it could not check whether the previous version keeps running';

/** Text beyond this is not looked at: some 900 images named by digest. */
const MAX_MESSAGE = 100_000;
/** What is stored and notified. A longer refusal names fewer images. */
const MAX_REASON = 4000;
const MAX_IMAGE_LIST = 1500;
const MAX_SERVICES = 20;

/** Keep the first images of each list, at least one, and count the others. */
function shortenImageLists(text: string): string {
  return text.replace(/images=\[([^\]]+)\]/g, (_list, names: string) => {
    const images = names.split(', ');
    let kept = 1;
    let length = images[0].length;
    while (kept < images.length && (length += images[kept].length + 2) <= MAX_IMAGE_LIST) kept += 1;
    const rest = images.length - kept;
    return `images=[${images.slice(0, kept).join(', ')}${rest > 0 ? ` and ${rest} more` : ''}]`;
  });
}

function reasonFor(code: unknown, message: string): string | null {
  if (code !== 'ROLLBACK_PROHIBITED') return FIXED_REASONS.get(code) ?? null;
  if (message.length > MAX_MESSAGE) return null;
  const text = message.replace(/\s+/g, ' ').trim().replace(/\.$/, '');
  if (!isRollbackPolicyBlock(text) && !PROHIBITED_MESSAGES.some((shape) => shape.test(text))) return null;
  const reason = text.length > MAX_REASON ? shortenImageLists(text) : text;
  return reason.length > MAX_REASON ? null : reason;
}

/**
 * The note for a restore that did not complete. `changedNothing` is set when it
 * was refused before it touched the stack. `runtimeNote` is for an error that has
 * the note on kept files or on the undo only there, and not in its message.
 */
export function rollbackNote(
  failure: { code?: unknown; error?: string; runtimeNote?: string } | null, changedNothing: boolean,
): string {
  if (UNCONFIRMED_CODES.has(failure?.code)) return UNCONFIRMED_ROLLBACK_NOTE;
  const afterKeep = changedNothing ? undefined : REASONS_AFTER_KEEP.get(failure?.code);
  const message = failure?.error ?? '';
  const noteInMessage = undoNoteIn(message);
  // A message that is repeated must have a known shape, and Sencho's own note after it is no part of that.
  const ownMessage = noteInMessage && message.endsWith(noteInMessage) ? message.slice(0, -noteInMessage.length) : message;
  const reason = afterKeep ?? reasonFor(failure?.code, ownMessage);
  // The last one leaves the previous version where it is, whatever else it removed.
  const notStarted = changedNothing || afterKeep !== undefined || failure?.code === PREVIOUS_VERSION_RUNS;
  const undo = noteInMessage || undoNoteIn(failure?.runtimeNote);
  return `${NOTE_START}${reason ? `: ${reason}` : ''}. ${notStarted
    ? 'It did not restore the previous version.'
    : 'It may not have started the previous version.'}${undo && ` ${undo}`}`;
}

/**
 * The note for a restore that left services or volumes out, or other containers in
 * place; `message` says which, and can name kept files.
 */
export function incompleteRollbackNote(message: string): string {
  const kept = keptFilesNoteIn(message);
  const leftOut = message.length > MAX_REASON ? undefined : message.match(LEFT_OUT)?.[0];
  const missing = [leftOut, ...[OTHER_VOLUMES, KEPT_REPLACED, KEPT_UNCHECKED, LEFT_RUNNING].filter((known) => message.includes(known))].filter(Boolean);
  return `${INCOMPLETE_START}. ${missing.join('. ') || 'The previous version is back without one or more services that ran before'}.${kept && ` ${kept}`}`;
}

/**
 * The note for an automatic restore that went through, or null when it brought
 * everything back and kept no replaced file. The names can come from another
 * node, so only service names are repeated, and the quoted paths of kept files.
 */
export function completedRollbackNote(
  restore: { notRestored?: string; stoppedServices?: readonly string[]; keptFiles?: readonly string[] },
): string | null {
  const stopped = (restore.stoppedServices ?? []).filter((name) => name.length <= 255 && /^[\w.-]+$/.test(name));
  const rest = stopped.length - MAX_SERVICES;
  return [
    restore.notRestored ? incompleteRollbackNote(restore.notRestored) : '',
    stopped.length > 0
      ? `${LEFT_STOPPED_START}: ${stopped.slice(0, MAX_SERVICES).join(', ')}${rest > 0 ? ` and ${rest} more` : ''}.`
      : '',
    keptFilesNote(restore.keptFiles),
  ].filter(Boolean).join(' ') || null;
}

/** The note for the error a rollback on this node ended with. */
export function rollbackErrorNote(error: unknown): string {
  const { code, failureClass, runtimeNote } = (error ?? {}) as { code?: unknown; failureClass?: unknown; runtimeNote?: string };
  if (code === 'SERVICES_NOT_RESTORED') return incompleteRollbackNote(error instanceof Error ? error.message : '');
  return rollbackNote(
    { code, error: error instanceof Error ? error.message : '', runtimeNote },
    // This one is thrown after the clean-up, when it is certain that no version was started.
    failureClass === 'pre_mutation' || code === 'NO_PREVIOUS_VERSION',
  );
}

/** The note `text` ends with. */
export function rollbackNoteIn(text: string | null | undefined): string | null {
  return text?.match(NOTE_LINE)?.[0].trim() ?? null;
}

export function withoutRollbackNote(text: string | null): string | null {
  return text?.replace(NOTE_LINE, '') || null;
}

export function withRollbackNote(text: string | null, note: string): string {
  const rest = withoutRollbackNote(text);
  return rest ? `${rest}\n${note}` : note;
}

/**
 * `text` with the note `previous` ends with, unless `text` has one of its own.
 * Under a newer text it says that it is the earlier one, or it would read as
 * part of a failure whose own rollback may have worked.
 */
export function keepRollbackNote(text: string | null, previous: string | null | undefined): string | null {
  if (rollbackNoteIn(text)) return text;
  const note = rollbackNoteIn(previous)?.replace(EARLIER, '');
  if (!note) return text;
  return withRollbackNote(text, text ? `${EARLIER}${note}` : note);
}
