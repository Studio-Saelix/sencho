/**
 * The 0.98.7 destructive-route session boundary.
 *
 * Three layers are asserted for the routes added to the literal table:
 *   1. the node's own guards refuse a token or machine credential directly;
 *   2. the hub refuses a token before any hop, with a stable code;
 *   3. a node that predates `operator-sessions-v1` is refused
 *      `NODE_UPGRADE_REQUIRED` for a person session.
 *
 * It also covers S-6: a session-gated mutation is bound by the SHA-256 of its
 * bytes on a confidential transport, and is refused with the TLS-specific code
 * on a non-confidential one.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import http from 'http';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import crypto from 'crypto';
import dns, { promises as dnsPromises } from 'dns';
import fs from 'fs';
import path from 'path';
import { setupTestDb, cleanupTestDb, TEST_USERNAME, TEST_PASSWORD, TEST_JWT_SECRET } from './helpers/setupTestDb';
import { invalidateRemoteMetaCache } from '../helpers/cacheInvalidation';
import { ADMIN_ROUTE_TABLE, adminRouteFor, SESSION_GATED_ADMIN_ROUTES } from '../services/operatorAssertion/sessionGatedAdminRoutes';
import { createTestApiToken } from './helpers/apiTokenTestHelper';
import { signTestSession } from './helpers/sessionToken';
import { stackLabels } from './__helpers__/composeLabels';
import { PROXY_ROLE_HEADER } from '../services/license-headers';
import { OPERATOR_ASSERTION_HEADER, type OperatorAssertionClaims } from '../services/operatorAssertion/types';
import {
  OPERATOR_LOCAL_SESSION_REQUIRED_CODE,
  OPERATOR_SESSION_REQUIRED_CODE,
} from '../helpers/operatorSessionRoutes';

let tmpDir: string;
let app: import('express').Express;
let db: import('../services/DatabaseService').DatabaseService;
let adminUserId: number;
let adminCookie: string;
let machineAuth: string;

let legacyServer: http.Server;
let currentServer: http.Server;
let legacyNodeId: number;
let currentNodeId: number;

const legacyHops: Array<{ method: string; url: string }> = [];
const currentHops: Array<{ method: string; url: string }> = [];

const TEST_API_TOKEN = 'sen_sk_Zfnz38vFCBCTAAcu2lU64s83Dic1HgApF5Z9WZO9VJgAlL6Ny';
const TEST_API_TOKEN_HASH = '2c19ca3138ca64d101368834ca23fc14255eb6cbf3a7a08f4437edd55c2fdd5a';
const GRANTED_TOKEN_NAME = 'destructive-route-granted-test';

const NEWLY_GATED = SESSION_GATED_ADMIN_ROUTES.filter(
  (entry) => entry.path.startsWith('/recovery/') || entry.path.startsWith('/security/'),
);

// The scanner install and update routes reach the installer, so their person
// session proves the guard by the route's own 409 instead of being sent here.
const PERSON_SESSION_REACHABLE = NEWLY_GATED.filter(
  (entry) => !entry.path.startsWith('/security/trivy-'),
);

// The published allow side: every read the announcement leaves open to a token
// is pinned in the table as existing permission.
const EXISTING_PERMISSION = ADMIN_ROUTE_TABLE.filter(
  (entry) => entry.decision === 'existing-permission'
    && (entry.path.startsWith('/recovery/') || entry.path.startsWith('/security/')),
);

const EXPORT_GATED = SESSION_GATED_ADMIN_ROUTES.filter(
  (entry) => entry.path.startsWith('/stacks/')
    || entry.path.startsWith('/audit-log/')
    || entry.path.startsWith('/cloud-backup/'),
);

const EXPORT_HOP_GATED = EXPORT_GATED.filter((entry) => entry.path.startsWith('/stacks/'));

let grantedApiToken: string;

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

function fullPath(entry: { path: string }): string {
  return `/api${concretePath(entry.path)}`;
}

function withQuery(entry: { path: string }, url: string): string {
  // The download route refuses an absent path before doing any work, which
  // still proves the guard let the session through.
  return entry.path.endsWith('/download') ? `${url}?path=not-absolute` : url;
}

function remote(capabilities: string[], hops: Array<{ method: string; url: string }>): http.Server {
  return http.createServer((req, res) => {
    if (req.url?.startsWith('/api/meta')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ version: '0.98.7', capabilities, startedAt: Date.now() }));
      return;
    }
    hops.push({ method: req.method ?? '', url: req.url ?? '' });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: true }));
  });
}

async function listen(server: http.Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return (server.address() as import('net').AddressInfo).port;
}

beforeAll(async () => {
  tmpDir = await setupTestDb();
  const stackDir = path.join(process.env.COMPOSE_DIR!, 'web');
  fs.mkdirSync(stackDir, { recursive: true });
  fs.writeFileSync(path.join(stackDir, 'compose.yaml'), 'services:\n  app:\n    image: nginx:alpine\n');
  ({ app } = await import('../index'));
  const { DatabaseService } = await import('../services/DatabaseService');
  db = DatabaseService.getInstance();
  adminUserId = db.getUserByUsername(TEST_USERNAME)!.id;

  legacyServer = remote(['fleet', 'stacks', 'cross-node-rbac'], legacyHops);
  currentServer = remote(['fleet', 'stacks', 'cross-node-rbac', 'operator-sessions-v1', 'volume-protection-v1'], currentHops);
  const legacyPort = await listen(legacyServer);
  const currentPort = await listen(currentServer);

  legacyNodeId = db.addNode({
    name: 'legacy-destructive-remote', type: 'remote', mode: 'proxy', compose_dir: '/tmp',
    is_default: false, api_url: `http://127.0.0.1:${legacyPort}`, api_token: 'legacy-destructive-token',
  });
  currentNodeId = db.addNode({
    name: 'current-destructive-remote', type: 'remote', mode: 'proxy', compose_dir: '/tmp',
    is_default: false, api_url: `http://127.0.0.1:${currentPort}`, api_token: 'current-destructive-token',
  });

  db.addApiToken({
    token_hash: TEST_API_TOKEN_HASH,
    name: 'destructive-route-test',
    scope: 'full-admin',
    user_id: adminUserId,
    created_at: Date.now(),
    expires_at: null,
  });

  grantedApiToken = createTestApiToken({
    db: DatabaseService,
    scope: 'full-admin',
    userId: adminUserId,
    name: GRANTED_TOKEN_NAME,
  });
  const grantedRow = db.getActiveApiTokenByNameAndUser(GRANTED_TOKEN_NAME, adminUserId)!;
  db.setApiTokenNodeAdministration(grantedRow.id, true);

  const login = await request(app)
    .post('/api/auth/login')
    .send({ username: TEST_USERNAME, password: TEST_PASSWORD });
  const cookies = login.headers['set-cookie'] as string | string[];
  adminCookie = Array.isArray(cookies) ? cookies[0] : cookies;

  machineAuth = `Bearer ${jwt.sign({ scope: 'node_proxy', nodeId: 1 }, TEST_JWT_SECRET, { expiresIn: '5m' })}`;
});

afterAll(async () => {
  for (const server of [legacyServer, currentServer]) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  cleanupTestDb(tmpDir);
});

beforeEach(() => {
  legacyHops.length = 0;
  currentHops.length = 0;
  invalidateRemoteMetaCache(currentNodeId);
  invalidateRemoteMetaCache(legacyNodeId);
});

function apiToken(): string {
  return `Bearer ${TEST_API_TOKEN}`;
}

function grantedToken(): string {
  return `Bearer ${grantedApiToken}`;
}

async function callRoute(
  entry: { method: string; path: string },
  auth: { token?: boolean; granted?: boolean; machine?: boolean; cookie?: string; nodeId?: number },
): Promise<request.Response> {
  const call = (request(app) as unknown as Record<string, (url: string) => request.Test>)[entry.method.toLowerCase()](
    withQuery(entry, fullPath(entry)),
  );
  if (auth.token) call.set('Authorization', apiToken());
  if (auth.granted) call.set('Authorization', grantedToken());
  if (auth.machine) call.set('Authorization', machineAuth);
  if (auth.cookie) call.set('Cookie', auth.cookie);
  if (auth.nodeId !== undefined) call.set('x-node-id', String(auth.nodeId));
  return call.send({});
}

describe('the node refuses a non-person credential directly', () => {
  it.each(NEWLY_GATED.map((entry) => [`${entry.method} ${entry.path}`, entry] as const))(
    '%s',
    async (_name, entry) => {
      const res = await callRoute(entry, { token: true });

      expect(res.status).toBe(403);
      expect(res.body.code).toBe(OPERATOR_SESSION_REQUIRED_CODE);
    },
  );

  it.each(PERSON_SESSION_REACHABLE.map((entry) => [`${entry.method} ${entry.path}`, entry] as const))(
    'lets a person session reach %s',
    async (_name, entry) => {
      const res = await callRoute(entry, { cookie: adminCookie });
      expect(res.body.code).not.toBe(OPERATOR_SESSION_REQUIRED_CODE);
    },
  );

  it('lets a person session reach the scanner install, remove and update routes', async () => {
    const { default: TrivyService } = await import('../services/TrivyService');
    const getSource = vi.spyOn(TrivyService.getInstance(), 'getSource');
    try {
      // The source is chosen so each route answers its own 409 before touching
      // the installer, which still proves the session guard let it through.
      getSource.mockReturnValue('managed');
      const install = await request(app).post('/api/security/trivy-install').set('Cookie', adminCookie).send({});
      expect(install.status).toBe(409);

      getSource.mockReturnValue('none');
      const remove = await request(app).delete('/api/security/trivy-install').set('Cookie', adminCookie).send({});
      expect(remove.status).toBe(409);

      getSource.mockReturnValue('none');
      const update = await request(app).post('/api/security/trivy-update').set('Cookie', adminCookie).send({});
      expect(update.status).toBe(409);
    } finally {
      getSource.mockRestore();
    }
  });

  it('refuses a background backup with the named code, not a 500', async () => {
    // The shape a scheduler or another machine writer would send. The gate must
    // answer before the engine admits an operation.
    const res = await request(app)
      .post('/api/recovery/storage/points')
      .set('Authorization', machineAuth)
      .send({ volumeName: 'web_data', idempotencyKey: 'background-backup-1' });

    expect(res.status).toBe(403);
    expect(res.body.code).toBe(OPERATOR_SESSION_REQUIRED_CODE);
  });

  it('refuses a background restore with the named code, not a 500', async () => {
    const res = await request(app)
      .post('/api/recovery/points/5b1c8b7e-2f60-4a63-8f38-0f7f1d2c3a44/restore')
      .set('Authorization', machineAuth)
      .send({ targetVolumeName: 'web_data_restore', idempotencyKey: 'background-restore-1' });

    expect(res.status).toBe(403);
    expect(res.body.code).toBe(OPERATOR_SESSION_REQUIRED_CODE);
  });

  it('refuses a machine credential on a gated recovery route', async () => {
    const res = await request(app)
      .post('/api/recovery/points/5b1c8b7e-2f60-4a63-8f38-0f7f1d2c3a44/restore')
      .set('Authorization', machineAuth)
      .send({ targetVolumeName: 'x', idempotencyKey: 'machine-call' });

    expect(res.status).toBe(403);
    expect(res.body.code).toBe(OPERATOR_SESSION_REQUIRED_CODE);
  });

  it('lets a signed-in person session through the same guard', async () => {
    // A missing body is rejected by the route's own validation, not by the
    // session guard, which proves the session reached the route.
    const res = await request(app)
      .post('/api/recovery/points/5b1c8b7e-2f60-4a63-8f38-0f7f1d2c3a44/restore')
      .set('Cookie', adminCookie)
      .send({});

    expect(res.status).not.toBe(403);
    expect(res.body.code).not.toBe(OPERATOR_SESSION_REQUIRED_CODE);
  });
});

describe('point verification is person-only and a refusal changes nothing', () => {
  const RECOVERY_TABLES = ['recovery_operations', 'recovery_locks', 'recovery_point_verifications'] as const;
  let engine: typeof import('../services/recovery/operationRunner');
  let recoveryDb: typeof import('../services/recovery/recoveryDb').recoveryDb;
  let pointId: string;
  let verifyPoint: ReturnType<typeof vi.fn>;

  const rowCounts = (): Record<string, number> => Object.fromEntries(RECOVERY_TABLES.map((table) => [
    table,
    (recoveryDb().prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n,
  ]));

  const verify = (authorization?: string) => {
    const call = request(app).post(`/api/recovery/points/${pointId}/verify`);
    if (authorization) call.set('Authorization', authorization);
    else call.set('Cookie', adminCookie);
    return call.send({ idempotencyKey: crypto.randomUUID() });
  };

  /** The hop a hub makes for a signed-in person: its node credential, the role and a signed assertion. */
  const verifyDelegated = async (role: 'node-admin' | 'viewer', credential: Partial<OperatorAssertionClaims>) => {
    const { HubOperatorKeyService } = await import('../services/operatorAssertion/hubKey');
    const { NodeInstallationIdentity } = await import('../services/operatorAssertion/nodeIdentity');
    const { signOperatorAssertion } = await import('../services/operatorAssertion/assertion');
    const hubKey = HubOperatorKeyService.getInstance().getSigningMaterial();
    const url = `/api/recovery/points/${pointId}/verify`;
    const body = { idempotencyKey: crypto.randomUUID() };
    const now = Math.floor(Date.now() / 1000);
    const assertion = signOperatorAssertion({
      iss: HubOperatorKeyService.getInstance().getActivePublicKey().instanceId,
      kid: hubKey.kid,
      aud: NodeInstallationIdentity.getInstance().getInstallationId(),
      sub: '41',
      username: `hub-${role}`,
      role,
      stack_evidence: [],
      node_evidence: [],
      htm: 'POST',
      htu: url,
      body_rule: 'sha256',
      body_sha256: crypto.createHash('sha256').update(JSON.stringify(body)).digest('hex'),
      idem: body.idempotencyKey,
      jti: crypto.randomUUID(),
      iat: now,
      exp: now + 60,
      corr: crypto.randomUUID(),
      ...credential,
    }, hubKey.privateKeyPem);
    return request(app).post(url).set('Authorization', machineAuth).set(PROXY_ROLE_HEADER, role)
      .set(OPERATOR_ASSERTION_HEADER, assertion).send(body);
  };

  // A ready engine and a point that can be verified, so a call that gets past
  // the guard is admitted. Without them every refusal below would be vacuous.
  beforeAll(async () => {
    engine = await import('../services/recovery/operationRunner');
    ({ recoveryDb } = await import('../services/recovery/recoveryDb'));
    const { RecoveryRepositoryStore } = await import('../services/recovery/repositories');
    const { RecoveryPointStore } = await import('../services/recovery/recoveryPoints');
    const { StorageIdentityStore } = await import('../services/recovery/storageIdentity');
    const { HubOperatorKeyService } = await import('../services/operatorAssertion/hubKey');
    const { NodeOperatorKeyring } = await import('../services/operatorAssertion/nodeIdentity');
    const { ComposeService } = await import('../services/ComposeService');
    const DockerController = (await import('../services/DockerController')).default;
    const hubKey = HubOperatorKeyService.getInstance().getActivePublicKey();
    NodeOperatorKeyring.getInstance().trust({
      kid: hubKey.kid, publicKeyPem: hubKey.publicKeyPem, hubInstanceId: hubKey.instanceId, activatedAt: Date.now() - 60_000,
    });
    // The stack "web" uses the volume, so protecting it is a permission on that
    // stack. Storage no stack uses would need the instance settings permission.
    vi.spyOn(ComposeService.prototype, 'renderConfig').mockResolvedValue({
      rendered: JSON.stringify({ name: 'web', services: {}, networks: {}, volumes: {} }),
      stderr: '', code: 0, timedOut: false,
    });
    vi.spyOn(DockerController.prototype, 'getDocker').mockReturnValue({
      info: async () => ({ ID: 'verify-session' }),
      listVolumes: async () => ({ Volumes: [] }),
      listContainers: async () => [{
        Id: 'web-app', Names: ['/web-app-1'], Labels: stackLabels('web', 'app'),
        Mounts: [{ Type: 'volume', Name: 'verify_data' }],
      }],
      getVolume: () => ({
        inspect: async () => { throw Object.assign(new Error('no such volume'), { statusCode: 404 }); },
      }),
    } as unknown as import('dockerode'));

    const repositories = RecoveryRepositoryStore.getInstance();
    const repository = repositories.register({
      ownerNodeKey: 'docker-engine:verify-session', kind: 'local_volume',
      locator: 'sencho-recovery-verify-session-g1', failureDomain: 'same_failure_domain',
    });
    repositories.storeSecret(repository.id, 'password');
    repositories.setFingerprint(repository.id, 'a'.repeat(32));
    repositories.setActive(repository.id);
    const storage = StorageIdentityStore.getInstance().observe({
      ownerNodeKey: 'docker-engine:verify-session', kind: 'named_volume',
      locator: 'verify_data', generationToken: 't1', dependents: [],
    });
    const point = RecoveryPointStore.getInstance().begin({
      kind: 'root', storageId: storage.id, expectedGenerationToken: 't1', repositoryId: repository.id,
      trigger: 'manual', actor: 'admin', sourceOperationId: 'op-src',
      sourceNodeKey: 'docker-engine:verify-session', engineId: 'restic',
    });
    RecoveryPointStore.getInstance().finalize(point.id, {
      status: 'succeeded',
      evidence: { snapshotId: 'snap', capture: { fileCount: 1, byteCount: 1, skippedCount: 0 }, exclusions: [], consistency: 'unknown' },
    });
    pointId = point.id;

    engine.RecoveryEngineService.resetForTests();
    verifyPoint = vi.fn(async () => ({ ok: true as const, evidence: { result: 'verified' } }));
    engine.RecoveryEngineService.setEngineFactoryForTests(() => ({
      engineId: 'fake', contractVersion: 1, storageKinds: ['named_volume'],
      probe: async () => ({ engineId: 'fake', build: 'test', usable: true }),
      createPoint: async () => ({ ok: false as const, errorClass: 'internal' }),
      verifyPoint,
      restore: async () => ({ ok: false as const, errorClass: 'internal' }),
    }) as never);
    engine.RecoveryEngineService.getInstance(db.getDefaultNode()!.id!).markReadyForTests();
  });

  beforeEach(() => {
    verifyPoint.mockClear();
  });

  afterAll(() => {
    engine.RecoveryEngineService.resetForTests();
    vi.restoreAllMocks();
  });

  it.each([
    ['an ungranted Full Admin token', () => apiToken()],
    ['a Full Admin token with the node-administration grant', () => grantedToken()],
    ['a bare node credential', () => machineAuth],
  ] as const)('refuses %s before an operation, a lock or a check', async (_name, credential) => {
    const before = rowCounts();
    const res = await verify(credential());
    await engine.RecoveryEngineService.getInstance(db.getDefaultNode()!.id!).whenIdleForTests();

    expect(res.status).toBe(403);
    expect(res.body.code).toBe(OPERATOR_SESSION_REQUIRED_CODE);
    expect(res.body.error).toMatch(/signed-in person session/i);
    expect(rowCounts()).toEqual(before);
    expect(verifyPoint).not.toHaveBeenCalled();
  });

  it.each(['read-only', 'deploy-only'] as const)('still refuses a %s token by its scope first', async (scope) => {
    const { DatabaseService } = await import('../services/DatabaseService');
    const before = rowCounts();
    const res = await verify(`Bearer ${createTestApiToken({ db: DatabaseService, scope, userId: adminUserId })}`);

    expect(res.status).toBe(403);
    expect(res.body.code).toBe('SCOPE_DENIED');
    expect(rowCounts()).toEqual(before);
  });

  it('still refuses a signed-in person who may not protect the storage', async () => {
    const before = rowCounts();
    db.addUser({ username: 'verify-viewer', password_hash: 'x', role: 'viewer' });
    const res = await verify(`Bearer ${signTestSession({ username: 'verify-viewer', role: 'viewer' })}`);

    expect(res.status).toBe(403);
    expect(res.body.code).toBe('PERMISSION_DENIED');
    expect(rowCounts()).toEqual(before);
    expect(verifyPoint).not.toHaveBeenCalled();
  });

  it('refuses a node credential that forwards the admin role without a person', async () => {
    const before = rowCounts();
    const res = await verify(machineAuth).set(PROXY_ROLE_HEADER, 'admin');
    await engine.RecoveryEngineService.getInstance(db.getDefaultNode()!.id!).whenIdleForTests();

    expect(res.status).toBe(403);
    expect(res.body.code).toBe(OPERATOR_SESSION_REQUIRED_CODE);
    expect(rowCounts()).toEqual(before);
    expect(verifyPoint).not.toHaveBeenCalled();
  });

  it('refuses a Pilot tunnel credential that forwards the admin role before it reaches the route', async () => {
    // A tunnel credential only opens a tunnel. No HTTP route accepts it.
    const before = rowCounts();
    const tunnel = jwt.sign({ scope: 'pilot_tunnel', nodeId: 1 }, TEST_JWT_SECRET, { expiresIn: '5m' });
    const res = await verify(`Bearer ${tunnel}`).set(PROXY_ROLE_HEADER, 'admin');
    await engine.RecoveryEngineService.getInstance(db.getDefaultNode()!.id!).whenIdleForTests();

    expect(res.status).toBe(401);
    expect(rowCounts()).toEqual(before);
    expect(verifyPoint).not.toHaveBeenCalled();
  });

  const SESSION_ASSERTIONS = [
    ['a version 1 assertion', {}],
    ['a version 2 session assertion', { cred: 'session', token_id: null }],
  ] as const;

  it.each(SESSION_ASSERTIONS)('admits a person the hub delegates who may protect the storage, with %s', async (_name, credential) => {
    const before = rowCounts();
    const res = await verifyDelegated('node-admin', credential);
    await engine.RecoveryEngineService.getInstance(db.getDefaultNode()!.id!).whenIdleForTests();

    expect(res.status).toBe(202);
    expect(res.body.operation.kind).toBe('verify_point');
    expect(verifyPoint).toHaveBeenCalledTimes(1);
    expect(rowCounts()).toEqual({
      recovery_operations: before.recovery_operations + 1,
      recovery_locks: before.recovery_locks,
      recovery_point_verifications: before.recovery_point_verifications + 1,
    });
  });

  it.each(SESSION_ASSERTIONS)('refuses a viewer the hub delegates, with %s', async (_name, credential) => {
    const before = rowCounts();
    const res = await verifyDelegated('viewer', credential);
    await engine.RecoveryEngineService.getInstance(db.getDefaultNode()!.id!).whenIdleForTests();

    expect(res.status).toBe(403);
    expect(res.body.code).toBe('PERMISSION_DENIED');
    expect(rowCounts()).toEqual(before);
    expect(verifyPoint).not.toHaveBeenCalled();
  });

  it('admits the same request from a signed-in person with the permission', async () => {
    const before = rowCounts();
    const res = await verify();
    await engine.RecoveryEngineService.getInstance(db.getDefaultNode()!.id!).whenIdleForTests();

    expect(res.status).toBe(202);
    expect(res.body.operation.kind).toBe('verify_point');
    expect(verifyPoint).toHaveBeenCalledTimes(1);
    expect(rowCounts()).toEqual({
      recovery_operations: before.recovery_operations + 1,
      recovery_locks: before.recovery_locks,
      recovery_point_verifications: before.recovery_point_verifications + 1,
    });
  });
});

