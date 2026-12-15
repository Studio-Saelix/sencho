/**
 * Slice 3 of hub-delegated operator authorization: key rollover and retirement.
 *
 * Each behaviour here has a test that fails if the rollover, retirement,
 * distribution ordering or fail-closed rule is removed.
 */
import { setRetirementTransportForTest } from '../services/operatorAssertion/retirementDelivery';
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { setupTestDb, cleanupTestDb, TEST_USERNAME, TEST_JWT_SECRET, loginAsTestAdmin } from './helpers/setupTestDb';

let tmpDir: string;
let app: import('express').Express;
let DatabaseService: typeof import('../services/DatabaseService').DatabaseService;
let db: import('../services/DatabaseService').DatabaseService;
let HubOperatorKeyService: typeof import('../services/operatorAssertion/hubKey').HubOperatorKeyService;
let HubOperatorKeyError: typeof import('../services/operatorAssertion/hubKey').HubOperatorKeyError;
let NodeOperatorKeyring: typeof import('../services/operatorAssertion/nodeIdentity').NodeOperatorKeyring;
let NodeInstallationIdentity: typeof import('../services/operatorAssertion/nodeIdentity').NodeInstallationIdentity;
let RETIRED_KEY_GRACE_MS: number;
let buildOperatorKeyringPayload: typeof import('../services/operatorAssertion/distribution').buildOperatorKeyringPayload;
let installOperatorKeyring: typeof import('../services/operatorAssertion/distribution').installOperatorKeyring;
let buildOperatorHandshake: typeof import('../services/operatorAssertion/distribution').buildOperatorHandshake;
let verifyOperatorHandshake: typeof import('../services/operatorAssertion/distribution').verifyOperatorHandshake;
let reconcileHubOperatorKeyAtStartup: typeof import('../services/operatorAssertion/reconcile').reconcileHubOperatorKeyAtStartup;
let signOperatorAssertion: typeof import('../services/operatorAssertion/assertion').signOperatorAssertion;
let verifyInboundOperatorAssertion: typeof import('../services/operatorAssertion/verify').verifyInboundOperatorAssertion;
let OPERATOR_ASSERTION_HEADER: string;
let redactOperatorProtocolText: (value: unknown) => string;

let adminCookie: string;
let machineAuth: string;
let remoteNodeId: number;
let installationId: string;
let hubUserId: number;

function storeFile(): string {
  return path.join(tmpDir, 'operator', 'hub-key.json');
}

function machineToken(): string {
  return jwt.sign({ scope: 'node_proxy', nodeId: remoteNodeId }, TEST_JWT_SECRET, { expiresIn: '5m' });
}

function pin(key: { kid: string; publicKeyPem: string; instanceId: string; activatedAt: number }): void {
  NodeOperatorKeyring.getInstance().trust({
    kid: key.kid,
    publicKeyPem: key.publicKeyPem,
    hubInstanceId: key.instanceId,
    activatedAt: key.activatedAt - 1_000,
    retiredAt: null,
  });
}

interface ClaimOverrides {
  kid?: string;
  aud?: string;
  iss?: string;
  iat?: number;
  exp?: number;
  htm?: string;
  htu?: string;
  jti?: string;
  sub?: string;
}

function claimsFor(overrides: ClaimOverrides = {}): Record<string, unknown> {
  const key = HubOperatorKeyService.getInstance().getActivePublicKey();
  const now = Math.floor(Date.now() / 1000);
  return {
    iss: key.instanceId,
    kid: key.kid,
    aud: installationId,
    sub: String(hubUserId),
    username: TEST_USERNAME,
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
    ...overrides,
  };
}

