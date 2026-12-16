/**
 * Retirement proofs delivered to a node over its own node credential.
 *
 * The route marks an already pinned hub key retired when the notice is signed
 * by that very key, and can do nothing else. Everything here goes through the
 * public HTTP surface; the keyring file is only read back to prove what did
 * not change.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import {
  setupTestDb,
  cleanupTestDb,
  loginAsTestAdmin,
  TEST_USERNAME,
  TEST_JWT_SECRET,
} from './helpers/setupTestDb';
import { createTestApiToken } from './helpers/apiTokenTestHelper';
import { LegacyPilotKeyringV0986 } from './fixtures/legacyPilotKeyringV0986';

type HubKeyService = typeof import('../services/operatorAssertion/hubKey').HubOperatorKeyService;
type Keyring = typeof import('../services/operatorAssertion/nodeIdentity').NodeOperatorKeyring;

let tmpDir: string;
let app: import('express').Express;
let DatabaseService: typeof import('../services/DatabaseService').DatabaseService;
let HubOperatorKeyService: HubKeyService;
let NodeOperatorKeyring: Keyring;
let RETIRED_KEY_GRACE_MS: number;
let operatorRetirementBytes: typeof import('../services/operatorAssertion/crypto').operatorRetirementBytes;
let signEd25519: typeof import('../services/operatorAssertion/crypto').signEd25519;
let base64UrlEncode: typeof import('../services/operatorAssertion/crypto').base64UrlEncode;
let signOperatorAssertion: typeof import('../services/operatorAssertion/assertion').signOperatorAssertion;
let installOperatorKeyring: typeof import('../services/operatorAssertion/distribution').installOperatorKeyring;
let OPERATOR_ASSERTION_HEADER: string;
let installationId: string;
let adminCookie: string;
let apiToken: string;
let adminId: number;

const ROUTE = '/api/operator-trust/retirements';

function machineAuth(): string {
  return `Bearer ${jwt.sign({ scope: 'node_proxy' }, TEST_JWT_SECRET, { expiresIn: '5m' })}`;
}

interface TestKey {
  kid: string;
  publicKeyPem: string;
  privateKeyPem: string;
  instanceId: string;
}

/** A hub key the node pins, with its private half so a test can sign as the holder. */
function newHubKey(instanceId: string): TestKey {
  const service = HubOperatorKeyService.getInstance();
  const key = service.getActivePublicKey();
  const material = service.getSigningMaterial();
  const pinned = { kid: key.kid, publicKeyPem: key.publicKeyPem, privateKeyPem: material.privateKeyPem, instanceId };
  NodeOperatorKeyring.getInstance().trust({
    kid: key.kid,
    publicKeyPem: key.publicKeyPem,
    hubInstanceId: instanceId,
    activatedAt: key.activatedAt - 1_000,
    retiredAt: null,
  });
  return pinned;
}

function notice(key: TestKey, retiredAt: number, signer: TestKey = key, instanceId = key.instanceId) {
  return {
    kid: key.kid,
    retiredAt,
    signature: base64UrlEncode(signEd25519(
      operatorRetirementBytes(instanceId, key.kid, retiredAt),
      signer.privateKeyPem,
    )),
  };
}

function post(body: unknown, auth: string | null = machineAuth()) {
  const req = request(app).post(ROUTE);
  if (auth) req.set('Authorization', auth);
  return req.send(body as object);
}

function pinOf(kid: string) {
  return NodeOperatorKeyring.getInstance().listPins().find((pin) => pin.kid === kid);
}

function keyringSnapshot(): string {
  return JSON.stringify(NodeOperatorKeyring.getInstance().listPins());
}

/** Rotate the hub store so the node can hold two distinct keys of one hub. */
async function twoKeys(): Promise<{ old: TestKey; current: TestKey }> {
  const hub = HubOperatorKeyService.getInstance();
  const instanceId = hub.getActivePublicKey().instanceId;
  const old = newHubKey(instanceId);
  await request(app).post('/api/operator-trust/hub-key/rotate').set('Cookie', adminCookie).expect(201);
  const current = newHubKey(instanceId);
  return { old, current };
}

