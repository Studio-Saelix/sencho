/**
 * Slice 6a: the agent-side keyring repair CLI.
 *
 * Each behaviour here fails if the command, the removal methods or the
 * fail-closed rule they rely on is removed: list and show print the pins, a
 * removal is refused for an unknown id, an environment-supplied pin warns with
 * the variable to remove, a removed pin verifies nothing afterwards, the file
 * stays mode 0600, a conflicting key under a known id is refused, no command
 * touches the network, and removing the last pin leaves the node
 * unadministrable rather than trusting anything by default.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import crypto from 'crypto';
import fs from 'fs';
import net from 'net';
import http from 'http';
import https from 'https';
import dns from 'dns';
import { setupTestDb, cleanupTestDb } from './helpers/setupTestDb';

let tmpDir: string;
let listOperatorKeyring: typeof import('../cli/operatorKeyring').listOperatorKeyring;
let showOperatorKeyring: typeof import('../cli/operatorKeyring').showOperatorKeyring;
let removeOperatorKeyringPin: typeof import('../cli/operatorKeyring').removeOperatorKeyringPin;
let removeOperatorKeyringInstance: typeof import('../cli/operatorKeyring').removeOperatorKeyringInstance;
let NodeOperatorKeyring: typeof import('../services/operatorAssertion/nodeIdentity').NodeOperatorKeyring;
let NodeInstallationIdentity: typeof import('../services/operatorAssertion/nodeIdentity').NodeInstallationIdentity;
let operatorKeyringPath: typeof import('../services/operatorAssertion/nodeIdentity').operatorKeyringPath;
let generateHubKey: typeof import('../services/operatorAssertion/crypto').generateHubKey;
let base64UrlEncode: typeof import('../services/operatorAssertion/crypto').base64UrlEncode;
let signEd25519: typeof import('../services/operatorAssertion/crypto').signEd25519;
let operatorHandshakeBytes: typeof import('../services/operatorAssertion/distribution').operatorHandshakeBytes;
let verifyOperatorHandshake: typeof import('../services/operatorAssertion/distribution').verifyOperatorHandshake;
let signOperatorAssertion: typeof import('../services/operatorAssertion/assertion').signOperatorAssertion;
let verifyInboundOperatorAssertion: typeof import('../services/operatorAssertion/verify').verifyInboundOperatorAssertion;

const HUB_A = '11111111-1111-4111-8111-111111111111';
const HUB_B = '22222222-2222-4222-8222-222222222222';
const ACTIVATED_AT = 1_700_000_000_000;

function keyring() {
  return NodeOperatorKeyring.getInstance();
}

function pin(key: ReturnType<typeof generateHubKey>, hubInstanceId = HUB_A, activatedAt = ACTIVATED_AT): void {
  keyring().trust({
    kid: key.kid,
    publicKeyPem: key.publicKeyPem,
    hubInstanceId,
    activatedAt,
    retiredAt: null,
  });
}

function keyringFile(): string {
  return operatorKeyringPath();
}

function fileMode(): number {
  return fs.statSync(keyringFile()).mode & 0o777;
}

function handshakeFor(key: ReturnType<typeof generateHubKey>, nonce = 'n'.repeat(32)) {
  return {
    type: 'operator-handshake',
    nonce,
    kid: key.kid,
    signature: base64UrlEncode(signEd25519(operatorHandshakeBytes(nonce, key.kid), key.privateKeyPem)),
  };
}

function signedAssertionFor(key: ReturnType<typeof generateHubKey>): string {
  const installationId = NodeInstallationIdentity.getInstance().getInstallationId();
  const now = Math.floor(Date.now() / 1000);
  return signOperatorAssertion(
    {
      iss: HUB_A,
      kid: key.kid,
      aud: installationId,
      sub: '7',
      username: 'operator',
      role: 'admin',
      stack_evidence: [],
      node_evidence: [],
      htm: 'GET',
      htu: '/api/build-info',
      body_rule: 'none',
      body_sha256: null,
      idem: null,
      jti: crypto.randomUUID(),
      iat: now,
      exp: now + 60,
      corr: crypto.randomUUID(),
    } as unknown as Parameters<typeof signOperatorAssertion>[0],
    key.privateKeyPem,
  );
}

function verificationRequest(): import('express').Request {
  return {
    method: 'GET',
    headers: {},
    originalUrl: '/api/build-info',
    path: '/api/build-info',
  } as unknown as import('express').Request;
}

beforeEach(() => {
  vi.restoreAllMocks();
  if (!tmpDir) return;
  fs.rmSync(keyringFile(), { force: true });
  NodeOperatorKeyring.resetForTest();
  NodeInstallationIdentity.resetForTest();
});

beforeAll(async () => {
  tmpDir = await setupTestDb();
  ({
    listOperatorKeyring,
    showOperatorKeyring,
    removeOperatorKeyringPin,
    removeOperatorKeyringInstance,
  } = await import('../cli/operatorKeyring'));
  ({ NodeOperatorKeyring, NodeInstallationIdentity, operatorKeyringPath } =
    await import('../services/operatorAssertion/nodeIdentity'));
  ({
    generateHubKey,
    base64UrlEncode,
    signEd25519,
  } = await import('../services/operatorAssertion/crypto'));
  ({ operatorHandshakeBytes, verifyOperatorHandshake } = await import('../services/operatorAssertion/distribution'));
  ({ signOperatorAssertion } = await import('../services/operatorAssertion/assertion'));
  ({ verifyInboundOperatorAssertion } = await import('../services/operatorAssertion/verify'));
});

afterAll(() => cleanupTestDb(tmpDir));

describe('list', () => {
  it('prints every pin with kid, hub instance, activation, retirement and fingerprint', () => {
    const active = generateHubKey();
    const retired = generateHubKey();
    pin(active);
    pin(retired, HUB_B, ACTIVATED_AT + 5);
    keyring().markRetired(retired.kid, ACTIVATED_AT + 10);

    const result = listOperatorKeyring();
    expect(result.ok).toBe(true);
    expect(result.message).toContain(keyringFile());
    expect(result.message).toContain('pins: 2');
    expect(result.message).toContain(`kid=${active.kid} hubInstanceId=${HUB_A}`);
    expect(result.message).toContain(`fingerprint=${active.fingerprint}`);
    expect(result.message).toContain(`activatedAt=${ACTIVATED_AT}`);
    expect(result.message).toContain(`kid=${retired.kid} hubInstanceId=${HUB_B}`);
    expect(result.message).toContain(`activatedAt=${ACTIVATED_AT + 5}`);
    expect(result.message).toContain(`retiredAt=${ACTIVATED_AT + 10}`);
    expect(result.message).toContain('administration: administrable');
  });

  it('prints an empty keyring as unadministrable', () => {
    const result = listOperatorKeyring();
    expect(result.ok).toBe(true);
    expect(result.message).toContain('pins: 0');
    expect(result.message).toContain('administration: unadministrable');
  });
});

describe('show', () => {
  it("prints this node's key ids and fingerprints for comparison with the hub", () => {
    const key = generateHubKey();
    pin(key);

    const result = showOperatorKeyring();
    expect(result.ok).toBe(true);
    expect(result.message).toContain(`nodeKeyIds: ${key.kid}`);
    expect(result.message).toContain(`${key.kid} ${key.fingerprint}`);
    expect(result.message).toContain('administration: administrable');
    expect(result.message).toContain('operatorKey.js show');
  });

  it('prints none when no pin is held', () => {
    const result = showOperatorKeyring();
    expect(result.ok).toBe(true);
    expect(result.message).toContain('nodeKeyIds: none');
    expect(result.message).toContain('administration: unadministrable');
  });
});

describe('remove', () => {
  it('removes one pin, keeps the others and states the fail-closed rule', () => {
    const removed = generateHubKey();
    const kept = generateHubKey();
    pin(removed);
    pin(kept, HUB_B);

    const result = removeOperatorKeyringPin(removed.kid);
    expect(result.ok).toBe(true);
    expect(result.message).toContain(`Removed pin kid=${removed.kid}`);
    expect(result.message).toContain('never falls back to another pinned key');
    expect(result.message).toContain('Other pins keep their existing state');
    expect(keyring().getPin(removed.kid)).toBeNull();
    expect(keyring().getPin(kept.kid)).not.toBeNull();
    expect(keyring().listPins()).toHaveLength(1);
  });

  it('refuses an unknown key id without writing the keyring', () => {
    const key = generateHubKey();
    pin(key);
    const before = fs.readFileSync(keyringFile(), 'utf8');

    const result = removeOperatorKeyringPin(`hk_${'0'.repeat(32)}`);
    expect(result.ok).toBe(false);
    expect(result.message).toContain('Nothing was removed');
    expect(fs.readFileSync(keyringFile(), 'utf8')).toBe(before);

    const invalid = removeOperatorKeyringPin('not-a-kid');
    expect(invalid.ok).toBe(false);
    expect(invalid.message).toContain('Invalid hub key id');
  });

  it('warns with the environment variable that would re-install the removed pin', () => {
    const key = generateHubKey();
    pin(key);
    const der = crypto.createPublicKey(key.publicKeyPem).export({ type: 'spki', format: 'der' });

    const result = removeOperatorKeyringPin(key.kid, {
      SENCHO_HUB_OPERATOR_INSTANCE: HUB_A,
      SENCHO_HUB_OPERATOR_KID: key.kid,
      SENCHO_HUB_OPERATOR_KEY_B64: der.toString('base64'),
      SENCHO_HUB_OPERATOR_ACTIVATED_AT: String(ACTIVATED_AT),
    });
    expect(result.ok).toBe(true);
    expect(result.message).toContain('WARNING');
    expect(result.message).toContain('SENCHO_HUB_OPERATOR_KID');
    expect(result.message).toContain('The next container recreate silently re-installs this pin');
    expect(result.message).toContain('Remove SENCHO_HUB_OPERATOR_KID');
    expect(result.message).toContain('sencho-agent compose environment');
  });

  it('names all three environment variables that supply the removed pin', () => {
    const key = generateHubKey();
    pin(key);
    const der = crypto.createPublicKey(key.publicKeyPem).export({ type: 'spki', format: 'der' });

    const result = removeOperatorKeyringPin(key.kid, {
      SENCHO_HUB_OPERATOR_INSTANCE: HUB_A,
      SENCHO_HUB_OPERATOR_KID: key.kid,
      SENCHO_HUB_OPERATOR_KEY_B64: der.toString('base64'),
    });
    expect(result.ok).toBe(true);
    expect(result.message).toContain(
      `WARNING: kid=${key.kid} is still supplied by SENCHO_HUB_OPERATOR_KID and `
      + "SENCHO_HUB_OPERATOR_KEY_B64 and SENCHO_HUB_OPERATOR_INSTANCE in this container's environment.",
    );
    expect(result.message).toContain(
      'Remove SENCHO_HUB_OPERATOR_KID and SENCHO_HUB_OPERATOR_KEY_B64 and '
      + 'SENCHO_HUB_OPERATOR_INSTANCE from the sencho-agent compose environment',
    );
  });

  it('names only the key id and instance when the base64 variable does not supply the pin', () => {
    const key = generateHubKey();
    pin(key);

    const result = removeOperatorKeyringPin(key.kid, {
      SENCHO_HUB_OPERATOR_INSTANCE: HUB_A,
      SENCHO_HUB_OPERATOR_KID: key.kid,
    });
    expect(result.ok).toBe(true);
    expect(result.message).toContain(
      `WARNING: kid=${key.kid} is still supplied by SENCHO_HUB_OPERATOR_KID and `
      + "SENCHO_HUB_OPERATOR_INSTANCE in this container's environment.",
    );
    expect(result.message).not.toContain('SENCHO_HUB_OPERATOR_KEY_B64');
  });

  it('names both key identifiers when the instance does not supply the pin', () => {
    const key = generateHubKey();
    pin(key);
    const der = crypto.createPublicKey(key.publicKeyPem).export({ type: 'spki', format: 'der' });

    const result = removeOperatorKeyringPin(key.kid, {
      SENCHO_HUB_OPERATOR_KID: key.kid,
      SENCHO_HUB_OPERATOR_KEY_B64: der.toString('base64'),
    });
    expect(result.ok).toBe(true);
    expect(result.message).toContain(
      `WARNING: kid=${key.kid} is still supplied by SENCHO_HUB_OPERATOR_KID and `
      + "SENCHO_HUB_OPERATOR_KEY_B64 in this container's environment.",
    );
    expect(result.message).not.toContain('SENCHO_HUB_OPERATOR_INSTANCE');
  });

  it('names a single supplying variable unchanged', () => {
    const key = generateHubKey();
    pin(key);

    const result = removeOperatorKeyringPin(key.kid, {
      SENCHO_HUB_OPERATOR_KID: key.kid,
    });
    expect(result.ok).toBe(true);
    expect(result.message).toContain(
      `WARNING: kid=${key.kid} is still supplied by SENCHO_HUB_OPERATOR_KID in this container's environment.`,
    );
    expect(result.message).not.toContain('SENCHO_HUB_OPERATOR_KEY_B64');
    expect(result.message).not.toContain('SENCHO_HUB_OPERATOR_INSTANCE');
  });

  it('does not warn when the environment does not supply the pin', () => {
    const key = generateHubKey();
    const other = generateHubKey();
    pin(key);
    const result = removeOperatorKeyringPin(key.kid, {
      SENCHO_HUB_OPERATOR_INSTANCE: HUB_A,
      SENCHO_HUB_OPERATOR_KID: other.kid,
    });
    expect(result.ok).toBe(true);
    expect(result.message).not.toContain('WARNING');
  });

  it('removing the last pin leaves the node unadministrable, not trusting anything by default', () => {
    const key = generateHubKey();
    pin(key);

    const result = removeOperatorKeyringPin(key.kid);
    expect(result.ok).toBe(true);
    expect(result.message).toContain('No trusted pin remains');
    expect(result.message).toContain('unadministrable');
    expect(keyring().listPins()).toEqual([]);
    expect(keyring().hasTrustedPin()).toBe(false);
    expect(keyring().getPin(key.kid)).toBeNull();
    expect(keyring().getPinState(key.kid)).toBe('unknown');
  });

  it('cannot verify a handshake or an assertion after the pin is removed', () => {
    const key = generateHubKey();
    pin(key);
    const handshake = handshakeFor(key);
    const token = signedAssertionFor(key);
    const now = Date.now();

    expect(verifyOperatorHandshake(handshake, now).ok).toBe(true);
    expect(verifyInboundOperatorAssertion(verificationRequest(), token, now).ok).toBe(true);

    expect(removeOperatorKeyringPin(key.kid).ok).toBe(true);

    expect(verifyOperatorHandshake(handshake, now)).toEqual({ ok: false, reason: 'unknown_key' });
    const refused = verifyInboundOperatorAssertion(verificationRequest(), token, now);
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.reason).toBe('unknown_key');
  });

  it('keeps the keyring file mode 0600 across a removal', () => {
    const first = generateHubKey();
    const second = generateHubKey();
    pin(first);
    pin(second, HUB_B);
    expect(fileMode()).toBe(0o600);

    expect(removeOperatorKeyringPin(first.kid).ok).toBe(true);
    expect(fileMode()).toBe(0o600);

    expect(removeOperatorKeyringPin(second.kid).ok).toBe(true);
    expect(fileMode()).toBe(0o600);
  });

  it('refuses a conflicting key under a known kid and keeps the stored pin', () => {
    const stored = generateHubKey();
    pin(stored);

    expect(() => keyring().trust({
      kid: stored.kid,
      publicKeyPem: stored.publicKeyPem,
      hubInstanceId: HUB_B,
      activatedAt: ACTIVATED_AT,
      retiredAt: null,
    })).toThrow(/conflicts with the stored key/);

    const pins = keyring().listPins();
    expect(pins).toHaveLength(1);
    expect(pins[0].publicKeyPem).toBe(stored.publicKeyPem);
    expect(removeOperatorKeyringPin(stored.kid).ok).toBe(true);
  });

  it('does not attempt any network access', () => {
    const key = generateHubKey();
    pin(key);
    const connect = vi.spyOn(net.Socket.prototype, 'connect');
    const tcpConnect = vi.spyOn(net, 'connect');
    const lookup = vi.spyOn(dns, 'lookup');
    const httpRequest = vi.spyOn(http, 'request');
    const httpsRequest = vi.spyOn(https, 'request');

    expect(listOperatorKeyring().ok).toBe(true);
    expect(showOperatorKeyring().ok).toBe(true);
    expect(removeOperatorKeyringPin(key.kid).ok).toBe(true);

    expect(connect).not.toHaveBeenCalled();
    expect(tcpConnect).not.toHaveBeenCalled();
    expect(lookup).not.toHaveBeenCalled();
    expect(httpRequest).not.toHaveBeenCalled();
    expect(httpsRequest).not.toHaveBeenCalled();
  });
});

describe('remove-instance', () => {
  it('removes every pin from one hub instance and keeps another hub', () => {
    const a1 = generateHubKey();
    const a2 = generateHubKey();
    const b1 = generateHubKey();
    pin(a1, HUB_A);
    pin(a2, HUB_A);
    pin(b1, HUB_B);

    const result = removeOperatorKeyringInstance(HUB_A);
    expect(result.ok).toBe(true);
    expect(result.message).toContain(`Removed 2 pins from hub instance ${HUB_A}`);
    expect(result.message).toContain(a1.kid);
    expect(result.message).toContain(a2.kid);
    expect(keyring().listPins().map((entry) => entry.kid)).toEqual([b1.kid]);
    expect(fileMode()).toBe(0o600);
  });

  it('warns when the environment still supplies a pin from that instance', () => {
    const key = generateHubKey();
    pin(key, HUB_A);
    const result = removeOperatorKeyringInstance(HUB_A, {
      SENCHO_HUB_OPERATOR_INSTANCE: HUB_A,
      SENCHO_HUB_OPERATOR_KID: key.kid,
    });
    expect(result.ok).toBe(true);
    expect(result.message).toContain('WARNING');
    expect(result.message).toContain('SENCHO_HUB_OPERATOR_KID');
    expect(result.message).toContain('SENCHO_HUB_OPERATOR_INSTANCE');
  });

  it('refuses an instance with no pin and leaves the keyring untouched', () => {
    const key = generateHubKey();
    pin(key, HUB_A);
    const before = fs.readFileSync(keyringFile(), 'utf8');

    const result = removeOperatorKeyringInstance(HUB_B);
    expect(result.ok).toBe(false);
    expect(result.message).toContain(`No pin from hub instance ${HUB_B} is present`);
    expect(fs.readFileSync(keyringFile(), 'utf8')).toBe(before);
  });

  it('removing the only instance leaves the node unadministrable', () => {
    const key = generateHubKey();
    pin(key, HUB_A);
    const result = removeOperatorKeyringInstance(HUB_A);
    expect(result.ok).toBe(true);
    expect(result.message).toContain('No trusted pin remains');
    expect(keyring().hasTrustedPin()).toBe(false);
  });
});
