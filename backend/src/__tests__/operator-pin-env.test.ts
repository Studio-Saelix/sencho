/**
 * Slice C install visibility: the environment pin logs the installed key id
 * and fingerprint, warns on a second hub instance or a conflict, and keeps the
 * existing fail-closed install behaviour.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { setupTestDb, cleanupTestDb } from './helpers/setupTestDb';

let tmpDir: string;
let NodeOperatorKeyring: typeof import('../services/operatorAssertion/nodeIdentity').NodeOperatorKeyring;
let HubOperatorKeyService: typeof import('../services/operatorAssertion/hubKey').HubOperatorKeyService;
let installOperatorKeyFromEnvironment: typeof import('../services/operatorAssertion/distribution').installOperatorKeyFromEnvironment;
let installOperatorKeyring: typeof import('../services/operatorAssertion/distribution').installOperatorKeyring;
let buildOperatorKeyringPayload: typeof import('../services/operatorAssertion/distribution').buildOperatorKeyringPayload;
let generateHubKey: typeof import('../services/operatorAssertion/crypto').generateHubKey;
let RETIRED_KEY_GRACE_MS: typeof import('../services/operatorAssertion/nodeIdentity').RETIRED_KEY_GRACE_MS;
let cryptoModule: typeof import('crypto');

function envFor(key: {
  kid: string;
  publicKeyPem: string;
  instanceId: string;
  activatedAt: number;
} | {
  kid: string;
  publicKeyPem: string;
}, instanceId: string, activatedAt = 1_700_000_000_000): NodeJS.ProcessEnv {
  const der = cryptoModule.createPublicKey(key.publicKeyPem).export({ type: 'spki', format: 'der' });
  return {
    SENCHO_HUB_OPERATOR_INSTANCE: instanceId,
    SENCHO_HUB_OPERATOR_KID: key.kid,
    SENCHO_HUB_OPERATOR_KEY_B64: der.toString('base64'),
    SENCHO_HUB_OPERATOR_ACTIVATED_AT: String(activatedAt),
  };
}

function captured(spy: { mock: { calls: unknown[][] } }): string {
  return spy.mock.calls.map((call) => call.map(String).join(' ')).join('\n');
}

beforeEach(async () => {
  vi.restoreAllMocks();
  if (!tmpDir) return;
  const fs = await import('fs');
  const path = await import('path');
  fs.rmSync(path.join(tmpDir, 'operator', 'keyring.json'), { force: true });
  fs.rmSync(path.join(tmpDir, 'operator', 'hub-key.json'), { force: true });
  NodeOperatorKeyring.resetForTest();
  HubOperatorKeyService.resetForTest();
});

beforeAll(async () => {
  tmpDir = await setupTestDb();
  ({ NodeOperatorKeyring, RETIRED_KEY_GRACE_MS } = await import('../services/operatorAssertion/nodeIdentity'));
  ({ HubOperatorKeyService } = await import('../services/operatorAssertion/hubKey'));
  ({
    installOperatorKeyFromEnvironment,
    installOperatorKeyring,
    buildOperatorKeyringPayload,
  } = await import('../services/operatorAssertion/distribution'));
  ({ generateHubKey } = await import('../services/operatorAssertion/crypto'));
  cryptoModule = await import('crypto');
});

afterAll(() => cleanupTestDb(tmpDir));

describe('environment pin install log', () => {
  it('logs the kid and fingerprint at INFO and never the public key', () => {
    const key = generateHubKey();
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const installed = installOperatorKeyFromEnvironment(envFor(key, '11111111-1111-4111-8111-111111111111'));
    expect(installed).toBe(true);
    expect(NodeOperatorKeyring.getInstance().getPin(key.kid)).not.toBeNull();
    const output = captured(log);
    expect(output).toContain(`Hub operator key pinned: kid=${key.kid}`);
    expect(output).toContain(`fingerprint=${key.fingerprint}`);
    expect(output).not.toContain('BEGIN PUBLIC KEY');
    expect(output).not.toContain(key.publicKeyPem);
  });

  it('changes nothing when the kid does not match the key', () => {
    const key = generateHubKey();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const env = envFor(key, '11111111-1111-4111-8111-111111111111');
    env.SENCHO_HUB_OPERATOR_KID = `hk_${'0'.repeat(32)}`;
    expect(installOperatorKeyFromEnvironment(env)).toBe(false);
    expect(NodeOperatorKeyring.getInstance().listPins()).toEqual([]);
    expect(captured(warn)).toContain('Could not install the enrollment hub operator key');
  });

  it('refuses a conflicting key under a known kid and keeps the stored pin', () => {
    const first = generateHubKey();
    expect(installOperatorKeyFromEnvironment(envFor(first, '11111111-1111-4111-8111-111111111111'))).toBe(true);
    // The same key id under a different hub instance is a conflict, never an
    // overwrite: a cloned keyring or a second hub must not silently take over.
    const env = envFor(first, '33333333-3333-4333-8333-333333333333');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(installOperatorKeyFromEnvironment(env)).toBe(false);
    const pins = NodeOperatorKeyring.getInstance().listPins();
    expect(pins).toHaveLength(1);
    expect(pins[0].publicKeyPem).toBe(first.publicKeyPem);
    expect(captured(warn)).toContain(`Environment pin conflicts with an existing pin for kid=${first.kid}`);
  });

  it('adds a second hub instance and warns with a named line', () => {
    const first = generateHubKey();
    const second = generateHubKey();
    expect(installOperatorKeyFromEnvironment(envFor(first, '11111111-1111-4111-8111-111111111111'))).toBe(true);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(installOperatorKeyFromEnvironment(envFor(second, '22222222-2222-4222-8222-222222222222'))).toBe(true);
    expect(NodeOperatorKeyring.getInstance().listPins()).toHaveLength(2);
    const output = captured(warn);
    expect(output).toContain('Environment pin adds a second hub instance');
    expect(output).toContain('22222222-2222-4222-8222-222222222222');
  });

  it('does not clear an existing retirement marker', () => {
    const key = generateHubKey();
    const env = envFor(key, '11111111-1111-4111-8111-111111111111');
    expect(installOperatorKeyFromEnvironment(env)).toBe(true);
    const retiredAt = Date.now();
    expect(NodeOperatorKeyring.getInstance().markRetired(key.kid, retiredAt)).toBe(true);
    expect(installOperatorKeyFromEnvironment(env)).toBe(true);
    expect(NodeOperatorKeyring.getInstance().getPin(key.kid)?.retiredAt).toBe(retiredAt);
  });

  it('logs the retired key id and hub retirement time at INFO once when the proof is applied', () => {
    const service = HubOperatorKeyService.getInstance();
    const stale = service.getActivePublicKey();
    NodeOperatorKeyring.getInstance().clear();
    const rotated = service.rotate();
    const retired = service.retire(stale.kid);
    expect(installOperatorKeyFromEnvironment(envFor(stale, stale.instanceId))).toBe(true);
    expect(installOperatorKeyFromEnvironment(envFor(rotated, rotated.instanceId))).toBe(true);

    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(installOperatorKeyring(buildOperatorKeyringPayload()).ok).toBe(true);
    const output = captured(log);
    expect(output).toContain(`[Pilot] Hub operator key retired: kid=${stale.kid} retiredAt=${retired.retiredAt}`);
    expect(output).not.toMatch(/BEGIN PUBLIC KEY|PRIVATE KEY|publicKeyPem/);

    // A repeated delivery is idempotent and does not repeat the line.
    log.mockClear();
    expect(installOperatorKeyring(buildOperatorKeyringPayload()).ok).toBe(true);
    expect(captured(log)).not.toContain('Hub operator key retired');
  });

  it('lets the next keyring retirement proof correct a stale environment pin', () => {
    const service = HubOperatorKeyService.getInstance();
    const stale = service.getActivePublicKey();
    // Simulate a keyring restore that lost the retirement, then a stale compose
    // re-installs the old key as trusted.
    NodeOperatorKeyring.getInstance().clear();
    const rotated = service.rotate();
    service.retire(stale.kid);
    expect(installOperatorKeyFromEnvironment(envFor(stale, stale.instanceId))).toBe(true);
    expect(NodeOperatorKeyring.getInstance().getPinState(stale.kid)).toBe('ok');

    installOperatorKeyring(buildOperatorKeyringPayload());
    const retiredPin = NodeOperatorKeyring.getInstance().getPin(stale.kid);
    expect(retiredPin?.retiredAt).not.toBeNull();
    expect(NodeOperatorKeyring.getInstance().getPinState(stale.kid, (retiredPin!.retiredAt ?? 0) + RETIRED_KEY_GRACE_MS + 1))
      .toBe('retired');
    expect(NodeOperatorKeyring.getInstance().getPin(rotated.kid)).toBeNull();
  });
});