function signedAssertion(privateKeyPem: string, overrides: ClaimOverrides = {}): string {
  return signOperatorAssertion(
    claimsFor(overrides) as unknown as Parameters<typeof signOperatorAssertion>[0],
    privateKeyPem,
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

async function rotate(): Promise<{ kid: string; fingerprint: string; instanceId: string }> {
  const res = await request(app)
    .post('/api/operator-trust/hub-key/rotate')
    .set('Cookie', adminCookie);
  expect(res.status).toBe(201);
  return res.body as { kid: string; fingerprint: string; instanceId: string };
}

beforeAll(async () => {
  tmpDir = await setupTestDb();
  ({ app } = await import('../index'));
  ({ DatabaseService } = await import('../services/DatabaseService'));
  ({
    HubOperatorKeyService,
    HubOperatorKeyError,
  } = await import('../services/operatorAssertion/hubKey'));
  ({ NodeOperatorKeyring, NodeInstallationIdentity, RETIRED_KEY_GRACE_MS } = await import('../services/operatorAssertion/nodeIdentity'));
  ({
    buildOperatorKeyringPayload,
    installOperatorKeyring,
    buildOperatorHandshake,
    verifyOperatorHandshake,
  } = await import('../services/operatorAssertion/distribution'));
  ({ signOperatorAssertion } = await import('../services/operatorAssertion/assertion'));
  ({ verifyInboundOperatorAssertion } = await import('../services/operatorAssertion/verify'));
  ({ OPERATOR_ASSERTION_HEADER } = await import('../services/operatorAssertion/types'));
  ({ redactOperatorProtocolText } = await import('../services/operatorAssertion/audit'));
  ({ reconcileHubOperatorKeyAtStartup } = await import('../services/operatorAssertion/reconcile'));

  db = DatabaseService.getInstance();
  hubUserId = db.getUserByUsername(TEST_USERNAME)!.id;
  remoteNodeId = db.addNode({
    name: 'operator-key-rollover-remote',
    type: 'remote',
    compose_dir: tmpDir,
    is_default: false,
    api_url: 'https://example.invalid',
    api_token: 'operator-key-rollover-token',
  });
  installationId = NodeInstallationIdentity.getInstance().getInstallationId();
  db.bindNodeOperatorIdentity(remoteNodeId, installationId);
  machineAuth = `Bearer ${machineToken()}`;
  adminCookie = await loginAsTestAdmin(app);
});

afterAll(() => cleanupTestDb(tmpDir));

beforeEach(() => {
  // Each test starts from a new hub key and an empty node keyring, while the
  // node's installation identity and the encryption key stay in place.
  HubOperatorKeyService.resetForTest();
  NodeOperatorKeyring.resetForTest();
  fs.rmSync(storeFile(), { force: true });
  fs.rmSync(path.join(tmpDir, 'operator', 'keyring.json'), { force: true });
  db.getDb().prepare('DELETE FROM system_state WHERE key IN (?, ?)')
    .run('hub_operator_key_id', 'hub_operator_key_set');
  const key = HubOperatorKeyService.getInstance().getActivePublicKey();
  pin(key);
});

describe('hub operator key rollover', () => {
  it('marks the new key active and distributes both keys', async () => {
    const oldKey = HubOperatorKeyService.getInstance().getActivePublicKey();
    const rotated = await rotate();

    expect(rotated.kid).not.toBe(oldKey.kid);
    expect(rotated.fingerprint).toMatch(/^SHA256:/);
    expect(HubOperatorKeyService.getInstance().getActiveKeyId()).toBe(rotated.kid);

    const payload = buildOperatorKeyringPayload();
    expect(payload.keys.map((key) => key.kid).sort()).toEqual([oldKey.kid, rotated.kid].sort());
    expect(payload.signatures.map((entry) => entry.kid).sort()).toEqual([oldKey.kid, rotated.kid].sort());
    expect(payload.retired).toBeUndefined();

    const list = await request(app)
      .get('/api/operator-trust/hub-keys')
      .set('Cookie', adminCookie);
    expect(list.status).toBe(200);
    expect(list.body.instanceId).toBe(oldKey.instanceId);
    expect(list.body.activeKid).toBe(rotated.kid);
    expect(list.body.keys).toHaveLength(2);
    expect(list.body.keys.filter((key: { active: boolean }) => key.active)).toHaveLength(1);
  });

  it('lets a node pinned to the old key verify the keyring, install the new key and verify the new handshake', async () => {
    const oldKey = HubOperatorKeyService.getInstance().getActivePublicKey();
    expect(NodeOperatorKeyring.getInstance().getPin(oldKey.kid)).not.toBeNull();

    const rotated = await rotate();
    const install = installOperatorKeyring(buildOperatorKeyringPayload());
    expect(install.ok).toBe(true);
    expect(install.installed).toBe(2);
    expect(NodeOperatorKeyring.getInstance().getPinState(rotated.kid)).toBe('ok');

    const handshake = buildOperatorHandshake('a-nonce-for-the-new-active-key');
    expect(handshake.kid).toBe(rotated.kid);
    expect(verifyOperatorHandshake(handshake)).toEqual({ ok: true });

    // The new active key signs assertions the node accepts over HTTP.
    const material = HubOperatorKeyService.getInstance().getSigningMaterial();
    const res = await request(app)
      .get('/api/build-info')
      .set('Authorization', machineAuth)
      .set(OPERATOR_ASSERTION_HEADER, signedAssertion(material.privateKeyPem));
    expect(res.status).toBe(200);
  });

  it('requires a local administrator session and never returns private material', async () => {
    const unauthenticated = await request(app).post('/api/operator-trust/hub-key/rotate');
    expect(unauthenticated.status).toBe(401);

    const machine = await request(app)
      .post('/api/operator-trust/hub-key/rotate')
      .set('Authorization', machineAuth);
    expect(machine.status).toBe(403);

    const rotated = await rotate();
    expect(JSON.stringify(rotated)).not.toMatch(/PRIVATE|privateKey|enc:/);
    const list = await request(app)
      .get('/api/operator-trust/hub-keys')
      .set('Cookie', adminCookie);
    expect(JSON.stringify(list.body)).not.toMatch(/PRIVATE|privateKey|enc:/);

    // The private key is encrypted at rest, never in the clear on disk.
    const raw = fs.readFileSync(storeFile(), 'utf8');
    expect(raw).not.toMatch(/BEGIN (RSA |EC |)PRIVATE KEY/);
    for (const key of JSON.parse(raw).keys as Array<{ privateKeyEnc: string }>) {
      expect(key.privateKeyEnc.startsWith('enc:')).toBe(true);
    }
  });
});

describe('hub operator key retirement', () => {
  it('removes a retired key from the keyring payload and stops signing with it', async () => {
    const oldKey = HubOperatorKeyService.getInstance().getActivePublicKey();
    const rotated = await rotate();
    const retired = await request(app)
      .post(`/api/operator-trust/hub-key/${oldKey.kid}/retire`)
      .set('Cookie', adminCookie)
      .send({ confirm: true, acknowledgeUnenforcedNodes: true });
    expect(retired.status).toBe(200);
    expect(retired.body.kid).toBe(oldKey.kid);
    expect(retired.body.retiredAt).toBeTypeOf('number');
    expect(retired.body.activeKid).toBe(rotated.kid);

    const payload = buildOperatorKeyringPayload();
    expect(payload.keys.map((key) => key.kid)).toEqual([rotated.kid]);
    expect(payload.signatures.map((entry) => entry.kid)).toEqual([rotated.kid]);
    expect(payload.retired?.map((entry) => entry.kid)).toEqual([oldKey.kid]);
    expect(HubOperatorKeyService.getInstance().getSigningMaterials().map((entry) => entry.kid)).toEqual([rotated.kid]);
  });

  it('refuses an assertion from a retired key after the lifetime plus skew', async () => {
    const oldKey = HubOperatorKeyService.getInstance().getActivePublicKey();
    const oldMaterial = HubOperatorKeyService.getInstance().getSigningMaterial();
    await rotate();
    // The node already trusts both keys, so it verifies the post-retirement
    // keyring and applies the retirement to its old pin.
    expect(installOperatorKeyring(buildOperatorKeyringPayload()).ok).toBe(true);

    const retire = await request(app)
      .post(`/api/operator-trust/hub-key/${oldKey.kid}/retire`)
      .set('Cookie', adminCookie)
      .send({ confirm: true, acknowledgeUnenforcedNodes: true });
    expect(retire.status).toBe(200);
    expect(installOperatorKeyring(buildOperatorKeyringPayload()).ok).toBe(true);
    const appliedRetiredAt = NodeOperatorKeyring.getInstance()
      .listPins()
      .find((entry) => entry.kid === oldKey.kid)!.retiredAt as number;
    expect(NodeOperatorKeyring.getInstance().getPinState(oldKey.kid, appliedRetiredAt + RETIRED_KEY_GRACE_MS)).toBe('ok');
    expect(NodeOperatorKeyring.getInstance().getPinState(oldKey.kid, appliedRetiredAt + RETIRED_KEY_GRACE_MS + 1)).toBe('retired');

    // In flight at the documented bound: still accepted.
    const inFlightNow = appliedRetiredAt + 30_000;
    const inFlight = signedAssertion(oldMaterial.privateKeyPem, {
      kid: oldKey.kid,
      iat: Math.floor(inFlightNow / 1000),
      exp: Math.floor(inFlightNow / 1000) + 60,
    });
    expect(verifyInboundOperatorAssertion(verificationRequest(), inFlight, inFlightNow).ok).toBe(true);

    // Past the bound: a named refusal, never a fallback.
    const afterNow = appliedRetiredAt + RETIRED_KEY_GRACE_MS + 1;
    const after = signedAssertion(oldMaterial.privateKeyPem, {
      kid: oldKey.kid,
      iat: Math.floor(afterNow / 1000),
      exp: Math.floor(afterNow / 1000) + 60,
    });
    const outcome = verifyInboundOperatorAssertion(verificationRequest(), after, afterNow);
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.reason).toBe('retired_key');
  });

  it('refuses a retired key id over HTTP with a named error after the bound', async () => {
    const oldKey = HubOperatorKeyService.getInstance().getActivePublicKey();
    const oldMaterial = HubOperatorKeyService.getInstance().getSigningMaterial();
    await rotate();
    const retire = await request(app)
      .post(`/api/operator-trust/hub-key/${oldKey.kid}/retire`)
      .set('Cookie', adminCookie)
      .send({ confirm: true, acknowledgeUnenforcedNodes: true });
    const retiredAt = retire.body.retiredAt as number;

    // Move the pin's retirement past its grace without waiting.
    NodeOperatorKeyring.getInstance().markRetired(oldKey.kid, retiredAt - RETIRED_KEY_GRACE_MS - 10_000);
    const token = signedAssertion(oldMaterial.privateKeyPem, { kid: oldKey.kid });
    const res = await request(app)
      .get('/api/build-info')
      .set('Authorization', machineAuth)
      .set(OPERATOR_ASSERTION_HEADER, token);
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('OPERATOR_KEY_RETIRED');
  });

  it('lets a node whose only pin is retired learn the retirement and fail closed', async () => {
    const oldKey = HubOperatorKeyService.getInstance().getActivePublicKey();
    NodeOperatorKeyring.getInstance().clear();
    pin(oldKey);

    const rotated = await rotate();
    const retire = await request(app)
      .post(`/api/operator-trust/hub-key/${oldKey.kid}/retire`)
      .set('Cookie', adminCookie)
      .send({ confirm: true, acknowledgeUnenforcedNodes: true });
    const retiredAt = retire.body.retiredAt as number;

    // The new keyring cannot be verified with only the retired pin.
    const install = installOperatorKeyring(buildOperatorKeyringPayload());
    expect(install.ok).toBe(false);
    expect(install.reason).toBe('unknown_signer');

    // The self-signed retirement proof applied anyway, so the node stops
    // advertising a capability it cannot use and refuses the old key later.
    expect(NodeOperatorKeyring.getInstance().getPinState(oldKey.kid, retiredAt + RETIRED_KEY_GRACE_MS + 1)).toBe('retired');
    expect(NodeOperatorKeyring.getInstance().hasTrustedPin()).toBe(false);
    expect(NodeOperatorKeyring.getInstance().getPinState(rotated.kid)).toBe('unknown');

    const meta = await request(app).get('/api/meta');
    expect(meta.body.capabilities).not.toContain('operator-assertion-v1');
  });

  it('never retires the active key, so the last trusted key is never removed', async () => {
    const oldKey = HubOperatorKeyService.getInstance().getActivePublicKey();
    const rotated = await rotate();
    const first = await request(app)
      .post(`/api/operator-trust/hub-key/${oldKey.kid}/retire`)
      .set('Cookie', adminCookie)
      .send({ confirm: true, acknowledgeUnenforcedNodes: true });
    expect(first.status).toBe(200);
    expect(HubOperatorKeyService.getInstance().listPublicKeys().map((key) => key.kid)).toEqual([rotated.kid]);

    const active = await request(app)
      .post(`/api/operator-trust/hub-key/${rotated.kid}/retire`)
      .set('Cookie', adminCookie)
      .send({ confirm: true, acknowledgeUnenforcedNodes: true });
    expect(active.status).toBe(409);
    expect(active.body.code).toBe('ACTIVE_HUB_KEY_CANNOT_BE_RETIRED');
    expect(HubOperatorKeyService.getInstance().getActiveKeyId()).toBe(rotated.kid);
    expect(() => HubOperatorKeyService.getInstance().retire(rotated.kid)).toThrow(HubOperatorKeyError);
  });

  it('requires explicit confirmation and refuses an unknown key id', async () => {
    const oldKey = HubOperatorKeyService.getInstance().getActivePublicKey();
    await rotate();
    const unconfirmed = await request(app)
      .post(`/api/operator-trust/hub-key/${oldKey.kid}/retire`)
      .set('Cookie', adminCookie)
      .send({});
    expect(unconfirmed.status).toBe(400);
    expect(unconfirmed.body.code).toBe('CONFIRMATION_REQUIRED');

    const unknown = await request(app)
      .post(`/api/operator-trust/hub-key/${'hk_' + '0'.repeat(32)}/retire`)
      .set('Cookie', adminCookie)
      .send({ confirm: true, acknowledgeUnenforcedNodes: true });
    expect(unknown.status).toBe(404);
    expect(unknown.body.code).toBe('UNKNOWN_HUB_KEY');
  });

  it('does not adopt an unknown key id as a pin', async () => {
    const unknownKid = `hk_${'a'.repeat(32)}`;
    const material = HubOperatorKeyService.getInstance().getSigningMaterial();
    const token = signedAssertion(material.privateKeyPem, { kid: unknownKid });
    const res = await request(app)
      .get('/api/build-info')
      .set('Authorization', machineAuth)
      .set(OPERATOR_ASSERTION_HEADER, token);
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('OPERATOR_KEY_NOT_PINNED');
  });
});

describe('hub operator key durability and audit', () => {
  it('survives a restart with the active and retired state intact', async () => {
    const oldKey = HubOperatorKeyService.getInstance().getActivePublicKey();
    const rotated = await rotate();
    await request(app)
      .post(`/api/operator-trust/hub-key/${oldKey.kid}/retire`)
      .set('Cookie', adminCookie)
      .send({ confirm: true, acknowledgeUnenforcedNodes: true });

    HubOperatorKeyService.resetForTest();
    const reloaded = HubOperatorKeyService.getInstance();
    expect(reloaded.getActiveKeyId()).toBe(rotated.kid);
    expect(reloaded.getSigningMaterial().kid).toBe(rotated.kid);
    const all = reloaded.listAllPublicKeys();
    expect(all.map((key) => key.kid).sort()).toEqual([oldKey.kid, rotated.kid].sort());
    expect(all.find((key) => key.kid === oldKey.kid)?.retiredAt).toBeTypeOf('number');
  });

  it('records the new active kid and trusted set so the next boot is silent', async () => {
    // Record the starting pair as a boot does, then roll over through the route.
    reconcileHubOperatorKeyAtStartup(db);
    const rotated = await rotate();

    expect(db.getRecordedHubOperatorKeyId()).toBe(rotated.kid);
    const recordedSet = db.getRecordedHubOperatorKeySet();
    const currentSet = HubOperatorKeyService.getInstance().getTrustedKeySet();
    expect(recordedSet).toEqual({ hash: currentSet.hash, kids: [...currentSet.kids].sort() });

    HubOperatorKeyService.resetForTest();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const result = reconcileHubOperatorKeyAtStartup(db);
    expect(result.changed).toBe(false);
    expect(result.setChanged).toBe(false);
    expect(warn).not.toHaveBeenCalled();
  });

  it('records a retirement so the next boot is silent', async () => {
    // The retirement is pushed to the proxy node in the background; keep that off the network.
    setRetirementTransportForTest({
      probeCapability: async () => 'unreachable',
      push: async () => ({ kind: 'failed' }),
    });
    const oldKey = HubOperatorKeyService.getInstance().getActivePublicKey();
    const rotated = await rotate();
    const retire = await request(app)
      .post(`/api/operator-trust/hub-key/${oldKey.kid}/retire`)
      .set('Cookie', adminCookie)
      .send({ confirm: true, acknowledgeUnenforcedNodes: true });
    expect(retire.status).toBe(200);

    const currentSet = HubOperatorKeyService.getInstance().getTrustedKeySet();
    expect(currentSet.kids).toEqual([rotated.kid]);
    expect(db.getRecordedHubOperatorKeyId()).toBe(rotated.kid);
    expect(db.getRecordedHubOperatorKeySet()?.hash).toBe(currentSet.hash);

    HubOperatorKeyService.resetForTest();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const result = reconcileHubOperatorKeyAtStartup(db);
    expect(result.changed).toBe(false);
    expect(result.setChanged).toBe(false);
    expect(warn).not.toHaveBeenCalled();
    setRetirementTransportForTest();
  });

  it('audits rollover and retirement with the actor, key id, instance and time, and never writes private material', async () => {
    const oldKey = HubOperatorKeyService.getInstance().getActivePublicKey();
    const rotated = await rotate();
    const retire = await request(app)
      .post(`/api/operator-trust/hub-key/${oldKey.kid}/retire`)
      .set('Cookie', adminCookie)
      .send({ confirm: true, acknowledgeUnenforcedNodes: true });
    expect(retire.status).toBe(200);

    const { entries } = db.getAuditLogs({ limit: 200 });
    const rolloverRow = entries.find((entry) => entry.summary.includes('operator_key.rollover'));
    const retireRow = entries.find((entry) => entry.summary.includes('operator_key.retire'));
    expect(rolloverRow).toBeDefined();
    expect(retireRow).toBeDefined();
    expect(rolloverRow!.username).toBe(TEST_USERNAME);
    expect(rolloverRow!.summary).toContain(rotated.kid);
    expect(rolloverRow!.summary).toContain(rotated.instanceId);
    expect(retireRow!.username).toBe(TEST_USERNAME);
    expect(retireRow!.summary).toContain(oldKey.kid);
    expect(retireRow!.summary).toContain(oldKey.instanceId);
    expect(rolloverRow!.timestamp).toBeGreaterThan(0);
    expect(JSON.stringify(entries)).not.toMatch(/PRIVATE KEY|privateKeyEnc/);
  });

  it('never writes private material to a log during rollover or retirement', async () => {
    const lines: string[] = [];
    const capture = (...args: unknown[]): void => {
      lines.push(args.map((arg) => (typeof arg === 'string' ? arg : JSON.stringify(arg))).join(' '));
    };
    const info = vi.spyOn(console, 'log').mockImplementation(capture);
    const warn = vi.spyOn(console, 'warn').mockImplementation(capture);
    const error = vi.spyOn(console, 'error').mockImplementation(capture);
    try {
      const oldKey = HubOperatorKeyService.getInstance().getActivePublicKey();
      await rotate();
      await request(app)
        .post(`/api/operator-trust/hub-key/${oldKey.kid}/retire`)
        .set('Cookie', adminCookie)
        .send({ confirm: true, acknowledgeUnenforcedNodes: true });
    } finally {
      info.mockRestore();
      warn.mockRestore();
      error.mockRestore();
    }
    const text = lines.join('\n');
    expect(text).not.toMatch(/PRIVATE KEY|privateKeyEnc|privateKeyPem/);
    expect(text).not.toMatch(/enc:[0-9a-f]{16,}/);
  });

  it('redacts an assertion from any diagnostic text', () => {
    const material = HubOperatorKeyService.getInstance().getSigningMaterial();
    const token = signedAssertion(material.privateKeyPem);
    const redacted = redactOperatorProtocolText(`${OPERATOR_ASSERTION_HEADER}: ${token}`);
    expect(redacted).not.toContain(token);
    expect(redacted).toContain('[redacted]');
  });
});
