/**
 * Role assignments live on the hub. A node sees a forwarded request as its
 * machine user, so what a user holds through an assignment on that node has to
 * travel with the hop. The same app serves as hub and receiving node, so both
 * ends of each hop are real, over Proxy and over a real Pilot agent. Node ids
 * differ between the two roles: the hub knows the node by one id, the node
 * calls itself another.
 */
import './helpers/allowLoopbackTargets';
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import http from 'http';
import crypto from 'crypto';
import type { AddressInfo } from 'net';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import WebSocket from 'ws';
import { setupTestDb, cleanupTestDb, TEST_JWT_SECRET } from './helpers/setupTestDb';
import { pinTestHubOperatorKey } from './helpers/pinTestHubKey';
import { createTestApiToken } from './helpers/apiTokenTestHelper';
import type { ResourceType, UserRole } from '../services/DatabaseService';
import { signTestSession } from './helpers/sessionToken';

// The wire contract, spelled out so a rename cannot pass unnoticed.
const NODE_ACTIONS = 'x-sencho-scoped-node-actions';
const ROLE = 'x-sencho-actor-role';
const STACK_NAME = 'x-sencho-scoped-stack-name';
const STACK_ACTIONS = 'x-sencho-scoped-stack-actions';
const MARKER = ';node-evidence';
const CAPABILITY = 'node-scope-auth-evidence';

const STACK = 'scoped-stack';
const SCAN = '/api/security/scan-node';
const POLLING = '/api/git-sources/polling';
const AGENT = { type: 'webhook', url: 'https://hooks.example.com/sencho', enabled: true };

type Transport = 'proxy' | 'pilot';
const TRANSPORTS: Transport[] = ['proxy', 'pilot'];

let tmpDir: string;
let app: import('express').Express;
let server: http.Server;
let port: number;
let DatabaseService: typeof import('../services/DatabaseService').DatabaseService;
let agent: import('../pilot/agent').PilotAgent;
/** Hub ids of the nodes. */
const nodes = {} as Record<Transport | 'other' | 'token' | 'released', number>;
/** The id the receiving instance gives itself. */
let localId: number;
let machine: string;
/** Open connections, upgraded ones included, which server.close waits for. */
const sockets = new Set<import('net').Socket>();

let released: http.Server;
/** Stand-ins a single test started. */
const extra: http.Server[] = [];
let releasedHops: http.IncomingHttpHeaders[] = [];
/** Headers of each hop the receiving side saw. */
let hops: http.IncomingHttpHeaders[] = [];

let seq = 0;

function seedUser(role: UserRole): { id: number; session: string } {
  const db = DatabaseService.getInstance();
  const username = `node-scope-${role}-${++seq}`;
  const id = db.addUser({ username, password_hash: 'unused', role });
  const session = signTestSession({ username, role, tv: db.getUser(id)!.token_version }, TEST_JWT_SECRET, { expiresIn: '10m' });
  return { id, session };
}

function grant(userId: number, role: UserRole, resourceType: ResourceType, resourceId: string, nodeId?: number): void {
  DatabaseService.getInstance().addRoleAssignment({
    user_id: userId, role, resource_type: resourceType, resource_id: resourceId, node_id: nodeId ?? null,
  });
}

/** A hub viewer holding `role` on each listed node. */
function userOn(role: UserRole, ...nodeIds: number[]): { id: number; session: string } {
  const user = seedUser('viewer');
  for (const nodeId of nodeIds) grant(user.id, role, 'node', String(nodeId));
  return user;
}

const bearer = (value: string) => ({ Authorization: `Bearer ${value}` });

type Method = 'get' | 'post' | 'put' | 'patch' | 'delete';

/** A request a signed-in hub user sends at a remote node. */
function relayed(method: Method, path: string, session: string, nodeId: number) {
  return request(app)[method](path).set(bearer(session)).set('x-node-id', String(nodeId));
}

/** A request straight to the receiving instance on a machine credential. */
function direct(method: Method, path: string, headers: Record<string, string> = {}) {
  return request(app)[method](path).set(bearer(machine)).set(headers);
}

const scanBody = { vulns: true };

