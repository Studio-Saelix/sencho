/**
 * Slice 1, second half: node installation identity binding, public-key
 * distribution over the authenticated tunnel, enrollment pinning, proxy
 * registration and rotation.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import request from 'supertest';
import http from 'http';
import crypto from 'crypto';
import { setupTestDb, cleanupTestDb, TEST_USERNAME, TEST_PASSWORD } from './helpers/setupTestDb';

// The route validates a real node URL against private addresses. This test's
// registration target is a loopback metadata server, so only the URL shape check
// is relaxed; every other validation export stays real.
vi.mock('../utils/validation', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../utils/validation')>();
  return {
    ...actual,
    isValidRemoteUrl: (raw: string) => ({ valid: true as const, url: new URL(raw) }),
  };
});

let tmpDir: string;
let app: import('express').Express;
let db: import('../services/DatabaseService').DatabaseService;
let DatabaseService: typeof import('../services/DatabaseService').DatabaseService;
let HubOperatorKeyService: typeof import('../services/operatorAssertion/hubKey').HubOperatorKeyService;
let NodeOperatorKeyring: typeof import('../services/operatorAssertion/nodeIdentity').NodeOperatorKeyring;
let NodeInstallationIdentity: typeof import('../services/operatorAssertion/nodeIdentity').NodeInstallationIdentity;
let buildOperatorKeyringPayload: typeof import('../services/operatorAssertion/distribution').buildOperatorKeyringPayload;
let installOperatorKeyring: typeof import('../services/operatorAssertion/distribution').installOperatorKeyring;
let installOperatorKeyFromEnvironment: typeof import('../services/operatorAssertion/distribution').installOperatorKeyFromEnvironment;
let buildOperatorHandshake: typeof import('../services/operatorAssertion/distribution').buildOperatorHandshake;
let verifyOperatorHandshake: typeof import('../services/operatorAssertion/distribution').verifyOperatorHandshake;
let isConfidentialOperatorTarget: typeof import('../services/operatorAssertion/mint').isConfidentialOperatorTarget;
let mintOperatorAssertion: typeof import('../services/operatorAssertion/mint').mintOperatorAssertion;
let prepareOperatorAssertionHop: typeof import('../services/operatorAssertion/mint').prepareOperatorAssertionHop;
let resetOperatorAssertionSupportCacheForTest: typeof import('../services/operatorAssertion/mint').resetOperatorAssertionSupportCacheForTest;
let generateHubKey: typeof import('../services/operatorAssertion/crypto').generateHubKey;

let adminCookie: string;
let adminUserId: number;
let metaServer: http.Server;
let metaUrl: string;
const proxyIdentity = crypto.randomUUID();

async function login(): Promise<string> {
  const res = await request(app)
    .post('/api/auth/login')
    .send({ username: TEST_USERNAME, password: TEST_PASSWORD });
  const cookies = res.headers['set-cookie'] as string | string[];
  return Array.isArray(cookies) ? cookies[0] : cookies;
}

beforeAll(async () => {
  tmpDir = await setupTestDb();
  ({ app } = await import('../index'));
  ({ DatabaseService } = await import('../services/DatabaseService'));
  ({ HubOperatorKeyService } = await import('../services/operatorAssertion/hubKey'));
  ({ NodeOperatorKeyring, NodeInstallationIdentity } = await import('../services/operatorAssertion/nodeIdentity'));
  ({ buildOperatorKeyringPayload, installOperatorKeyring, installOperatorKeyFromEnvironment } = await import('../services/operatorAssertion/distribution'));
  ({ buildOperatorHandshake, verifyOperatorHandshake } = await import('../services/operatorAssertion/distribution'));
  ({ mintOperatorAssertion } = await import('../services/operatorAssertion/mint'));
  ({ prepareOperatorAssertionHop, resetOperatorAssertionSupportCacheForTest, isConfidentialOperatorTarget } = await import('../services/operatorAssertion/mint'));
  ({ generateHubKey } = await import('../services/operatorAssertion/crypto'));

  db = DatabaseService.getInstance();
  adminUserId = db.getUserByUsername(TEST_USERNAME)!.id;
  adminCookie = await login();

  metaServer = http.createServer((req, res) => {
    if (req.url === '/api/meta') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        version: '0.98.4',
        capabilities: ['operator-assertion-v1'],
        startedAt: Date.now(),
        operatorInstallationId: proxyIdentity,
      }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => metaServer.listen(0, '127.0.0.1', resolve));
  const address = metaServer.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  metaUrl = `http://127.0.0.1:${port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => metaServer.close(() => resolve()));
  cleanupTestDb(tmpDir);
});

beforeEach(() => {
  HubOperatorKeyService.resetForTest();
  NodeOperatorKeyring.resetForTest();
  NodeOperatorKeyring.getInstance().clear();
});

describe('keyring distribution', () => {
  it('installs the hub key on first use over the authenticated tunnel', () => {
    const payload = buildOperatorKeyringPayload();
    const result = installOperatorKeyring(payload);
    expect(result.ok).toBe(true);
    expect(result.firstUse).toBe(true);
    const pin = NodeOperatorKeyring.getInstance().getPin(payload.keys[0].kid);
    expect(pin).not.toBeNull();
    expect(pin!.hubInstanceId).toBe(HubOperatorKeyService.getInstance().getInstanceId());
  });

  it('refuses a tampered payload without changing the keyring', () => {
    const payload = buildOperatorKeyringPayload();
    const tampered = {
      ...payload,
      keys: payload.keys.map((key, index) => index === 0 ? { ...key, activatedAt: key.activatedAt + 1 } : key),
    };
    const result = installOperatorKeyring(tampered);
    expect(result.ok).toBe(false);
    expect(NodeOperatorKeyring.getInstance().listPins()).toHaveLength(0);
  });

  it('refuses a first-use keyring on a non-confidential transport', () => {
    const payload = buildOperatorKeyringPayload();
    const denied = installOperatorKeyring(payload, Date.now(), { allowFirstUse: false });
    expect(denied.ok).toBe(false);
    expect(denied.reason).toBe('first_use_denied');
    expect(NodeOperatorKeyring.getInstance().listPins()).toHaveLength(0);

    const allowed = installOperatorKeyring(payload, Date.now(), { allowFirstUse: true });
    expect(allowed.ok).toBe(true);
    expect(allowed.firstUse).toBe(true);
  });

  it('verifies the hub handshake proof against a pinned key and refuses a tampered one', () => {
    expect(installOperatorKeyring(buildOperatorKeyringPayload()).ok).toBe(true);
    const proof = buildOperatorHandshake('nonce-for-the-agent-0001');
    expect(verifyOperatorHandshake(proof).ok).toBe(true);
    expect(verifyOperatorHandshake({ ...proof, nonce: 'nonce-for-the-agent-0002' })).toMatchObject({
      ok: false,
      reason: 'bad_signature',
    });

    NodeOperatorKeyring.getInstance().clear();
    expect(verifyOperatorHandshake(proof)).toMatchObject({ ok: false, reason: 'unknown_key' });
  });

  it('refuses a payload whose signatures are by keys the node does not trust', () => {
    // The node already trusts one hub key. A payload from a different hub must
    // not be installable just because it carries a valid self-signature.
    const foreign = generateHubKey();
    NodeOperatorKeyring.getInstance().trust({
      kid: foreign.kid,
      publicKeyPem: foreign.publicKeyPem,
      hubInstanceId: crypto.randomUUID(),
      activatedAt: Date.now() - 60_000,
    });
    const real = buildOperatorKeyringPayload();
    const result = installOperatorKeyring(real);
    expect(result.ok).toBe(false);
    expect(result.reason).toBe('unknown_signer');
  });

  it('installs the pin from the enrollment environment before the first connect', () => {
    const key = HubOperatorKeyService.getInstance().getActivePublicKey();
    const der = crypto.createPublicKey(key.publicKeyPem).export({ type: 'spki', format: 'der' }).toString('base64');
    const installed = installOperatorKeyFromEnvironment({
      SENCHO_HUB_OPERATOR_INSTANCE: key.instanceId,
      SENCHO_HUB_OPERATOR_KID: key.kid,
      SENCHO_HUB_OPERATOR_KEY_B64: der,
      SENCHO_HUB_OPERATOR_ACTIVATED_AT: String(key.activatedAt),
    } as NodeJS.ProcessEnv);
    expect(installed).toBe(true);
    expect(NodeOperatorKeyring.getInstance().getPin(key.kid)).not.toBeNull();
  });
});

describe('node installation identity', () => {
  it('is stable and returned on the public meta endpoint', async () => {
    const id = NodeInstallationIdentity.getInstance().getInstallationId();
    const res = await request(app).get('/api/meta');
    expect(res.status).toBe(200);
    expect(res.body.operatorInstallationId).toBe(id);
    expect(NodeInstallationIdentity.getInstance().getInstallationId()).toBe(id);
  });

  it('advertises operator assertions only after a hub key is pinned', async () => {
    const before = await request(app).get('/api/meta');
    expect(before.body.capabilities).not.toContain('operator-assertion-v1');

    const key = HubOperatorKeyService.getInstance().getActivePublicKey();
    NodeOperatorKeyring.getInstance().trust({
      kid: key.kid,
      publicKeyPem: key.publicKeyPem,
      hubInstanceId: key.instanceId,
      activatedAt: Date.now() - 60_000,
    });

    const after = await request(app).get('/api/meta');
    expect(after.body.capabilities).toContain('operator-assertion-v1');
  });

  it('binds a proxy node from its registration meta and refuses a second node with the same identity', async () => {
    const first = await request(app)
      .post('/api/nodes')
      .set('Cookie', adminCookie)
      .send({
        name: 'identity-binding-proxy',
        type: 'remote',
        api_url: metaUrl,
        api_token: 'sen_sk_Zfnz38vFCBCTAAcu2lU64s83Dic1HgApF5Z9WZO9VJgAlL6Ny',
      });
    expect(first.status).toBe(200);
    const node = db.getNode(first.body.id)!;
    expect(node.operator_installation_id).toBe(proxyIdentity);

    const second = await request(app)
      .post('/api/nodes')
      .set('Cookie', adminCookie)
      .send({
        name: 'identity-binding-clone',
        type: 'remote',
        api_url: metaUrl,
        api_token: 'sen_sk_Zfnz38vFCBCTAAcu2lU64s83Dic1HgApF5Z9WZO9VJgAlL6Ny',
      });
    expect(second.status).toBe(409);
    expect(second.body.code).toBe('NODE_IDENTITY_CONFLICT');
  });

  it('re-binds a changed identity only after explicit confirmation', async () => {
    let identity = crypto.randomUUID();
    const server = http.createServer((req, res) => {
      if (req.url === '/api/meta') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          version: '0.98.4',
          capabilities: ['operator-assertion-v1'],
          startedAt: Date.now(),
          operatorInstallationId: identity,
        }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    const port = typeof address === 'object' && address ? address.port : 0;

    try {
      const nodeId = db.addNode({
        name: 'identity-refresh-node',
        type: 'remote',
        mode: 'proxy',
        compose_dir: '/tmp',
        is_default: false,
        api_url: `http://127.0.0.1:${port}`,
        api_token: 'sen_sk_Zfnz38vFCBCTAAcu2lU64s83Dic1HgApF5Z9WZO9VJgAlL6Ny',
      });

      const first = await request(app)
        .post(`/api/nodes/${nodeId}/operator-identity/refresh`)
        .set('Cookie', adminCookie);
      expect(first.status).toBe(200);
      const firstIdentity = identity;
      expect(db.getNode(nodeId)?.operator_installation_id).toBe(firstIdentity);

      identity = crypto.randomUUID();
      const changed = await request(app)
        .post(`/api/nodes/${nodeId}/operator-identity/refresh`)
        .set('Cookie', adminCookie);
      expect(changed.status).toBe(409);
      expect(changed.body.code).toBe('NODE_IDENTITY_CHANGED');
      // The old binding stays visible, the new value is recorded as pending, and
      // minting is stopped by the pending state rather than by a cleared binding
      // a reconnect could re-fill.
      const pendingNode = db.getNode(nodeId)!;
      expect(pendingNode.operator_installation_id).toBe(firstIdentity);
      expect(pendingNode.operator_pending_installation_id).toBe(identity);

      const confirmed = await request(app)
        .post(`/api/nodes/${nodeId}/operator-identity/refresh`)
        .set('Cookie', adminCookie)
        .send({ confirm: true, installationId: identity });
      expect(confirmed.status).toBe(200);
      const bound = db.getNode(nodeId)!;
      expect(bound.operator_installation_id).toBe(identity);
      expect(bound.operator_pending_installation_id).toBeNull();
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('refuses to bind one installation identity to two node rows', () => {
    const nodeA = db.addNode({ name: 'binding-a', type: 'remote', compose_dir: '/tmp', is_default: false, api_url: '', api_token: '' });
    const nodeB = db.addNode({ name: 'binding-b', type: 'remote', compose_dir: '/tmp', is_default: false, api_url: '', api_token: '' });
    const identity = crypto.randomUUID();
    expect(db.bindNodeOperatorIdentity(nodeA, identity).ok).toBe(true);
    expect(db.bindNodeOperatorIdentity(nodeB, identity)).toEqual({ ok: false, reason: 'bound_elsewhere' });
    // A pending value reserves the identity too, so a clone cannot bind it
    // while the first node's change awaits confirmation.
    const pendingIdentity = crypto.randomUUID();
    expect(db.recordNodeOperatorIdentityPending(nodeA, pendingIdentity).ok).toBe(true);
    expect(db.bindNodeOperatorIdentity(nodeB, pendingIdentity)).toEqual({ ok: false, reason: 'bound_elsewhere' });
  });

  it('treats a changed identity as a refusal that stops minting across reconnects', () => {
    const nodeId = db.addNode({ name: 'binding-changed', type: 'remote', compose_dir: '/tmp', is_default: false, api_url: 'https://example.invalid', api_token: '' });
    const first = crypto.randomUUID();
    const second = crypto.randomUUID();
    const third = crypto.randomUUID();
    expect(db.bindNodeOperatorIdentity(nodeId, first).ok).toBe(true);
    expect(db.bindNodeOperatorIdentity(nodeId, second)).toEqual({ ok: false, reason: 'already_bound' });
    expect(db.recordNodeOperatorIdentityPending(nodeId, second).ok).toBe(true);

    // A reconnect presenting the pending value must not walk it into the
    // binding, and a further different value replaces the pending record but is
    // still not bound.
    expect(db.bindNodeOperatorIdentity(nodeId, second)).toEqual({ ok: false, reason: 'pending_confirmation' });
    expect(db.bindNodeOperatorIdentity(nodeId, third)).toEqual({ ok: false, reason: 'pending_confirmation' });
    expect(db.getNode(nodeId)?.operator_installation_id).toBe(first);
    expect(db.getNode(nodeId)?.operator_pending_installation_id).toBe(third);

    const req = {
      authKind: 'session-cookie',
      cookies: { sencho_token: 'cookie' },
      headers: {},
      user: { username: TEST_USERNAME, role: 'admin', userId: adminUserId },
      nodeId,
      proxyOperatorAssertion: true,
    } as unknown as import('express').Request;
    expect(mintOperatorAssertion(req, { method: 'GET', forwardedUrl: '/api/build-info', bodyRule: 'none' })).toBeNull();

    expect(db.confirmNodeOperatorIdentity(nodeId, third).ok).toBe(true);
    expect(db.getNode(nodeId)?.operator_installation_id).toBe(third);
    expect(db.getNode(nodeId)?.operator_pending_installation_id).toBeNull();
    expect(mintOperatorAssertion(req, { method: 'GET', forwardedUrl: '/api/build-info', bodyRule: 'none' })).not.toBeNull();
  });
});

describe('mixed fleet: the hub refuses to mint for an unsupported node', () => {
  it('leaves a node without the capability on its own version’s behaviour', async () => {
    const oldServer = http.createServer((req, res) => {
      if (req.url === '/api/meta') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ version: '0.98.4', capabilities: [], startedAt: Date.now() }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => oldServer.listen(0, '127.0.0.1', resolve));
    const address = oldServer.address();
    const port = typeof address === 'object' && address ? address.port : 0;

    try {
      const nodeId = db.addNode({
        name: 'mixed-fleet-old',
        type: 'remote',
        mode: 'pilot_agent',
        compose_dir: '/tmp',
        is_default: false,
        api_url: '',
        api_token: '',
      });
      db.bindNodeOperatorIdentity(nodeId, crypto.randomUUID());
      const node = db.getNode(nodeId)!;
      const req = {
        authKind: 'session-cookie',
        cookies: { sencho_token: 'cookie' },
        headers: {},
        user: { username: TEST_USERNAME, role: 'admin', userId: adminUserId },
        nodeId,
      } as unknown as import('express').Request;
      resetOperatorAssertionSupportCacheForTest();
      await prepareOperatorAssertionHop(req, {} as import('express').Response, node, {
        apiUrl: `http://127.0.0.1:${port}`,
        apiToken: '',
        trustedLoopback: true,
      });
      expect(req.proxyOperatorAssertion).toBe(false);
    } finally {
      await new Promise<void>((resolve) => oldServer.close(() => resolve()));
    }
  });

  it('enables minting for a node that advertises the capability', async () => {
    const nodeId = db.addNode({
      name: 'mixed-fleet-new',
      type: 'remote',
      mode: 'pilot_agent',
      compose_dir: '/tmp',
      is_default: false,
      api_url: '',
      api_token: '',
    });
    db.bindNodeOperatorIdentity(nodeId, crypto.randomUUID());
    const node = db.getNode(nodeId)!;
    const req = {
      authKind: 'session-cookie',
      cookies: { sencho_token: 'cookie' },
      headers: {},
      user: { username: TEST_USERNAME, role: 'admin', userId: adminUserId },
      nodeId,
    } as unknown as import('express').Request;
    resetOperatorAssertionSupportCacheForTest();
    await prepareOperatorAssertionHop(req, {} as import('express').Response, node, {
      apiUrl: metaUrl,
      apiToken: '',
      trustedLoopback: true,
    });
    expect(req.proxyOperatorAssertion).toBe(true);
  });
});

describe('mixed fleet and transport: the hub refuses to mint on a plain-HTTP proxy hop', () => {
  it('does not mint for a proxy hop over plain HTTP', async () => {
    const nodeId = db.addNode({
      name: 'tls-proxy-http',
      type: 'remote',
      mode: 'proxy',
      compose_dir: '/tmp',
      is_default: false,
      api_url: 'http://sencho.example',
      api_token: 'sen_sk_Zfnz38vFCBCTAAcu2lU64s83Dic1HgApF5Z9WZO9VJgAlL6Ny',
    });
    db.bindNodeOperatorIdentity(nodeId, crypto.randomUUID());
    const node = db.getNode(nodeId)!;
    const req = {
      authKind: 'session-cookie',
      cookies: { sencho_token: 'cookie' },
      headers: {},
      user: { username: TEST_USERNAME, role: 'admin', userId: adminUserId },
      nodeId,
    } as unknown as import('express').Request;
    resetOperatorAssertionSupportCacheForTest();
    await prepareOperatorAssertionHop(req, {} as import('express').Response, node, {
      apiUrl: 'http://sencho.example',
      apiToken: '',
      trustedLoopback: false,
    });
    expect(req.proxyOperatorAssertion).toBe(false);
  });

  it('accepts only exact loopback literals, not 127.* hostnames or off-box DNS', () => {
    const target = (apiUrl: string) => ({ apiUrl, apiToken: '', trustedLoopback: false as const });
    expect(isConfidentialOperatorTarget(target('https://sencho.example'))).toBe(true);
    expect(isConfidentialOperatorTarget(target('wss://sencho.example'))).toBe(true);
    expect(isConfidentialOperatorTarget(target('http://localhost:1852'))).toBe(true);
    expect(isConfidentialOperatorTarget(target('http://127.0.0.1:1852'))).toBe(true);
    expect(isConfidentialOperatorTarget(target('http://127.0.0.2:1852'))).toBe(true);
    expect(isConfidentialOperatorTarget(target('http://[::1]:1852'))).toBe(true);
    expect(isConfidentialOperatorTarget(target('http://127.0.0.1.nip.io:1862'))).toBe(false);
    expect(isConfidentialOperatorTarget(target('http://127.example.com:1862'))).toBe(false);
    expect(isConfidentialOperatorTarget(target('http://128.0.0.1:1862'))).toBe(false);
  });

  it('refuses a session-gated hop to a plain-HTTP proxy node with a TLS-specific code', async () => {
    const nodeId = db.addNode({
      name: 'tls-proxy-session-gated',
      type: 'remote',
      mode: 'proxy',
      compose_dir: '/tmp',
      is_default: false,
      api_url: 'http://127.0.0.1.nip.io:1862',
      api_token: 'sen_sk_Zfnz38vFCBCTAAcu2lU64s83Dic1HgApF5Z9WZO9VJgAlL6Ny',
    });
    db.bindNodeOperatorIdentity(nodeId, crypto.randomUUID());
    const node = db.getNode(nodeId)!;
    const req = {
      authKind: 'session-cookie',
      cookies: { sencho_token: 'cookie' },
      headers: {},
      method: 'POST',
      path: '/settings',
      user: { username: TEST_USERNAME, role: 'admin', userId: adminUserId },
      nodeId,
    } as unknown as import('express').Request;
    const res = {
      statusCode: 0,
      body: undefined as unknown,
      status(code: number) { this.statusCode = code; return this; },
      json(payload: unknown) { this.body = payload; return this; },
    };
    resetOperatorAssertionSupportCacheForTest();
    const proceed = await prepareOperatorAssertionHop(req, res as unknown as import('express').Response, node, {
      apiUrl: 'http://127.0.0.1.nip.io:1862',
      apiToken: '',
      trustedLoopback: false,
    });
    expect(proceed).toBe(false);
    expect(res.statusCode).toBe(403);
    expect((res.body as { code?: string }).code).toBe('OPERATOR_ASSERTION_TLS_REQUIRED');
  });

  it('mints for a Pilot tunnel over its loopback', async () => {
    const nodeId = db.addNode({
      name: 'tls-pilot-loopback',
      type: 'remote',
      mode: 'pilot_agent',
      compose_dir: '/tmp',
      is_default: false,
      api_url: '',
      api_token: '',
    });
    db.bindNodeOperatorIdentity(nodeId, crypto.randomUUID());
    const node = db.getNode(nodeId)!;
    const req = {
      authKind: 'session-cookie',
      cookies: { sencho_token: 'cookie' },
      headers: {},
      user: { username: TEST_USERNAME, role: 'admin', userId: adminUserId },
      nodeId,
    } as unknown as import('express').Request;
    resetOperatorAssertionSupportCacheForTest();
    await prepareOperatorAssertionHop(req, {} as import('express').Response, node, {
      apiUrl: metaUrl,
      apiToken: '',
      trustedLoopback: true,
    });
    expect(req.proxyOperatorAssertion).toBe(true);
  });

  it('buffers and mints for a non-admin person, because the predicate is credential-kind based', async () => {
    const deployerId = db.addUser({ username: 'slice2-deployer', password_hash: 'x', role: 'deployer' });
    const nodeId = db.addNode({
      name: 'tls-deployer-person',
      type: 'remote',
      mode: 'pilot_agent',
      compose_dir: '/tmp',
      is_default: false,
      api_url: '',
      api_token: '',
    });
    db.bindNodeOperatorIdentity(nodeId, crypto.randomUUID());
    const node = db.getNode(nodeId)!;
    const req = {
      authKind: 'session-cookie',
      cookies: { sencho_token: 'cookie' },
      headers: {},
      user: { username: 'slice2-deployer', role: 'deployer', userId: deployerId },
      nodeId,
    } as unknown as import('express').Request;
    resetOperatorAssertionSupportCacheForTest();
    await prepareOperatorAssertionHop(req, {} as import('express').Response, node, {
      apiUrl: metaUrl,
      apiToken: '',
      trustedLoopback: true,
    });
    expect(req.proxyOperatorAssertion).toBe(true);
  });
});

describe('hub key trust routes', () => {
  it('lists and installs a hub pin for the local administrator', async () => {
    const key = HubOperatorKeyService.getInstance().getActivePublicKey();
    const post = await request(app)
      .post('/api/operator-trust/trusted-hubs')
      .set('Cookie', adminCookie)
      .send({
        kid: key.kid,
        hubInstanceId: key.instanceId,
        publicKeyPem: key.publicKeyPem,
        fingerprint: key.fingerprint,
      });
    expect(post.status).toBe(200);

    const list = await request(app)
      .get('/api/operator-trust/trusted-hubs')
      .set('Cookie', adminCookie);
    expect(list.status).toBe(200);
    expect(list.body.pins).toEqual(expect.arrayContaining([
      expect.objectContaining({ kid: key.kid, hubInstanceId: key.instanceId }),
    ]));
  });

  it('refuses a fingerprint that does not match the key', async () => {
    const key = HubOperatorKeyService.getInstance().getActivePublicKey();
    const res = await request(app)
      .post('/api/operator-trust/trusted-hubs')
      .set('Cookie', adminCookie)
      .send({
        kid: key.kid,
        hubInstanceId: key.instanceId,
        publicKeyPem: key.publicKeyPem,
        fingerprint: 'SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
      });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('FINGERPRINT_MISMATCH');
  });

  it('has no key-rollover endpoint and never exposes a private key', async () => {
    // Rollover is slice 3: it needs a retirement window the node enforces.
    // Keeping an endpoint that silently leaves the old key trusted would make
    // a compromised key look revoked when it is not.
    const rotate = await request(app)
      .post('/api/operator-trust/hub-key/rotate')
      .set('Cookie', adminCookie);
    expect(rotate.status).toBe(404);

    const key = await request(app)
      .get('/api/operator-trust/hub-key')
      .set('Cookie', adminCookie);
    expect(key.status).toBe(200);
    expect(JSON.stringify(key.body)).not.toMatch(/PRIVATE KEY/);
    expect(key.body.fingerprint).toMatch(/^SHA256:/);
  });
});
