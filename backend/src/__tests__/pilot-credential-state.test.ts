import { describe, expect, it } from 'vitest';
import { derivePilotCredential } from '../services/PilotCredentialState';

const now = Date.UTC(2026, 11, 9);
const node = {
  type: 'remote' as const,
  mode: 'pilot_agent' as const,
  pilot_credential_verified_at: null as number | null,
  pilot_credential_generation: null as string | null,
  pilot_last_seen: now - 60_000,
  pilot_agent_version: '1.2.3',
};

describe('derivePilotCredential', () => {
  it('calls a connected current generation verified and a disconnected one offline', () => {
    const enrollment = { token_hash: 'a'.repeat(64), expires_at: now + 60_000, used_at: now - 10_000 };
    const verified = { ...node, pilot_credential_verified_at: now - 5_000, pilot_credential_generation: enrollment.token_hash };
    expect(derivePilotCredential(verified, enrollment, true, null, now).state).toBe('verified');
    expect(derivePilotCredential(verified, enrollment, false, null, now).state).toBe('offline');
    expect(derivePilotCredential(verified, enrollment, true, null, now).generationPrefix).toBe('aaaaaaaa');
  });

  it('keeps a minted but unused enrollment pending, even after a legacy refusal', () => {
    const enrollment = { token_hash: 'b'.repeat(64), expires_at: now + 60_000, used_at: null };
    const reading = derivePilotCredential(node, enrollment, false, { reason: 'credential_legacy', at: now }, now);
    expect(reading.state).toBe('pending');
    expect(reading.pendingExpiresAt).toBe(enrollment.expires_at);
    expect(reading.lastFailure?.reason).toBe('credential_legacy');
  });

  it('names a legacy credential from a used row and a node that connected before', () => {
    const enrollment = { token_hash: 'c'.repeat(64), expires_at: now - 10_000, used_at: now - 20_000 };
    expect(derivePilotCredential(node, enrollment, false, null, now).state).toBe('legacy');
  });

  it('keeps an unused but expired enrollment pending with an expired reason', () => {
    const enrollment = { token_hash: 'd'.repeat(64), expires_at: now - 1, used_at: null };
    const reading = derivePilotCredential(node, enrollment, false, null, now);
    expect(reading.state).toBe('pending');
    expect(reading.pendingReason).toBe('expired');
  });

  it('marks a refusal after verification as failed, and a legacy-shaped refusal as legacy', () => {
    const enrollment = { token_hash: 'e'.repeat(64), expires_at: now - 10_000, used_at: now - 20_000 };
    expect(derivePilotCredential(node, enrollment, false, { reason: 'enrollment_used', at: now }, now).state).toBe('failed');
    expect(derivePilotCredential(node, enrollment, false, { reason: 'credential_legacy', at: now }, now).state).toBe('legacy');
  });

  it('keeps an applied but unverified generation pending until the reconnect proves it', () => {
    const enrollment = { token_hash: 'f'.repeat(64), expires_at: now - 1, used_at: now - 5_000 };
    const requested = { ...node, pilot_reenrollment_requested_at: now - 10_000 };
    expect(derivePilotCredential(requested, enrollment, false, null, now).state).toBe('pending');
    expect(derivePilotCredential(requested, enrollment, false, { reason: 'credential_expired', at: now }, now).state).toBe('failed');
    expect(derivePilotCredential(requested, enrollment, false, { reason: 'credential_legacy', at: now }, now).state).toBe('pending');
  });

  it('marks a local or proxy node ineligible rather than inventing a credential state', () => {
    expect(derivePilotCredential({ ...node, mode: 'proxy' }, undefined, false, null, now)).toMatchObject({
      eligible: false,
      state: 'not_applicable',
    });
  });
});
