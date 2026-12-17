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
import { signTestSession } from './helpers/sessionToken';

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

/** A node running a build that enforces proxied roles for node tokens only. */
let olderBuild: http.Server;
let olderTokenNode: number;
let olderNodeTokenNode: number;
/** What reached the older build besides its metadata. */
let olderRequests: string[] = [];

let seq = 0;

function seedUser(role: UserRole): { id: number; session: string } {
  const db = DatabaseService.getInstance();
  const username = `relay-${role}-${++seq}`;
  const id = db.addUser({ username, password_hash: 'unused', role });
  const session = signTestSession({ username, role, tv: db.getUser(id)!.token_version }, TEST_JWT_SECRET, { expiresIn: '5m' });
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

/** The request passed every permission gate: the answer is the handler's own, for a stack that does not exist. */
function expectStackHandlerAnswer(res: { status: number; body: unknown }): void {
  expect({ status: res.status, body: res.body }).toEqual({ status: 404, body: { error: 'Stack not found' } });
}

/** A request straight to the receiving node, optionally naming an actor role. */
function direct(method: 'get' | 'post', path: string, credential: string, actorRole?: string) {
  const pending = request(app)[method](path).set(bearer(credential));
  return actorRole === undefined ? pending : pending.set(PROXY_ROLE_HEADER, actorRole);
}

/** A request a signed-in hub user sends at a remote node. */
function relayed(method: 'get' | 'post' | 'patch', path: string, session: string, nodeId: number) {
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

  olderBuild = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (req.url?.startsWith('/api/meta')) {
      res.end(JSON.stringify({ version: '0.98.4', capabilities: ['cross-node-rbac', 'scoped-stack-auth-evidence', 'operator-sessions-v1'] }));
      return;
    }
    olderRequests.push(`${req.method} ${req.url}`);
    res.end('[]');
  });
  olderBuild.on('upgrade', (req, socket) => {
    olderRequests.push(`UPGRADE ${req.url}`);
    socket.end('HTTP/1.1 418 Reached\r\nConnection: close\r\n\r\n');
  });
  await new Promise<void>((resolve) => olderBuild.listen(0, '127.0.0.1', resolve));
  const addOlder = (name: string, credential: string) => DatabaseService.getInstance().addNode({
    name, type: 'remote', mode: 'proxy', compose_dir: '/tmp', is_default: false,
    api_url: `http://127.0.0.1:${(olderBuild.address() as AddressInfo).port}`, api_token: credential,
  });
  olderTokenNode = addOlder('relay-older-token-node', token('full-admin'));
  olderNodeTokenNode = addOlder('relay-older-node-token-node', jwt.sign({ scope: 'node_proxy' }, TEST_JWT_SECRET, { expiresIn: '10m' }));
});

afterAll(async () => {
  for (const each of [server, olderBuild]) {
    each.closeAllConnections();
    await new Promise<void>((resolve) => each.close(() => resolve()));
  }
  cleanupTestDb(tmpDir);
});

beforeEach(() => {
  hops = [];
  olderRequests = [];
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
    expectStackHandlerAnswer(await relayed('post', STOP, session, tokenNode.id));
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
    expectStackHandlerAnswer(await relayed('post', STOP, user.session, nodeTokenNode.id));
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
    expect(await upgradeStatus(seedUser('deployer').session, stream(readOnlyNode.id))).toBe(401);
    // The node saw that role and refused it.
    expect(hops.at(-1)?.[PROXY_ROLE_HEADER]).toBe('deployer');
    expect(await upgradeStatus(seedUser('viewer').session, stream(readOnlyNode.id))).toBe(101);
  });

  it.each(['', 'superuser', 'viewer, viewer'])('refuses a machine caller that names %j as its role', async (named) => {
    const machine = jwt.sign({ scope: 'node_proxy' }, TEST_JWT_SECRET, { expiresIn: '1m' });
    for (const node of [tokenNode, nodeTokenNode]) {
      expect(await upgradeStatus(machine, stream(node.id), { [PROXY_ROLE_HEADER]: named })).toBe(401);
    }
    expect(hops).toEqual([]);
  });

  it('refuses a credential that is neither a user nor a role-free caller', async () => {
    const other = jwt.sign({ scope: 'unlisted_scope' }, TEST_JWT_SECRET, { expiresIn: '1m' });
    expect(await upgradeStatus(other, stream(tokenNode.id))).toBe(403);
    expect(hops).toEqual([]);
  });
});