describe('the deliberately ungated recovery reads stay reachable', () => {
  it('lets an API token browse a point without the session boundary', async () => {
    const res = await request(app)
      .get('/api/recovery/points/5b1c8b7e-2f60-4a63-8f38-0f7f1d2c3a44/browse?path=/')
      .set('Authorization', apiToken());

    expect(res.body.code).not.toBe(OPERATOR_SESSION_REQUIRED_CODE);
  });

  it('lets an API token ask for the read-only overwrite preview', async () => {
    const res = await request(app)
      .post('/api/recovery/points/5b1c8b7e-2f60-4a63-8f38-0f7f1d2c3a44/overwrite/preview')
      .set('Authorization', apiToken())
      .send({});

    expect(res.body.code).not.toBe(OPERATOR_SESSION_REQUIRED_CODE);
  });

  it('refuses the same token a backup download', async () => {
    const res = await request(app)
      .get('/api/recovery/points/5b1c8b7e-2f60-4a63-8f38-0f7f1d2c3a44/download?path=/db/data.sqlite')
      .set('Authorization', apiToken());

    expect(res.status).toBe(403);
    expect(res.body.code).toBe(OPERATOR_SESSION_REQUIRED_CODE);
  });
});

describe('a granted full-admin token is refused on every person-only route', () => {
  it.each(NEWLY_GATED.map((entry) => [`${entry.method} ${entry.path}`, entry] as const))(
    'refuses a granted token at the node on %s',
    async (_name, entry) => {
      const res = await callRoute(entry, { granted: true });

      expect(res.status).toBe(403);
      expect(res.body.code).toBe(OPERATOR_SESSION_REQUIRED_CODE);
      expect(res.body.error).toMatch(/signed-in person session/i);
      expect(res.body.error).toMatch(/even one an administrator has enabled/i);
    },
  );

  it.each(NEWLY_GATED.map((entry) => [`${entry.method} ${entry.path}`, entry] as const))(
    'refuses a granted token at the hub before the hop on %s',
    async (_name, entry) => {
      const res = await callRoute(entry, { granted: true, nodeId: currentNodeId });

      expect(res.status).toBe(403);
      expect(res.body.code).toBe(OPERATOR_SESSION_REQUIRED_CODE);
      expect(res.body.error).toMatch(/signed-in person session/i);
      expect(res.body.error).toMatch(/even one an administrator has enabled/i);
      expect(currentHops).toEqual([]);
    },
  );

  it('refuses an ungranted admin token on each scanner route', async () => {
    for (const [method, path] of [
      ['POST', '/security/trivy-install'],
      ['DELETE', '/security/trivy-install'],
      ['POST', '/security/trivy-update'],
    ] as const) {
      const res = await (request(app) as unknown as Record<string, (url: string) => request.Test>)[method.toLowerCase()](
        `/api${path}`,
      )
        .set('Authorization', apiToken())
        .send({});
      expect(res.status, `${method} ${path}`).toBe(403);
      expect(res.body.code, `${method} ${path}`).toBe(OPERATOR_SESSION_REQUIRED_CODE);
    }
  });
});

