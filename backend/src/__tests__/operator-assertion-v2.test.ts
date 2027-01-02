/**
 * Operator-assertion version 2: the per-token node-administration grant, the
 * route-scoped mint, and the compatible node verifier.
 *
 * The tests are deliberately split by boundary:
 *   - the database flag and its backfill,
 *   - the admin API that changes it,
 *   - the mint predicate clause by clause,
 *   - the hub gate carve-out and the route scoping over a real proxy hop,
 *   - the node verifier for both claim sets and every malformed variant,
 *   - attribution and the cached capability retry.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import request from 'supertest';
import http from 'http';
import jwt from 'jsonwebtoken';
import crypto from 'crypto';
import Database from 'better-sqlite3';
import { setupTestDb, cleanupTestDb, TEST_USERNAME, TEST_JWT_SECRET, loginAsTestAdmin } from './helpers/setupTestDb';
import { createTestApiToken } from './helpers/apiTokenTestHelper';
import { PERSON_ONLY_ADMIN_ROUTES } from '../services/operatorAssertion/sessionGatedAdminRoutes';
import { invalidateRemoteMetaCache } from '../helpers/cacheInvalidation';
import { signTestSession } from './helpers/sessionToken';

let tmpDir: string;
let app: import('express').Express;
let DatabaseService: typeof import('../services/DatabaseService').DatabaseService;
let db: import('../services/DatabaseService').DatabaseService;
let HubOperatorKeyService: typeof import('../services/operatorAssertion/hubKey').HubOperatorKeyService;
let NodeOperatorKeyring: typeof import('../services/operatorAssertion/nodeIdentity').NodeOperatorKeyring;
let NodeInstallationIdentity: typeof import('../services/operatorAssertion/nodeIdentity').NodeInstallationIdentity;
let signOperatorAssertion: typeof import('../services/operatorAssertion/assertion').signOperatorAssertion;
let verifyInboundOperatorAssertion: typeof import('../services/operatorAssertion/verify').verifyInboundOperatorAssertion;
let resetOperatorJtiStoreForTest: () => void;
let mintOperatorAssertion: typeof import('../services/operatorAssertion/mint').mintOperatorAssertion;
let evaluateMintPredicate: typeof import('../services/operatorAssertion/mint').evaluateMintPredicate;
let resetOperatorAssertionV2SupportCacheForTest: () => void;
let applyApiTokenNodeAdministrationColumn: typeof import('../services/apiTokenNodeAdministration').applyApiTokenNodeAdministrationColumn;
let isApiTokenNodeAdministrationEnabled: typeof import('../services/apiTokenNodeAdministration').isApiTokenNodeAdministrationEnabled;
let OPERATOR_ASSERTION_HEADER: string;
let OPERATOR_ASSERTION_ALG: string;
let OPERATOR_ASSERTION_TYP: string;
let signEd25519: typeof import('../services/operatorAssertion/crypto').signEd25519;
let base64UrlEncode: typeof import('../services/operatorAssertion/crypto').base64UrlEncode;
let disableCapability: typeof import('../services/CapabilityRegistry').disableCapability;
let enableCapability: typeof import('../services/CapabilityRegistry').enableCapability;
let ADMIN_ROUTE_TABLE: typeof import('../services/operatorAssertion/sessionGatedAdminRoutes').ADMIN_ROUTE_TABLE;
let requireLocalUserSession: typeof import('../middleware/tierGates').requireLocalUserSession;

let adminUserId: number;
let adminCookie: string;
let installationId: string;
let machineAuth: string;

interface Hop {
  method: string;
  url: string;
  assertion: string | undefined;
}
const v2Hops: Hop[] = [];
const v1Hops: Hop[] = [];
const v1Requests: Array<{ method: string; url: string }> = [];
const cacheHops: Hop[] = [];

let v2Server: http.Server;
let v1Server: http.Server;
let cacheServer: http.Server;
let v2NodeId: number;
let v1NodeId: number;
let cacheNodeId: number;
const cacheCapabilities = ['fleet', 'stacks', 'operator-sessions-v1', 'operator-assertion-v1'];

const V2_CAPABILITIES = ['fleet', 'stacks', 'operator-sessions-v1', 'operator-assertion-v1', 'operator-assertion-v2'];

function metaAnswer(res: http.ServerResponse, capabilities: string[]): void {
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ version: '0.98.7', capabilities }));
}

function remote(
  capabilities: () => string[],
  hops: Hop[],
  requests?: Array<{ method: string; url: string }>,
): http.Server {
  return http.createServer((req, res) => {
    requests?.push({ method: req.method ?? '', url: req.url ?? '' });
    if (req.url?.startsWith('/api/meta')) {
      metaAnswer(res, capabilities());
      return;
    }
    hops.push({
      method: req.method ?? '',
      url: req.url ?? '',
      assertion: req.headers[OPERATOR_ASSERTION_HEADER] as string | undefined,
    });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: true }));
  });
}

function listen(server: http.Server): Promise<number> {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => {
    resolve((server.address() as import('net').AddressInfo).port);
  }));
}

function createToken(
  scope: 'read-only' | 'deploy-only' | 'full-admin',
  opts: { flag?: boolean; ownerId?: number; name?: string; expiresAt?: number | null } = {},
): { raw: string; id: number; name: string } {
  const ownerId = opts.ownerId ?? adminUserId;
  const name = opts.name ?? `v2-${scope}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const raw = createTestApiToken({
    db: DatabaseService,
    scope,
    userId: ownerId,
    name,
    expiresAt: opts.expiresAt ?? null,
  });
  const row = db.getActiveApiTokenByNameAndUser(name, ownerId)!;
  if (opts.flag) db.setApiTokenNodeAdministration(row.id, true);
  return { raw, id: row.id, name };
}

function claimsFor(overrides: Record<string, unknown> = {}): Record<string, unknown> {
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
    idem: null,
    jti: crypto.randomUUID(),
    iat: now,
    exp: now + 60,
    corr: crypto.randomUUID(),
    ...overrides,
  };
}

function sign(overrides: Record<string, unknown> = {}): string {
  const material = HubOperatorKeyService.getInstance().getSigningMaterial();
  return signOperatorAssertion(
    claimsFor(overrides) as unknown as Parameters<typeof signOperatorAssertion>[0],
    material.privateKeyPem,
  );
}

/** Sign an arbitrary payload, so a malformed claim set can be tested exactly. */
function signRawPayload(payload: Record<string, unknown>): string {
  const material = HubOperatorKeyService.getInstance().getSigningMaterial();
  const header = JSON.stringify({ alg: OPERATOR_ASSERTION_ALG, typ: OPERATOR_ASSERTION_TYP, kid: material.kid });
  const signingInput = `${base64UrlEncode(header)}.${base64UrlEncode(JSON.stringify(payload))}`;
  const signature = signEd25519(signingInput, material.privateKeyPem);
  return `${signingInput}.${base64UrlEncode(signature)}`;
}

