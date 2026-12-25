/** What a failure says about the automatic rollback that did not bring the previous version back. */
import { describe, expect, it } from 'vitest';
import { describePolicyBlock } from '../helpers/policyGate';
import {
  UNCONFIRMED_ROLLBACK_NOTE, rollbackErrorNote, rollbackNote, withRollbackNote, withoutRollbackNote,
} from '../helpers/rollbackNote';
import { decideEvidenceGate } from '../services/securityEvidence';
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
  ])('repeats the refusal for %s, and nothing added to it', (_name, message) => {
    expect(refused(message)).toBe(`${START}: ${message.replace(/\.$/, '')}. It did not restore the previous version.`);
    for (const text of [`${message}: ${RAW_ROLLBACK_ERROR}`, `${RAW_ROLLBACK_ERROR} ${message}`]) {
      expect(refused(text)).toBe(`${START}. It did not restore the previous version.`);
    }
  });

  it.each(Object.entries(QUOTED_ROLLBACK_CODES))('words %s itself, whatever the message holds', (code, reason) => {
    const error = Object.assign(new Error(RAW_ROLLBACK_ERROR), { code, failureClass: 'post_mutation' });
    expect(rollbackErrorNote(error)).toBe(`${START}${reason ? `: ${reason}` : ''}. It may not have started the previous version.`);
  });

  it.each(['EACCES', undefined, 'ROLLBACK_PROHIBITED', 'constructor'])('says only that it failed for the code %s with an unknown message', (code) => {
    expect(rollbackNote({ code, error: RAW_ROLLBACK_ERROR }, false)).toBe(`${START}. It may not have started the previous version.`);
    expect(rollbackNote({ code, error: 'x'.repeat(100_000) }, false)).toBe(`${START}. It may not have started the previous version.`);
    expect(rollbackErrorNote(RAW_ROLLBACK_ERROR)).not.toContain('S3cretPw');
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
});