describe('a node-level role assignment of the user', () => {
  /** A viewer who holds node-admin on exactly this node. */
  function nodeAdminOn(nodeId: number): string {
    const user = seedUser('viewer');
    DatabaseService.getInstance().addRoleAssignment({
      user_id: user.id, role: 'node-admin', resource_type: 'node', resource_id: String(nodeId),
    });
    return user.session;
  }
  const writeSetting = (session: string, nodeId: number, value: string) =>
    relayed('patch', '/api/settings', session, nodeId).send({ host_cpu_limit: value });
  const setting = () => DatabaseService.getInstance().getGlobalSettings().host_cpu_limit;

  it('is relayed as the role and still refused without a local user session', async () => {
    const res = await writeSetting(nodeAdminOn(tokenNode.id), tokenNode.id, '71');
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('SESSION_REQUIRED');
    expect(hops.at(-1)?.[PROXY_ROLE_HEADER]).toBe('node-admin');
    expect(setting()).not.toBe('71');
  });

  it('never takes the token beyond its scope', async () => {
    const res = await writeSetting(nodeAdminOn(readOnlyNode.id), readOnlyNode.id, '72');
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('SCOPE_DENIED');
    expect(hops.at(-1)?.[PROXY_ROLE_HEADER]).toBe('node-admin');
    expect(setting()).not.toBe('72');
  });

  it('refuses a relayed settings write before the owner role is considered', async () => {
    const credential = token('full-admin', 'deployer');
    const nodeId = DatabaseService.getInstance().addNode({
      name: 'relay-capped-node', type: 'remote', mode: 'proxy', compose_dir: '/tmp', is_default: false,
      api_url: `http://127.0.0.1:${port}`, api_token: credential,
    });
    const res = await writeSetting(nodeAdminOn(nodeId), nodeId, '73');
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('SESSION_REQUIRED');
    expect(setting()).not.toBe('73');
  });
});

describe('a node with an API token credential that cannot apply the relayed role', () => {
  const stream = (nodeId: number) => `/ws/notifications?nodeId=${nodeId}`;
  const machineToken = () => jwt.sign({ scope: 'node_proxy' }, TEST_JWT_SECRET, { expiresIn: '1m' });

  it.each(['viewer', 'deployer', 'node-admin', 'auditor'] as const)('receives no HTTP request from a %s', async (role) => {
    const res = await relayed('get', READ, seedUser(role).session, olderTokenNode);
    expect(res.status).toBe(403);
    expect(res.body.error).toMatch(/Upgrade it/);
    expect(res.headers['x-sencho-read-failure']).toBe('upgrade-required');
    expect(olderRequests).toEqual([]);
  });

  it('receives no request relying on a node-level assignment', async () => {
    const user = seedUser('viewer');
    DatabaseService.getInstance().addRoleAssignment({
      user_id: user.id, role: 'node-admin', resource_type: 'node', resource_id: String(olderTokenNode),
    });
    const res = await relayed('patch', '/api/settings', user.session, olderTokenNode).send({ host_cpu_limit: '74' });
    expect(res.status).toBe(403);
    expect(olderRequests).toEqual([]);
  });

  it('receives no request from a narrower hub API token', async () => {
    expect((await direct('get', READ, token('read-only')).set('x-node-id', String(olderTokenNode))).status).toBe(403);
    expect(olderRequests).toEqual([]);
  });

  it('still serves an admin, and non-admins on a node token node', async () => {
    expect((await relayed('get', READ, seedUser('admin').session, olderTokenNode)).status).toBe(200);
    expect((await relayed('get', READ, seedUser('viewer').session, olderNodeTokenNode)).status).toBe(200);
    expect(olderRequests).toHaveLength(2);
  });

  it('receives no WebSocket relayed for a narrower role', async () => {
    expect(await upgradeStatus(seedUser('viewer').session, stream(olderTokenNode))).toBe(403);
    expect(await upgradeStatus(token('read-only'), stream(olderTokenNode))).toBe(403);
    expect(await upgradeStatus(machineToken(), stream(olderTokenNode), { [PROXY_ROLE_HEADER]: 'viewer' })).toBe(403);
    expect(olderRequests).toEqual([]);
  });

  it('still receives WebSockets relayed for an admin, a role-free machine caller, or on a node token node', async () => {
    expect(await upgradeStatus(seedUser('admin').session, stream(olderTokenNode))).toBe(418);
    expect(await upgradeStatus(machineToken(), stream(olderTokenNode))).toBe(418);
    expect(await upgradeStatus(seedUser('viewer').session, stream(olderNodeTokenNode))).toBe(418);
    expect(olderRequests).toHaveLength(3);
  });

  it('receives a rollout restore only when it is asked as admin', async () => {
    const { restoreTargetToGeneration } = await import('../services/gitops/rolloutRecovery');
    const restore = (role: string) => restoreTargetToGeneration({
      app: {} as Parameters<typeof restoreTargetToGeneration>[0]['app'],
      stackName: STACK, nodeId: olderTokenNode, generationId: 'generation', actor: 'relay-user', role, scopedActions: [],
    });

    expect(await restore('deployer')).toMatchObject({ ok: false, failureClass: 'pre_mutation' });
    expect(olderRequests).toEqual([]);
    await restore('admin');
    expect(olderRequests).toEqual([`POST /api/stacks/${STACK}/rollback`]);
  });
});

