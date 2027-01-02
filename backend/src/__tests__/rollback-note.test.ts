/** What a failure says about the automatic rollback that did not bring the previous version back. */
import { describe, expect, it } from 'vitest';
import { describePolicyBlock } from '../helpers/policyGate';
import {
  UNCONFIRMED_ROLLBACK_NOTE, completedRollbackNote, incompleteRollbackNote, rollbackErrorNote, rollbackNote, keepRollbackNote, rollbackNoteIn, withRollbackNote, withoutRollbackNote,
} from '../helpers/rollbackNote';
import { UNDO_PENDING_NOTE, keptFilesNote } from '../helpers/keptFilesNote';
import { HOOK_IMAGES_UNREADABLE } from '../helpers/hookImagePins';
import { CONTAINER_LOSS_UNREADABLE, sharedContainerRefusal, unnamedVolumeRefusal } from '../helpers/rollbackContainerLoss';
import { decideEvidenceGate } from '../services/securityEvidence';
import { VOLUMES_OF_EARLIER_NAME } from '../services/recoveryEarlierProject';
import { NOTHING_TO_ROLL_BACK_TO, PROJECT_NOT_RECORDED, servicesNotInFilesRefusal, servicesNotRestored } from '../services/StackUpdateRecoveryService';
import type { ScanPolicy } from '../services/DatabaseService';
import type { PolicyViolation } from '../services/PolicyEnforcement';
import { QUOTED_ROLLBACK_CODES, RAW_ROLLBACK_ERROR } from './helpers/rollbackCodes';

const START = 'The automatic rollback failed';
const refused = (error: string) => rollbackNote({ code: 'ROLLBACK_PROHIBITED', error }, true);

const policy = { name: 'no "criticals"' } as ScanPolicy;
const violation = (imageRef: string, over: Partial<PolicyViolation> = {}) => ({
  imageRef, severity: 'CRITICAL', criticalCount: 1, highCount: 0, kevCount: 0, fixableCount: 0, reasons: ['severity'], scanId: 1, ...over,
}) as PolicyViolation;
const unscanned = violation('registry.example.com:5000/team/web@sha256:abc', { reasons: [], error: RAW_ROLLBACK_ERROR });
const evidence = decideEvidenceGate([], [
  { source: 'vulnerability_scan', state: 'failed', outcome: 'block', rule: 'security_scan_failure=block', target: 'web:1' },
  { source: 'scanner_availability', state: 'unavailable', outcome: 'allow', rule: 'security_scanner_unavailable=allow', target: 'node' },
]);

