/**
 * A role assigned on the node itself covers every volume on that node, also
 * when the recovery request is relayed by the hub. The owning node sees the hop
 * as user 0 and cannot read the hub's assignments, so the hub resolves the node
 * grant and forwards the role that carries it, over a direct proxy and over a
 * Pilot node alike, for every mutating recovery call and for no one else.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import http from 'http';
import crypto from 'crypto';
import bcrypt from 'bcrypt';
import request from 'supertest';
import { setupTestDb, cleanupTestDb, TEST_JWT_SECRET } from './helpers/setupTestDb';
import { PROXY_ROLE_HEADER } from '../services/license-headers';
import { signTestSession } from './helpers/sessionToken';
import { OPERATOR_ASSERTION_HEADER, type OperatorAssertionClaims } from '../services/operatorAssertion/types';
import { COOKIE_NAME } from '../helpers/constants';

vi.mock('../services/recovery/remoteSupport', async (importOriginal) => {
  const original = await importOriginal<typeof import('../services/recovery/remoteSupport')>();
  return {
    ...original,
    preflightRecoveryRequest: async () => ({ ok: true, status: { state: 'available' } }),
  };
});

let tmpDir: string;
let app: import('express').Express;
let server: http.Server;
let hops: Array<{ method: string; url: string; role: string | undefined; assertion: string | undefined }> = [];
let proxyNodeId: number;
let pilotNodeId: number;
let otherNodeId: number;
const cookies = new Map<string, string>();
const userIds = new Map<string, number>();

async function makeUser(name: string, role: 'viewer' | 'deployer' | 'auditor' | 'admin' | 'node-admin'): Promise<void> {
  const { DatabaseService } = await import('../services/DatabaseService');
  const db = DatabaseService.getInstance();
  const id = db.addUser({ username: name, password_hash: await bcrypt.hash('password123', 1), role });
  const row = db.getUserByUsername(name)!;
  userIds.set(name, id);
  cookies.set(name, `${COOKIE_NAME}=${signTestSession({ username: name, role, tv: row.token_version }, TEST_JWT_SECRET, { expiresIn: '5m' })}`);
}

async function grant(user: string, role: 'node-admin' | 'deployer' | 'viewer' | 'admin', nodeId: number): Promise<void> {
  const { DatabaseService } = await import('../services/DatabaseService');
  DatabaseService.getInstance().addRoleAssignment({
    user_id: userIds.get(user)!, role, resource_type: 'node', resource_id: String(nodeId),
  });
}

/**
 * The claims of the one verification hop made, from an assertion checked the way
 * the node checks it: signed by this hub, for that node, over the bytes sent. A
 * hop without one is refused by a real node, whatever role it forwards.
 */
async function verificationClaims(nodeId: number): Promise<OperatorAssertionClaims> {
  const { DatabaseService } = await import('../services/DatabaseService');
  const { HubOperatorKeyService } = await import('../services/operatorAssertion/hubKey');
  const { verifyOperatorAssertionSignature, checkAssertionLifetime } = await import('../services/operatorAssertion/assertion');
  expect(hops).toHaveLength(1);
  expect(hops[0].assertion).toBeDefined();
  const key = HubOperatorKeyService.getInstance().getActivePublicKey();
  const { claims } = verifyOperatorAssertionSignature(hops[0].assertion!, (kid) => (
    kid === key.kid ? { kid, publicKeyPem: key.publicKeyPem, hubInstanceId: key.instanceId, activatedAt: key.activatedAt } : null
  ));
  checkAssertionLifetime(claims);
  expect(claims).toMatchObject({
    aud: DatabaseService.getInstance().getNode(nodeId)!.operator_installation_id,
    role: hops[0].role,
    htm: 'POST',
    htu: VERIFY,
    body_rule: 'sha256',
    body_sha256: crypto.createHash('sha256').update('{}').digest('hex'),
  });
  return claims;
}

