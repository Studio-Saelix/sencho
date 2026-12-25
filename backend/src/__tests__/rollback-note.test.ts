/** What a failure says about the automatic rollback that did not bring the previous version back. */
import { describe, expect, it } from 'vitest';
import { restoreOutcomeNote, rollbackErrorNote, rollbackNote, withRollbackNote, withoutRollbackNote } from '../helpers/rollbackNote';

const refusal = (message: string, over: object) => Object.assign(new Error(message), over);

describe('the note about a failed automatic rollback', () => {
  it('gives the reason of a refusal, on one line', () => {
    const error = refusal('Policy "p" blocked rollback:\n images=[web:1].', { code: 'ROLLBACK_PROHIBITED', failureClass: 'pre_mutation' });
    expect(rollbackErrorNote(error)).toBe(
      'The automatic rollback failed: Policy "p" blocked rollback: images=[web:1]. The previous version was not restored.',
    );
  });

  it('does not claim that nothing changed when the rollback had started', () => {
    expect(rollbackErrorNote(refusal('Recovery health probe failed', { code: 'RECOVERY_PROBE_FAILED', failureClass: 'post_mutation' })))
      .toBe('The automatic rollback failed: Recovery health probe failed. The previous version may not be running.');
  });

  it('quotes no text that Sencho did not write', () => {
    expect(rollbackErrorNote(new Error('/srv/private.env: TOKEN=abc'))).not.toContain('TOKEN');
    expect(rollbackErrorNote('TOKEN=abc')).not.toContain('TOKEN');
  });

  it('keeps a limited part of what a node answers, and still says how it ended', () => {
    const note = restoreOutcomeNote({ code: 'ROLLBACK_PROHIBITED', error: 'x'.repeat(100_000) }, true);
    expect(note.length).toBeLessThan(2200);
    expect(note).toMatch(/The previous version was not restored\.$/);
  });

  it('is replaced by a newer one, and taken off without touching the failure it was added to', () => {
    const first = withRollbackNote('CONTAINER_CRASHED\nExit Code: 1', rollbackNote('one', true));
    const second = withRollbackNote(first, rollbackNote('two', true));
    expect(second).not.toContain('one');
    expect(withoutRollbackNote(second)).toBe('CONTAINER_CRASHED\nExit Code: 1');
    expect(withoutRollbackNote(rollbackNote('one', true))).toBeNull();
    expect(withoutRollbackNote(null)).toBeNull();
  });
});