function v2TokenClaims(tokenId: number, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return claimsFor({ cred: 'api_token', token_id: String(tokenId), ...overrides });
}

function concretePath(pattern: string): string {
  return pattern
    .replace(':pointId', '5b1c8b7e-2f60-4a63-8f38-0f7f1d2c3a44')
    .replace(':intentId', '3f4a9c1e-7b2d-4e6a-8c5f-1d0e2b3a4c5d')
    .replace(':scanId', '42')
    .replace(':stackName', 'web')
    .replace(':keyB64', 'a2V5')
    .replace(':id', '42')
    .replace(':storageId', 'storage-1');
}

const PERSON_ONLY_DESTRUCTIVE = PERSON_ONLY_ADMIN_ROUTES.filter(
  (entry) => entry.guard === 'user-session',
);

function verifyToken(token: string, overrides: Record<string, unknown> = {}) {
  const req = {
    method: 'GET',
    originalUrl: '/api/build-info',
    headers: {},
    cookies: {},
    ...overrides,
  } as unknown as import('express').Request;
  return verifyInboundOperatorAssertion(req, token);
}

function settingsWithToken(raw: string, nodeId: number) {
  return request(app)
    .post('/api/settings')
    .set('Authorization', `Bearer ${raw}`)
    .set('x-node-id', String(nodeId))
    .send({ key: 'host_alerts_enabled', value: '1' });
}

beforeAll(async () => {
  tmpDir = await setupTestDb();
  ({ app } = await import('../index'));
  ({ DatabaseService } = await import('../services/DatabaseService'));
  ({ HubOperatorKeyService } = await import('../services/operatorAssertion/hubKey'));
  ({ NodeOperatorKeyring, NodeInstallationIdentity } = await import('../services/operatorAssertion/nodeIdentity'));
  ({ signOperatorAssertion } = await import('../services/operatorAssertion/assertion'));
  ({ verifyInboundOperatorAssertion } = await import('../services/operatorAssertion/verify'));
  ({ resetOperatorJtiStoreForTest } = await import('../services/operatorAssertion/jtiStore'));
  ({
    mintOperatorAssertion,
    evaluateMintPredicate,
    resetOperatorAssertionV2SupportCacheForTest,
  } = await import('../services/operatorAssertion/mint'));
  ({
    applyApiTokenNodeAdministrationColumn,
    isApiTokenNodeAdministrationEnabled,
  } = await import('../services/apiTokenNodeAdministration'));
  ({ OPERATOR_ASSERTION_HEADER, OPERATOR_ASSERTION_ALG, OPERATOR_ASSERTION_TYP } = await import('../services/operatorAssertion/types'));
  ({ signEd25519, base64UrlEncode } = await import('../services/operatorAssertion/crypto'));
  ({ disableCapability, enableCapability } = await import('../services/CapabilityRegistry'));
  ({ ADMIN_ROUTE_TABLE } = await import('../services/operatorAssertion/sessionGatedAdminRoutes'));
  ({ requireLocalUserSession } = await import('../middleware/tierGates'));

  db = DatabaseService.getInstance();
  adminUserId = db.getUserByUsername(TEST_USERNAME)!.id;
  installationId = NodeInstallationIdentity.getInstance().getInstallationId();
  machineAuth = `Bearer ${jwt.sign({ scope: 'node_proxy', nodeId: 1 }, TEST_JWT_SECRET, { expiresIn: '5m' })}`;
  adminCookie = await loginAsTestAdmin(app);

  v2Server = remote(() => V2_CAPABILITIES, v2Hops);
  v1Server = remote(() => ['fleet', 'stacks', 'operator-sessions-v1', 'operator-assertion-v1'], v1Hops, v1Requests);
  cacheServer = remote(() => [...cacheCapabilities], cacheHops);
  v2NodeId = db.addNode({
    name: 'v2-remote', type: 'remote', mode: 'proxy', compose_dir: '/tmp',
    is_default: false, api_url: `http://127.0.0.1:${await listen(v2Server)}`, api_token: 'v2-node-credential',
  });
  v1NodeId = db.addNode({
    name: 'v1-remote', type: 'remote', mode: 'proxy', compose_dir: '/tmp',
    is_default: false, api_url: `http://127.0.0.1:${await listen(v1Server)}`, api_token: 'v1-node-credential',
  });
  cacheNodeId = db.addNode({
    name: 'cache-remote', type: 'remote', mode: 'proxy', compose_dir: '/tmp',
    is_default: false, api_url: `http://127.0.0.1:${await listen(cacheServer)}`, api_token: 'cache-node-credential',
  });
  // Each stand-in is its own installation: the hub binds one identity per node
  // and refuses to bind the same value to a second one. The stand-ins do not
  // verify the assertion, so the values only need to be distinct audiences.
  for (const id of [v2NodeId, v1NodeId, cacheNodeId]) db.bindNodeOperatorIdentity(id, crypto.randomUUID());
});