function upgradeStatus(credential: string, path: string, headers: Record<string, string>): Promise<number> {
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
    if (req.url?.startsWith('/api/meta') || req.url?.startsWith('/api/pilot/')) return;
    hops.push({ ...req.headers });
  };
  server.prependListener('request', record);
  server.prependListener('upgrade', (req: http.IncomingMessage) => {
    // The hub's own upgrade names a node; the hop to the node does not.
    if (!req.url?.includes('nodeId=') && !req.url?.startsWith('/api/pilot/')) record(req);
  });
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;

  released = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (req.url?.startsWith('/api/meta')) {
      res.end(JSON.stringify({ version: '0.98.4', capabilities: ['cross-node-rbac', 'scoped-stack-auth-evidence', 'operator-sessions-v1'] }));
      return;
    }
    releasedHops.push({ ...req.headers });
    res.end('[]');
  });
  await new Promise<void>((resolve) => released.listen(0, '127.0.0.1', resolve));

  const db = DatabaseService.getInstance();
  localId = db.getNodes().find((n) => n.type === 'local')!.id!;
  machine = jwt.sign({ scope: 'node_proxy' }, TEST_JWT_SECRET, { expiresIn: '30m' });
  const addProxy = (name: string, target: number, credential: string) => db.addNode({
    name, type: 'remote', mode: 'proxy', compose_dir: '/tmp', is_default: false,
    api_url: `http://127.0.0.1:${target}`, api_token: credential,
  });
  nodes.proxy = addProxy('scope-proxy', port, machine);
  nodes.other = addProxy('scope-other', port, machine);
  const tokenOwner = seedUser('admin');
  nodes.token = addProxy('scope-token', port, createTestApiToken({ db: DatabaseService, scope: 'full-admin', userId: tokenOwner.id }));
  nodes.released = addProxy('scope-released', (released.address() as AddressInfo).port, machine);

  nodes.pilot = db.addNode({
    name: 'scope-pilot', type: 'remote', mode: 'pilot_agent', compose_dir: '/tmp', is_default: false, api_url: '', api_token: '',
  });
  const enroll = jwt.sign(
    { scope: 'pilot_enroll', nodeId: nodes.pilot, enrollNonce: crypto.randomUUID() }, TEST_JWT_SECRET, { expiresIn: '15m' },
  );
  db.createPilotEnrollment(nodes.pilot, crypto.createHash('sha256').update(enroll).digest('hex'), Date.now() + 15 * 60 * 1000);
  await pinTestHubOperatorKey();
  const { PilotAgent } = await import('../pilot/agent');
  const { PilotTunnelManager } = await import('../services/PilotTunnelManager');
  agent = new PilotAgent({
    primaryUrl: `http://127.0.0.1:${port}`, loopbackPort: port, initialToken: enroll, enrollToken: enroll, enrolling: true,
  });
  agent.start();
  await vi.waitFor(() => expect(PilotTunnelManager.getInstance().getLoopbackUrl(nodes.pilot)).toBeTruthy(), { timeout: 10_000 });
});

afterAll(async () => {
  const stopping = agent as unknown as { shuttingDown: boolean; reconnectTimer?: NodeJS.Timeout; ws: { terminate(): void } | null };
  stopping.shuttingDown = true;
  clearTimeout(stopping.reconnectTimer);
  stopping.ws?.terminate();
  const { PilotTunnelManager } = await import('../services/PilotTunnelManager');
  PilotTunnelManager.getInstance().closeTunnel(nodes.pilot);
  for (const socket of sockets) socket.destroy();
  for (const each of [server, released, ...extra]) {
    each.closeAllConnections();
    await new Promise<void>((resolve) => each.close(() => resolve()));
  }
  cleanupTestDb(tmpDir);
});

beforeEach(async () => {
  vi.restoreAllMocks();
  hops = [];
  releasedHops = [];
  const { default: TrivyService } = await import('../services/TrivyService');
  const { MeshService } = await import('../services/MeshService');
  const trivy = TrivyService.getInstance();
  vi.spyOn(trivy, 'isTrivyAvailable').mockReturnValue(true);
  vi.spyOn(trivy, 'scanNode').mockResolvedValue({ images: { failed: 0 }, stacks: { failed: 0 } } as never);
  vi.spyOn(trivy, 'isScanningStack').mockReturnValue(false);
  vi.spyOn(trivy, 'scanComposeStack').mockResolvedValue({ id: 1 } as never);
  const mesh = MeshService.getInstance();
  vi.spyOn(mesh, 'enableForNode').mockResolvedValue(undefined as never);
  vi.spyOn(mesh, 'disableForNode').mockResolvedValue(undefined as never);
  vi.spyOn(mesh, 'applyLocalOverride').mockResolvedValue('/tmp/override.yml' as never);
  vi.spyOn(mesh, 'removeLocalOverride').mockResolvedValue(undefined as never);
});

