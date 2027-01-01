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
    { captured: file(0o644, 0, 0), live: file(0o640, 0, 1000), result: '640 0:1000', why: 'the file was opened to a group and closed to others' },
    { captured: file(0o644, 0, 0), live: file(0o600, 1000, 0), result: '600 1000:0', why: 'the file was given to the service' },
    { captured: file(0o600, 1000, 0), live: file(0o644, 0, 0), result: '600 1000:0', why: 'a save moved the file to root' },
    { captured: file(0o600, 1000, 1000), live: file(0o640, 0, 1000), result: '600 1000:1000', why: 'the captured owner reads it through the group of its file' },
    { captured: file(0o600, 1000, 0), live: file(0o640, 0, 1000), result: '600 1000:0', why: 'the captured owner reads it through the group with its number' },
    { captured: file(0o640, 1000, 0), live: file(0o640, 0, 1000), result: '600 1000:0', why: 'root reads it anyway' },
    { captured: file(0o600, 1000, 1000), live: file(0o600, 0, 0), result: '600 0:0', why: 'the file was taken from the captured owner' },
    { captured: file(0o600, 70, 70), live: file(0o600, 999, 999), result: '600 70:70', why: 'the file was handed to the service user of a newer version' },
    { captured: file(0o600, 1000, 1000), live: file(0o640, 0, 5), result: '600 1000:1000', why: 'the captured owner may read it through any group' },
  ])('gives $result when $why', ({ captured, live, result }) => {
    expect(show(restored(captured, live))).toBe(result);
  });

  it('keeps those who could read the file both times, and lets in nobody else but the captured owner of a file that was handed on', () => {
    const files = [0o600, 0o640, 0o644, 0o444].flatMap((mode) => (
      [0, 1, 2].flatMap((uid) => [0, 7, 8].map((gid) => file(mode, uid, gid)))
    ));
    const wrong: string[] = [];
    for (const captured of files) for (const live of files) {
      const after = restored(captured, live);
      for (const uid of [1, 2, 3]) {
        // Each user is in the groups that its own files have.
        const groups = [captured, live].filter((of) => of.uid === uid).map((of) => of.gid);
        for (const extra of [[], [7], [8]]) {
          const all = [...groups, ...extra];
          const [then, now, later] = [captured, live, after].map((of) => canRead(of, uid, all));
          const handedOn = uid === captured.uid && (live.uid !== 0 || (live.mode & 0o040) !== 0);
          const gains = later && (!then || (!now && !handedOn));
          // A user in both files' groups cannot always be told from the other members.
          const loses = then && now && !later && !(all.includes(captured.gid) && all.includes(live.gid));
          if (gains || loses) wrong.push(`${show(captured)}, then ${show(live)}: ${show(after)} for ${uid} in ${all}`);
        }
      }
    }
    expect(wrong).toEqual([]);
  });
});