beforeAll(async () => {
  tmpDir = await setupTestDb();
  ({ app } = await import('../index'));
  ({ DatabaseService } = await import('../services/DatabaseService'));
  ({ HubOperatorKeyService } = await import('../services/operatorAssertion/hubKey'));
  ({ NodeOperatorKeyring, RETIRED_KEY_GRACE_MS } = await import('../services/operatorAssertion/nodeIdentity'));
  const nodeIdentity = await import('../services/operatorAssertion/nodeIdentity');
  ({ operatorRetirementBytes, signEd25519, base64UrlEncode } = await import('../services/operatorAssertion/crypto'));
  ({ signOperatorAssertion } = await import('../services/operatorAssertion/assertion'));
  ({ installOperatorKeyring } = await import('../services/operatorAssertion/distribution'));
  ({ OPERATOR_ASSERTION_HEADER } = await import('../services/operatorAssertion/types'));
  installationId = nodeIdentity.NodeInstallationIdentity.getInstance().getInstallationId();
  const admin = DatabaseService.getInstance().getUserByUsername(TEST_USERNAME)!;
  adminId = admin.id;
  apiToken = createTestApiToken({ db: DatabaseService, scope: 'full-admin', userId: admin.id });
  adminCookie = await loginAsTestAdmin(app);
});

afterAll(() => cleanupTestDb(tmpDir));

beforeEach(() => {
  HubOperatorKeyService.resetForTest();
  NodeOperatorKeyring.resetForTest();
  fs.rmSync(path.join(tmpDir, 'operator', 'hub-key.json'), { force: true });
  fs.rmSync(path.join(tmpDir, 'operator', 'keyring.json'), { force: true });
  DatabaseService.getInstance().getDb()
    .prepare('DELETE FROM system_state WHERE key IN (?, ?)')
    .run('hub_operator_key_id', 'hub_operator_key_set');
});