function seedAlert(): number {
  return DatabaseService.getInstance().addStackAlert({
    stack_name: STACK, service_name: null, metric: 'cpu_percent', operator: '>', threshold: 90, duration_mins: 1, cooldown_mins: 5,
  }).id!;
}

function seedPolicy(): number {
  return DatabaseService.getInstance().addAutoHealPolicy({
    node_id: localId, proxy_entitled_until: 0, stack_name: STACK, service_name: null, unhealthy_duration_mins: 5,
    cooldown_mins: 5, max_restarts_per_hour: 3, auto_disable_after_failures: 3, enabled: 1,
    consecutive_failures: 0, last_fired_at: 0, created_at: Date.now(), updated_at: Date.now(),
  }).id!;
}

describe.each(TRANSPORTS)('a node-scoped Node Admin over %s', (transport) => {
  let session: string;
  beforeAll(() => {
    session = userOn('node-admin', nodes[transport]).session;
  });

  it('runs a node-wide security scan', async () => {
    const res = await relayed('post', SCAN, session, nodes[transport]).send(scanBody);
    expect(res.status).toBe(200);
    expect(hops.at(-1)?.[ROLE]).toBe(`viewer${MARKER}`);
    expect(String(hops.at(-1)?.[NODE_ACTIONS]).split(',').sort()).toEqual(
      ['node:manage', 'node:read', 'stack:create', 'stack:delete', 'stack:deploy', 'stack:edit', 'stack:read'],
    );
  });

  it('manages notification channels and reads the polling cadence', async () => {
    expect((await relayed('post', '/api/agents', session, nodes[transport]).send(AGENT)).status).toBe(200);
    expect((await relayed('get', POLLING, session, nodes[transport])).status).toBe(200);
  });

  it('turns the mesh on and off for that node, named as the node names itself', async () => {
    for (const verb of ['enable', 'disable']) {
      expect((await relayed('post', `/api/mesh/nodes/${localId}/${verb}`, session, nodes[transport])).status).toBe(200);
    }
  });

  it('acts on stacks the node resolves for itself', async () => {
    expect((await relayed('delete', `/api/alerts/${seedAlert()}`, session, nodes[transport])).status).toBe(200);
    expect((await relayed('delete', `/api/auto-heal/policies/${seedPolicy()}`, session, nodes[transport])).status).toBe(200);
    expect((await relayed('put', `/api/mesh/local-override/${STACK}`, session, nodes[transport]).send({ aliases: [] })).status).toBe(200);
    expect((await relayed('post', '/api/security/scan/stack', session, nodes[transport]).send({ stackName: STACK })).status).toBe(201);
  });
});