describe('the note about a failed automatic rollback', () => {
  it.each([
    ['a matched image', describePolicyBlock(policy, [violation('web:1')], 'rollback')],
    ['every input, and an image that could not be scanned',
      describePolicyBlock(policy, [violation('web:1', { reasons: ['severity', 'kev', 'fixable'] }), violation('api:1'), unscanned], 'rollback')],
    ['missing evidence', describePolicyBlock(policy, [unscanned], 'rollback', evidence)],
    ['an image that could not be evaluated', describePolicyBlock(policy, [unscanned], 'rollback')],
    ['a held image that changed', 'The held image for service "web-1.a" is no longer the one this rollback point captured. Deploy the version you want again.'],
    ['a held image that could not be read', 'The held image for service "web" could not be checked.'],
    ['a point that recorded nothing running', NOTHING_TO_ROLL_BACK_TO],
    ['a point whose files lack a service', servicesNotInFilesRefusal(['web-1.a'])],
    ['a point whose files lack services', servicesNotInFilesRefusal(['web', 'db_1'])],
    ['a point whose files lack a service that is not named', servicesNotInFilesRefusal([])],
    ['a point that does not record its project', PROJECT_NOT_RECORDED],
    ['hooks whose images could not be read', HOOK_IMAGES_UNREADABLE],
    ['a container that another service runs on', sharedContainerRefusal('web-1.a', 'db_1', false)],
    ['a container that another service runs on, without names', sharedContainerRefusal('web', 'db', true)],
    ['a volume without a name', unnamedVolumeRefusal('db_1', false)],
    ['a volume without a name, without the service', unnamedVolumeRefusal('db', true)],
    ['containers that could not be read', CONTAINER_LOSS_UNREADABLE],
  ])('repeats the refusal for %s, and nothing added to it', (_name, message) => {
    expect(refused(message)).toBe(`${START}: ${message.replace(/\.$/, '')}. It did not restore the previous version.`);
    for (const text of [`${message}: ${RAW_ROLLBACK_ERROR}`, `${RAW_ROLLBACK_ERROR} ${message}`]) {
      expect(refused(text)).toBe(`${START}. It did not restore the previous version.`);
    }
  });

  describe.each([
    ['the warning about edits', UNDO_PENDING_NOTE],
    ['the note on kept files', keptFilesNote(['rollback-kept/t/.env'], true)],
    ['both', keptFilesNote(['rollback-kept/t/.env'], true, true)],
  ])('with %s', (_what, added) => {
    it.each([
      ['a held image that could not be checked', 'The held image for service "web" could not be checked'],
      ['a point that does not record its project', PROJECT_NOT_RECORDED.replace('Nothing was changed', 'No container was changed, but the files of the recovery point are in place now').replace(/\.$/, '')],
      ['a policy', describePolicyBlock(policy, [violation('web:1')], 'rollback').replace(/\.$/, '')],
    ])('still repeats the refusal for %s, and adds that once', (_name, message) => {
      const note = rollbackErrorNote(Object.assign(new Error(`${message}. ${added}`), { code: 'ROLLBACK_PROHIBITED', failureClass: 'post_mutation', runtimeNote: added }));
      expect(note).toBe(`${START}: ${message}. It may not have started the previous version. ${added}`);
      expect(rollbackNoteIn(withRollbackNote('crash', note))).toBe(note);
    });

    it('repeats no refusal that has anything else between', () => {
      expect(refused(`The held image for service "web" could not be checked. ${RAW_ROLLBACK_ERROR}. ${added}`))
        .toBe(`${START}. It did not restore the previous version. ${added}`);
    });

    it('is taken from an error that has it only beside its message, without the rest of that text', () => {
      const error = Object.assign(new Error('The previous version could not be started'), {
        code: 'RECOVERY_UP_FAILED', failureClass: 'post_mutation', runtimeNote: `${RAW_ROLLBACK_ERROR} ${added}`,
      });
      expect(rollbackErrorNote(error)).toBe(`${START}. It may not have started the previous version. ${added}`);
    });
  });

  describe('of a refusal that names very many images', () => {
    const images = (count: number, name: string, over: Partial<PolicyViolation> = {}) => Array.from({ length: count }, (_, i) =>
      violation(`registry.example.com/team/${name}-${i}@sha256:${'a'.repeat(64)}`, over));

    it('keeps the policy and the first images, and counts the others', () => {
      const note = refused(describePolicyBlock(policy, images(40, 'web'), 'rollback'));
      expect(note).toContain(`${START}: Policy "no "criticals"" blocked rollback: 40 image(s) matched severity threshold images=[registry.example.com/team/web-0@sha256:`);
      expect(note).toMatch(/ and \d+ more\]\. It did not restore the previous version\.$/);
      const named = note.match(/@sha256:/g)?.length ?? 0;
      expect(named + Number(note.match(/ and (\d+) more/)?.[1])).toBe(40);
      expect(note.length).toBeLessThan(4200);
    });

    it('does so for each of its two lists, and quotes nothing of why an image was not scanned', () => {
      const note = refused(describePolicyBlock(
        policy, [...images(300, 'web'), ...images(300, 'api', { reasons: [], error: RAW_ROLLBACK_ERROR })], 'rollback',
      ));
      expect(note).toMatch(/300 image\(s\) matched .*web-0@.* more\]; 300 image\(s\) could not be evaluated images=\[.*api-0@.* more\]\. It did/);
      expect(note.length).toBeLessThan(4200);
      expect(note).not.toContain('S3cretPw');
    });

    it('still repeats nothing when something was added to it', () => {
      const message = describePolicyBlock(policy, images(40, 'web'), 'rollback');
      expect(refused(`${message}: ${RAW_ROLLBACK_ERROR}`)).toBe(`${START}. It did not restore the previous version.`);
    });
  });

  it.each(Object.entries(QUOTED_ROLLBACK_CODES))('words %s itself, whatever the message holds', (code, reason) => {
    // A link that refuses after that has words of its own, see below.
    const isRefusal = code === 'restore_link_refused';
    const error = Object.assign(new Error(RAW_ROLLBACK_ERROR), { code, failureClass: isRefusal ? 'pre_mutation' : 'post_mutation' });
    // No version was started then, so nothing about it is in doubt.
    const ending = isRefusal || ['NO_PREVIOUS_VERSION', 'PREVIOUS_VERSION_RUNS'].includes(code) ? 'It did not restore' : 'It may not have started';
    expect(rollbackErrorNote(error)).toBe(`${START}${reason ? `: ${reason}` : ''}. ${ending} the previous version.`);
  });

  it.each([
    ['restore_link_refused', 'a link in the stack leads somewhere a rollback must not write',
      ', and files that services mount had already been replaced with copies of themselves'],
    ['rollback_copy_failed', 'Sencho could not keep a copy of a file that a service mounts and the rollback would replace',
      ', and a file that it had already kept was gone, so check the files that the services mount'],
  ])('says for %s whether files had been kept by then, and never that a version may have started', (code, reason, afterKeep) => {
    const noteFor = (failureClass: string) => rollbackErrorNote(Object.assign(new Error(RAW_ROLLBACK_ERROR), { code, failureClass }));
    expect(noteFor('pre_mutation')).toBe(`${START}: ${reason}. It did not restore the previous version.`);
    expect(noteFor('post_mutation')).toBe(`${START}: ${reason}${afterKeep}. It did not restore the previous version.`);
  });

  it.each(['EACCES', undefined, 'ROLLBACK_PROHIBITED', 'constructor'])('says only that it failed for the code %s with an unknown message', (code) => {
    expect(rollbackNote({ code, error: RAW_ROLLBACK_ERROR }, false)).toBe(`${START}. It may not have started the previous version.`);
    expect(rollbackNote({ code, error: 'x'.repeat(100_000) }, false)).toBe(`${START}. It may not have started the previous version.`);
    expect(rollbackErrorNote(RAW_ROLLBACK_ERROR)).not.toContain('S3cretPw');
  });

  describe('of a rollback that left services out', () => {
    it.each([
      [['web-1.a'], 'without the service "web-1.a", which ran before: its files do not define it.'],
      [['web', 'db_1'], 'without the services "web", "db_1", which ran before: its files do not define them.'],
      [[], 'without one or more services that ran before: its files do not define them.'],
    ])('names %j and leaves the advice out', (services, ending) => {
      const error = Object.assign(new Error(servicesNotRestored(services)), { code: 'SERVICES_NOT_RESTORED' });
      const note = rollbackErrorNote(error);
      expect(note).toBe(`The rollback is incomplete. The previous version is back ${ending}`);
      expect(rollbackNoteIn(withRollbackNote('crash', note))).toBe(note);
      expect(withoutRollbackNote(withRollbackNote('crash', note))).toBe('crash');
    });

    it('says that the volumes differ, alone and after the services', () => {
      const volumes = 'The previous version runs under the changed project name, which has its own volumes.';
      expect(incompleteRollbackNote(VOLUMES_OF_EARLIER_NAME)).toBe(`The rollback is incomplete. ${volumes}`);
      expect(incompleteRollbackNote(`${servicesNotRestored(['web'])} ${VOLUMES_OF_EARLIER_NAME}`)).toBe(
        'The rollback is incomplete. The previous version is back without the service "web", which ran before: '
        + `its files do not define it. ${volumes}`,
      );
    });

    it('repeats nothing it does not know', () => {
      for (const text of [RAW_ROLLBACK_ERROR, `${RAW_ROLLBACK_ERROR} ${servicesNotRestored(['web'])}`, 'x'.repeat(100_000)]) {
        expect(incompleteRollbackNote(text))
          .toBe('The rollback is incomplete. The previous version is back without one or more services that ran before.');
      }
    });
  });

  it.each(['NODE_UNREACHABLE', 'RECOVERY_POINT_UNCONFIRMED'])('claims nothing when the restore may have worked (%s)', (code) => {
    expect(rollbackNote({ code, error: RAW_ROLLBACK_ERROR }, false)).toBe(UNCONFIRMED_ROLLBACK_NOTE);
  });

  it('is replaced by a newer one, and taken off without touching the failure it was added to', () => {
    const crash = 'CONTAINER_CRASHED\nExit Code: 1';
    const notes = [rollbackNote({ code: 'STACK_BUSY' }, true), UNCONFIRMED_ROLLBACK_NOTE, rollbackNote(null, false)];
    let text: string | null = crash;
    for (const note of notes) {
      text = withRollbackNote(text, note);
      expect(text).toBe(`${crash}\n${note}`);
      expect(withoutRollbackNote(note)).toBeNull();
    }
    expect(withoutRollbackNote(text)).toBe(crash);
    expect(withoutRollbackNote(null)).toBeNull();
  });

  it('says of a rollback that worked what it left out and what it left stopped, on one line that comes off as a whole', () => {
    const names = Array.from({ length: 22 }, (_, index) => `job-${index}`);
    const note = completedRollbackNote({ notRestored: servicesNotRestored(['cache']), stoppedServices: names })!;
    expect(note).toBe('The rollback is incomplete. The previous version is back without the service "cache", which ran before: its files do not define it. '
      + `The automatic rollback left stopped what was not running when the recovery point was taken: ${names.slice(0, 20).join(', ')} and 2 more.`);
    expect(withoutRollbackNote(withRollbackNote('crash', note))).toBe('crash');
    const stopped = completedRollbackNote({ stoppedServices: ['web'] })!;
    expect(withoutRollbackNote(withRollbackNote('crash', stopped))).toBe('crash');
    expect(completedRollbackNote({ stoppedServices: [] })).toBeNull();
  });

  it('says that it is the earlier one under a newer failure, once, and not after that failure is gone', () => {
    const note = rollbackNote({ code: 'STACK_BUSY' }, true);
    const first = keepRollbackNote('port in use', `crash\n${note}`);
    expect(first).toBe(`port in use\nEarlier: ${note}`);
    const second = keepRollbackNote('node busy', first);
    expect(second).toBe(`node busy\nEarlier: ${note}`);
    expect(rollbackNoteIn(second)).toBe(`Earlier: ${note}`);
    expect(withoutRollbackNote(second)).toBe('node busy');
    expect(keepRollbackNote(null, second)).toBe(note);
    expect(withRollbackNote(second, UNCONFIRMED_ROLLBACK_NOTE)).toBe(`node busy\n${UNCONFIRMED_ROLLBACK_NOTE}`);
    expect(rollbackNoteIn('port in use')).toBeNull();
  });
});