describe('POST /api/operator-trust/retirements', () => {
  it('marks a pinned key retired and the node then refuses it with OPERATOR_KEY_RETIRED', async () => {
    const { old, current } = await twoKeys();
    const retiredAt = Date.now() - RETIRED_KEY_GRACE_MS - 10_000;

    const res = await post({ instanceId: old.instanceId, notices: [notice(old, retiredAt)] });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ results: [{ kid: old.kid, result: 'marked' }] });
    expect(pinOf(old.kid)?.retiredAt).toBe(retiredAt);
    expect(pinOf(current.kid)?.retiredAt).toBeNull();

    const now = Math.floor(Date.now() / 1000);
    const assertion = (key: TestKey) => signOperatorAssertion({
      iss: key.instanceId,
      kid: key.kid,
      aud: installationId,
      sub: String(adminId),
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
    } as unknown as Parameters<typeof signOperatorAssertion>[0], key.privateKeyPem);

    const refused = await request(app)
      .get('/api/build-info')
      .set('Authorization', machineAuth())
      .set(OPERATOR_ASSERTION_HEADER, assertion(old));
    expect(refused.status).toBe(403);
    expect(refused.body.code).toBe('OPERATOR_KEY_RETIRED');

    // The key the hub still signs with is untouched by the retirement.
    const accepted = await request(app)
      .get('/api/build-info')
      .set('Authorization', machineAuth())
      .set(OPERATOR_ASSERTION_HEADER, assertion(current));
    expect(accepted.status).toBe(200);
  });

  it('refuses a proof signed by a different pinned key and changes nothing', async () => {
    const { old, current } = await twoKeys();
    const before = keyringSnapshot();

    const res = await post({
      instanceId: old.instanceId,
      notices: [notice(old, Date.now(), current)],
    });
    expect(res.status).toBe(200);
    expect(res.body.results).toEqual([{ kid: old.kid, result: 'invalid_proof' }]);
    expect(keyringSnapshot()).toBe(before);
  });

  it('refuses a proof whose signature or time was altered', async () => {
    const { old } = await twoKeys();
    const before = keyringSnapshot();
    const genuine = notice(old, Date.now());

    const wrongTime = await post({ instanceId: old.instanceId, notices: [{ ...genuine, retiredAt: genuine.retiredAt + 1 }] });
    expect(wrongTime.body.results).toEqual([{ kid: old.kid, result: 'invalid_proof' }]);
    const garbage = await post({ instanceId: old.instanceId, notices: [{ ...genuine, signature: '!!not-base64url!!' }] });
    expect(garbage.body.results).toEqual([{ kid: old.kid, result: 'invalid_proof' }]);
    const wrongInstance = await post({ instanceId: crypto.randomUUID(), notices: [genuine] });
    // A pin held for a different hub is not "no pin": the sender must not read it as enforced.
    expect(wrongInstance.body.results).toEqual([{ kid: old.kid, result: 'other_instance' }]);
    expect(keyringSnapshot()).toBe(before);
  });

  it('applies each notice on its own: a bad one does not block a good one', async () => {
    const { old, current } = await twoKeys();
    const res = await post({
      instanceId: old.instanceId,
      notices: [notice(current, Date.now(), old), notice(old, Date.now())],
    });
    expect(res.body.results).toEqual([
      { kid: current.kid, result: 'invalid_proof' },
      { kid: old.kid, result: 'marked' },
    ]);
    expect(pinOf(current.kid)?.retiredAt).toBeNull();
    expect(pinOf(old.kid)?.retiredAt).not.toBeNull();
  });

  it('is idempotent: a replay answers already_retired and keeps the first time', async () => {
    const { old } = await twoKeys();
    const first = Date.now() - 5_000;
    const body = { instanceId: old.instanceId, notices: [notice(old, first)] };

    expect((await post(body)).body.results).toEqual([{ kid: old.kid, result: 'marked' }]);
    const replay = await post(body);
    expect(replay.status).toBe(200);
    expect(replay.body.results).toEqual([{ kid: old.kid, result: 'already_retired' }]);
    // A later valid notice for the same key cannot move the recorded time.
    const later = await post({ instanceId: old.instanceId, notices: [notice(old, first - 1_000)] });
    expect(later.body.results).toEqual([{ kid: old.kid, result: 'already_retired' }]);
    expect(pinOf(old.kid)?.retiredAt).toBe(first);
  });

  it('ignores a key id this node has not pinned, with a neutral answer, and adds nothing', async () => {
    const { old } = await twoKeys();
    const stranger = crypto.generateKeyPairSync('ed25519');
    const { keyIdForPublicKey } = await import('../services/operatorAssertion/crypto');
    const strangerPem = stranger.publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const ghost: TestKey = {
      kid: keyIdForPublicKey(stranger.publicKey),
      publicKeyPem: strangerPem,
      privateKeyPem: stranger.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
      instanceId: old.instanceId,
    };
    const before = keyringSnapshot();

    const res = await post({ instanceId: old.instanceId, notices: [notice(ghost, Date.now())] });
    expect(res.status).toBe(200);
    expect(res.body.results).toEqual([{ kid: ghost.kid, result: 'unknown_pin' }]);
    expect(keyringSnapshot()).toBe(before);
    expect(pinOf(ghost.kid)).toBeUndefined();
  });

  it('cannot add a key, raise a role or carry anything but retirement notices', async () => {
    const { old } = await twoKeys();
    const before = keyringSnapshot();
    const extra = crypto.generateKeyPairSync('ed25519')
      .publicKey.export({ type: 'spki', format: 'pem' }).toString();

    for (const body of [
      { instanceId: old.instanceId, notices: [notice(old, Date.now())], keys: [{ kid: 'hk_' + 'a'.repeat(32), publicKeyPem: extra }] },
      { instanceId: old.instanceId, notices: [{ ...notice(old, Date.now()), publicKeyPem: extra }] },
      { instanceId: old.instanceId, notices: [{ ...notice(old, Date.now()), role: 'admin' }] },
      { instanceId: old.instanceId, notices: [] },
      { instanceId: 'not-a-uuid', notices: [notice(old, Date.now())] },
      { notices: [notice(old, Date.now())] },
      {},
    ]) {
      const res = await post(body);
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('INVALID_RETIREMENT_NOTICES');
    }
    expect(keyringSnapshot()).toBe(before);
  });

  it('never records a retirement time later than receipt', async () => {
    const { old } = await twoKeys();
    const farFuture = Date.now() + 365 * 24 * 60 * 60 * 1000;
    const startedAt = Date.now();

    const res = await post({ instanceId: old.instanceId, notices: [notice(old, farFuture)] });
    expect(res.body.results).toEqual([{ kid: old.kid, result: 'marked' }]);
    const recorded = pinOf(old.kid)?.retiredAt as number;
    expect(recorded).toBeGreaterThanOrEqual(startedAt);
    expect(recorded).toBeLessThanOrEqual(Date.now());
  });

  it('answers only kid and result, never key material', async () => {
    const { old, current } = await twoKeys();
    const res = await post({ instanceId: old.instanceId, notices: [notice(old, Date.now()), notice(current, Date.now(), old)] });
    expect(res.status).toBe(200);
    for (const entry of res.body.results) expect(Object.keys(entry).sort()).toEqual(['kid', 'result']);
    expect(Object.keys(res.body)).toEqual(['results']);
    const text = JSON.stringify(res.body) + JSON.stringify(res.headers);
    expect(text).not.toContain('BEGIN');
    expect(text).not.toContain(old.publicKeyPem.replace(/\n/g, '').slice(30, 70));
    expect(text).not.toContain(old.privateKeyPem.replace(/\n/g, '').slice(30, 70));
    expect(res.headers['cache-control']).toBe('no-store');
  });

  describe('when the keyring cannot be read or written', () => {
    it('fails the request instead of answering unknown_pin, so the hub keeps the node pending', async () => {
      const { old } = await twoKeys();
      const good = notice(old, Date.now());
      const keyringFile = path.join(tmpDir, 'operator', 'keyring.json');
      const saved = fs.readFileSync(keyringFile, 'utf8');

      fs.writeFileSync(keyringFile, '{ this is not a keyring');
      NodeOperatorKeyring.resetForTest();
      const res = await post({ instanceId: old.instanceId, notices: [good] });
      expect(res.status).toBe(503);
      expect(res.body.code).toBe('KEYRING_UNAVAILABLE');
      expect(res.body.results).toBeUndefined();

      // Once the keyring is readable again, the same delivery is applied.
      fs.writeFileSync(keyringFile, saved);
      NodeOperatorKeyring.resetForTest();
      const retry = await post({ instanceId: old.instanceId, notices: [good] });
      expect(retry.body.results).toEqual([{ kid: old.kid, result: 'marked' }]);
    });

    it('keeps the key refused but reports nothing applied until the retirement is saved', async () => {
      const { old } = await twoKeys();
      const good = notice(old, Date.now());
      // A directory where the temporary file is written makes the save fail.
      const blocker = path.join(tmpDir, 'operator', `keyring.json.${process.pid}.tmp`);
      fs.mkdirSync(blocker);
      try {
        const res = await post({ instanceId: old.instanceId, notices: [good] });
        expect(res.status).toBe(503);
        expect(res.body.code).toBe('KEYRING_UNAVAILABLE');
        // Fail closed: the key is refused in this process even though the save failed.
        expect(pinOf(old.kid)?.retiredAt).not.toBeNull();
      } finally {
        fs.rmSync(blocker, { recursive: true, force: true });
      }
      // The repeat saves it and only then reports it.
      const retry = await post({ instanceId: old.instanceId, notices: [good] });
      expect(retry.body.results).toEqual([{ kid: old.kid, result: 'marked' }]);
      const again = await post({ instanceId: old.instanceId, notices: [good] });
      expect(again.body.results).toEqual([{ kid: old.kid, result: 'already_retired' }]);
    });
  });

  describe('credential', () => {
    it('is refused without any credential', async () => {
      const { old } = await twoKeys();
      const before = keyringSnapshot();
      const res = await post({ instanceId: old.instanceId, notices: [notice(old, Date.now())] }, null);
      expect(res.status).toBe(401);
      expect(keyringSnapshot()).toBe(before);
    });

    it('is refused for a signed-in user session, even an administrator', async () => {
      const { old } = await twoKeys();
      const before = keyringSnapshot();
      const res = await request(app)
        .post(ROUTE)
        .set('Cookie', adminCookie)
        .send({ instanceId: old.instanceId, notices: [notice(old, Date.now())] });
      expect(res.status).toBe(403);
      expect(res.body.code).toBe('NODE_PROXY_REQUIRED');
      expect(keyringSnapshot()).toBe(before);
    });

    it('is refused for a node credential that carries a valid operator assertion', async () => {
      const { old, current } = await twoKeys();
      const before = keyringSnapshot();
      const body = JSON.stringify({ instanceId: old.instanceId, notices: [notice(old, Date.now())] });
      const now = Math.floor(Date.now() / 1000);
      const assertion = signOperatorAssertion({
        iss: current.instanceId,
        kid: current.kid,
        aud: installationId,
        sub: String(adminId),
        username: TEST_USERNAME,
        role: 'admin',
        stack_evidence: [],
        node_evidence: [],
        htm: 'POST',
        htu: ROUTE,
        body_rule: 'sha256',
        body_sha256: crypto.createHash('sha256').update(body).digest('hex'),
        idem: crypto.randomUUID(),
        jti: crypto.randomUUID(),
        iat: now,
        exp: now + 60,
        corr: crypto.randomUUID(),
      } as unknown as Parameters<typeof signOperatorAssertion>[0], current.privateKeyPem);

      const res = await request(app)
        .post(ROUTE)
        .set('Authorization', machineAuth())
        .set(OPERATOR_ASSERTION_HEADER, assertion)
        .set('Content-Type', 'application/json')
        .send(body);
      expect(res.status).toBe(403);
      expect(res.body.code).toBe('NODE_PROXY_REQUIRED');
      expect(keyringSnapshot()).toBe(before);
    });

    it('is refused for an API token, even a full-admin one', async () => {
      const { old } = await twoKeys();
      const before = keyringSnapshot();
      const res = await post({ instanceId: old.instanceId, notices: [notice(old, Date.now())] }, `Bearer ${apiToken}`);
      expect(res.status).toBe(403);
      expect(res.body.code).toBe('NODE_PROXY_REQUIRED');
      expect(keyringSnapshot()).toBe(before);
    });

    it('is refused for a token that is not a node credential', async () => {
      const { old } = await twoKeys();
      const before = keyringSnapshot();
      const forged = `Bearer ${jwt.sign({ scope: 'node_proxy' }, 'a-different-secret-entirely')}`;
      const res = await post({ instanceId: old.instanceId, notices: [notice(old, Date.now())] }, forged);
      expect(res.status).toBeGreaterThanOrEqual(401);
      expect(res.status).toBeLessThan(404);
      expect(keyringSnapshot()).toBe(before);
    });
  });

  describe('capability', () => {
    it('is advertised on /api/meta together with the installed route', async () => {
      const meta = await request(app).get('/api/meta');
      expect(meta.status).toBe(200);
      expect(meta.body.capabilities).toContain('operator-key-retirement-v1');
      // The advertisement is only true while the route answers.
      const probe = await post({});
      expect(probe.status).toBe(400);
    });

    it('is still advertised when the node holds no trusted pin, because retirement is not assertion authority', async () => {
      const meta = await request(app).get('/api/meta');
      expect(NodeOperatorKeyring.getInstance().hasTrustedPin()).toBe(false);
      expect(meta.body.capabilities).toContain('operator-key-retirement-v1');
      expect(meta.body.capabilities).not.toContain('operator-assertion-v1');
    });
  });
});