describe.each(TRANSPORTS)('denied over %s', (transport) => {
  const denied = { error: 'Permission denied.', code: 'PERMISSION_DENIED' };

  it('a user with no assignment on the node', async () => {
    const { session } = seedUser('viewer');
    const res = await relayed('post', SCAN, session, nodes[transport]).send(scanBody);
    expect({ status: res.status, body: res.body }).toEqual({ status: 403, body: denied });
    expect((await relayed('post', '/api/agents', session, nodes[transport]).send(AGENT)).status).toBe(403);
    expect((await relayed('post', `/api/mesh/nodes/${localId}/enable`, session, nodes[transport])).status).toBe(403);
    expect((await relayed('put', `/api/mesh/local-override/${STACK}`, session, nodes[transport]).send({ aliases: [] })).status).toBe(403);
    // Settled by the hub: none of these reached the node.
    expect(hops).toEqual([]);
  });

  it('a user whose assignment is on another node', async () => {
    const { session } = userOn('node-admin', nodes.other);
    expect((await relayed('post', SCAN, session, nodes[transport]).send(scanBody)).status).toBe(403);
    expect((await relayed('get', POLLING, session, nodes[transport])).status).toBe(403);
    expect(hops.filter((h) => h[NODE_ACTIONS] !== undefined)).toEqual([]);
  });

  it('a node-scoped Deployer on node management', async () => {
    const { session } = userOn('deployer', nodes[transport]);
    expect((await relayed('post', SCAN, session, nodes[transport]).send(scanBody)).status).toBe(403);
    expect((await relayed('post', '/api/agents', session, nodes[transport]).send(AGENT)).status).toBe(403);
    expect((await relayed('get', POLLING, session, nodes[transport])).status).toBe(403);
    expect((await relayed('delete', `/api/alerts/${seedAlert()}`, session, nodes[transport])).status).toBe(403);
    // Its own stack actions still reach the node.
    expect((await relayed('post', '/api/security/scan/stack', session, nodes[transport]).send({ stackName: STACK })).status).toBe(201);
  });

  it('a node-scoped Admin on system settings', async () => {
    const { session } = userOn('admin', nodes[transport]);
    const res = await relayed('put', '/api/image-updates/interval', session, nodes[transport]).send({ intervalMinutes: 60 });
    expect({ status: res.status, body: res.body }).toEqual({ status: 403, body: denied });
    expect(String(hops.at(-1)?.[NODE_ACTIONS])).not.toContain('system:');
    expect((await relayed('patch', '/api/settings', session, nodes[transport]).send({ developer_mode: '0' })).status).toBe(403);
  });

  it('mesh membership of a node other than the one the assignment is on', async () => {
    const { session } = userOn('node-admin', nodes[transport]);
    const res = await relayed('post', `/api/mesh/nodes/${localId + 900}/enable`, session, nodes[transport]);
    expect({ status: res.status, body: res.body }).toEqual({ status: 403, body: denied });
  });

  it('a caller-sent copy of the evidence, which never reaches the node', async () => {
    const { session } = seedUser('viewer');
    const res = await relayed('post', SCAN, session, nodes[transport])
      .set(NODE_ACTIONS, 'node:manage').set(ROLE, `admin${MARKER}`).send(scanBody);
    expect(res.status).toBe(403);
    const read = await relayed('get', '/api/stacks', session, nodes[transport])
      .set(NODE_ACTIONS, 'node:manage').set(ROLE, `admin${MARKER}`);
    expect(read.status).toBe(200);
    expect(hops.at(-1)?.[ROLE]).toBe('viewer');
    expect(hops.at(-1)?.[NODE_ACTIONS]).toBeUndefined();
  });

  it('a caller-sent copy beside the hub-built evidence, which is replaced', async () => {
    const { session } = userOn('deployer', nodes[transport]);
    const res = await relayed('get', '/api/stacks', session, nodes[transport]).set(NODE_ACTIONS, 'node:manage');
    expect(res.status).toBe(200);
    expect(String(hops.at(-1)?.[NODE_ACTIONS]).split(',').sort()).toEqual(['stack:deploy', 'stack:read']);
  });

  it('caller-sent evidence on a relayed socket', async () => {
    const { session } = userOn('node-admin', nodes[transport]);
    expect(await upgradeStatus(session, `/ws/notifications?nodeId=${nodes[transport]}`, {
      [NODE_ACTIONS]: 'node:manage', [STACK_NAME]: STACK, [STACK_ACTIONS]: 'stack:delete',
    })).toBe(101);
    expect(hops.at(-1)?.[ROLE]).toBe('viewer');
    for (const header of [NODE_ACTIONS, STACK_NAME, STACK_ACTIONS]) expect(hops.at(-1)?.[header]).toBeUndefined();
  });
});

describe('who gets no evidence', () => {
  it('an API token, whatever its owner holds', async () => {
    const owner = userOn('node-admin', nodes.proxy);
    const raw = createTestApiToken({ db: DatabaseService, scope: 'read-only', userId: owner.id });
    expect((await relayed('get', POLLING, raw, nodes.proxy)).status).toBe(403);
    expect((await relayed('get', '/api/stacks', raw, nodes.proxy)).status).toBe(200);
    expect(hops.map((h) => [h[ROLE], h[NODE_ACTIONS]])).toEqual([['viewer', undefined]]);
  });

  it('a user whose global role already covers the assignment', async () => {
    const user = seedUser('node-admin');
    grant(user.id, 'deployer', 'node', String(nodes.proxy));
    expect((await relayed('post', SCAN, user.session, nodes.proxy).send(scanBody)).status).toBe(200);
    expect(hops.at(-1)?.[ROLE]).toBe('node-admin');
    expect(hops.at(-1)?.[NODE_ACTIONS]).toBeUndefined();
  });
});