beforeAll(async () => {
  tmpDir = await setupTestDb();
  ({ app } = await import('../index'));
  const { DatabaseService } = await import('../services/DatabaseService');
  const { LicenseService } = await import('../services/LicenseService');
  vi.spyOn(LicenseService.getInstance(), 'getTier').mockReturnValue('paid');
  const db = DatabaseService.getInstance();

  server = http.createServer((req, res) => {
    if (req.url?.startsWith('/api/meta')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ version: '0.99.0', capabilities: ['cross-node-rbac', 'operator-sessions-v1', 'operator-assertion-v1'] }));
      return;
    }
    hops.push({ method: req.method ?? '', url: req.url ?? '', role: req.headers[PROXY_ROLE_HEADER] as string | undefined,
      assertion: req.headers[OPERATOR_ASSERTION_HEADER] as string | undefined });
    res.writeHead(202, { 'Content-Type': 'application/json' });
    res.end('{}');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as import('net').AddressInfo).port;

  proxyNodeId = db.addNode({
    name: 'relay-grant-proxy', type: 'remote', mode: 'proxy', compose_dir: '/tmp', is_default: false,
    api_url: `http://127.0.0.1:${port}`, api_token: 't',
  });
  pilotNodeId = db.addNode({
    name: 'relay-grant-pilot', type: 'remote', mode: 'pilot_agent', compose_dir: '/tmp', is_default: false, api_url: '', api_token: '',
  });
  otherNodeId = db.addNode({
    name: 'relay-grant-other', type: 'remote', mode: 'proxy', compose_dir: '/tmp', is_default: false,
    api_url: `http://127.0.0.1:${port}`, api_token: 't',
  });
  // A node with no bound identity is never sent an assertion.
  for (const id of [proxyNodeId, pilotNodeId, otherNodeId]) db.bindNodeOperatorIdentity(id, crypto.randomUUID());
  const { NodeRegistry } = await import('../services/NodeRegistry');
  const registry = NodeRegistry.getInstance();
  const original = registry.getProxyTarget.bind(registry);
  vi.spyOn(registry, 'getProxyTarget').mockImplementation((nid: number) => (
    nid === pilotNodeId ? { apiUrl: `http://127.0.0.1:${port}`, apiToken: '', trustedLoopback: true } : original(nid)
  ));

  await makeUser('relay-viewer', 'viewer');
  await makeUser('relay-deployer', 'deployer');
  await makeUser('relay-auditor', 'auditor');
  await makeUser('relay-global-admin', 'admin');
  await makeUser('relay-global-node-admin', 'node-admin');
});

afterAll(async () => {
  vi.restoreAllMocks();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  cleanupTestDb(tmpDir);
});

beforeEach(async () => {
  hops = [];
  const { DatabaseService } = await import('../services/DatabaseService');
  for (const id of userIds.values()) DatabaseService.getInstance().deleteRoleAssignmentsByUser(id);
});

const VERIFY = '/api/recovery/points/p1/verify';

// One write that needs a person session and one that keeps the existing
// permission, because the overwrite preview writes nothing.
const MUTATIONS: Array<[string, string]> = [
  ['verify', VERIFY],
  ['overwrite preview', '/api/recovery/points/p1/overwrite/preview'],
];