describe('the allow side stays existing permission', () => {
  // Reads that can answer from the test node without seeded recovery data.
  const DATA_DEPENDENT = new Set([
    '/recovery/storage/:storageId/points',
    '/recovery/points/:pointId/browse',
    '/recovery/points/:pointId/overwrite/preview',
    '/recovery/operations/:id',
    '/security/scans/:scanId',
    '/security/scans/:scanId/sarif',
    '/security/scan',
    '/security/scan/stack',
    '/security/scan-node',
    '/security/sbom',
  ]);

  it.each(EXISTING_PERMISSION
    .filter((entry) => !DATA_DEPENDENT.has(entry.path))
    .map((entry) => [`${entry.method} ${entry.path}`, entry] as const))(
    'lets an ungranted full-admin token answer 200 on %s',
    async (_name, entry) => {
      const res = await callRoute(entry, { token: true });
      expect(res.status).toBe(200);
    },
  );

  it.each(EXISTING_PERMISSION
    .filter((entry) => DATA_DEPENDENT.has(entry.path))
    .map((entry) => [`${entry.method} ${entry.path}`, entry] as const))(
    'lets an ungranted full-admin token reach %s rather than refusing it at the boundary',
    async (_name, entry) => {
      // These need a storage identity, a point or an operation to answer 200.
      // A 400 or 503 is the route's own data/capability answer, not the session
      // boundary; an ungranted token must not get SESSION_REQUIRED here.
      const res = await callRoute(entry, { token: true });
      expect(res.body.code).not.toBe(OPERATOR_SESSION_REQUIRED_CODE);
      expect(res.body.code).not.toBe(OPERATOR_LOCAL_SESSION_REQUIRED_CODE);
    },
  );

  it('pins the policy list and scan-result reads as existing permission', () => {
    for (const [method, path] of [
      ['GET', '/security/policies'],
      ['GET', '/security/scans'],
      ['GET', '/security/scans/42'],
    ] as const) {
      expect(adminRouteFor(method, path)?.decision, `${method} ${path}`).toBe('existing-permission');
    }
  });
});