describe('what the receiving node accepts', () => {
  const marked = (actions: string) => ({ [ROLE]: `viewer${MARKER}`, [NODE_ACTIONS]: actions });
  const scan = (headers: Record<string, string>) => direct('post', SCAN, headers).send(scanBody);

  it('honours marked evidence on a machine credential', async () => {
    expect((await scan(marked('node:read,node:manage'))).status).toBe(200);
  });

  it('ignores evidence from a sender that does not mark the role, as a released hub relays it', async () => {
    expect((await scan({ [ROLE]: 'viewer', [NODE_ACTIONS]: 'node:manage' })).status).toBe(403);
  });

  it.each([
    ['a system action', 'node:manage,system:settings'],
    ['an unknown action', 'node:manage,node:everything'],
    ['no action', ' '],
  ])('ignores the whole header when it carries %s', async (_label, actions) => {
    expect((await scan(marked(actions))).status).toBe(403);
  });

  it('does not take evidence that lacks the action', async () => {
    expect((await scan(marked('stack:read,stack:deploy,node:read'))).status).toBe(403);
  });

  it('reads a repeated role header as read-only', async () => {
    expect((await scan({ [ROLE]: `viewer${MARKER}, viewer${MARKER}`, [NODE_ACTIONS]: 'node:manage' })).status).toBe(403);
  });

  it('does not let a user session or an API token present evidence', async () => {
    const user = seedUser('viewer');
    const raw = createTestApiToken({ db: DatabaseService, scope: 'full-admin', userId: user.id });
    const session = await request(app).post(SCAN).set(bearer(user.session)).set(marked('node:manage')).send(scanBody);
    expect(session.status).toBe(403);
    const token = await request(app).post(SCAN).set(bearer(raw)).set(NODE_ACTIONS, 'node:manage').send(scanBody);
    expect(token.status).toBe(403);
  });

  it('does not carry evidence on to a node this instance forwards to', async () => {
    const onward = { ...marked('node:manage,node:read'), 'x-node-id': String(nodes.proxy) };
    expect((await direct('get', POLLING, onward)).status).toBe(403);
    expect((await direct('patch', '/api/settings', onward).send({ host_cpu_limit: 80 })).status).toBe(403);
    expect(hops.filter((h) => h[ROLE] === 'node-admin')).toEqual([]);
  });

  it('refuses an unlisted direct machine call without forwarded authority', async () => {
    expect((await scan({})).status).toBe(403);
  });
});

