/** Who owns a file. */
export interface FileOwner {
  uid: number;
  gid: number;
}

/** Permission bits, owner and group of a file. */
export interface FileAccess extends FileOwner {
  mode: number;
}

/** The bits that a recovery point records. */
const PERMISSIONS = 0o777;
const ALL_READ = 0o444;
const OWNER_READ = 0o400;

/** Whether this mode lets every user read the file, whoever owns it. */
export function everyoneReads(mode: number): boolean {
  return (mode & ALL_READ) === ALL_READ;
}

/**
 * Whether the file was only closed since the capture: nothing was added, or
 * someone lost the right to read it and nobody got it. The second counts also
 * with a new permission of another kind, as `chmod 700` gives. A file that is as
 * readable as it was is not closed by such a permission. A special bit says
 * nothing here, as the recovery point does not record it.
 *
 * The owner and group are the same, as a new one may have the file while the
 * restored version of the service, which ran as another user, can no longer read
 * it.
 */
function isOnlyTightened(captured: FileAccess, live: FileAccess): boolean {
  const ownerStillReads = (live.mode & OWNER_READ) !== 0 || !(captured.mode & OWNER_READ);
  const [readThen, readNow] = [captured.mode & ALL_READ, live.mode & ALL_READ];
  const isClosedToSome = readNow !== readThen && !(readNow & ~readThen);
  const isClosed = !(live.mode & PERMISSIONS & ~captured.mode) || isClosedToSome;
  return live.uid === captured.uid && live.gid === captured.gid && isClosed && ownerStillReads;
}

/**
 * The permissions and owner that a restore gives a file that can hold secrets.
 * `live` is the file as the restore found it, undefined when it is gone.
 *
 * It is the captured state, which the restored version of the service could work
 * with, or the live one when the file was only closed since. Either way nobody
 * gets in who could not read the captured content.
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
  return isOnlyTightened({ ...owner, mode }, live) ? { mode: live.mode, owner: liveOwner } : { mode, owner };
}