describe('the allow side for exports and non-egress cloud work', () => {
  it('lets a token list stack files but not read or download their bytes', async () => {
    const listing = await request(app)
      .get('/api/stacks/web/files')
      .set('Authorization', apiToken());
    expect(listing.status).toBe(200);

    for (const url of [
      '/api/stacks/web/files/content?path=compose.yaml',
      '/api/stacks/web/files/download?path=compose.yaml',
      '/api/stacks/web/files/bulk-download?path=compose.yaml',
    ]) {
      const res = await request(app).get(url).set('Authorization', apiToken());
      expect(res.status, url).toBe(403);
      expect(res.body.code, url).toBe(OPERATOR_SESSION_REQUIRED_CODE);
    }
  });

  it('lets a token create a stack backup on the node while the cloud upload stays person-only', async () => {
    const backup = await request(app)
      .post('/api/stacks/web/backup')
      .set('Authorization', apiToken())
      .send({});
    expect(backup.body.code).not.toBe(OPERATOR_SESSION_REQUIRED_CODE);

    const upload = await request(app)
      .post('/api/cloud-backup/upload/1')
      .set('Authorization', apiToken())
      .send({});
    expect(upload.status).toBe(403);
    expect(upload.body.code).toBe(OPERATOR_SESSION_REQUIRED_CODE);
  });

  it('lets a token provision a target and read cloud status', async () => {
    const { CloudBackupService } = await import('../services/CloudBackupService');
    const { LicenseService } = await import('../services/LicenseService');
    const svc = CloudBackupService.getInstance();
    const tier = vi.spyOn(LicenseService.getInstance(), 'getTier').mockReturnValue('paid');
    const provision = vi.spyOn(svc, 'provisionSenchoCloudBackup')
      .mockResolvedValue({ success: true, quotaBytes: 1024 });
    const test = vi.spyOn(svc, 'testConnection').mockResolvedValue({ success: true });
    try {
      const provisioned = await request(app)
        .post('/api/cloud-backup/provision')
        .set('Authorization', apiToken())
        .send({});
      expect(provisioned.status).toBe(200);

      const tested = await request(app)
        .post('/api/cloud-backup/test')
        .set('Authorization', apiToken())
        .send({});
      expect(tested.status).toBe(200);

      const status = await request(app)
        .get('/api/cloud-backup/status/1')
        .set('Authorization', apiToken());
      expect(status.status).toBe(200);
    } finally {
      provision.mockRestore();
      test.mockRestore();
      tier.mockRestore();
    }
  });
});