afterAll(async () => {
  for (const server of [v2Server, v1Server, cacheServer]) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  cleanupTestDb(tmpDir);
});

beforeEach(() => {
  resetOperatorJtiStoreForTest();
  resetOperatorAssertionV2SupportCacheForTest();
  v2Hops.length = 0;
  v1Hops.length = 0;
  v1Requests.length = 0;
  cacheHops.length = 0;
  cacheCapabilities.length = 0;
  cacheCapabilities.push('fleet', 'stacks', 'operator-sessions-v1', 'operator-assertion-v1');
  NodeOperatorKeyring.resetForTest();
  const key = HubOperatorKeyService.getInstance().getActivePublicKey();
  NodeOperatorKeyring.getInstance().trust({
    kid: key.kid,
    publicKeyPem: key.publicKeyPem,
    hubInstanceId: key.instanceId,
    activatedAt: Date.now() - 60_000,
  });
  enableCapability('operator-assertion-v2');
});

afterEach(() => {
  enableCapability('operator-assertion-v2');
});

describe('node_administration column', () => {
  it('defaults a new token row to off and reads NULL as off', () => {
    const token = createToken('full-admin');
    const row = db.getApiTokenById(token.id)!;
    expect(row.node_administration).toBe(0);
    expect(isApiTokenNodeAdministrationEnabled(row)).toBe(false);
    expect(isApiTokenNodeAdministrationEnabled({ node_administration: null })).toBe(false);
    expect(isApiTokenNodeAdministrationEnabled({})).toBe(false);
    expect(isApiTokenNodeAdministrationEnabled({ node_administration: 1 })).toBe(true);
    expect(isApiTokenNodeAdministrationEnabled({ node_administration: 2 })).toBe(false);
  });

  it('backfills an older row to off and leaves an explicit grant alone', () => {
    const raw = new Database(':memory:');
    raw.exec(`CREATE TABLE api_tokens (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      token_hash TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      scope TEXT NOT NULL DEFAULT 'read-only',
      user_id INTEGER NOT NULL,
      created_at INTEGER NOT NULL
    )`);
    raw.prepare("INSERT INTO api_tokens (token_hash, name, scope, user_id, created_at) VALUES ('h', 'old', 'full-admin', 1, 0)").run();
    applyApiTokenNodeAdministrationColumn(raw);
    expect((raw.prepare('SELECT node_administration AS v FROM api_tokens').get() as { v: number }).v).toBe(0);

    raw.prepare('UPDATE api_tokens SET node_administration = NULL').run();
    applyApiTokenNodeAdministrationColumn(raw);
    expect((raw.prepare('SELECT node_administration AS v FROM api_tokens').get() as { v: number }).v).toBe(0);

    raw.prepare('UPDATE api_tokens SET node_administration = 1').run();
    applyApiTokenNodeAdministrationColumn(raw);
    expect((raw.prepare('SELECT node_administration AS v FROM api_tokens').get() as { v: number }).v).toBe(1);
    raw.close();
  });
});

