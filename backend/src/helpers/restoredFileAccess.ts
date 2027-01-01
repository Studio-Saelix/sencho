/** Who owns a file. */
export interface FileOwner {
  uid: number;
  gid: number;
}

/** Permission bits, owner and group of a file. */
export interface FileAccess extends FileOwner {
  mode: number;
}

const ALL_READ = 0o444;
const OWNER_READ = 0o400;
const GROUP_READ = 0o040;
const OTHERS_READ = 0o004;

/** Whether this mode lets every user read the file, whoever owns it. */
export function everyoneReads(mode: number): boolean {
  return (mode & ALL_READ) === ALL_READ;
}

/**
 * Whether the file was private at the capture and nobody can read it now who
 * could not then: it belongs to the captured owner or to root, and a group reads
 * it only when that is the captured group and it could read it then.
 */
function isOnlyTightened(captured: FileAccess, live: FileAccess): boolean {
  if (live.mode & OTHERS_READ || !(captured.mode & OWNER_READ)) return false;
  const groupKnewIt = live.gid === captured.gid && (captured.mode & GROUP_READ) !== 0;
  return (live.uid === captured.uid || live.uid === 0) && (groupKnewIt || !(live.mode & GROUP_READ));
}

/** Whether the live permissions of the file count in a restore: it could hold secrets at the capture, or is private now. */
export function isPrivateFile(isSensitive: boolean, live: FileAccess | undefined): boolean {
  return isSensitive || (live !== undefined && !(live.mode & OTHERS_READ));
}

/**
 * The permissions and owner that a restore gives a private file. `live` is the
 * file as the restore found it, undefined when it is gone.
 *
 * The answer is the captured state or the live one as a whole, never a mixture.
 * Nothing tells which groups a user is in, but a user who could read the file in
 * both states can read it in either. The live state is kept only when it lets in
 * nobody who could not read the captured content.
 *
 * Without a recorded owner there is no captured state: the live owner and group
 * stay, with what both modes allow.
 */
export function restoredFileAccess(
  captured: { mode: number | null; owner: FileOwner | undefined },
  live: FileAccess | undefined,
): { mode: number; owner: FileOwner | undefined } {
  const { mode, owner } = captured;
  if (!live) {
    if (mode === null) return { mode: 0o600, owner };
    // An unknown group gets what everyone had: its own access could go to another group.
    return { mode: owner ? mode : mode & (0o707 | ((mode & 0o7) << 3)), owner };
  }
  const liveOwner = { uid: live.uid, gid: live.gid };
  if (mode === null) return { mode: live.mode, owner: liveOwner };
  if (!owner) return { mode: mode & live.mode, owner: liveOwner };
  return everyoneReads(mode) || isOnlyTightened({ ...owner, mode }, live) ? { mode: live.mode, owner: liveOwner } : { mode, owner };
}