describe('a node that cannot take the evidence', () => {
  it('is refused with the upgrade reason before anything is sent', async () => {
    const { session } = userOn('node-admin', nodes.released);
    for (const [method, path] of [
      ['post', SCAN], ['post', '/api/agents'], ['get', POLLING], ['post', '/api/mesh/nodes/1/enable'],
      ['delete', '/api/alerts/1'], ['patch', '/api/auto-heal/policies/1'], ['post', '/api/labels/1/action'],
    ] as const) {
      const res = await relayed(method, path, session, nodes.released);
      expect({ path, status: res.status, marker: res.headers['x-sencho-read-failure'] })
        .toEqual({ path, status: 403, marker: 'upgrade-required' });
      expect(res.body.error).toContain('does not support node-scoped permissions');
    }
    expect(releasedHops).toEqual([]);
  });

  it('keeps what it can serve: reads, and routes that name their stack', async () => {
    const { session } = userOn('node-admin', nodes.released);
    expect((await relayed('get', '/api/stacks', session, nodes.released)).status).toBe(200);
    expect(releasedHops.at(-1)?.[ROLE]).toBe('viewer');
    expect(releasedHops.at(-1)?.[NODE_ACTIONS]).toBeUndefined();
    expect((await relayed('delete', `/api/mesh/local-override/${STACK}`, session, nodes.released)).status).toBe(200);
    expect(releasedHops.at(-1)?.[STACK_NAME]).toBe(STACK);
    expect(String(releasedHops.at(-1)?.[STACK_ACTIONS])).toContain('stack:edit');
  });

  it('says permission, not upgrade, when the assignment does not hold the action', async () => {
    const { session } = userOn('deployer', nodes.released);
    const res = await relayed('post', SCAN, session, nodes.released).send(scanBody);
    expect({ status: res.status, code: res.body.code }).toEqual({ status: 403, code: 'PERMISSION_DENIED' });
    expect(releasedHops).toEqual([]);
  });

  it('is judged by the target the request is bound to, even if the node is edited meanwhile', async () => {
    const reached: string[] = [];
    let nodeId = 0;
    const standIn = async (capabilities: string[], onMeta: () => void = () => undefined): Promise<string> => {
      const each = http.createServer((req, res) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        if (req.url?.startsWith('/api/meta')) {
          onMeta();
          res.end(JSON.stringify({ version: '0.98.4', capabilities }));
          return;
        }
        reached.push(`${req.method} ${req.url}`);
        res.end('[]');
      });
      extra.push(each);
      await new Promise<void>((resolve) => each.listen(0, '127.0.0.1', resolve));
      return `http://127.0.0.1:${(each.address() as AddressInfo).port}`;
    };
    const capable = await standIn(['cross-node-rbac', CAPABILITY]);
    const older = await standIn(['cross-node-rbac'], () => DatabaseService.getInstance().updateNode(nodeId, { api_url: capable }));
    nodeId = DatabaseService.getInstance().addNode({
      name: 'scope-edited', type: 'remote', mode: 'proxy', compose_dir: '/tmp', is_default: false,
      api_url: older, api_token: machine,
    });

    const res = await relayed('post', SCAN, userOn('node-admin', nodeId).session, nodeId).send(scanBody);

    expect(res.status).toBe(403);
    expect(reached).toEqual([]);
  });

  it('connected with an API token, is refused with the reconnect reason', async () => {
    const { session } = userOn('node-admin', nodes.token);
    for (const [method, path] of [['post', SCAN], ['delete', `/api/mesh/local-override/${STACK}`]] as const) {
      const res = await relayed(method, path, session, nodes.token).send(scanBody);
      expect(res.status).toBe(403);
      expect(res.body.error).toContain('connected with an API token');
    }
    expect(hops).toEqual([]);
  });
});

describe('stack-scoped assignments on routes that name the stack outside /stacks', () => {
  it.each(TRANSPORTS)('reach the node over %s, and only for that stack', async (transport) => {
    const user = seedUser('viewer');
    grant(user.id, 'node-admin', 'stack', STACK, nodes[transport]);
    expect((await relayed('put', `/api/mesh/local-override/${STACK}`, user.session, nodes[transport]).send({ aliases: [] })).status).toBe(200);
    expect((await relayed('post', '/api/security/scan/stack', user.session, nodes[transport]).send({ stackName: STACK })).status).toBe(201);
    const probe = await relayed('post', '/api/git-sources/ssh-host-key', user.session, nodes[transport])
      .send({ stack_name: STACK, repo_url: 'https://example.com/repo.git' });
    expect(probe.status).toBe(400);
    expect(probe.body.error).toContain('SSH repository URL');
    expect((await relayed('put', '/api/mesh/local-override/other-stack', user.session, nodes[transport]).send({ aliases: [] })).status).toBe(403);
    expect((await relayed('post', '/api/security/scan/stack', user.session, nodes[transport]).send({ stackName: 'other-stack' })).status).toBe(403);
    expect((await relayed('post', SCAN, user.session, nodes[transport]).send(scanBody)).status).toBe(403);
  });
});

describe('parity with what the hub tells the dashboard', () => {
  it.each([['node-admin', 200], ['deployer', 403]] as const)('a node-scoped %s', async (role, expected) => {
    const { session } = userOn(role, nodes.proxy);
    const me = await request(app).get('/api/permissions/me').set(bearer(session));
    expect((me.body.scopedPermissions[`node:${nodes.proxy}`] as string[]).includes('node:manage')).toBe(expected === 200);
    expect((await relayed('post', SCAN, session, nodes.proxy).send(scanBody)).status).toBe(expected);
  });

  it('lets a node-scoped Node Admin scan the local node too', async () => {
    const { session } = userOn('node-admin', localId);
    expect((await request(app).post(SCAN).set(bearer(session)).send(scanBody)).status).toBe(200);
    expect((await request(app).post(SCAN).set(bearer(seedUser('viewer').session)).send(scanBody)).status).toBe(403);
  });

  it('advertises the capability', async () => {
    const meta = await request(app).get('/api/meta');
    expect(meta.body.capabilities).toContain(CAPABILITY);
  });
});