describe('token node-administration API', () => {
  it('requires an explicit confirmation to enable and writes one audit row per change', async () => {
    const token = createToken('full-admin', { name: 'deploy-bot' });

    const unconfirmed = await request(app)
      .patch(`/api/api-tokens/${token.id}/node-administration`)
      .set('Cookie', adminCookie)
      .send({ node_administration: true });
    expect(unconfirmed.status).toBe(400);
    expect(unconfirmed.body.code).toBe('CONFIRMATION_REQUIRED');
    expect(db.getApiTokenById(token.id)!.node_administration).toBe(0);

    const enabled = await request(app)
      .patch(`/api/api-tokens/${token.id}/node-administration`)
      .set('Cookie', adminCookie)
      .send({ node_administration: true, confirm: true });
    expect(enabled.status).toBe(200);
    expect(enabled.body.node_administration).toBe(true);
    expect(db.getApiTokenById(token.id)!.node_administration).toBe(1);

    const listed = await request(app).get('/api/api-tokens').set('Cookie', adminCookie);
    expect(listed.status).toBe(200);
    expect(listed.body.find((row: { id: number }) => row.id === token.id).node_administration).toBe(true);

    // Rename the token: attribution follows the id and the name at the time.
    db.getDb().prepare('UPDATE api_tokens SET name = ? WHERE id = ?').run('renamed-bot', token.id);
    const disabled = await request(app)
      .patch(`/api/api-tokens/${token.id}/node-administration`)
      .set('Cookie', adminCookie)
      .send({ node_administration: false });
    expect(disabled.status).toBe(200);
    expect(db.getApiTokenById(token.id)!.node_administration).toBe(0);

    const rows = db.getAuditLogs({ search: 'api_token.node_administration', limit: 50 }).entries;
    const enableRow = rows.find((row) => row.summary.includes('state=enabled'));
    const disableRow = rows.find((row) => row.summary.includes('state=disabled'));
    expect(enableRow).toBeDefined();
    expect(enableRow!.username).toBe(TEST_USERNAME);
    expect(enableRow!.summary).toContain(`token_id=${token.id}`);
    expect(enableRow!.summary).toContain('deploy-bot');
    expect(disableRow).toBeDefined();
    expect(disableRow!.summary).toContain(`token_id=${token.id}`);
    expect(disableRow!.summary).toContain('renamed-bot');
  });

  it('refuses the grant on a token that cannot use it', async () => {
    const readOnly = createToken('read-only', { name: 'read-only-grant' });
    const scopeRes = await request(app)
      .patch(`/api/api-tokens/${readOnly.id}/node-administration`)
      .set('Cookie', adminCookie)
      .send({ node_administration: true, confirm: true });
    expect(scopeRes.status).toBe(409);
    expect(scopeRes.body.code).toBe('NODE_ADMINISTRATION_REQUIRES_FULL_ADMIN');
    expect(db.getApiTokenById(readOnly.id)!.node_administration).toBe(0);

    const revoked = createToken('full-admin', { name: 'revoked-grant' });
    db.revokeApiToken(revoked.id);
    const revokedRes = await request(app)
      .patch(`/api/api-tokens/${revoked.id}/node-administration`)
      .set('Cookie', adminCookie)
      .send({ node_administration: true, confirm: true });
    expect(revokedRes.status).toBe(409);
    expect(revokedRes.body.code).toBe('NODE_ADMINISTRATION_TOKEN_REVOKED');

    const expired = createToken('full-admin', { name: 'expired-grant', expiresAt: Date.now() - 60_000 });
    const expiredRes = await request(app)
      .patch(`/api/api-tokens/${expired.id}/node-administration`)
      .set('Cookie', adminCookie)
      .send({ node_administration: true, confirm: true });
    expect(expiredRes.status).toBe(409);
    expect(expiredRes.body.code).toBe('NODE_ADMINISTRATION_TOKEN_EXPIRED');

    const ownerId = db.addUser({ username: 'v2-former-admin', password_hash: 'x', role: 'admin' });
    const demoted = createToken('full-admin', { name: 'demoted-owner-grant', ownerId });
    db.getDb().prepare('UPDATE users SET role = ? WHERE id = ?').run('viewer', ownerId);
    const demotedRes = await request(app)
      .patch(`/api/api-tokens/${demoted.id}/node-administration`)
      .set('Cookie', adminCookie)
      .send({ node_administration: true, confirm: true });
    expect(demotedRes.status).toBe(409);
    expect(demotedRes.body.code).toBe('NODE_ADMINISTRATION_OWNER_NOT_ADMIN');

    // Clearing remains possible on a token that cannot mint, so a stale grant
    // can always be removed.
    const clearRevoked = await request(app)
      .patch(`/api/api-tokens/${revoked.id}/node-administration`)
      .set('Cookie', adminCookie)
      .send({ node_administration: false });
    expect(clearRevoked.status).toBe(200);
    expect(clearRevoked.body.node_administration).toBe(false);
  });

  it('is admin-only and refuses an API token', async () => {
    const token = createToken('full-admin', { name: 'route-token' });
    const asToken = await request(app)
      .patch(`/api/api-tokens/${token.id}/node-administration`)
      .set('Authorization', `Bearer ${token.raw}`)
      .send({ node_administration: true, confirm: true });
    expect(asToken.status).toBe(403);
    expect(asToken.body.code).toBe('SCOPE_DENIED');

    const viewerId = db.addUser({ username: 'v2-viewer', password_hash: 'x', role: 'viewer' });
    const viewer = db.getUser(viewerId)!;
    const viewerBearer = signTestSession(
      { username: 'v2-viewer', role: 'viewer', tv: viewer.token_version },
      TEST_JWT_SECRET,
      { expiresIn: '5m' },
    );
    const asViewer = await request(app)
      .patch(`/api/api-tokens/${token.id}/node-administration`)
      .set('Authorization', `Bearer ${viewerBearer}`)
      .send({ node_administration: true, confirm: true });
    expect(asViewer.status).toBe(403);
    expect(asViewer.body.code).toBe('ADMIN_REQUIRED');
  });
});