describe('instance-local routes use their own refusal', () => {
  it.each([
    ['ungranted token', { token: true }],
    ['granted token', { granted: true }],
  ] as const)('refuses a %s with LOCAL_SESSION_REQUIRED and no grant offer', async (_name, auth) => {
    const res = await callRoute({ method: 'GET', path: '/users' }, { ...auth, nodeId: currentNodeId });

    expect(res.status).toBe(403);
    expect(res.body.code).toBe(OPERATOR_LOCAL_SESSION_REQUIRED_CODE);
    expect(res.body.error).toMatch(/belongs to the instance/i);
    expect(res.body.error).not.toMatch(/enabled for node administration/i);
    expect(currentHops).toEqual([]);
  });
});

describe('percent-encoded paths are classified at the hub', () => {
  it('refuses an encoded gated path before the hop', async () => {
    // A 0.98.5 node has no session backstop, so the hub's classification is
    // the only boundary for this request. It must not fall through to the node.
    const res = await request(app)
      .post('/api/%72ecovery/points/%31/restore')
      .set('Authorization', grantedToken())
      .set('x-node-id', String(currentNodeId))
      .send({});

    expect(res.status).toBe(403);
    expect(res.body.code).toBe(OPERATOR_SESSION_REQUIRED_CODE);
    expect(currentHops).toEqual([]);
  });

  it('refuses an encoded gated path for a person session aimed at a legacy node', async () => {
    const res = await request(app)
      .post('/api/%72ecovery/points/%31/restore')
      .set('Cookie', adminCookie)
      .set('x-node-id', String(legacyNodeId))
      .send({});

    expect(res.status).toBe(403);
    expect(res.body.code).toBe('NODE_UPGRADE_REQUIRED');
    expect(legacyHops).toEqual([]);
  });

  it('forwards a legitimate encoded non-gated path unchanged', async () => {
    const res = await request(app)
      .get('/api/stacks/example%2Dstack')
      .set('Authorization', grantedToken())
      .set('x-node-id', String(currentNodeId));

    expect(res.status).toBe(200);
    expect(currentHops).toEqual([{ method: 'GET', url: '/api/stacks/example%2Dstack' }]);
  });
});

