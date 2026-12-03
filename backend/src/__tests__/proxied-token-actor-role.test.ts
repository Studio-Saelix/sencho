/**
 * A node can be added with an API token as its node credential. Requests the hub
 * relays for a user then authenticate as that token, and the actor role the hub
 * names narrows it: a relayed request never carries more than the user it is
 * relayed for, and never more than the token itself. The same app serves as hub
 * and receiving node, so both ends of each hop are real.
 */
import './helpers/allowLoopbackTargets';
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import http from 'http';
import type { AddressInfo } from 'net';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import WebSocket from 'ws';
import { setupTestDb, cleanupTestDb, TEST_JWT_SECRET } from './helpers/setupTestDb';
import { createTestApiToken, unbackedApiToken } from './helpers/apiTokenTestHelper';
import {
  PROXY_ROLE_HEADER,
  PROXY_SCOPED_STACK_ACTIONS_HEADER,
  PROXY_SCOPED_STACK_NAME_HEADER,
} from '../services/license-headers';
import type { UserRole } from '../services/DatabaseService';

type Scope = 'read-only' | 'deploy-only' | 'full-admin';

const STACK = 'relay-stack';
const ADMIN_ONLY = '/api/gitops-metrics';
const NODE_MANAGE = '/api/git-sources/polling';
// A stack:deploy action that moves no image, so the hop is the only exchange.
const STOP = `/api/stacks/${STACK}/stop`;
const READ = '/api/stacks';

let tmpDir: string;
let app: import('express').Express;
let server: http.Server;
let port: number;
let DatabaseService: typeof import('../services/DatabaseService').DatabaseService;

/** A node whose stored credential is a full-admin token of an admin. */
let tokenNode: { id: number; credential: string };
/** A node whose stored credential is a read-only token of an admin. */
let readOnlyNode: { id: number; credential: string };
/** A node added the documented way, with a node token. */
let nodeTokenNode: { id: number; credential: string };

/** Headers of each hop the receiving side saw, newest last. */
let hops: http.IncomingHttpHeaders[] = [];

let seq = 0;

function seedUser(role: UserRole): { id: number; session: string } {
  const db = DatabaseService.getInstance();
  const username = `relay-${role}-${++seq}`;
  const id = db.addUser({ username, password_hash: 'unused', role });
  const session = jwt.sign({ username, role, tv: db.getUser(id)!.token_version }, TEST_JWT_SECRET, { expiresIn: '5m' });
  return { id, session };
}

/** Mint a token while its owner is an admin, then move the owner to `ownerRole`. */
function token(scope: Scope, ownerRole: UserRole = 'admin'): string {
  const owner = seedUser('admin');
  const raw = createTestApiToken({ db: DatabaseService, scope, userId: owner.id });
  DatabaseService.getInstance().updateUser(owner.id, { role: ownerRole });
  return raw;
}

const bearer = (value: string) => ({ Authorization: `Bearer ${value}` });

/** A request straight to the receiving node, optionally naming an actor role. */
function direct(method: 'get' | 'post', path: string, credential: string, actorRole?: string) {
  const pending = request(app)[method](path).set(bearer(credential));
  return actorRole === undefined ? pending : pending.set(PROXY_ROLE_HEADER, actorRole);
}

/** A request a signed-in hub user sends at a remote node. */
function relayed(method: 'get' | 'post', path: string, session: string, nodeId: number) {
  return request(app)[method](path).set(bearer(session)).set('x-node-id', String(nodeId));
}

function upgradeStatus(credential: string, path: string, headers: Record<string, string> = {}): Promise<number> {
  return new Promise<number>((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`, { headers: { ...bearer(credential), ...headers } });
    ws.on('unexpected-response', (_req, res) => { ws.terminate(); resolve(res.statusCode ?? 0); });
    ws.on('open', () => { ws.terminate(); resolve(101); });
    ws.on('error', () => resolve(0));
  });
}

beforeAll(async () => {
  tmpDir = await setupTestDb();
  ({ DatabaseService } = await import('../services/DatabaseService'));
  ({ app, server } = await import('../index'));
  const record = (req: http.IncomingMessage): void => {
    const credentials = [tokenNode, readOnlyNode, nodeTokenNode].map((n) => `Bearer ${n?.credential}`);
    if (req.url?.startsWith('/api/meta')) return;
    if (!req.url?.includes('nodeId=') && !req.headers['x-node-id'] && credentials.includes(req.headers.authorization ?? '')) {
      hops.push({ ...req.headers });
    }
  };
  server.prependListener('request', record);
  server.prependListener('upgrade', record);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;

  const addNode = (name: string, credential: string) => ({
    credential,
    id: DatabaseService.getInstance().addNode({
      name, type: 'remote', mode: 'proxy', compose_dir: '/tmp', is_default: false,
      api_url: `http://127.0.0.1:${port}`, api_token: credential,
    }),
  });
  tokenNode = addNode('relay-token-node', token('full-admin'));
  readOnlyNode = addNode('relay-read-only-node', token('read-only'));
  nodeTokenNode = addNode('relay-node-token-node', jwt.sign({ scope: 'node_proxy' }, TEST_JWT_SECRET, { expiresIn: '10m' }));
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  cleanupTestDb(tmpDir);
});