describe('mint predicate for a token', () => {
  function fakeReq(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      authKind: 'api-token',
      apiTokenScope: 'full-admin',
      apiTokenId: 1,
      method: 'POST',
      path: '/settings',
      headers: {},
      cookies: {},
      user: { username: TEST_USERNAME, role: 'admin', userId: adminUserId, apiToken: true },
      nodeId: v2NodeId,
      ...overrides,
    };
  }

  it('accepts only the enabled full-admin token whose owner is still an admin', () => {
    const token = createToken('full-admin', { flag: true });
    expect(evaluateMintPredicate(fakeReq({ apiTokenId: token.id }) as never).ok).toBe(true);

    const off = createToken('full-admin', { flag: false });
    const offResult = evaluateMintPredicate(fakeReq({ apiTokenId: off.id }) as never);
    expect(offResult.ok).toBe(false);
    if (!offResult.ok) expect(offResult.reason).toBe('token_flag_off');

    const readOnly = createToken('read-only', { flag: true });
    const readResult = evaluateMintPredicate(fakeReq({ apiTokenId: readOnly.id, apiTokenScope: 'read-only' }) as never);
    expect(readResult.ok).toBe(false);
    if (!readResult.ok) expect(readResult.reason).toBe('token_scope');

    const deployOnly = createToken('deploy-only', { flag: true });
    const deployResult = evaluateMintPredicate(fakeReq({ apiTokenId: deployOnly.id, apiTokenScope: 'deploy-only' }) as never);
    expect(deployResult.ok).toBe(false);
    if (!deployResult.ok) expect(deployResult.reason).toBe('token_scope');
  });

  it('refuses a non-gated route, a machine credential, a background call and a relayed marker', () => {
    const token = createToken('full-admin', { flag: true });
    const nonGated = evaluateMintPredicate(fakeReq({ apiTokenId: token.id, method: 'GET', path: '/stacks' }) as never);
    expect(nonGated.ok).toBe(false);
    if (!nonGated.ok) expect(nonGated.reason).toBe('not_gated_route');

    expect(evaluateMintPredicate(fakeReq({ apiTokenId: token.id, machineAuthScope: 'node_proxy' }) as never).ok).toBe(false);
    expect(evaluateMintPredicate(fakeReq({ apiTokenId: token.id, hubBackgroundCall: true }) as never).ok).toBe(false);
    expect(evaluateMintPredicate(fakeReq({ apiTokenId: token.id, headers: { 'x-sencho-actor-role': 'admin' } }) as never).ok).toBe(false);
  });

  it('refuses when the token row cannot be read', () => {
    const token = createToken('full-admin', { flag: true });
    const spy = vi.spyOn(db, 'getApiTokenById').mockImplementation(() => { throw new Error('read failed'); });
    try {
      const result = evaluateMintPredicate(fakeReq({ apiTokenId: token.id }) as never);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.reason).toBe('token_missing');
    } finally {
      spy.mockRestore();
    }
  });

  it('refuses a revoked token and a demoted owner', () => {
    const token = createToken('full-admin', { flag: true });
    db.revokeApiToken(token.id);
    const revoked = evaluateMintPredicate(fakeReq({ apiTokenId: token.id }) as never);
    expect(revoked.ok).toBe(false);
    if (!revoked.ok) expect(revoked.reason).toBe('token_missing');

    const ownerId = db.addUser({ username: 'v2-demoted', password_hash: 'x', role: 'admin' });
    const demoted = createToken('full-admin', { flag: true, ownerId });
    db.getDb().prepare('UPDATE users SET role = ? WHERE id = ?').run('viewer', ownerId);
    const result = evaluateMintPredicate(fakeReq({ apiTokenId: demoted.id }) as never);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe('token_owner');
  });
});