describe('the owner-published export and restore set is person-only', () => {
  it.each(EXPORT_GATED.map((entry) => [`${entry.method} ${entry.path}`, entry] as const))(
    'refuses a granted token on the local control instance at %s',
    async (_name, entry) => {
      const res = await callRoute(entry, { granted: true });
      expect(res.status).toBe(403);
      expect(res.body.code).toBe(OPERATOR_SESSION_REQUIRED_CODE);
      expect(res.body.error).toMatch(/signed-in person session/i);
      expect(res.body.error).toMatch(/even one an administrator has enabled/i);
    },
  );

  it.each(EXPORT_GATED.map((entry) => [`${entry.method} ${entry.path}`, entry] as const))(
    'refuses a bare node credential at %s',
    async (_name, entry) => {
      const res = await callRoute(entry, { machine: true });
      expect(res.status).toBe(403);
      expect(res.body.code).toBe(OPERATOR_SESSION_REQUIRED_CODE);
      expect(res.body.error).toMatch(/signed-in person session/i);
    },
  );

  it.each(EXPORT_HOP_GATED.map((entry) => [`${entry.method} ${entry.path}`, entry] as const))(
    'refuses a granted token at the hub before the hop on %s',
    async (_name, entry) => {
      const res = await callRoute(entry, { granted: true, nodeId: currentNodeId });
      expect(res.status).toBe(403);
      expect(res.body.code).toBe(OPERATOR_SESSION_REQUIRED_CODE);
      expect(currentHops).toEqual([]);
    },
  );

  it('lets a person session reach stack file content and the audit export', async () => {
    const content = await request(app)
      .get('/api/stacks/web/files/content?path=compose.yaml')
      .set('Cookie', adminCookie);
    expect(content.body.code).not.toBe(OPERATOR_SESSION_REQUIRED_CODE);

    const audit = await request(app)
      .get('/api/audit-log/export')
      .set('Cookie', adminCookie);
    expect(audit.body.code).not.toBe(OPERATOR_SESSION_REQUIRED_CODE);
  });
});

