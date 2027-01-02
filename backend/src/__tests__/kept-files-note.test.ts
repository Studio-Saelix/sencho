/** What a rollback says about the files it kept, and that another node's answer is repeated whole. */
import { describe, expect, it } from 'vitest';
import { UNDO_PENDING_NOTE, keptFilesNote, keptFilesNoteIn, keptFilesNoteWithin, undoNoteIn, withNoteNames } from '../helpers/keptFilesNote';
import { rollbackErrorNote, rollbackNoteIn } from '../helpers/rollbackNote';

const REPLACED = 'rollback-kept/20260114T093012Z/data/app.db';
const UNDONE = 'rollback-kept/20260114T093012Z-undone/data/app.db';
const BESIDE = 'data/app.db.before-rollback-20260114T093012Z-undone';
const IN_USE = 'may still be writing to the kept files, so do not delete them';

describe('the note about kept files', () => {
  it('names what a rollback replaced, and warns of nothing when the rollback went through', () => {
    expect(keptFilesNote([REPLACED])).toBe(`Sencho kept content that the rollback replaced, at paths relative to the stack folder: "${REPLACED}".`);
  });

  it.each([UNDONE, BESIDE])('does not call %s replaced content, and says that it may be in use', (file) => {
    const note = keptFilesNote([file]);

    expect(note).toContain(`"${file}"`);
    expect(note).not.toContain('content that the rollback replaced');
    expect(note).toContain(IN_USE);
  });

  it('gives the steps in the order that loses nothing', () => {
    const steps = ['first stop the stack (do not restart it)', 'save a copy of the file in its normal place', 'copy the kept file over it', 'start the stack'];
    const at = steps.map((step) => keptFilesNote([UNDONE]).indexOf(step));

    expect(at).not.toContain(-1);
    expect(at).toEqual([...at].sort((a, b) => a - b));
  });

  it('says that a replaced file may be in use when the rollback failed and was not undone', () => {
    expect(keptFilesNote([REPLACED], true)).toContain(IN_USE);
  });

  it.each([UNDONE.replace('-undone', '-undone-2'), `${BESIDE}-2`])('says which version is the latest when a file is there more than once: %s', (again) => {
    const LATEST = 'the name with the highest number after "-undone" is the latest version';

    expect(keptFilesNote([UNDONE, again])).toContain(LATEST);
    expect(keptFilesNote([again])).not.toContain('content that the rollback replaced');
    expect(keptFilesNote([UNDONE])).not.toContain(LATEST);
  });

  it('names the latest version of each file when there are too many to name', () => {
    const versions = (rel: string) => [1, 2, 3].map((nth) => `rollback-kept/20260114T093012Z-undone${nth === 1 ? '' : `-${nth}`}/${rel}`);
    const beside = Array.from({ length: 10 }, (_, i) => `${BESIDE}${i === 0 ? '' : `-${i + 1}`}`);
    const files = [...versions('data/app.db'), ...versions('data/other-undone-2'), ...beside];
    const note = keptFilesNote(files);

    for (const latest of [files[2], files[5], `${BESIDE}-10`]) {
      expect(note).toContain(`"${latest}"`);
      expect(keptFilesNoteWithin(note, note.length - 1)).toContain(`"${latest}"`);
    }
    expect(note).toContain('and 11 more');
  });

  it('does not take the number in the name of a file for the number of a version', () => {
    expect(keptFilesNote(['rollback-kept/20260114T093012Z-undone/x.before-rollback-1-undone-2'])).not.toContain('highest number');
  });

  it('says before the steps, while the undo is not done, that a later try can move files', () => {
    const note = keptFilesNote([UNDONE], true, true);

    expect(note).toContain('can move a copy that you made in the normal place to a new kept name.');
    expect(note.indexOf('has not finished undoing')).toBeLessThan(note.indexOf('first stop the stack'));
    expect(keptFilesNote([UNDONE], true)).not.toContain('has not finished undoing');
  });

  it.each([
    ['replaced files', [REPLACED]],
    ['restored files', [UNDONE]],
    ['both, with an earlier version', [REPLACED, UNDONE, `${BESIDE}-2`]],
  ])('ends with the warning about edits, once, only while the undo is not done, and drops nothing else for it: %s', (_what, files) => {
    const note = keptFilesNote(files, true, true);

    expect(note.endsWith(`and start the stack. ${UNDO_PENDING_NOTE}`)).toBe(true);
    expect(note.split(UNDO_PENDING_NOTE)).toHaveLength(2);
    for (const text of [keptFilesNote(files, true), keptFilesNote(files)]) expect(text).not.toContain(UNDO_PENDING_NOTE);
    const names: string[] = [];
    withNoteNames(note, (name) => { names.push(name); return name; });
    expect(names.sort()).toEqual([...files].sort());
    expect(undoNoteIn(`Rollback failed. ${note}`)).toBe(note);
  });

  it('is found whichever of the two stands last, also when a log quotes the other', () => {
    const kept = keptFilesNote([UNDONE], true);

    expect(undoNoteIn(`Rollback failed. ${UNDO_PENDING_NOTE}`)).toBe(UNDO_PENDING_NOTE);
    expect(undoNoteIn(`${kept} Container web exited. ${UNDO_PENDING_NOTE}`)).toBe(UNDO_PENDING_NOTE);
    expect(undoNoteIn(`${UNDO_PENDING_NOTE} Container web exited. ${kept}`)).toBe(kept);
    expect(undoNoteIn('Rollback failed.')).toBe('');
  });

  it('does not take a sentence that Compose printed directly before it for a part of it', () => {
    const note = keptFilesNote([UNDONE], true);

    expect(keptFilesNoteIn(`${keptFilesNote([REPLACED])} ${note}`)).toBe(note);
  });

  it.each([
    ['a rollback that went through', keptFilesNote([REPLACED])],
    ['a failed one', keptFilesNote([REPLACED], true)],
    ['an undone one', keptFilesNote([REPLACED, UNDONE])],
    ['a name with quotes and a backslash', keptFilesNote(['rollback-kept/20260114T093012Z-undone/a "b" \\ c.db'])],
    ['an undo of several tries that is not done', keptFilesNote([REPLACED, UNDONE, `${BESIDE}-2`], true, true)],
    ['more files than it names', keptFilesNote(Array.from({ length: 7 }, (_, i) => `${UNDONE}${i}`))],
  ])('is repeated whole from the answer of another node after %s, and nothing around it', (_what, note) => {
    expect(keptFilesNoteIn(`Rollback failed: password=1. ${note} secret=1`)).toBe(note);
  });

  describe('in the wording of an earlier build', () => {
    const OUTSIDE = '../shared/app.env.before-rollback-20260114T093012Z';
    const earlier = (note: string) => note.replaceAll('at paths relative to the stack folder: ', 'in the stack folder: ');

    it.each([
      ['a replaced file', [REPLACED]],
      ['a file outside the stack folder', [OUTSIDE]],
      ['a restored file outside the stack folder', [`${OUTSIDE}-undone`]],
      ['both kinds', [OUTSIDE, UNDONE, `${OUTSIDE}-undone-2`]],
    ])('is read like the current one for %s', (_what, files) => {
      const current = keptFilesNote(files, true, true);
      const old = earlier(current);
      expect(old).not.toBe(current);

      for (const note of [current, old]) {
        expect(keptFilesNoteIn(`Rollback failed: password=1. ${note} secret=1`)).toBe(note);
        expect(withNoteNames(note, (name) => name.toUpperCase())).toContain(`"${files[0].toUpperCase()}"`);
        expect(keptFilesNoteWithin(note, note.length)).toBe(note);
        expect(rollbackNoteIn(`The deploy failed.\n${note}`)).toBe(note);
      }
      expect(keptFilesNoteWithin(old, 1)).toBe(earlier(keptFilesNoteWithin(current, 1)));
    });

    it('names fewer files when it is too long, and keeps its wording', () => {
      const old = earlier(keptFilesNote([OUTSIDE, REPLACED, `${OUTSIDE}-undone`]));
      const short = keptFilesNoteWithin(old, old.length - 1);
      expect(short).toContain(`replaced, in the stack folder: "${OUTSIDE}" and 1 more. Sencho also took`);
      expect(short).toContain(`since, in the stack folder: "${OUTSIDE}-undone".`);
    });
  });

  it('is empty for a text without one', () => {
    expect(keptFilesNoteIn(`Rollback failed. Containers that were running ${IN_USE}.`)).toBe('');
  });

  it('stays in the reason of an automatic rollback that failed', () => {
    const note = keptFilesNote([UNDONE]);
    const error = Object.assign(new Error(`Recovery health probe failed. ${note}`), { code: 'RECOVERY_PROBE_FAILED' });

    expect(rollbackErrorNote(error)).toContain(note);
    expect(rollbackNoteIn(`The deploy failed.\n${rollbackErrorNote(error)}`)).toContain(note);
  });
});