describe('version 2 claims and node verification', () => {
  it('mints v2 for an enabled token with the owner as sub and the token row id', () => {
    const token = createToken('full-admin', { flag: true });
    const req = {
      authKind: 'api-token',
      apiTokenScope: 'full-admin',
      apiTokenId: token.id,
      method: 'POST',
      path: '/settings',
      headers: {},
      cookies: {},
      user: { username: TEST_USERNAME, role: 'admin', userId: adminUserId, apiToken: true },
      nodeId: v2NodeId,
      proxyOperatorAssertion: true,
      proxyOperatorAssertionVersion: 2,
    } as unknown as import('express').Request;
    const body = Buffer.from(JSON.stringify({ key: 'host_alerts_enabled', value: '1' }));
    const minted = mintOperatorAssertion(req, {
      method: 'POST',
      forwardedUrl: '/api/settings',
      bodyRule: 'sha256',
      rawBody: body,
    });
    expect(minted).not.toBeNull();
    expect(minted!.claims.cred).toBe('api_token');
    expect(minted!.claims.token_id).toBe(String(token.id));
    expect(minted!.claims.sub).toBe(String(adminUserId));
  });

  it('accepts a v1 session assertion and a v2 session assertion', () => {
    expect(verifyToken(sign()).ok).toBe(true);
    expect(verifyToken(sign({ cred: 'session', token_id: null })).ok).toBe(true);
  });

  it('accepts a v2 token assertion and exposes its identity', () => {
    const token = createToken('full-admin', { flag: true });
    const outcome = verifyToken(sign(v2TokenClaims(token.id)));
    expect(outcome.ok).toBe(true);
    if (outcome.ok) {
      expect(outcome.principal.credential).toBe('api_token');
      expect(outcome.principal.tokenId).toBe(token.id);
    }
  });

  it('refuses a token id in a v1 assertion and an incomplete v2 claim set', () => {
    const base = claimsFor();
    const withTokenId = signRawPayload({ ...base, token_id: '7' });
    const noCred = signRawPayload({ ...base, token_id: '7' });
    const noTokenId = signRawPayload({ ...base, cred: 'api_token' });
    expect(verifyToken(withTokenId).ok).toBe(false);
    expect(verifyToken(noCred).ok).toBe(false);
    expect(verifyToken(noTokenId).ok).toBe(false);

    const tampered = signRawPayload({ ...base, cred: 'machine', token_id: '7' });
    const outcome = verifyToken(tampered);
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.reason).toBe('bad_claims');
  });

  it('refuses a v2 token assertion when this node does not advertise v2', () => {
    const token = createToken('full-admin', { flag: true });
    disableCapability('operator-assertion-v2');
    const outcome = verifyToken(sign(v2TokenClaims(token.id)));
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.reason).toBe('bad_claims');
  });

  it('consumes a mutating v2 token assertion once', () => {
    const token = createToken('full-admin', { flag: true });
    const body = Buffer.from(JSON.stringify({ key: 'host_alerts_enabled', value: '1' }));
    const assertion = sign(v2TokenClaims(token.id, {
      htm: 'POST',
      htu: '/api/settings',
      body_rule: 'sha256',
      body_sha256: crypto.createHash('sha256').update(body).digest('hex'),
      idem: 'v2-single-use',
    }));
    const req = {
      method: 'POST',
      originalUrl: '/api/settings',
      headers: {},
      cookies: {},
      rawBody: body,
    } as unknown as import('express').Request;
    expect(verifyInboundOperatorAssertion(req, assertion).ok).toBe(true);
    const replay = verifyInboundOperatorAssertion(req, assertion);
    expect(replay.ok).toBe(false);
    if (!replay.ok) expect(replay.reason).toBe('replayed');
  });

  it('refuses a v2 token assertion on an instance-local route', async () => {
    const token = createToken('full-admin', { flag: true });
    const res = await request(app)
      .get('/api/users')
      .set('Authorization', machineAuth)
      .set(OPERATOR_ASSERTION_HEADER, sign(v2TokenClaims(token.id, {
        htm: 'GET',
        htu: '/api/users',
      })));
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('LOCAL_SESSION_REQUIRED');
  });

  it('refuses a v2 token principal on every instance-local route in the table', () => {
    const localRoutes = ADMIN_ROUTE_TABLE.filter((entry) => entry.guard === 'local-user-session');
    expect(localRoutes.length).toBeGreaterThan(0);
    for (const entry of localRoutes) {
      const res = {
        statusCode: 0,
        body: undefined as unknown,
        status(code: number) { this.statusCode = code; return this; },
        json(payload: unknown) { this.body = payload; return this; },
      };
      const req = {
        method: entry.method,
        path: entry.path,
        headers: {},
        // The principal a verified v2 token assertion produces on the node.
        user: {
          username: TEST_USERNAME,
          role: 'admin',
          userId: -1,
          principalType: 'hub_operator',
        },
      } as unknown as import('express').Request;
      expect(requireLocalUserSession(req, res as unknown as import('express').Response), `${entry.method} ${entry.path}`).toBe(false);
      expect((res.body as { code?: string }).code, `${entry.method} ${entry.path}`).toBe('LOCAL_SESSION_REQUIRED');
    }
  });

  it('refuses a v2 token assertion on a person-only route and accepts it on diagnostics', async () => {
    const token = createToken('full-admin', { flag: true });
    const downloadPath = '/api/recovery/points/5b1c8b7e-2f60-4a63-8f38-0f7f1d2c3a44/download?path=/db/data.sqlite';

    const refused = await request(app)
      .get(downloadPath)
      .set('Authorization', machineAuth)
      .set(OPERATOR_ASSERTION_HEADER, sign(v2TokenClaims(token.id, {
        htm: 'GET',
        htu: downloadPath,
      })));
    expect(refused.status).toBe(403);
    expect(refused.body.code).toBe('SESSION_REQUIRED');
    expect(refused.body.error).toMatch(/signed-in person session/i);

    const accepted = await request(app)
      .get('/api/diagnostics')
      .set('Authorization', machineAuth)
      .set(OPERATOR_ASSERTION_HEADER, sign(v2TokenClaims(token.id, {
        htm: 'GET',
        htu: '/api/diagnostics',
      })));
    expect(accepted.status).toBe(200);
  });

  it.each(PERSON_ONLY_DESTRUCTIVE.map((entry) => [`${entry.method} ${entry.path}`, entry] as const))(
    'refuses a hand-built v2 token assertion at the node on %s',
    async (_name, entry) => {
      const token = createToken('full-admin', { flag: true });
      const routePath = concretePath(entry.path)
        + (entry.path.endsWith('/download') ? '?path=/db/data.sqlite' : '');
      const method = entry.method;
      const body = Buffer.from('{}');
      const bodyRule = method === 'GET' ? 'none' : 'sha256';
      const assertion = sign(v2TokenClaims(token.id, {
        htm: method,
        htu: `/api${routePath}`,
        body_rule: bodyRule,
        body_sha256: bodyRule === 'sha256'
          ? crypto.createHash('sha256').update(body).digest('hex')
          : null,
        idem: bodyRule === 'sha256' ? `node-refusal-${crypto.randomUUID()}` : null,
      }));

      const call = (request(app) as unknown as Record<string, (url: string) => request.Test>)[method.toLowerCase()](
        `/api${routePath}`,
      );
      call.set('Authorization', machineAuth).set(OPERATOR_ASSERTION_HEADER, assertion);
      const res = bodyRule === 'sha256' ? await call.send(JSON.parse(body.toString('utf8'))) : await call;

      expect(res.status).toBe(403);
      expect(res.body.code).toBe('SESSION_REQUIRED');
      expect(res.body.error).toMatch(/signed-in person session/i);
      expect(res.body.error).toMatch(/even one an administrator has enabled/i);
    },
  );

  it.each([
    ['a v1 session assertion', {}],
    ['a v2 session assertion', { cred: 'session', token_id: null }],
  ])('lets %s verify a recovery point at the node', async (_name, credential) => {
    const { RecoveryEngineService } = await import('../services/recovery/operationRunner');
    const admit = vi.spyOn(RecoveryEngineService.prototype, 'admitVerify')
      .mockResolvedValue({ operation: { id: 'op-verify' }, replayed: false } as never);
    try {
      const url = '/api/recovery/points/5b1c8b7e-2f60-4a63-8f38-0f7f1d2c3a44/verify';
      const body = { idempotencyKey: `verify-${crypto.randomUUID()}` };
      const res = await request(app)
        .post(url)
        .set('Authorization', machineAuth)
        .set(OPERATOR_ASSERTION_HEADER, sign({
          ...credential,
          htm: 'POST',
          htu: url,
          body_rule: 'sha256',
          body_sha256: crypto.createHash('sha256').update(JSON.stringify(body)).digest('hex'),
          idem: body.idempotencyKey,
        }))
        .send(body);

      expect(res.status).toBe(202);
      expect(admit).toHaveBeenCalledTimes(1);
    } finally {
      admit.mockRestore();
    }
  });

  it('records the token id and credential on the node audit row', async () => {
    const token = createToken('full-admin', { flag: true });
    const spy = vi.spyOn(db, 'insertAuditLog').mockImplementation(() => undefined);
    try {
      const res = await request(app)
        .get('/api/diagnostics')
        .set('Authorization', machineAuth)
        .set(OPERATOR_ASSERTION_HEADER, sign(v2TokenClaims(token.id, {
          htm: 'GET',
          htu: '/api/diagnostics',
        })));
      expect(res.status).toBe(200);
      await vi.waitFor(() => {
        expect(spy).toHaveBeenCalledWith(expect.objectContaining({
          operator_credential: 'api_token',
          operator_token_id: String(token.id),
        }));
      });
    } finally {
      spy.mockRestore();
    }
  });
});

