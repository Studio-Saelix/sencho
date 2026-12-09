/**
 * Slice 1 of hub-delegated operator authorization.
 *
 * The adversarial half is the point: every credential kind is crossed with a
 * representative surface class, and every rejection is a 403 with no fallback.
 * The happy path only proves the assertion can be accepted at all.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import crypto from 'crypto';
import { setupTestDb, cleanupTestDb, TEST_USERNAME, TEST_PASSWORD, TEST_JWT_SECRET } from './helpers/setupTestDb';

let tmpDir: string;
let app: import('express').Express;
let DatabaseService: typeof import('../services/DatabaseService').DatabaseService;
let db: import('../services/DatabaseService').DatabaseService;
let HubOperatorKeyService: typeof import('../services/operatorAssertion/hubKey').HubOperatorKeyService;
let NodeOperatorKeyring: typeof import('../services/operatorAssertion/nodeIdentity').NodeOperatorKeyring;
let NodeInstallationIdentity: typeof import('../services/operatorAssertion/nodeIdentity').NodeInstallationIdentity;
let signOperatorAssertion: typeof import('../services/operatorAssertion/assertion').signOperatorAssertion;
let OPERATOR_ASSERTION_HEADER: string;
let resetOperatorJtiStoreForTest: () => void;
let redactOperatorProtocolText: (value: unknown) => string;
let evaluateMintPredicate: typeof import('../services/operatorAssertion/mint').evaluateMintPredicate;
let mintOperatorAssertion: typeof import('../services/operatorAssertion/mint').mintOperatorAssertion;
let OPERATOR_ASSERTION_BODY_LIMIT_BYTES: number;
let verifyInboundOperatorAssertion: typeof import('../services/operatorAssertion/verify').verifyInboundOperatorAssertion;
let OperatorJtiStore: typeof import('../services/operatorAssertion/jtiStore').OperatorJtiStore;
let PROXY_ROLE_HEADER: string;
let PROXY_SCOPED_STACK_NAME_HEADER: string;
let PROXY_SCOPED_STACK_ACTIONS_HEADER: string;

const TEST_API_TOKEN = 'sen_sk_Zfnz38vFCBCTAAcu2lU64s83Dic1HgApF5Z9WZO9VJgAlL6Ny';
const TEST_API_TOKEN_HASH = '2c19ca3138ca64d101368834ca23fc14255eb6cbf3a7a08f4437edd55c2fdd5a';

let adminUserId: number;
let adminCookie: string;
let remoteNodeId: number;
let installationId: string;
let machineAuth: string;
let pilotAuth: string;
let apiTokenAuth: string;
let enrollmentAuth: string;

function machineToken(scope: 'node_proxy' | 'pilot_tunnel' = 'node_proxy'): string {
  return jwt.sign({ scope, nodeId: 1 }, TEST_JWT_SECRET, { expiresIn: '5m' });
}

function b64(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}

interface ClaimOverrides {
  aud?: string;
  iss?: string;
  kid?: string;
  sub?: string;
  username?: string;
  role?: string;
  htm?: string;
  htu?: string;
  body_rule?: 'none' | 'sha256' | 'channel';
  body_sha256?: string | null;
  stack_evidence?: Array<{ stack: string; actions: string[] }>;
  node_evidence?: string[];
  jti?: string;
  iat?: number;
  exp?: number;
  corr?: string;
}

function claimsFor(overrides: ClaimOverrides = {}): Record<string, unknown> {
  const key = HubOperatorKeyService.getInstance().getActivePublicKey();
  const now = Math.floor(Date.now() / 1000);
  return {
    iss: key.instanceId,
    kid: key.kid,
    aud: installationId,
    sub: String(adminUserId),
    username: TEST_USERNAME,
    role: 'admin',
    stack_evidence: [],
    node_evidence: [],
    htm: 'GET',
    htu: '/api/build-info',
    body_rule: 'none',
    body_sha256: null,
    jti: crypto.randomUUID(),
    iat: now,
    exp: now + 60,
    corr: crypto.randomUUID(),
    ...overrides,
  };
}

function sign(overrides: ClaimOverrides = {}): string {
  const material = HubOperatorKeyService.getInstance().getSigningMaterial();
  return signOperatorAssertion(claimsFor(overrides) as unknown as Parameters<typeof signOperatorAssertion>[0], material.privateKeyPem);
}

beforeAll(async () => {
  tmpDir = await setupTestDb();
  ({ app } = await import('../index'));
  ({ DatabaseService } = await import('../services/DatabaseService'));
  ({ HubOperatorKeyService } = await import('../services/operatorAssertion/hubKey'));
  ({ NodeOperatorKeyring, NodeInstallationIdentity } = await import('../services/operatorAssertion/nodeIdentity'));
  ({ signOperatorAssertion } = await import('../services/operatorAssertion/assertion'));
  ({ OPERATOR_ASSERTION_HEADER } = await import('../services/operatorAssertion/types'));
  ({ resetOperatorJtiStoreForTest } = await import('../services/operatorAssertion/jtiStore'));
  ({ redactOperatorProtocolText } = await import('../services/operatorAssertion/audit'));
  ({ evaluateMintPredicate, mintOperatorAssertion } = await import('../services/operatorAssertion/mint'));
  ({ OPERATOR_ASSERTION_BODY_LIMIT_BYTES } = await import('../services/operatorAssertion/binding'));
  ({ verifyInboundOperatorAssertion } = await import('../services/operatorAssertion/verify'));
  ({ OperatorJtiStore } = await import('../services/operatorAssertion/jtiStore'));
  ({ PROXY_ROLE_HEADER, PROXY_SCOPED_STACK_NAME_HEADER, PROXY_SCOPED_STACK_ACTIONS_HEADER } = await import('../services/license-headers'));

  db = DatabaseService.getInstance();
  adminUserId = db.getUserByUsername(TEST_USERNAME)!.id;
  installationId = NodeInstallationIdentity.getInstance().getInstallationId();
  remoteNodeId = db.addNode({
    name: 'operator-assertion-remote',
    type: 'remote',
    compose_dir: '/tmp',
    is_default: false,
    api_url: 'https://example.invalid',
    api_token: 'operator-assertion-token',
  });
  db.bindNodeOperatorIdentity(remoteNodeId, installationId);

  const key = HubOperatorKeyService.getInstance().getActivePublicKey();
  NodeOperatorKeyring.getInstance().trust({
    kid: key.kid,
    publicKeyPem: key.publicKeyPem,
    hubInstanceId: key.instanceId,
    activatedAt: Date.now() - 60_000,
  });

  machineAuth = `Bearer ${machineToken('node_proxy')}`;
  pilotAuth = `Bearer ${machineToken('pilot_tunnel')}`;
  enrollmentAuth = `Bearer ${jwt.sign({ scope: 'pilot_enroll', nodeId: remoteNodeId }, TEST_JWT_SECRET, { expiresIn: '5m' })}`;

  db.addApiToken({
    token_hash: TEST_API_TOKEN_HASH,
    name: 'operator-assertion-test',
    scope: 'full-admin',
    user_id: adminUserId,
    created_at: Date.now(),
    expires_at: null,
  });
  apiTokenAuth = `Bearer ${TEST_API_TOKEN}`;

  const login = await request(app)
    .post('/api/auth/login')
    .send({ username: TEST_USERNAME, password: TEST_PASSWORD });
  const cookies = login.headers['set-cookie'] as string | string[];
  adminCookie = Array.isArray(cookies) ? cookies[0] : cookies;
});

afterAll(() => cleanupTestDb(tmpDir));

beforeEach(() => {
  resetOperatorJtiStoreForTest();
  NodeOperatorKeyring.resetForTest();
  const key = HubOperatorKeyService.getInstance().getActivePublicKey();
  NodeOperatorKeyring.getInstance().trust({
    kid: key.kid,
    publicKeyPem: key.publicKeyPem,
    hubInstanceId: key.instanceId,
    activatedAt: Date.now() - 60_000,
  });
});

function assertionFor(
  method: string,
  url: string,
  body?: Buffer,
  overrides: ClaimOverrides = {},
): string {
  const bodyRule = method === 'GET' || method === 'HEAD' ? 'none' : 'sha256';
  return sign({
    htm: method,
    htu: url,
    body_rule: bodyRule,
    body_sha256: bodyRule === 'sha256' && body ? crypto.createHash('sha256').update(body).digest('hex') : null,
    ...overrides,
  });
}

describe('operator assertion: acceptance and rejection', () => {
  it('accepts a valid assertion on the node credential branch and satisfies a person guard', async () => {
    const res = await request(app)
      .get('/api/build-info')
      .set('Authorization', machineAuth)
      .set(OPERATOR_ASSERTION_HEADER, assertionFor('GET', '/api/build-info'));
    expect(res.status).toBe(200);
  });

  it('refuses a Pilot tunnel credential carrying an assertion on an HTTP surface', async () => {
    // The tunnel credential has exactly one consumer, the Pilot upgrade
    // handler. On HTTP it is not a node credential, so the assertion is refused
    // rather than treated as a second credential kind.
    const res = await request(app)
      .get('/api/build-info')
      .set('Authorization', pilotAuth)
      .set(OPERATOR_ASSERTION_HEADER, assertionFor('GET', '/api/build-info'));
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('OPERATOR_ASSERTION_REJECTED');
  });

  it('does not accept the assertion on its own', async () => {
    const res = await request(app)
      .get('/api/build-info')
      .set(OPERATOR_ASSERTION_HEADER, assertionFor('GET', '/api/build-info'));
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('OPERATOR_ASSERTION_REJECTED');
  });

  it('refuses an assertion beside a user cookie', async () => {
    const res = await request(app)
      .get('/api/build-info')
      .set('Authorization', machineAuth)
      .set('Cookie', adminCookie)
      .set(OPERATOR_ASSERTION_HEADER, assertionFor('GET', '/api/build-info'));
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('OPERATOR_ASSERTION_REJECTED');
  });

  it('refuses an assertion beside an opaque API token', async () => {
    const res = await request(app)
      .get('/api/build-info')
      .set('Authorization', apiTokenAuth)
      .set(OPERATOR_ASSERTION_HEADER, assertionFor('GET', '/api/build-info'));
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('OPERATOR_ASSERTION_REJECTED');
  });

  it('refuses an assertion on an enrollment credential', async () => {
    const res = await request(app)
      .get('/api/build-info')
      .set('Authorization', enrollmentAuth)
      .set(OPERATOR_ASSERTION_HEADER, assertionFor('GET', '/api/build-info'));
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('OPERATOR_ASSERTION_REJECTED');
  });

  it('refuses a bad signature', async () => {
    const token = assertionFor('GET', '/api/build-info');
    const [header, payload] = token.split('.');
    const forged = `${header}.${payload}.${Buffer.from(crypto.randomBytes(64)).toString('base64url')}`;
    const res = await request(app)
      .get('/api/build-info')
      .set('Authorization', machineAuth)
      .set(OPERATOR_ASSERTION_HEADER, forged);
    expect(res.status).toBe(403);
  });

  it('refuses an unknown key id', async () => {
    const res = await request(app)
      .get('/api/build-info')
      .set('Authorization', machineAuth)
      .set(OPERATOR_ASSERTION_HEADER, assertionFor('GET', '/api/build-info', undefined, { kid: 'hk_unknown' }));
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('OPERATOR_KEY_NOT_PINNED');
  });

  it('refuses an expired assertion', async () => {
    const now = Math.floor(Date.now() / 1000);
    const res = await request(app)
      .get('/api/build-info')
      .set('Authorization', machineAuth)
      .set(OPERATOR_ASSERTION_HEADER, assertionFor('GET', '/api/build-info', undefined, {
        iat: now - 300,
        exp: now - 240,
      }));
    expect(res.status).toBe(403);
  });

  it('refuses another node as the audience (cross-node replay)', async () => {
    const res = await request(app)
      .get('/api/build-info')
      .set('Authorization', machineAuth)
      .set(OPERATOR_ASSERTION_HEADER, assertionFor('GET', '/api/build-info', undefined, {
        aud: crypto.randomUUID(),
      }));
    expect(res.status).toBe(403);
  });

  it('refuses a duplicate or joined assertion header', async () => {
    const token = assertionFor('GET', '/api/build-info');
    const res = await request(app)
      .get('/api/build-info')
      .set('Authorization', machineAuth)
      .set(OPERATOR_ASSERTION_HEADER, `${token},${token}`);
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('OPERATOR_ASSERTION_REJECTED');
  });

  it('refuses a re-encoded or reordered payload', async () => {
    const token = assertionFor('GET', '/api/build-info');
    const [header, payload, signature] = token.split('.');
    const decoded = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as Record<string, unknown>;
    const reordered = Object.fromEntries(Object.entries(decoded).reverse());
    const tampered = `${header}.${b64(reordered)}.${signature}`;
    const res = await request(app)
      .get('/api/build-info')
      .set('Authorization', machineAuth)
      .set(OPERATOR_ASSERTION_HEADER, tampered);
    expect(res.status).toBe(403);
  });

  it('refuses a path the assertion did not name', async () => {
    const res = await request(app)
      .get('/api/diagnostics')
      .set('Authorization', machineAuth)
      .set(OPERATOR_ASSERTION_HEADER, assertionFor('GET', '/api/build-info'));
    expect(res.status).toBe(403);
  });

  it('consumes a POST jti once and admits a retry with a new one', async () => {
    const body = Buffer.from(JSON.stringify({ path: 'host-console' }));
    const url = '/api/system/console-token';

    const first = await request(app)
      .post(url)
      .set('Authorization', machineAuth)
      .set('Content-Type', 'application/json')
      .set(OPERATOR_ASSERTION_HEADER, assertionFor('POST', url, body, { jti: 'fixed-jti' }))
      .send(body.toString('utf8'));
    expect(first.status).toBe(200);

    // The same assertion again is a replay: 403, never a fallback to the
    // machine credential that could also have satisfied no session guard.
    const replay = await request(app)
      .post(url)
      .set('Authorization', machineAuth)
      .set('Content-Type', 'application/json')
      .set(OPERATOR_ASSERTION_HEADER, assertionFor('POST', url, body, { jti: 'fixed-jti' }))
      .send(body.toString('utf8'));
    expect(replay.status).toBe(403);

    // A retry mints a fresh jti, as the hub does for every attempt.
    const retry = await request(app)
      .post(url)
      .set('Authorization', machineAuth)
      .set('Content-Type', 'application/json')
      .set(OPERATOR_ASSERTION_HEADER, assertionFor('POST', url, body))
      .send(body.toString('utf8'));
    expect(retry.status).toBe(200);
  });

  it('refuses a tampered buffered body', async () => {
    const signedBody = Buffer.from(JSON.stringify({ path: 'host-console' }));
    const sentBody = Buffer.from(JSON.stringify({ path: 'container-exec' }));
    const res = await request(app)
      .post('/api/system/console-token')
      .set('Authorization', machineAuth)
      .set('Content-Type', 'application/json')
      .set(OPERATOR_ASSERTION_HEADER, assertionFor('POST', '/api/system/console-token', signedBody))
      .send(sentBody.toString('utf8'));
    expect(res.status).toBe(403);
  });
});

describe('operator assertion: guards and local tables', () => {
  it('refuses an operator principal at a machine-only guard', async () => {
    const res = await request(app)
      .get('/api/sealed-secrets/key')
      .set('Authorization', machineAuth)
      .set(OPERATOR_ASSERTION_HEADER, assertionFor('GET', '/api/sealed-secrets/key'));
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('HUB_BACKGROUND_REQUIRED');
  });

  it('still admits the hub background call without an assertion', async () => {
    const res = await request(app)
      .get('/api/sealed-secrets/key')
      .set('Authorization', machineAuth);
    expect(res.status).toBe(200);
  });

  it('refuses an operator principal at the node-proxy sync guard', async () => {
    const body = Buffer.from(JSON.stringify({ rows: [] }));
    const res = await request(app)
      .post('/api/fleet/sync/scan_policies')
      .set('Authorization', machineAuth)
      .set('Content-Type', 'application/json')
      .set(OPERATOR_ASSERTION_HEADER, assertionFor('POST', '/api/fleet/sync/scan_policies', body))
      .send(body.toString('utf8'));
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('NODE_PROXY_REQUIRED');
  });

  it('returns no local grants at /api/permissions/me', async () => {
    const res = await request(app)
      .get('/api/permissions/me')
      .set('Authorization', machineAuth)
      .set(OPERATOR_ASSERTION_HEADER, assertionFor('GET', '/api/permissions/me'));
    expect(res.status).toBe(200);
    expect(res.body.scopedPermissions).toEqual({});
  });

  it('reports no local MFA at /api/dashboard/configuration', async () => {
    const res = await request(app)
      .get('/api/dashboard/configuration')
      .set('Authorization', machineAuth)
      .set(OPERATOR_ASSERTION_HEADER, assertionFor('GET', '/api/dashboard/configuration'));
    expect(res.status).toBe(200);
    expect(res.body.security.mfaEnabled).toBeNull();
  });

  it('refuses per-user campaign state for an operator principal', async () => {
    const body = Buffer.from(JSON.stringify({ promptId: 'x' }));
    const res = await request(app)
      .post('/api/community-support/shown')
      .set('Authorization', machineAuth)
      .set('Content-Type', 'application/json')
      .set(OPERATOR_ASSERTION_HEADER, assertionFor('POST', '/api/community-support/shown', body))
      .send(body.toString('utf8'));
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('SCOPE_DENIED');
  });
});

describe('operator assertion: body cap and redaction', () => {
  it('keeps the assertion body cap strictly inside the JSON parser limit', () => {
    // express.json defaults to 100 KiB.
    expect(OPERATOR_ASSERTION_BODY_LIMIT_BYTES).toBeLessThan(100 * 1024);
  });

  it('answers 413 on the node for a JSON body over the parser limit', async () => {
    const oversized = JSON.stringify({ path: 'host-console', padding: 'x'.repeat(101 * 1024) });
    const res = await request(app)
      .post('/api/system/console-token')
      .set('Authorization', machineAuth)
      .set('Content-Type', 'application/json')
      .send(oversized);
    expect(res.status).toBe(413);
  });

  it('redacts the assertion and its derived headers from text', () => {
    const token = assertionFor('GET', '/api/build-info');
    expect(redactOperatorProtocolText(token)).not.toContain(token);
    expect(redactOperatorProtocolText(`x-sencho-operator-assertion: ${token}`)).not.toContain(token);
    expect(redactOperatorProtocolText(`x-sencho-actor-role: admin`)).toContain('[redacted]');
  });
});

describe('operator assertion: credential kind crossed with surface class', () => {
  interface Surface {
    name: string;
    method: 'get' | 'post';
    path: string;
    body?: Record<string, unknown>;
    operatorStatus: number;
  }

  const surfaces: Surface[] = [
    { name: 'session administration', method: 'get', path: '/api/build-info', operatorStatus: 200 },
    { name: 'background allowlist', method: 'get', path: '/api/sealed-secrets/key', operatorStatus: 403 },
    { name: 'local user table', method: 'get', path: '/api/permissions/me', operatorStatus: 200 },
    { name: 'console mint', method: 'post', path: '/api/system/console-token', body: { path: 'host-console' }, operatorStatus: 200 },
    { name: 'mesh read', method: 'get', path: '/api/mesh/status', operatorStatus: 200 },
  ];

  const credentials = [
    { name: 'node credential', auth: () => machineAuth, cookies: undefined, node: true },
    { name: 'session cookie', auth: () => undefined, cookies: () => adminCookie, node: false },
    { name: 'opaque API token', auth: () => apiTokenAuth, cookies: undefined, node: false },
    { name: 'Pilot tunnel credential', auth: () => pilotAuth, cookies: undefined, node: false },
    { name: 'enrollment credential', auth: () => enrollmentAuth, cookies: undefined, node: false },
    { name: 'no credential', auth: () => undefined, cookies: undefined, node: false },
  ];

  for (const surface of surfaces) {
    it.each(credentials)(`${surface.name} + $name`, async (credential) => {
      const bodyBuffer = surface.body ? Buffer.from(JSON.stringify(surface.body)) : undefined;
      let call = surface.method === 'get'
        ? request(app).get(surface.path)
        : request(app).post(surface.path).set('Content-Type', 'application/json');
      const auth = credential.auth();
      if (auth) call = call.set('Authorization', auth);
      const cookies = credential.cookies?.();
      if (cookies) call = call.set('Cookie', cookies);
      if (surface.body) call = call.send(JSON.stringify(surface.body));
      const res = await call.set(
        OPERATOR_ASSERTION_HEADER,
        assertionFor(surface.method === 'get' ? 'GET' : 'POST', surface.path, bodyBuffer),
      );
      if (credential.node) {
        expect(res.status, `${surface.name} + ${credential.name}`).toBe(surface.operatorStatus);
      } else {
        // An assertion on any other credential kind is a 403, never a fallback
        // to that credential's own authority.
        expect(res.status, `${surface.name} + ${credential.name}`).toBe(403);
      }
    });
  }
});

describe('operator assertion: role and evidence headers', () => {
  function verifyWithHeaders(
    overrides: ClaimOverrides,
    headers: Record<string, string>,
  ): ReturnType<typeof verifyInboundOperatorAssertion> {
    const token = sign({ htm: 'GET', htu: '/api/build-info', ...overrides });
    const req = {
      method: 'GET',
      originalUrl: '/api/build-info',
      headers,
      cookies: {},
    } as unknown as import('express').Request;
    return verifyInboundOperatorAssertion(req, token);
  }

  it('accepts a matching role header', () => {
    expect(verifyWithHeaders({ role: 'auditor' }, { [PROXY_ROLE_HEADER]: 'auditor' }).ok).toBe(true);
  });

  it('refuses a role header that tries to raise the assertion', () => {
    expect(verifyWithHeaders({ role: 'viewer' }, { [PROXY_ROLE_HEADER]: 'admin' }).ok).toBe(false);
  });

  it('refuses a matching role header with an evidence marker the assertion does not carry', () => {
    expect(verifyWithHeaders({ role: 'deployer' }, { [PROXY_ROLE_HEADER]: 'deployer;node-evidence' }).ok).toBe(false);
  });

  it('treats an empty scoped-stack action list as no evidence, as the machine path does', () => {
    expect(verifyWithHeaders({}, {
      [PROXY_SCOPED_STACK_NAME_HEADER]: 'my-stack',
      [PROXY_SCOPED_STACK_ACTIONS_HEADER]: '',
    }).ok).toBe(true);
  });

  it('accepts exactly matching stack evidence and refuses a different one', () => {
    const claim = { stack_evidence: [{ stack: 'my-stack', actions: ['stack:deploy'] }] };
    expect(verifyWithHeaders(claim, {
      [PROXY_SCOPED_STACK_NAME_HEADER]: 'my-stack',
      [PROXY_SCOPED_STACK_ACTIONS_HEADER]: 'stack:deploy',
    }).ok).toBe(true);
    expect(verifyWithHeaders(claim, {
      [PROXY_SCOPED_STACK_NAME_HEADER]: 'my-stack',
      [PROXY_SCOPED_STACK_ACTIONS_HEADER]: 'stack:delete',
    }).ok).toBe(false);
  });
});

describe('jti store', () => {
  it('consumes once and refuses a replay', () => {
    const store = new OperatorJtiStore(10, 1_000);
    expect(store.consume('a', 1_000)).toBe('ok');
    expect(store.consume('a', 1_500)).toBe('replay');
  });

  it('refuses under pressure without evicting a live id', () => {
    const store = new OperatorJtiStore(2, 10_000);
    expect(store.consume('a', 1_000)).toBe('ok');
    expect(store.consume('b', 1_100)).toBe('ok');
    expect(store.consume('c', 1_200)).toBe('pressure');
    // The refused id was not inserted, and the live ids were not evicted.
    expect(store.consume('a', 1_300)).toBe('replay');
    expect(store.consume('b', 1_300)).toBe('replay');
  });

  it('reclaims expired entries at the bound and admits them again after the TTL', () => {
    const store = new OperatorJtiStore(1, 1_000);
    expect(store.consume('a', 1_000)).toBe('ok');
    expect(store.consume('b', 1_100)).toBe('pressure');
    expect(store.consume('b', 2_500)).toBe('ok');
    expect(store.consume('a', 2_500)).toBe('pressure');
  });
});

describe('minting predicate', () => {
  function fakeReq(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    const req: Record<string, unknown> = {
      authKind: 'session-cookie',
      cookies: { sencho_token: 'cookie' },
      headers: {},
      user: { username: TEST_USERNAME, role: 'admin', userId: adminUserId },
      nodeId: remoteNodeId,
      proxyOperatorAssertion: true,
      ...overrides,
    };
    return req;
  }

  it('mints only for a cookie session belonging to a hub user row', () => {
    expect(evaluateMintPredicate(fakeReq() as never).ok).toBe(true);
    expect(evaluateMintPredicate(fakeReq({ authKind: 'session-bearer' }) as never).ok).toBe(false);
    expect(evaluateMintPredicate(fakeReq({ apiTokenScope: 'full-admin' }) as never).ok).toBe(false);
    expect(evaluateMintPredicate(fakeReq({ machineAuthScope: 'node_proxy' }) as never).ok).toBe(false);
    expect(evaluateMintPredicate(fakeReq({ hubBackgroundCall: true }) as never).ok).toBe(false);
    expect(evaluateMintPredicate(fakeReq({ user: { username: 'nobody', role: 'admin', userId: 9999 } }) as never).ok).toBe(false);
    expect(evaluateMintPredicate(fakeReq({ cookies: {} }) as never).ok).toBe(false);
  });

  it('mints a token whose claims verify and whose audience is the node installation identity', () => {
    const req = fakeReq({ proxyScopedNodeEvidence: ['node:manage'] }) as unknown as import('express').Request;
    const minted = mintOperatorAssertion(req, {
      method: 'GET',
      forwardedUrl: '/api/build-info',
      bodyRule: 'none',
      rawBody: undefined,
    });
    expect(minted).not.toBeNull();
    expect(minted!.claims.aud).toBe(installationId);
    expect(minted!.claims.iss).toBe(HubOperatorKeyService.getInstance().getInstanceId());
    expect(minted!.claims.node_evidence).toEqual(['node:manage']);
    expect(minted!.claims.exp - minted!.claims.iat).toBe(60);
  });
});
