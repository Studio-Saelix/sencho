import { describe, expect, it } from 'vitest';
import { restoredFileAccess, type FileAccess } from '../helpers/restoredFileAccess';

const file = (mode: number, uid: number, gid: number): FileAccess => ({ mode, uid, gid });
const show = ({ mode, uid, gid }: FileAccess) => `${mode.toString(8)} ${uid}:${gid}`;
function restored(captured: FileAccess, live: FileAccess): FileAccess {
  const { mode, owner } = restoredFileAccess({ mode: captured.mode, owner: captured }, live);
  return { mode, uid: owner!.uid, gid: owner!.gid };
}

/** Who reads the file, worked out from the class the user falls in. */
function canRead(of: FileAccess, uid: number, groups: number[]): boolean {
  const bits = uid === of.uid ? of.mode >> 6 : groups.includes(of.gid) ? of.mode >> 3 : of.mode;
  return (bits & 0o4) !== 0;
}

describe('restoredFileAccess', () => {
  it.each([
    { captured: file(0o644, 0, 0), live: file(0o600, 0, 0), keeps: 'live', why: 'a file that everyone could read was made private' },
    { captured: file(0o644, 0, 0), live: file(0o640, 0, 0), keeps: 'live', why: 'it was closed to others' },
    { captured: file(0o644, 0, 0), live: file(0o604, 0, 0), keeps: 'live', why: 'it was closed to its group' },
    { captured: file(0o640, 1000, 2000), live: file(0o600, 1000, 2000), keeps: 'live', why: 'the file was taken from the captured group' },
    { captured: file(0o644, 0, 0), live: file(0o700, 0, 0), keeps: 'live', why: 'it was closed to all but its owner, who can execute it now' },
    { captured: file(0o644, 0, 0), live: file(0o660, 0, 0), keeps: 'live', why: 'it was closed to others, and its group can write now' },
    { captured: file(0o640, 0, 0), live: file(0o700, 0, 0), keeps: 'live', why: 'it was closed to its group' },
    { captured: file(0o644, 0, 0), live: file(0o2600, 0, 0), keeps: 'live', why: 'it was closed and has a special bit' },
    { captured: file(0o644, 0, 0), live: file(0o664, 0, 0), keeps: 'captured', why: 'nobody lost it and its group can write now' },
    { captured: file(0o040, 0, 2000), live: file(0o040, 0, 2000), keeps: 'live', why: 'nothing changed' },
    { captured: file(0o644, 0, 0), live: file(0o600, 1000, 1000), keeps: 'captured', why: 'the file was given to the service user of a newer version' },
    { captured: file(0o644, 0, 0), live: file(0o640, 0, 1000), keeps: 'captured', why: 'it was given to a group and closed to others' },
    { captured: file(0o644, 0, 0), live: file(0o644, 0, 1000), keeps: 'captured', why: 'only the group is another one' },
    { captured: file(0o600, 1000, 1000), live: file(0o600, 0, 0), keeps: 'captured', why: 'root has it now, and the service cannot read it' },
    { captured: file(0o600, 1000, 1000), live: file(0o644, 0, 0), keeps: 'captured', why: 'a private file was opened to everyone' },
    { captured: file(0o640, 0, 2000), live: file(0o600, 1000, 1000), keeps: 'captured', why: 'the service read it through a group' },
    { captured: file(0o600, 1000, 2000), live: file(0o640, 1000, 2000), keeps: 'captured', why: 'its group could not read it then' },
    { captured: file(0o604, 0, 2000), live: file(0o644, 0, 2000), keeps: 'captured', why: 'the group was the one shut out' },
    { captured: file(0o640, 0, 2000), live: file(0o604, 0, 2000), keeps: 'captured', why: 'it has fewer permissions for one and more for another' },
    { captured: file(0o644, 0, 0), live: file(0o000, 0, 0), keeps: 'captured', why: 'not even its owner can read it' },
    { captured: file(0o660, 0, 2000), live: file(0o2660, 0, 2000), keeps: 'live', why: 'only a special bit differs, which is not recorded' },
    { captured: file(0o640, 0, 2000), live: file(0o2660, 0, 2000), keeps: 'captured', why: 'its group can write now' },
  ] as const)('keeps the $keeps state when $why', ({ captured, live, keeps }) => {
    expect(show(restored(captured, live))).toBe(show(keeps === 'live' ? live : captured));
  });

  it('gives one of the two states for every pair, lets nobody in who could not read the captured one, and takes the file only from those who were shut out without a new owner or group', () => {
    const modes = [0o400, 0o600, 0o640, 0o440, 0o660, 0o644, 0o664, 0o666, 0o604, 0o040, 0o004, 0o000];
    const files = modes.flatMap((mode) => [0, 1, 2].flatMap((uid) => [0, 1, 2, 3].map((gid) => file(mode, uid, gid))));
    // Root reads every file. User 9 owns none of them. Each is in every set of the groups.
    const users = [1, 2, 9].flatMap((uid) => Array.from({ length: 16 }, (_, set) => ({ uid, groups: [0, 1, 2, 3].filter((gid) => (set >> gid) & 1) })));
    const wrong = { mixed: [] as string[], lost: [] as string[], gained: [] as string[] };
    for (const captured of files) for (const live of files) {
      const after = restored(captured, live);
      const pair = `${show(captured)}, then ${show(live)}: ${show(after)}`;
      if (![captured, live].some((state) => show(state) === show(after))) wrong.mixed.push(pair);
      for (const { uid, groups } of users) {
        const [then, now, later] = [captured, live, after].map((of) => canRead(of, uid, groups));
        const sameOwner = live.uid === captured.uid && live.gid === captured.gid;
        if (then && !later && (now || !sameOwner)) wrong.lost.push(`${pair} for ${uid} in ${groups}`);
        if (!then && later) wrong.gained.push(`${pair} for ${uid} in ${groups}`);
      }
    }
    const count = Object.fromEntries(Object.entries(wrong).map(([kind, found]) => [kind, { count: found.length, first: found[0] }]));
    const none = { count: 0, first: undefined };
    expect(count).toEqual({ mixed: none, lost: none, gained: none });
  });

  it.each([
    { mode: 0o640, live: file(0o640, 5, 6), result: '640 5:6' },
    { mode: 0o644, live: file(0o600, 5, 6), result: '600 5:6' },
    { mode: 0o600, live: file(0o644, 5, 6), result: '600 5:6' },
    { mode: null, live: file(0o644, 5, 6), result: '644 5:6' },
  ])('without a recorded owner keeps the live one, with no more than both modes allow: $result', ({ mode, live, result }) => {
    const after = restoredFileAccess({ mode, owner: undefined }, live);
    expect(show({ mode: after.mode, ...after.owner! })).toBe(result);
  });
});