describe('route-scoped v2 minting at the hub gate', () => {
  it('mints v2 for a flagged token on a gated route and reaches the node', async () => {
    const token = createToken('full-admin', { flag: true });
    const res = await settingsWithToken(token.raw, v2NodeId);
    expect(res.status).toBe(200);
    expect(v2Hops).toHaveLength(1);
    expect(v2Hops[0].assertion).toBeDefined();
    const payload = JSON.parse(Buffer.from(v2Hops[0].assertion!.split('.')[1], 'base64url').toString('utf8'));
    expect(payload.cred).toBe('api_token');
    expect(payload.token_id).toBe(String(token.id));

    const rows = db.getAuditLogs({ limit: 200 }).entries;
    const row = rows.find((entry) => entry.path === '/api/settings' && entry.node_id === v2NodeId);
    expect(row).toBeDefined();
    expect(row!.operator_token_id).toBe(String(token.id));
    expect(row!.operator_token_name).toBe(token.name);
  });

  it('refuses a flag-off token and a narrower scope on a gated route', async () => {
    const off = createToken('full-admin', { flag: false });
    const offRes = await settingsWithToken(off.raw, v2NodeId);
    expect(offRes.status).toBe(403);
    expect(offRes.body.code).toBe('SESSION_REQUIRED');
    // The ordinary settings refusal legitimately offers the grant.
    expect(offRes.body.error).toMatch(/or an API token an administrator has explicitly enabled/i);

    // A narrower scope is refused by its existing scope check before the gate;
    // the point is that it never reaches a version 2 mint.
    const readOnly = createToken('read-only', { flag: true });
    const readRes = await settingsWithToken(readOnly.raw, v2NodeId);
    expect(readRes.status).toBe(403);
    expect(readRes.body.code).toBe('SCOPE_DENIED');

    const deployOnly = createToken('deploy-only', { flag: true });
    const deployRes = await settingsWithToken(deployOnly.raw, v2NodeId);
    expect(deployRes.status).toBe(403);
    expect(deployRes.body.code).toBe('SCOPE_DENIED');

    // A GET reaches the gate on its scope, so the scope clause of the mint
    // predicate is what refuses it there.
    const readDiagnostics = await request(app)
      .get('/api/diagnostics')
      .set('Authorization', `Bearer ${readOnly.raw}`)
      .set('x-node-id', String(v2NodeId));
    expect(readDiagnostics.status).toBe(403);
    expect(readDiagnostics.body.code).toBe('SESSION_REQUIRED');

    const deployDiagnostics = await request(app)
      .get('/api/diagnostics')
      .set('Authorization', `Bearer ${deployOnly.raw}`)
      .set('x-node-id', String(v2NodeId));
    expect(deployDiagnostics.status).toBe(403);
    expect(deployDiagnostics.body.code).toBe('SESSION_REQUIRED');
    expect(v2Hops).toEqual([]);
  });

  it('still lets a granted token use the settings, maintenance and diagnostics routes', async () => {
    const token = createToken('full-admin', { flag: true });

    const maintenance = await request(app)
      .post('/api/system/prune/orphans')
      .set('Authorization', `Bearer ${token.raw}`)
      .set('x-node-id', String(v2NodeId))
      .send({});
    expect(maintenance.status).toBe(200);

    const diagnostics = await request(app)
      .get('/api/diagnostics')
      .set('Authorization', `Bearer ${token.raw}`)
      .set('x-node-id', String(v2NodeId));
    expect(diagnostics.status).toBe(200);

    expect(v2Hops.map((hop) => hop.url)).toEqual([
      '/api/system/prune/orphans',
      '/api/diagnostics',
    ]);
    expect(v2Hops.every((hop) => hop.assertion !== undefined)).toBe(true);
  });

  it('refuses a granted token on a person-only route before a 0.98.6 node is probed', async () => {
    const token = createToken('full-admin', { flag: true });
    const res = await request(app)
      .post('/api/recovery/retention/execute')
      .set('Authorization', `Bearer ${token.raw}`)
      .set('x-node-id', String(v1NodeId))
      .send({ idempotencyKey: 'person-only-mixed-version' });

    expect(res.status).toBe(403);
    expect(res.body.code).toBe('SESSION_REQUIRED');
    expect(res.body.error).toMatch(/signed-in person session/i);
    // Record every request, including /api/meta, so this proves the hub did
    // not probe the 0.98.6 node at all.
    expect(v1Requests).toEqual([]);
  });

  it('keeps reads and deploys on the existing attribution with no assertion', async () => {
    const token = createToken('full-admin', { flag: true });

    const read = await request(app)
      .get('/api/stacks')
      .set('Authorization', `Bearer ${token.raw}`)
      .set('x-node-id', String(v2NodeId));
    expect(read.status).toBe(200);

    const deploy = await request(app)
      .post('/api/stacks/example/deploy')
      .set('Authorization', `Bearer ${token.raw}`)
      .set('x-node-id', String(v2NodeId))
      .send({});
    expect(deploy.status).toBe(200);

    expect(v2Hops.map((hop) => hop.url)).toEqual(['/api/stacks', '/api/stacks/example/deploy']);
    expect(v2Hops.every((hop) => hop.assertion === undefined)).toBe(true);
  });

  it('still refuses a machine credential on a gated route', async () => {
    const res = await request(app)
      .post('/api/settings')
      .set('Authorization', machineAuth)
      .set('x-node-id', String(v2NodeId))
      .send({ key: 'host_alerts_enabled', value: '1' });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('SESSION_REQUIRED');
    expect(v2Hops).toEqual([]);
  });

  it('names the cached-probe refusal and lets a retry succeed after the cache clears', async () => {
    const token = createToken('full-admin', { flag: true });

    const first = await settingsWithToken(token.raw, cacheNodeId);
    expect(first.status).toBe(403);
    expect(first.body.code).toBe('OPERATOR_ASSERTION_V2_UNAVAILABLE');
    expect(first.body.error).toMatch(/retry/i);
    expect(cacheHops).toEqual([]);

    // The node upgrades, but the cached "v1 only" answer is still served.
    cacheCapabilities.push('operator-assertion-v2');
    const cached = await settingsWithToken(token.raw, cacheNodeId);
    expect(cached.status).toBe(403);
    expect(cached.body.code).toBe('OPERATOR_ASSERTION_V2_UNAVAILABLE');
    expect(cacheHops).toEqual([]);

    // A connection test or completed update clears the cache.
    invalidateRemoteMetaCache(cacheNodeId);
    const refreshed = await settingsWithToken(token.raw, cacheNodeId);
    expect(refreshed.status).toBe(200);
    expect(cacheHops).toHaveLength(1);
    expect(cacheHops[0].assertion).toBeDefined();
  });
});