beforeEach(() => {
  hops = [];
});

describe('HTTP relayed to a node with an API token credential', () => {
  it('gives a relayed admin the admin route', async () => {
    expect((await relayed('get', ADMIN_ONLY, seedUser('admin').session, tokenNode.id)).status).toBe(200);
    expect(hops.at(-1)?.[PROXY_ROLE_HEADER]).toBe('admin');
  });

  it('holds a relayed viewer to viewer access', async () => {
    const { session } = seedUser('viewer');
    expect((await relayed('get', READ, session, tokenNode.id)).status).toBe(200);
    expect((await relayed('get', ADMIN_ONLY, session, tokenNode.id)).status).toBe(403);
    expect((await relayed('get', NODE_MANAGE, session, tokenNode.id)).status).toBe(403);
  });

  it('holds a relayed node-admin to node-admin access', async () => {
    const { session } = seedUser('node-admin');
    expect((await relayed('get', NODE_MANAGE, session, tokenNode.id)).status).toBe(200);
    expect((await relayed('get', ADMIN_ONLY, session, tokenNode.id)).status).toBe(403);
  });

  it('lets a relayed deployer run stack lifecycle actions and nothing wider', async () => {
    const { session } = seedUser('deployer');
    expect([401, 403]).not.toContain((await relayed('post', STOP, session, tokenNode.id)).status);
    expect((await relayed('get', ADMIN_ONLY, session, tokenNode.id)).status).toBe(403);
  });

  it('refuses a relayed role that does not fit the token', async () => {
    const res = await relayed('get', READ, seedUser('deployer').session, readOnlyNode.id);
    expect(res.status).toBe(401);
    // Marked as the node's answer, so the hub session is not treated as expired.
    expect(res.headers['x-sencho-proxy']).toBe('1');
  });

  it('does not let relayed stack evidence widen the token, while a node token still honours it', async () => {
    const user = seedUser('viewer');
    for (const node of [tokenNode, nodeTokenNode]) {
      DatabaseService.getInstance().addRoleAssignment({
        user_id: user.id, role: 'deployer', resource_type: 'stack', resource_id: STACK, node_id: node.id,
      });
    }

    expect((await relayed('post', STOP, user.session, tokenNode.id)).status).toBe(403);
    expect(hops.at(-1)?.[PROXY_SCOPED_STACK_ACTIONS_HEADER]).toContain('stack:deploy');
    expect([401, 403]).not.toContain((await relayed('post', STOP, user.session, nodeTokenNode.id)).status);
  });
});