describe('the hub refuses a token before the hop', () => {
  it.each(NEWLY_GATED.map((entry) => [`${entry.method} ${entry.path}`, entry] as const))(
    '%s',
    async (_name, entry) => {
      const res = await callRoute(entry, { token: true, nodeId: currentNodeId });

      expect(res.status).toBe(403);
      expect(res.body.code).toBe(OPERATOR_SESSION_REQUIRED_CODE);
      expect(res.body.error).toMatch(/signed-in person session/i);
      expect(currentHops).toEqual([]);
    },
  );

  it('records the refusal on the hub, not on the node', async () => {
    await request(app)
      .post('/api/security/policies')
      .set('Authorization', apiToken())
      .set('x-node-id', String(legacyNodeId))
      .send({ name: 'token-policy' });

    const rows = db.getAuditLogs({ search: 'Refused node administration', limit: 50 }).entries;
    expect(rows.some((row) => row.path === '/api/security/policies'
      && row.node_id === legacyNodeId
      && row.status_code === 403
      && row.summary.includes(OPERATOR_SESSION_REQUIRED_CODE))).toBe(true);
  });
});

describe('a 0.98.5 node is refused NODE_UPGRADE_REQUIRED for a person session', () => {
  it.each(NEWLY_GATED.map((entry) => [`${entry.method} ${entry.path}`, entry] as const))(
    '%s',
    async (_name, entry) => {
      const res = await callRoute(entry, { cookie: adminCookie, nodeId: legacyNodeId });

      expect(res.status).toBe(403);
      expect(res.body.code).toBe('NODE_UPGRADE_REQUIRED');
      expect(legacyHops).toEqual([]);
    },
  );
});

