/** Who owns a file. */
export interface FileOwner {
  uid: number;
  gid: number;
}

/** Permission bits, owner and group of a file. */
export interface FileAccess extends FileOwner {
  mode: number;
}

const READ = 0o4;

/** What `file` allows the members of group `gid`. */
function groupBits(file: FileAccess, gid: number): number {
  return (file.gid === gid ? file.mode >> 3 : file.mode) & 0o7;
}

/**
 * What `file` allows `owner`, who owns another version of it. Nothing tells
 * which groups a user is in, so an owner counts as a member of the group of its
 * own version, and of the group that has the user's number.
 */
function ownerBits(file: FileAccess, owner: FileOwner): number {
  if (file.uid === owner.uid) return (file.mode >> 6) & 0o7;
  return groupBits(file, file.gid === owner.uid ? file.gid : owner.gid);
}

/** `file` without the access that `other`, another version of it, does not allow. */
function limitedTo(file: FileAccess, other: FileAccess): FileAccess {
  const group = (file.mode >> 3) & groupBits(other, file.gid);
  let everyone = file.mode & other.mode & 0o7;
  // The other version's group is among everyone else here.
  if (other.gid !== file.gid) everyone &= other.mode >> 3;
  return { ...file, mode: (file.mode & other.mode & 0o700) | (group << 3) | everyone };
}

/**
 * True when the file can go back to the captured owner and group as `restored`:
 * everyone who can read both versions can read it, and the live file was not
 * taken back from that owner. Root reads every file, so it neither loses nor gains.
 */
function canHandBack(restored: FileAccess, captured: FileAccess, live: FileAccess): boolean {
  const lost = [
    captured.mode & live.mode & ~restored.mode,
    groupBits(captured, live.gid) & groupBits(live, live.gid) & ~groupBits(restored, live.gid),
    live.uid === 0 ? 0 : ownerBits(captured, live) & ownerBits(live, live) & ~ownerBits(restored, live),
  ];
  // Root holds the file now, and no group reads it. A file that another user or
  // a group holds was handed on, for example to the service user of a version
  // that is rolled back now. The captured owner needs it again, and knew the
  // captured content already.
  const closed = live.uid === 0 && !((live.mode >> 3) & READ);
  const takenBack = closed && restored.uid !== 0 && !(ownerBits(live, restored) & READ);
  return !takenBack && !lost.some((bits) => bits & READ);
}

/**
 * The permissions and owner that a restore gives a file that can hold secrets.
 * `live` is the file as the restore found it, undefined when it is gone.
 *
 * Who could read the file at the capture and can read it now still can. Nobody
 * else gets to read it, except the captured owner of a file that was handed on.
 * The file goes back to the captured owner and group when that keeps those
 * readers, and stays with the live ones otherwise: a service that could read the
 * file before it was handed to it does not lose it.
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
  if (mode === null || !owner) {
    return { mode: mode === null ? live.mode : mode & live.mode, owner: { uid: live.uid, gid: live.gid } };
  }
  const before = { ...owner, mode };
  const handedBack = limitedTo(before, live);
  const { mode: restoredMode, uid, gid } = canHandBack(handedBack, before, live) ? handedBack : limitedTo(live, before);
  return { mode: restoredMode, owner: { uid, gid } };
}
