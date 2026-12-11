/**
 * The C02 and C12 boundary for delegated operator administration.
 *
 * The restored person path is a capable, pinned, bound node and a hub cookie
 * session. These tests hold both halves together:
 *   - the hub mints an assertion only for that session, and each settings write
 *     and maintenance mutation in the route table reaches the node with it;
 *   - the node applies the same role check a local user gets, so a node-admin is
 *     limited to node-scoped settings and a viewer cannot mutate;
 *   - an unpinned, unbound or legacy node is refused without a silent fallback;
 *   - a token, a machine credential and a background call never mint.
 *
 * The mint is the point. If the predicate were widened, an uneligible request
 * would arrive at the node with an assertion and the happy-path capture would
 * show it. If the mint were bypassed on a capable node, the same capture would
 * find no assertion while the node returned success, which cannot happen here.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import http from 'http';
import crypto from 'crypto';
import bcrypt from 'bcrypt';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import {
  setupTestDb,
  cleanupTestDb,
  TEST_USERNAME,
  TEST_PASSWORD,
  TEST_JWT_SECRET,
} from './helpers/setupTestDb';
import { invalidateRemoteMetaCache } from '../helpers/cacheInvalidation';

interface Hop {
  method: string;
  url: string;
  assertion: string | undefined;
}

let tmpDir: string;
let app: import('express').Express;
let db: import('../services/DatabaseService').DatabaseService;
let keyService: import('../services/operatorAssertion/hubKey').HubOperatorKeyService;
let signOperatorAssertion: typeof import('../services/operatorAssertion/assertion').signOperatorAssertion;
let resetOperatorJtiStoreForTest: () => void;
let resetOperatorAssertionV2SupportCacheForTest: () => void;
let OPERATOR_ASSERTION_HEADER: string;
let OPERATOR_SESSION_REQUIRED_CODE: string;
let evaluateMintPredicate: typeof import('../services/operatorAssertion/mint').evaluateMintPredicate;
let mintOperatorAssertion: typeof import('../services/operatorAssertion/mint').mintOperatorAssertion;
let prepareOperatorAssertionHop: typeof import('../services/operatorAssertion/mint').prepareOperatorAssertionHop;
let NodeOperatorKeyring: typeof import('../services/operatorAssertion/nodeIdentity').NodeOperatorKeyring;
let NodeInstallationIdentity: typeof import('../services/operatorAssertion/nodeIdentity').NodeInstallationIdentity;

let adminUserId: number;
let adminCookie: string;
let nodeAdminCookie: string;
let viewerCookie: string;
let machineAuth: string;
let installationId: string;

let capableServer: http.Server;
let unpinnedServer: http.Server;
let legacyServer: http.Server;
let capableNodeId: number;
let unboundNodeId: number;
let unpinnedNodeId: number;
let v1OnlyNodeId: number;
let legacyNodeId: number;
const capableHops: Hop[] = [];
const unpinnedHops: Hop[] = [];
const legacyHops: Hop[] = [];

const NO_GRANT_TOKEN = 'sen_sk_4z1kyPAQEs4WLXypzwxmbgdKf6LpB8yG4bJAXm7buSGDHWBq7';
const NO_GRANT_HASH = '0c466009cd23e1188fb12728ee01e5e3f609978b483c8f8e0de044c797411053';
const GRANTED_TOKEN = 'sen_sk_XKJ0Z3OdZFjUnAr3F7zAAEz7LcejdZWepJ73iBBDyXiDse6qv';
const GRANTED_HASH = 'dea551fec736fff5fc426afe822cc2665f882499fae079ecded98c18bf7edefa';

const MAINTENANCE_MUTATIONS: Array<{
  method: 'POST';
  path: string;
  body: Record<string, unknown>;
}> = [
  { method: 'POST', path: '/api/system/prune/orphans', body: { containerIds: [] } },
  {
    method: 'POST',
    path: '/api/system/prune/system',
    body: { target: 'images', scope: 'all', dryRun: true },
  },
  { method: 'POST', path: '/api/system/images/delete', body: { id: `sha256:${'a'.repeat(64)}` } },
  { method: 'POST', path: '/api/system/rollback/generations/7/release', body: {} },
  { method: 'POST', path: '/api/system/volumes/delete', body: { id: 'web_data' } },
  { method: 'POST', path: '/api/system/networks/delete', body: { id: 'a'.repeat(12) } },
  { method: 'POST', path: '/api/system/networks', body: { name: 'edge' } },
];

const CAPABLE_CAPABILITIES = [
  'fleet',
  'stacks',
  'cross-node-rbac',
  'operator-sessions-v1',
  'operator-assertion-v1',
  'operator-assertion-v2',
];

function metaServer(capabilities: string[], hops: Hop[]): http.Server {
  return http.createServer((req, res) => {
    if (req.url?.startsWith('/api/meta')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ version: '0.98.7', capabilities }));
      return;
    }
    hops.push({
      method: req.method ?? '',
      url: req.url ?? '',
      assertion: req.headers[OPERATOR_ASSERTION_HEADER] as string | undefined,
    });
    // The node answers a hop that did not carry an assertion exactly as it
    // answers the relayed machine credential: with the ordinary named refusal.
    if (!req.headers[OPERATOR_ASSERTION_HEADER]) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        error: 'This action requires a signed-in user session.',
        code: 'SESSION_REQUIRED',
      }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: true }));
  });
}

async function listen(server: http.Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return (server.address() as import('net').AddressInfo).port;
}

function decodeAssertion(token: string): Record<string, unknown> {
  return JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8')) as Record<string, unknown>;
}

function bodyHash(body: string): string {
  return crypto.createHash('sha256').update(Buffer.from(body)).digest('hex');
}

beforeAll(async () => {
  tmpDir = await setupTestDb();
  ({ app } = await import('../index'));
  const { DatabaseService } = await import('../services/DatabaseService');
  db = DatabaseService.getInstance();
  const hubKey = await import('../services/operatorAssertion/hubKey');
  keyService = hubKey.HubOperatorKeyService.getInstance();
  ({ signOperatorAssertion } = await import('../services/operatorAssertion/assertion'));
  ({ resetOperatorJtiStoreForTest } = await import('../services/operatorAssertion/jtiStore'));
  ({ resetOperatorAssertionV2SupportCacheForTest } = await import('../services/operatorAssertion/mint'));
  ({ OPERATOR_ASSERTION_HEADER } = await import('../services/operatorAssertion/types'));
  ({ OPERATOR_SESSION_REQUIRED_CODE } = await import('../helpers/operatorSessionRoutes'));
  ({
    evaluateMintPredicate,
    mintOperatorAssertion,
    prepareOperatorAssertionHop,
  } = await import('../services/operatorAssertion/mint'));
  ({ NodeOperatorKeyring, NodeInstallationIdentity } = await import('../services/operatorAssertion/nodeIdentity'));

  adminUserId = db.getUserByUsername(TEST_USERNAME)!.id;
  installationId = NodeInstallationIdentity.getInstance().getInstallationId();

  const active = keyService.getActivePublicKey();
  NodeOperatorKeyring.getInstance().trust({
    kid: active.kid,
    publicKeyPem: active.publicKeyPem,
    hubInstanceId: active.instanceId,
    activatedAt: Date.now() - 60_000,
  });

  capableServer = metaServer(CAPABLE_CAPABILITIES, capableHops);
  unpinnedServer = metaServer(
    ['fleet', 'stacks', 'cross-node-rbac', 'operator-sessions-v1', 'operator-assertion-v1'],
    unpinnedHops,
  );
  legacyServer = metaServer(['fleet', 'stacks', 'cross-node-rbac'], legacyHops);
  const capablePort = await listen(capableServer);
  const unpinnedPort = await listen(unpinnedServer);
  const legacyPort = await listen(legacyServer);

  function addRemote(name: string, port: number, options: { bound: boolean }): number {
    const id = db.addNode({
      name,
      type: 'remote',
      mode: 'proxy',
      compose_dir: '/tmp',
      is_default: false,
      api_url: `http://127.0.0.1:${port}`,
      api_token: `${name}-token`,
    });
    if (options.bound) {
      db.bindNodeOperatorIdentity(id, installationId);
      db.updateNode(id, {
        operator_reported_key_ids: active.kid,
        operator_reported_at: Date.now(),
      });
    }
    return id;
  }

  capableNodeId = addRemote('boundary-capable', capablePort, { bound: true });
  unboundNodeId = addRemote('boundary-unbound', capablePort, { bound: false });
  unpinnedNodeId = addRemote('boundary-unpinned', unpinnedPort, { bound: true });
  v1OnlyNodeId = addRemote('boundary-v1-only', unpinnedPort, { bound: true });
  legacyNodeId = addRemote('boundary-legacy', legacyPort, { bound: true });

  const passwordHash = await bcrypt.hash('boundary-pass', 1);
  db.addUser({ username: 'boundary-node-admin', password_hash: passwordHash, role: 'node-admin' });
  db.addUser({ username: 'boundary-viewer', password_hash: passwordHash, role: 'viewer' });

  async function login(username: string, password: string): Promise<string> {
    const res = await request(app).post('/api/auth/login').send({ username, password });
    const cookies = res.headers['set-cookie'] as string | string[];
    return Array.isArray(cookies) ? cookies[0] : cookies;
  }

  adminCookie = await login(TEST_USERNAME, TEST_PASSWORD);
  nodeAdminCookie = await login('boundary-node-admin', 'boundary-pass');
  viewerCookie = await login('boundary-viewer', 'boundary-pass');

  db.addApiToken({
    token_hash: NO_GRANT_HASH,
    name: 'boundary-no-grant',
    scope: 'full-admin',
    user_id: adminUserId,
    created_at: Date.now(),
    expires_at: null,
  });
  const grantedId = db.addApiToken({
    token_hash: GRANTED_HASH,
    name: 'boundary-granted',
    scope: 'full-admin',
    user_id: adminUserId,
    created_at: Date.now(),
    expires_at: null,
  });
  db.setApiTokenNodeAdministration(grantedId, true);

  machineAuth = `Bearer ${jwt.sign({ scope: 'node_proxy', nodeId: 1 }, TEST_JWT_SECRET, { expiresIn: '5m' })}`;
});

afterAll(async () => {
  for (const server of [capableServer, unpinnedServer, legacyServer]) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  cleanupTestDb(tmpDir);
});

beforeEach(() => {
  capableHops.length = 0;
  unpinnedHops.length = 0;
  legacyHops.length = 0;
  resetOperatorJtiStoreForTest();
  resetOperatorAssertionV2SupportCacheForTest();
  for (const id of [capableNodeId, unboundNodeId, unpinnedNodeId, v1OnlyNodeId, legacyNodeId]) {
    invalidateRemoteMetaCache(id);
  }
});

function cookieSettingsWrite(
  cookie: string,
  nodeId: number,
  method: 'POST' | 'PATCH',
  payload: Record<string, unknown>,
): request.Test {
  return (request(app) as unknown as Record<string, (url: string) => request.Test>)[method.toLowerCase()]('/api/settings')
    .set('Cookie', cookie)
    .set('x-node-id', String(nodeId))
    .send(payload);
}

function cookieMutation(
  cookie: string,
  nodeId: number,
  method: string,
  path: string,
  body: Record<string, unknown>,
): request.Test {
  return (request(app) as unknown as Record<string, (url: string) => request.Test>)[method.toLowerCase()](path)
    .set('Cookie', cookie)
    .set('x-node-id', String(nodeId))
    .send(body);
}

describe('a capable, pinned, bound hub cookie session', () => {
  it('writes a node-scoped settings section with a minted, body-bound assertion', async () => {
    const body = { host_cpu_limit: '85', host_ram_limit: '80' };
    const res = await cookieSettingsWrite(adminCookie, capableNodeId, 'PATCH', body);

    expect(res.status).toBe(200);
    expect(capableHops).toHaveLength(1);
    const [hop] = capableHops;
    expect(hop.method).toBe('PATCH');
    expect(hop.url).toBe('/api/settings');
    expect(hop.assertion).toBeTruthy();

    const claims = decodeAssertion(hop.assertion!);
    expect(claims.htm).toBe('PATCH');
    expect(claims.htu).toBe('/api/settings');
    expect(claims.body_rule).toBe('sha256');
    expect(claims.body_sha256).toBe(bodyHash(JSON.stringify(body)));
    expect(claims.role).toBe('admin');
    expect(claims.sub).toBe(String(adminUserId));
    expect(claims.aud).toBe(installationId);
  });

  it('writes a single node-scoped setting with the same boundary', async () => {
    const body = { key: 'host_alerts_enabled', value: '1' };
    const res = await cookieSettingsWrite(adminCookie, capableNodeId, 'POST', body);

    expect(res.status).toBe(200);
    expect(capableHops).toHaveLength(1);
    const claims = decodeAssertion(capableHops[0].assertion!);
    expect(claims.htm).toBe('POST');
    expect(claims.htu).toBe('/api/settings');
    expect(claims.body_sha256).toBe(bodyHash(JSON.stringify(body)));
  });

  it('carries a node-admin role and its node evidence without widening it', async () => {
    const body = { host_alerts_enabled: '1' };
    const res = await cookieSettingsWrite(nodeAdminCookie, capableNodeId, 'POST', body);

    expect(res.status).toBe(200);
    const claims = decodeAssertion(capableHops[0].assertion!);
    expect(claims.role).toBe('node-admin');
    expect(claims.node_evidence).toEqual([]);
  });

  it('refuses a viewer before the hop instead of elevating the role', async () => {
    const res = await cookieSettingsWrite(viewerCookie, capableNodeId, 'POST', {
      key: 'host_alerts_enabled',
      value: '1',
    });

    expect(res.status).toBe(403);
    expect(res.body.code).toBe('PERMISSION_DENIED');
    expect(capableHops).toEqual([]);
  });

  it.each(MAINTENANCE_MUTATIONS.map((entry) => [`${entry.method} ${entry.path}`, entry] as const))(
    'performs %s with a minted, body-bound assertion',
    async (_name, entry) => {
      const res = await cookieMutation(adminCookie, capableNodeId, entry.method, entry.path, entry.body);

      expect(res.status).toBe(200);
      expect(capableHops).toHaveLength(1);
      const [hop] = capableHops;
      expect(hop.method).toBe(entry.method);
      expect(hop.url).toBe(entry.path);
      expect(hop.assertion).toBeTruthy();
      const claims = decodeAssertion(hop.assertion!);
      expect(claims.htm).toBe(entry.method);
      expect(claims.htu).toBe(entry.path);
      expect(claims.body_sha256).toBe(bodyHash(JSON.stringify(entry.body)));
    },
  );
});

describe('a node that cannot verify, or cannot be addressed as a person', () => {
  it('answers the named session refusal on an unpinned node and carries no assertion', async () => {
    const res = await cookieSettingsWrite(adminCookie, unpinnedNodeId, 'PATCH', {
      host_alerts_enabled: '0',
    });

    expect(res.status).toBe(403);
    expect(res.body.code).toBe(OPERATOR_SESSION_REQUIRED_CODE);
    expect(unpinnedHops).toHaveLength(1);
    expect(unpinnedHops[0].assertion).toBeUndefined();
  });

  it('answers the named session refusal on a node with no bound installation identity', async () => {
    const res = await cookieSettingsWrite(adminCookie, unboundNodeId, 'PATCH', {
      host_alerts_enabled: '0',
    });

    expect(res.status).toBe(403);
    expect(res.body.code).toBe(OPERATOR_SESSION_REQUIRED_CODE);
    expect(capableHops).toHaveLength(1);
    expect(capableHops[0].assertion).toBeUndefined();
  });

  it('refuses a node below the supporting version before the hop', async () => {
    const res = await cookieMutation(
      adminCookie,
      legacyNodeId,
      'POST',
      '/api/system/prune/orphans',
      { containerIds: [] },
    );

    expect(res.status).toBe(403);
    expect(res.body.code).toBe('NODE_UPGRADE_REQUIRED');
    expect(legacyHops).toEqual([]);
  });

  it('refuses a plain-HTTP proxy hop with the named TLS code', async () => {
    const status = vi.fn();
    const json = vi.fn();
    const res = {
      status: (code: number) => { status(code); return res; },
      json: (body: unknown) => { json(body); return res; },
      setHeader: vi.fn(),
      locals: {},
    };
    const req = {
      method: 'POST',
      path: '/settings',
      headers: {},
      cookies: { sencho_token: 'cookie' },
      authKind: 'session-cookie',
      user: { username: TEST_USERNAME, role: 'admin', userId: adminUserId },
      nodeId: capableNodeId,
    } as unknown as import('express').Request;
    const node = db.getNode(capableNodeId)!;
    const target = {
      apiUrl: 'http://198.51.100.10:1852',
      trustedLoopback: false,
      apiToken: 'unused',
    } as unknown as import('../services/NodeRegistry').ProxyTarget;

    const allowed = await prepareOperatorAssertionHop(req, res as unknown as import('express').Response, node, target);

    expect(allowed).toBe(false);
    expect(status).toHaveBeenCalledWith(403);
    expect(json).toHaveBeenCalledWith(expect.objectContaining({
      code: 'OPERATOR_ASSERTION_TLS_REQUIRED',
    }));
  });
});

describe('API tokens on the same boundary', () => {
  function tokenSettingsWrite(token: string, nodeId: number, payload: Record<string, unknown>): request.Test {
    return request(app)
      .post('/api/settings')
      .set('Authorization', `Bearer ${token}`)
      .set('x-node-id', String(nodeId))
      .send(payload);
  }

  it('refuses a full-admin token without the node-administration grant before the hop', async () => {
    const res = await tokenSettingsWrite(NO_GRANT_TOKEN, capableNodeId, { key: 'host_alerts_enabled', value: '1' });

    expect(res.status).toBe(403);
    expect(res.body.code).toBe(OPERATOR_SESSION_REQUIRED_CODE);
    expect(capableHops).toEqual([]);
  });

  it('mints a v2 token assertion only with the grant and a v2 node', async () => {
    const body = { key: 'host_alerts_enabled', value: '1' };
    const res = await tokenSettingsWrite(GRANTED_TOKEN, capableNodeId, body);

    expect(res.status).toBe(200);
    expect(capableHops).toHaveLength(1);
    const claims = decodeAssertion(capableHops[0].assertion!);
    expect(claims.cred).toBe('api_token');
    expect(claims.token_id).toBe(String(db.getApiTokenByHash(GRANTED_HASH)!.id));
    expect(claims.role).toBe('admin');
    expect(claims.body_sha256).toBe(bodyHash(JSON.stringify(body)));
  });

  it('refuses a granted token when the node advertises v1 only', async () => {
    const res = await tokenSettingsWrite(GRANTED_TOKEN, v1OnlyNodeId, { key: 'host_alerts_enabled', value: '1' });

    expect(res.status).toBe(403);
    expect(res.body.code).toBe('OPERATOR_ASSERTION_V2_UNAVAILABLE');
    expect(unpinnedHops).toEqual([]);
  });

  it('refuses a machine credential and never falls back to a forwarded role', async () => {
    const res = await request(app)
      .post('/api/settings')
      .set('Authorization', machineAuth)
      .set('x-node-id', String(capableNodeId))
      .send({ key: 'host_alerts_enabled', value: '1' });

    expect(res.status).toBe(403);
    expect(res.body.code).toBe(OPERATOR_SESSION_REQUIRED_CODE);
    expect(capableHops).toEqual([]);
  });

  it('refuses a background call and never mints', () => {
    const req = {
      method: 'POST',
      path: '/settings',
      headers: {},
      cookies: { sencho_token: 'cookie' },
      authKind: 'session-cookie',
      user: { username: TEST_USERNAME, role: 'admin', userId: adminUserId },
      nodeId: capableNodeId,
      proxyOperatorAssertion: true,
      hubBackgroundCall: true,
    } as unknown as import('express').Request;

    expect(evaluateMintPredicate(req)).toEqual({ ok: false, reason: 'background_call' });
    expect(mintOperatorAssertion(req, {
      method: 'POST',
      forwardedUrl: '/api/settings',
      bodyRule: 'sha256',
      rawBody: Buffer.from('{}'),
    })).toBeNull();
  });

  it('does not mint for a node whose installation identity is pending', () => {
    db.recordNodeOperatorIdentityPending(capableNodeId, 'changed-installation');
    const req = {
      method: 'POST',
      path: '/settings',
      headers: {},
      cookies: { sencho_token: 'cookie' },
      authKind: 'session-cookie',
      user: { username: TEST_USERNAME, role: 'admin', userId: adminUserId },
      nodeId: capableNodeId,
      proxyOperatorAssertion: true,
    } as unknown as import('express').Request;
    try {
      expect(db.getNode(capableNodeId)!.operator_pending_installation_id).toBe('changed-installation');
      expect(mintOperatorAssertion(req, {
        method: 'POST',
        forwardedUrl: '/api/settings',
        bodyRule: 'sha256',
        rawBody: Buffer.from('{}'),
      })).toBeNull();
    } finally {
      db.clearNodeOperatorIdentity(capableNodeId);
      db.bindNodeOperatorIdentity(capableNodeId, installationId);
    }
  });

  it('decides eligibility in the predicate, so widening it fails here', () => {
    const base = {
      method: 'POST',
      path: '/settings',
      headers: {},
      cookies: { sencho_token: 'cookie' },
      authKind: 'session-cookie',
      user: { username: TEST_USERNAME, role: 'admin', userId: adminUserId },
      nodeId: capableNodeId,
    };
    const noGrant = db.getApiTokenByHash(NO_GRANT_HASH)!;
    const granted = db.getApiTokenByHash(GRANTED_HASH)!;

    expect(evaluateMintPredicate(base as unknown as import('express').Request))
      .toEqual({ ok: true, user: { userId: adminUserId, username: TEST_USERNAME, role: 'admin' }, credential: { kind: 'session' } });
    expect(evaluateMintPredicate({ ...base, machineAuthScope: 'node_proxy' } as unknown as import('express').Request))
      .toEqual({ ok: false, reason: 'machine_credential' });
    expect(evaluateMintPredicate({ ...base, hubBackgroundCall: true } as unknown as import('express').Request))
      .toEqual({ ok: false, reason: 'background_call' });
    expect(evaluateMintPredicate({ ...base, authKind: 'session-bearer' } as unknown as import('express').Request))
      .toEqual({ ok: false, reason: 'not_cookie_session' });
    expect(evaluateMintPredicate({ ...base, cookies: {} } as unknown as import('express').Request))
      .toEqual({ ok: false, reason: 'not_cookie_session' });
    expect(evaluateMintPredicate({
      ...base,
      authKind: 'api-token',
      apiTokenScope: 'full-admin',
      apiTokenId: noGrant.id,
    } as unknown as import('express').Request))
      .toEqual({ ok: false, reason: 'token_flag_off' });
    expect(evaluateMintPredicate({
      ...base,
      authKind: 'api-token',
      apiTokenScope: 'full-admin',
      apiTokenId: granted.id,
    } as unknown as import('express').Request)).toMatchObject({
      ok: true,
      credential: { kind: 'api_token', tokenId: granted.id },
    });
  });
});

describe('the node applies the operator role', () => {
  function assertionFor(
    method: string,
    url: string,
    body: string | null,
    role: string,
    nodeEvidence: string[] = [],
  ): string {
    const active = keyService.getActivePublicKey();
    const material = keyService.getSigningMaterial();
    const now = Math.floor(Date.now() / 1000);
    const bodyRule = method === 'GET' || method === 'HEAD' ? 'none' : 'sha256';
    return signOperatorAssertion({
      iss: active.instanceId,
      kid: active.kid,
      aud: installationId,
      sub: String(adminUserId),
      username: TEST_USERNAME,
      role,
      stack_evidence: [],
      node_evidence: nodeEvidence,
      htm: method,
      htu: url,
      body_rule: bodyRule,
      body_sha256: bodyRule === 'sha256' && body ? bodyHash(body) : null,
      idem: bodyRule === 'none' ? null : crypto.randomUUID(),
      jti: crypto.randomUUID(),
      iat: now,
      exp: now + 60,
      corr: crypto.randomUUID(),
    } as never, material.privateKeyPem);
  }

  function nodeRequest(
    method: 'POST' | 'PATCH',
    path: string,
    body: Record<string, unknown>,
    role: string,
    nodeEvidence: string[] = [],
  ): request.Test {
    const raw = JSON.stringify(body);
    return (request(app) as unknown as Record<string, (url: string) => request.Test>)[method.toLowerCase()](path)
      .set('Authorization', machineAuth)
      .set('Content-Type', 'application/json')
      .set(OPERATOR_ASSERTION_HEADER, assertionFor(method, path, raw, role, nodeEvidence))
      .send(raw);
  }

  it('lets a node-admin write a node-scoped setting', async () => {
    const res = await nodeRequest('PATCH', '/api/settings', { host_cpu_limit: '75' }, 'node-admin');
    expect(res.status).toBe(200);
  });

  it('refuses a node-admin an instance-scoped setting with PERMISSION_DENIED', async () => {
    const res = await nodeRequest('PATCH', '/api/settings', { developer_mode: '1' }, 'node-admin');
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('PERMISSION_DENIED');
  });

  it('refuses a viewer a settings write with PERMISSION_DENIED', async () => {
    const res = await nodeRequest('POST', '/api/settings', { key: 'host_alerts_enabled', value: '1' }, 'viewer');
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('PERMISSION_DENIED');
  });

  it.each(MAINTENANCE_MUTATIONS.map((entry) => [`${entry.method} ${entry.path}`, entry] as const))(
    'refuses a viewer %s with ADMIN_REQUIRED',
    async (_name, entry) => {
      const res = await nodeRequest('POST', entry.path, entry.body, 'viewer');
      expect(res.status).toBe(403);
      expect(res.body.code).toBe('ADMIN_REQUIRED');
    },
  );

  it.each(MAINTENANCE_MUTATIONS.map((entry) => [
    `${entry.method} ${entry.path}`,
    entry,
    maintenanceInvalidBody(entry.path),
  ] as const))(
    'lets an admin reach %s past the guard',
    async (_name, entry, invalidBody) => {
      const res = await nodeRequest('POST', entry.path, invalidBody, 'admin');
      expect(res.status).not.toBe(403);
      expect(res.body.code).not.toBe('ADMIN_REQUIRED');
    },
  );

  it('refuses a machine credential without an assertion even beside a forwarded admin role', async () => {
    const res = await request(app)
      .post('/api/settings')
      .set('Authorization', machineAuth)
      .set('x-proxy-role', 'admin')
      .send({ key: 'host_alerts_enabled', value: '1' });

    expect(res.status).toBe(403);
    expect(res.body.code).toBe(OPERATOR_SESSION_REQUIRED_CODE);
  });

  it('does not mint when the request was not selected for an assertion', () => {
    const req = {
      method: 'POST',
      path: '/settings',
      headers: {},
      cookies: { sencho_token: 'cookie' },
      authKind: 'session-cookie',
      user: { username: TEST_USERNAME, role: 'admin', userId: adminUserId },
      nodeId: capableNodeId,
      proxyOperatorAssertion: false,
    } as unknown as import('express').Request;

    expect(mintOperatorAssertion(req, {
      method: 'POST',
      forwardedUrl: '/api/settings',
      bodyRule: 'sha256',
      rawBody: Buffer.from('{}'),
    })).toBeNull();
  });
});

function maintenanceInvalidBody(path: string): Record<string, unknown> {
  if (path.endsWith('/prune/orphans')) return { containerIds: 'not-an-array' };
  if (path.endsWith('/prune/system')) return { target: 'not-a-prune-target' };
  if (path.endsWith('/images/delete')) return {};
  if (path.endsWith('/volumes/delete')) return {};
  if (path.endsWith('/networks/delete')) return {};
  if (path.endsWith('/networks')) return {};
  return {};
}