describe('keyring frame path after the shared-function refactor', () => {
  it('still applies no retirement from a frame that carries one invalid proof', async () => {
    const { old, current } = await twoKeys();
    const { buildOperatorKeyringPayload } = await import('../services/operatorAssertion/distribution');
    const payload = buildOperatorKeyringPayload();
    const result = installOperatorKeyring({
      ...payload,
      keys: payload.keys.filter((key) => key.kid === current.kid),
      signatures: payload.signatures.filter((entry) => entry.kid === current.kid),
      retired: [notice(old, Date.now()), notice(old, Date.now() + 1, current)],
    });
    expect(result).toMatchObject({ ok: false, reason: 'bad_signature' });
    expect(pinOf(old.kid)?.retiredAt).toBeNull();
  });
});

describe('legacy v0.98.6 agent double', () => {
  it('keeps trusting a retired key and is untouched by the new route', async () => {
    const { old, current } = await twoKeys();
    const legacy = new LegacyPilotKeyringV0986();
    legacy.pin({ kid: old.kid, publicKeyPem: old.publicKeyPem, hubInstanceId: old.instanceId });
    legacy.receiveKeyringFrame({
      keys: [{ kid: current.kid, publicKeyPem: current.publicKeyPem, hubInstanceId: current.instanceId }],
      retired: [notice(old, Date.now())],
    });

    // The frozen released behavior: the proof is ignored, the key is accepted,
    // and no retired-key header (the signal a hub reads) is ever sent.
    expect(legacy.acceptsKey(old.kid)).toBe(true);
    expect(legacy.connectHeaders()['x-sencho-keyring-retired-kids']).toBeUndefined();

    // The current node, given the same proof through the route, refuses it.
    await post({ instanceId: old.instanceId, notices: [notice(old, Date.now() - RETIRED_KEY_GRACE_MS - 1)] }).expect(200);
    expect(NodeOperatorKeyring.getInstance().getPinState(old.kid)).toBe('retired');
    expect(legacy.acceptsKey(old.kid)).toBe(true);
  });
});