describe('an API token presented directly to a node', () => {
  it('keeps its own access when no actor role is named', async () => {
    expect((await direct('get', ADMIN_ONLY, token('full-admin'))).status).toBe(200);
    expect((await direct('get', ADMIN_ONLY, token('full-admin', 'viewer'))).status).toBe(403);
    expect((await direct('get', NODE_MANAGE, token('full-admin', 'node-admin'))).status).toBe(200);
  });

  it('is narrowed by a named role', async () => {
    const credential = token('full-admin');
    expect((await direct('get', ADMIN_ONLY, credential, 'admin')).status).toBe(200);
    expect((await direct('get', ADMIN_ONLY, credential, 'viewer')).status).toBe(403);
    expect((await direct('get', NODE_MANAGE, credential, 'node-admin')).status).toBe(200);
    expect((await direct('post', STOP, credential, 'auditor')).status).toBe(403);
  });

  it.each([
    ['full-admin', 'node-admin'],
    ['read-only', 'admin'],
  ] as const)('is never widened: a %s token of a %s owner named admin', async (scope, ownerRole) => {
    expect((await direct('get', ADMIN_ONLY, token(scope, ownerRole), 'admin')).status).toBe(403);
  });

  it.each([
    ['full-admin', 'admin', 'superuser'],
    ['full-admin', 'admin', ''],
    ['full-admin', 'admin', 'admin, admin'],
    ['full-admin', 'deployer', 'viewer'],
    ['deploy-only', 'admin', 'viewer'],
    ['read-only', 'admin', 'deployer'],
  ] as const)('is refused: a %s token of a %s owner named %j', async (scope, ownerRole, actorRole) => {
    const invalid = await direct('get', READ, unbackedApiToken());
    const res = await direct('get', READ, token(scope, ownerRole), actorRole);
    expect(res.status).toBe(401);
    expect(res.body).toEqual(invalid.body);
  });

  it.each([undefined, 'viewer'])('gains nothing from stack evidence with actor role %s', async (actorRole) => {
    const res = await direct('post', STOP, token('full-admin', 'viewer'), actorRole)
      .set(PROXY_SCOPED_STACK_NAME_HEADER, STACK)
      .set(PROXY_SCOPED_STACK_ACTIONS_HEADER, 'stack:deploy');
    expect(res.status).toBe(403);
  });
});

describe('WebSocket upgrade with an API token and an actor role', () => {
  it('opens the exec socket without a named role or with admin', async () => {
    expect(await upgradeStatus(token('full-admin'), '/ws')).toBe(101);
    expect(await upgradeStatus(token('full-admin'), '/ws', { [PROXY_ROLE_HEADER]: 'admin' })).toBe(101);
  });

  it.each(['viewer', 'node-admin', 'deployer', 'auditor'])('keeps admin sockets closed when named %s', async (role) => {
    const credential = token('full-admin');
    const headers = { [PROXY_ROLE_HEADER]: role };
    expect(await upgradeStatus(credential, '/ws', headers)).toBe(403);
    expect(await upgradeStatus(credential, '/api/mesh/proxy-tunnel', headers)).toBe(403);
    expect(await upgradeStatus(credential, '/ws/notifications', headers)).toBe(101);
  });

  it('refuses an unrecognised or incompatible role', async () => {
    expect(await upgradeStatus(token('full-admin'), '/ws/notifications', { [PROXY_ROLE_HEADER]: 'superuser' })).toBe(401);
    expect(await upgradeStatus(token('read-only'), '/ws/notifications', { [PROXY_ROLE_HEADER]: 'deployer' })).toBe(401);
  });
});

describe('WebSocket relayed to a node', () => {
  const stream = (nodeId: number) => `/ws/notifications?nodeId=${nodeId}`;

  it.each(['admin', 'viewer', 'deployer'] as const)('names the signed-in %s role on the hop', async (role) => {
    expect(await upgradeStatus(seedUser(role).session, stream(tokenNode.id))).toBe(101);
    expect(hops.at(-1)?.[PROXY_ROLE_HEADER]).toBe(role);
  });

  it('replaces a role the caller supplied', async () => {
    expect(await upgradeStatus(seedUser('viewer').session, stream(tokenNode.id), { [PROXY_ROLE_HEADER]: 'admin' })).toBe(101);
    expect(hops.at(-1)?.[PROXY_ROLE_HEADER]).toBe('viewer');
  });

  it('names the resolved role of a hub API token', async () => {
    expect(await upgradeStatus(token('read-only'), stream(tokenNode.id))).toBe(101);
    expect(hops.at(-1)?.[PROXY_ROLE_HEADER]).toBe('viewer');
  });

  it('keeps the role a machine caller named, and adds none otherwise', async () => {
    const machine = jwt.sign({ scope: 'node_proxy' }, TEST_JWT_SECRET, { expiresIn: '1m' });
    expect(await upgradeStatus(machine, stream(tokenNode.id), { [PROXY_ROLE_HEADER]: 'viewer' })).toBe(101);
    expect(hops.at(-1)?.[PROXY_ROLE_HEADER]).toBe('viewer');
    expect(await upgradeStatus(machine, stream(tokenNode.id))).toBe(101);
    expect(hops.at(-1)?.[PROXY_ROLE_HEADER]).toBeUndefined();
  });

  it('does not open a stream for a role that does not fit the node token credential', async () => {
    expect(await upgradeStatus(seedUser('deployer').session, stream(readOnlyNode.id))).not.toBe(101);
    expect(await upgradeStatus(seedUser('viewer').session, stream(readOnlyNode.id))).toBe(101);
  });
});