describe('a node grant on a relayed recovery call', () => {
  for (const [label, nodeKey] of [['direct proxy', 'proxy'], ['Pilot', 'pilot']] as const) {
    const nodeId = () => (nodeKey === 'proxy' ? proxyNodeId : pilotNodeId);

    for (const [call, path] of MUTATIONS) {
      it(`over ${label}: forwards a ${call} from a viewer with a node-admin grant on that node as node-admin`, async () => {
        await grant('relay-viewer', 'node-admin', nodeId());
        const res = await request(app).post(path).set('Cookie', cookies.get('relay-viewer')!)
          .set('x-node-id', String(nodeId())).send({});
        expect(res.status).toBe(202);
        expect(hops.find((h) => h.url.startsWith(path))?.role).toBe('node-admin');
        if (path === VERIFY) expect((await verificationClaims(nodeId())).username).toBe('relay-viewer');
      });
    }

    it(`over ${label}: forwards a Node Admin grant held by a deployer and an auditor the same way`, async () => {
      for (const user of ['relay-deployer', 'relay-auditor']) {
        await grant(user, 'node-admin', nodeId());
        hops = [];
        const res = await request(app).post(VERIFY).set('Cookie', cookies.get(user)!)
          .set('x-node-id', String(nodeId())).send({});
        expect(res.status).toBe(202);
        expect((await verificationClaims(nodeId())).role).toBe('node-admin');
      }
    });

    it(`over ${label}: forwards the user's own role when the grant carries no edit access`, async () => {
      await grant('relay-viewer', 'deployer', nodeId());
      const res = await request(app).post(VERIFY).set('Cookie', cookies.get('relay-viewer')!)
        .set('x-node-id', String(nodeId())).send({});
      expect(res.status).toBe(202);
      expect((await verificationClaims(nodeId())).role).toBe('viewer');
    });

    it(`over ${label}: forwards the user's own role without a grant`, async () => {
      const res = await request(app).post(VERIFY).set('Cookie', cookies.get('relay-viewer')!)
        .set('x-node-id', String(nodeId())).send({});
      expect(res.status).toBe(202);
      expect((await verificationClaims(nodeId())).role).toBe('viewer');
    });

    it(`over ${label}: reads are never elevated`, async () => {
      await grant('relay-viewer', 'node-admin', nodeId());
      const res = await request(app).get('/api/recovery/storage').set('Cookie', cookies.get('relay-viewer')!)
        .set('x-node-id', String(nodeId()));
      expect(res.status).toBe(202);
      expect(hops.find((h) => h.url.startsWith('/api/recovery/storage'))?.role).toBe('viewer');
    });
  }

  it('forwards a node-scoped Admin grant as node-admin, never as admin', async () => {
    await grant('relay-viewer', 'admin', proxyNodeId);
    const res = await request(app).post(VERIFY).set('Cookie', cookies.get('relay-viewer')!)
      .set('x-node-id', String(proxyNodeId)).send({});
    expect(res.status).toBe(202);
    expect((await verificationClaims(proxyNodeId)).role).toBe('node-admin');
  });

  it('forwards a hub admin and a global node-admin as themselves on the repository call', async () => {
    for (const role of ['admin', 'node-admin'] as const) {
      hops = [];
      const res = await request(app).post(VERIFY).set('Cookie', cookies.get(`relay-global-${role}`)!)
        .set('x-node-id', String(proxyNodeId)).send({});
      expect(res.status, role).toBe(202);
      expect((await verificationClaims(proxyNodeId)).role, role).toBe(role);
    }
  });

  it.each([['direct proxy', () => proxyNodeId], ['Pilot', () => pilotNodeId]] as const)(
    'over %s: signs a verification as the person, with the role their node grant carries',
    async (_label, nodeId) => {
      await grant('relay-viewer', 'node-admin', nodeId());
      const login = await request(app).post('/api/auth/login').send({ username: 'relay-viewer', password: 'password123' });
      const res = await request(app).post(VERIFY).set('Cookie', login.headers['set-cookie'])
        .set('x-node-id', String(nodeId())).send({});

      expect(res.status).toBe(202);
      const claims = await verificationClaims(nodeId());
      expect(claims).toMatchObject({ username: 'relay-viewer', role: 'node-admin' });
      // A version 1 assertion is a person's session and carries no token.
      expect(claims.cred).toBeUndefined();
      expect(claims.token_id).toBeUndefined();
    },
  );

  it('does not carry a grant on another node to this one', async () => {
    await grant('relay-viewer', 'node-admin', otherNodeId);
    const res = await request(app).post(VERIFY).set('Cookie', cookies.get('relay-viewer')!)
      .set('x-node-id', String(proxyNodeId)).send({});
    expect(res.status).toBe(202);
    expect((await verificationClaims(proxyNodeId)).role).toBe('viewer');
  });

  it('does not let a client choose the forwarded role', async () => {
    const res = await request(app).post(VERIFY).set('Cookie', cookies.get('relay-viewer')!)
      .set('x-node-id', String(proxyNodeId)).set(PROXY_ROLE_HEADER, 'node-admin').send({});
    expect(res.status).toBe(202);
    expect(hops).toHaveLength(1);
    expect(hops[0].role).toBe('viewer');
    // A caller that sends its own role header is never signed for, so a real node
    // refuses this hop.
    expect(hops[0].assertion).toBeUndefined();
  });
});