const OLDER = ['cross-node-rbac', 'scoped-stack-auth-evidence'];
const CAPABLE = [...OLDER, 'api-token-actor-role'];

interface StandIn {
  url: string;
  /** What reached the node besides its metadata. */
  requests: string[];
  authorizations: Array<string | undefined>;
  metaCalls: number;
}

describe('what the hub verifies is the exact target of the hop', () => {
  const servers: http.Server[] = [];
  const stream = (nodeId: number) => `/ws/notifications?nodeId=${nodeId}`;

  afterAll(async () => {
    for (const each of servers) {
      each.closeAllConnections();
      await new Promise<void>((resolve) => each.close(() => resolve()));
    }
  });

  /** A node stand-in. `onMeta` runs before each metadata answer and may delay it or turn it into a failure. */
  async function standIn(
    capabilities: string[], onMeta: (call: number) => void | Promise<void> | number = () => undefined,
  ): Promise<StandIn> {
    const node: StandIn = { url: '', requests: [], authorizations: [], metaCalls: 0 };
    const answer = http.createServer(async (req, res) => {
      if (req.url?.startsWith('/api/meta')) {
        const status = await onMeta(++node.metaCalls);
        res.writeHead(typeof status === 'number' ? status : 200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ version: '0.98.4', capabilities }));
        return;
      }
      node.requests.push(`${req.method} ${req.url}`);
      node.authorizations.push(req.headers.authorization);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('[]');
    });
    answer.on('upgrade', (req, socket) => {
      node.requests.push(`UPGRADE ${req.url}`);
      socket.end('HTTP/1.1 418 Reached\r\nConnection: close\r\n\r\n');
    });
    servers.push(answer);
    await new Promise<void>((resolve) => answer.listen(0, '127.0.0.1', resolve));
    node.url = `http://127.0.0.1:${(answer.address() as AddressInfo).port}`;
    return node;
  }

  function addNode(url: string, credential: string): number {
    return DatabaseService.getInstance().addNode({
      name: `relay-exact-${++seq}`, type: 'remote', mode: 'proxy', compose_dir: '/tmp', is_default: false,
      api_url: url, api_token: credential,
    });
  }

  const point = (nodeId: number, url: string) => DatabaseService.getInstance().updateNode(nodeId, { api_url: url });

  async function restore(nodeId: number, role: string) {
    const { restoreTargetToGeneration } = await import('../services/gitops/rolloutRecovery');
    return restoreTargetToGeneration({
      app: {} as Parameters<typeof restoreTargetToGeneration>[0]['app'],
      stackName: STACK, nodeId, generationId: 'generation', actor: 'relay-user', role, scopedActions: [],
    });
  }

  function gate(): { opened: Promise<void>; open: () => void } {
    let open: () => void = () => undefined;
    const opened = new Promise<void>((resolve) => { open = resolve; });
    return { opened, open };
  }

  const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 150));
  const until = async (done: () => boolean) => {
    for (let tries = 0; !done(); tries += 1) {
      if (tries > 200) throw new Error('condition never became true');
      await new Promise<void>((resolve) => setTimeout(resolve, 10));
    }
  };

  it('asks the target an HTTP request was bound to, even if the node is edited meanwhile', async () => {
    const capable = await standIn(CAPABLE);
    let nodeId = 0;
    const older = await standIn(OLDER, (call) => { if (call === 1) point(nodeId, capable.url); });
    nodeId = addNode(older.url, token('full-admin'));

    const res = await relayed('get', READ, seedUser('viewer').session, nodeId);

    expect(res.status).toBe(403);
    expect(older.requests).toEqual([]);
    expect(capable.requests).toEqual([]);
  });

  it('does not let an HTTP request share the answer about a previous target', async () => {
    const held = gate();
    const capable = await standIn(CAPABLE, (call) => (call === 2 ? held.opened : undefined));
    const older = await standIn(OLDER);
    const nodeId = addNode(capable.url, token('full-admin'));

    const first = relayed('get', READ, seedUser('viewer').session, nodeId).then((res) => res.status);
    await until(() => capable.metaCalls === 2);
    point(nodeId, older.url);
    const second = relayed('get', READ, seedUser('viewer').session, nodeId).then((res) => res.status);
    await settle();
    held.open();

    expect(await second).toBe(403);
    expect(await first).toBe(200);
    expect(older.requests).toEqual([]);
  });

  it.each(['WebSocket', 'rollout restore'] as const)('does not let a %s share the answer about a previous target', async (kind) => {
    const held = gate();
    const capable = await standIn(CAPABLE, (call) => (call === 1 ? held.opened : undefined));
    const older = await standIn(OLDER);
    const nodeId = addNode(capable.url, token('full-admin'));

    const first = upgradeStatus(seedUser('viewer').session, stream(nodeId));
    await until(() => capable.metaCalls === 1);
    point(nodeId, older.url);
    const second: Promise<unknown> = kind === 'WebSocket'
      ? upgradeStatus(seedUser('viewer').session, stream(nodeId))
      : restore(nodeId, 'viewer').then((outcome) => outcome.ok);
    await settle();
    held.open();

    expect(await second).toBe(kind === 'WebSocket' ? 403 : false);
    expect(await first).toBe(418);
    expect(older.requests).toEqual([]);
  });

  describe.each([' ', '\t', ' \t '])('a saved credential followed by %j', (padding) => {
    /** Written around the storage normalization, as an earlier build could have saved it. */
    async function olderWithSavedPadding(): Promise<{ node: StandIn; nodeId: number; credential: string }> {
      const { CryptoService } = await import('../services/CryptoService');
      const node = await standIn(OLDER);
      const credential = token('full-admin');
      const nodeId = addNode(node.url, credential);
      DatabaseService.getInstance().getDb().prepare('UPDATE nodes SET api_token = ? WHERE id = ?')
        .run(CryptoService.getInstance().encrypt(`${credential}${padding}`), nodeId);
      return { node, nodeId, credential };
    }

    it('is still recognised as an API token on every transport', async () => {
      const { node, nodeId } = await olderWithSavedPadding();
      expect((await relayed('get', READ, seedUser('viewer').session, nodeId)).status).toBe(403);
      expect(await upgradeStatus(seedUser('viewer').session, stream(nodeId))).toBe(403);
      expect((await restore(nodeId, 'deployer')).ok).toBe(false);
      expect(node.requests).toEqual([]);
    });

    it('goes on the wire in the form that was classified', async () => {
      const { node, nodeId, credential } = await olderWithSavedPadding();
      expect((await relayed('get', READ, seedUser('admin').session, nodeId)).status).toBe(200);
      expect(node.authorizations).toEqual([`Bearer ${credential}`]);
      expect(DatabaseService.getInstance().getNode(nodeId)?.api_token).toBe(credential);
    });
  });

  it('classifies a credential in its wire form', async () => {
    const { relayNeedsTokenNarrowing } = await import('../helpers/remoteCapabilities');
    expect(relayNeedsTokenNarrowing(`${token('full-admin')} \t`, 'viewer')).toBe(true);
  });

  it('stores a new or rotated credential without surrounding whitespace', async () => {
    const { CryptoService } = await import('../services/CryptoService');
    const db = DatabaseService.getInstance();
    const stored = (nodeId: number) => CryptoService.getInstance().decrypt(
      (db.getDb().prepare('SELECT api_token FROM nodes WHERE id = ?').get(nodeId) as { api_token: string }).api_token,
    );
    const nodeId = addNode('http://127.0.0.1:1', ' first-credential \t');
    expect(stored(nodeId)).toBe('first-credential');
    db.updateNode(nodeId, { api_token: '\tsecond-credential ' });
    expect(stored(nodeId)).toBe('second-credential');
  });

  describe('when support cannot be verified', () => {
    it('answers HTTP as an unanswered node, not as an old one', async () => {
      const node = await standIn(CAPABLE, (call) => (call > 1 ? 500 : undefined));
      const res = await relayed('get', READ, seedUser('viewer').session, addNode(node.url, token('full-admin')));
      expect(res.status).toBe(503);
      expect(res.body.error).not.toMatch(/Upgrade/);
      expect(node.requests).toEqual([]);
    });

    it('answers a WebSocket with service unavailable', async () => {
      const node = await standIn(CAPABLE, () => 500);
      expect(await upgradeStatus(seedUser('viewer').session, stream(addNode(node.url, token('full-admin'))))).toBe(503);
      expect(node.requests).toEqual([]);
    });

    it('tells a rollout restore it could not verify, without asking for an upgrade', async () => {
      const node = await standIn(CAPABLE, () => 500);
      const outcome = await restore(addNode(node.url, token('full-admin')), 'viewer');
      expect(outcome).toMatchObject({ ok: false, code: 'RESTORE_NOT_SENT', failureClass: 'pre_mutation' });
      expect(outcome.ok === false && outcome.error).toMatch(/could not be verified/);
      expect(outcome.ok === false && outcome.error).not.toMatch(/Upgrade/);
      expect(node.requests).toEqual([]);
    });
  });
});