describe('S-6 body binding and transport refusal', () => {
  it('refuses a session-gated mutation over a non-confidential transport', async () => {
    const { prepareOperatorAssertionHop, resetOperatorAssertionSupportCacheForTest } = await import('../services/operatorAssertion/mint');
    const node = db.getNode(currentNodeId)!;
    db.bindNodeOperatorIdentity(currentNodeId, crypto.randomUUID());
    const req = {
      authKind: 'session-cookie',
      cookies: { sencho_token: 'cookie' },
      headers: {},
      method: 'POST',
      path: '/recovery/points/5b1c/restore',
      user: { username: TEST_USERNAME, role: 'admin', userId: adminUserId },
      nodeId: currentNodeId,
    } as unknown as import('express').Request;
    const res = {
      statusCode: 0,
      body: undefined as unknown,
      status(code: number) { this.statusCode = code; return this; },
      json(payload: unknown) { this.body = payload; return this; },
    };
    resetOperatorAssertionSupportCacheForTest();
    const proceed = await prepareOperatorAssertionHop(req, res as unknown as import('express').Response, node, {
      apiUrl: 'http://sencho.example',
      apiToken: '',
      trustedLoopback: false,
    });
    expect(proceed).toBe(false);
    expect(res.statusCode).toBe(403);
    expect((res.body as { code?: string }).code).toBe('OPERATOR_ASSERTION_TLS_REQUIRED');
  });

  it('refuses a signed-in person verifying a point on a plain-HTTP proxy node before the hop', async () => {
    // A name that is not a loopback literal makes the node a network target. It
    // resolves to the stand-in here, so a hop that did leave would be recorded.
    vi.stubEnv('SENCHO_E2E_ALLOW_LOOPBACK_OUTBOUND', 'true');
    const host = 'plain-http-node.test';
    const answer = [{ address: '127.0.0.1', family: 4 }];
    const lookup = vi.spyOn(dns, 'lookup').mockImplementation(((
      _hostname: string, _options: unknown, callback: (error: null, addresses: typeof answer) => void,
    ) => callback(null, answer)) as unknown as typeof dns.lookup);
    const lookupAsync = vi.spyOn(dnsPromises, 'lookup').mockResolvedValue(answer as never);
    const { port } = currentServer.address() as import('net').AddressInfo;
    const nodeId = db.addNode({
      name: 'plain-http-verify-remote', type: 'remote', mode: 'proxy', compose_dir: '/tmp',
      is_default: false, api_url: `http://${host}:${port}`, api_token: 'plain-http-verify-token',
    });
    db.bindNodeOperatorIdentity(nodeId, crypto.randomUUID());
    try {
      const res = await request(app)
        .post('/api/recovery/points/5b1c8b7e-2f60-4a63-8f38-0f7f1d2c3a44/verify')
        .set('Cookie', adminCookie)
        .set('x-node-id', String(nodeId))
        .send({ idempotencyKey: crypto.randomUUID() });

      expect(res.status).toBe(403);
      expect(res.body.code).toBe('OPERATOR_ASSERTION_TLS_REQUIRED');
      expect(currentHops).toEqual([]);
    } finally {
      lookup.mockRestore();
      lookupAsync.mockRestore();
      vi.unstubAllEnvs();
      db.deleteNode(nodeId);
    }
  });

  it('binds a session-gated JSON mutation by the SHA-256 of its bytes', async () => {
    const { mintOperatorAssertion } = await import('../services/operatorAssertion/mint');
    db.bindNodeOperatorIdentity(currentNodeId, crypto.randomUUID());
    const body = Buffer.from(JSON.stringify({
      targetVolumeName: 'web_data_restore',
      idempotencyKey: 'restore-body-binding',
    }));
    const req = {
      authKind: 'session-cookie',
      cookies: { sencho_token: 'cookie' },
      headers: {},
      method: 'POST',
      path: '/recovery/points/5b1c/restore',
      user: { username: TEST_USERNAME, role: 'admin', userId: adminUserId },
      nodeId: currentNodeId,
      proxyOperatorAssertion: true,
    } as unknown as import('express').Request;

    const minted = mintOperatorAssertion(req, {
      method: 'POST',
      forwardedUrl: '/api/recovery/points/5b1c/restore',
      bodyRule: 'sha256',
      rawBody: body,
    });

    expect(minted).not.toBeNull();
    expect(minted!.claims.body_rule).toBe('sha256');
    expect(minted!.claims.body_sha256).toBe(crypto.createHash('sha256').update(body).digest('hex'));
  });
});
