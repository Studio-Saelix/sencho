/**
 * Every request the gateway proxies carries the headers the gateway decided on,
 * including an actor role: the read-only one when no user or elevation was
 * resolved, so the remote never mistakes a proxied request for one of this
 * instance's own background calls (which carry no role). This holds however the
 * caller framed the request.
 *
 * Proxy hops are observed at a capture server and run against a real receiving
 * app. Pilot hops go through a real Pilot agent and its tunnel into that app.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import http from 'http';
import express from 'express';
import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import type { AddressInfo } from 'net';
import { setupTestDb, cleanupTestDb, TEST_JWT_SECRET } from './helpers/setupTestDb';
import { pinTestHubOperatorKey } from './helpers/pinTestHubKey';
import {
  PROXY_DEPLOY_ACTOR_HEADER,
  PROXY_DEPLOY_SOURCE_HEADER,
  PROXY_HUB_NODE_ID_HEADER,
  PROXY_HUB_NODE_NAME_HEADER,
  PROXY_NODE_IDENTITY_HEADER,
  PROXY_ROLE_HEADER,
  PROXY_SCOPED_STACK_ACTIONS_HEADER,
  PROXY_SCOPED_STACK_NAME_HEADER,
  PROXY_TIER_HEADER,
} from '../services/license-headers';
import type { UserRole } from '../services/DatabaseService';
import { signTestSession } from './helpers/sessionToken';

type Transport = 'proxy' | 'pilot';
interface Hop { url: string; headers: http.IncomingHttpHeaders }

const ADMIN_ONLY = '/api/users';

let tmpDir: string;
let app: import('express').Express;
/** The hub, with its WebSocket upgrade handler so the agent can dial it. */
let hub: http.Server;
/** The same app on a second port, standing in for the remote node. */
let receiver: http.Server;
let capture: http.Server;
let createRemoteProxyMiddleware: typeof import('../proxy/remoteNodeProxy').createRemoteProxyMiddleware;
let DatabaseService: typeof import('../services/DatabaseService').DatabaseService;
let hubTier: string;
let agent: import('../pilot/agent').PilotAgent;
let captured: Hop[] = [];
let received: Hop[] = [];
const nodes = {} as { capture: number; receiver: number; pilot: number };

const portOf = (server: http.Server) => (server.address() as AddressInfo).port;
const listen = (server: http.Server) => new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
const close = async (server: http.Server) => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
};

/** Plain HTTP, so a test controls exactly which headers the request carries. */
function send(
  server: http.Server, method: string, path: string, headers: Record<string, string> = {}, body?: string,
): Promise<{ status: number; body: string; connection: string | undefined }> {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port: portOf(server), method, path,
      headers: { ...(body === undefined ? {} : { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(body)) }), ...headers },
    }, (res) => {
      let text = '';
      res.on('data', (chunk) => { text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: text, connection: res.headers.connection }));
    });
    req.setTimeout(8_000, () => req.destroy(new Error('no answer')));
    req.on('error', reject);
    req.end(body);
  });
}

/** The gateway alone, with the request identity under the test's control. */
async function throughGateway(
  nodeId: number, path: string,
  identity: { role?: UserRole; elevated?: 'node-admin' } = {}, headers: Record<string, string> = {},
): Promise<{ status: number; body: string }> {
  const gateway = express();
  gateway.use((req, _res, next) => {
    req.nodeId = nodeId;
    if (identity.role) req.user = { username: 'gateway-user', role: identity.role, userId: 1 };
    if (identity.elevated) req.proxyElevatedRole = identity.elevated;
    next();
  });
  gateway.use('/api/', createRemoteProxyMiddleware());
  const server = http.createServer(gateway);
  await listen(server);
  try {
    return await send(server, 'GET', path, headers);
  } finally {
    await close(server);
  }
}

let seq = 0;
function seedUser(role: UserRole): { id: number; username: string; authorization: string } {
  const db = DatabaseService.getInstance();
  const username = `hop-${role}-${++seq}`;
  const id = db.addUser({ username, password_hash: 'unused', role });
  const token = signTestSession({ username, role, tv: db.getUser(id)!.token_version }, TEST_JWT_SECRET, { expiresIn: '5m' });
  return { id, username, authorization: `Bearer ${token}` };
}

/** Where each transport's hop is observed. */
const observedNode = (transport: Transport) => (transport === 'proxy' ? nodes.capture : nodes.pilot);
const observed = (transport: Transport) => (transport === 'proxy' ? captured : received);
/** Where each transport's hop reaches a real receiving app. */
const realNode = (transport: Transport) => (transport === 'proxy' ? nodes.receiver : nodes.pilot);

beforeAll(async () => {
  tmpDir = await setupTestDb();
  const index = await import('../index');
  app = index.app;
  hub = index.server;
  ({ createRemoteProxyMiddleware } = await import('../proxy/remoteNodeProxy'));
  ({ DatabaseService } = await import('../services/DatabaseService'));
  const { LicenseService } = await import('../services/LicenseService');
  hubTier = LicenseService.getInstance().getProxyHeaders().tier;

  capture = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (req.url?.startsWith('/api/meta')) {
      res.end(JSON.stringify({ version: '0.98.0', capabilities: ['cross-node-rbac', 'operator-sessions-v1'] }));
      return;
    }
    captured.push({ url: req.url ?? '', headers: req.headers });
    res.end('[]');
  });
  receiver = http.createServer(app);
  receiver.prependListener('request', (req: http.IncomingMessage) => {
    if (!req.url?.startsWith('/api/meta')) received.push({ url: req.url ?? '', headers: { ...req.headers } });
  });
  await Promise.all([listen(hub), listen(capture), listen(receiver)]);

  const db = DatabaseService.getInstance();
  const addRemote = (name: string, mode: 'proxy' | 'pilot_agent', apiUrl: string, apiToken: string) =>
    db.addNode({ name, type: 'remote', mode, compose_dir: '/tmp', is_default: false, api_url: apiUrl, api_token: apiToken });
  nodes.capture = addRemote('hop-capture', 'proxy', `http://127.0.0.1:${portOf(capture)}`, 'node-token');
  nodes.receiver = addRemote(
    'hop-receiver', 'proxy', `http://127.0.0.1:${portOf(receiver)}`,
    jwt.sign({ scope: 'node_proxy' }, TEST_JWT_SECRET, { expiresIn: '10m' }),
  );
  nodes.pilot = addRemote('hop-pilot', 'pilot_agent', '', '');

  const enroll = jwt.sign(
    { scope: 'pilot_enroll', nodeId: nodes.pilot, enrollNonce: crypto.randomUUID() }, TEST_JWT_SECRET, { expiresIn: '15m' },
  );
  db.createPilotEnrollment(nodes.pilot, crypto.createHash('sha256').update(enroll).digest('hex'), Date.now() + 15 * 60 * 1000);
  await pinTestHubOperatorKey();
  const { PilotAgent } = await import('../pilot/agent');
  const { PilotTunnelManager } = await import('../services/PilotTunnelManager');
  agent = new PilotAgent({
    primaryUrl: `http://127.0.0.1:${portOf(hub)}`, loopbackPort: portOf(receiver),
    initialToken: enroll, enrollToken: enroll, enrolling: true,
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
  await Promise.all([close(hub), close(capture), close(receiver)]);
  cleanupTestDb(tmpDir);
});

beforeEach(() => {
  captured = [];
  received = [];
});

describe.each(['proxy', 'pilot'] as const)('actor role on a %s hop', (transport) => {
  async function forwardedRole(identity: { role?: UserRole; elevated?: 'node-admin' }, supplied?: string) {
    const res = await throughGateway(
      observedNode(transport), '/api/stacks', identity, supplied ? { [PROXY_ROLE_HEADER]: supplied } : {},
    );
    expect(res.status).toBe(200);
    expect(observed(transport)).toHaveLength(1);
    return observed(transport)[0].headers[PROXY_ROLE_HEADER];
  }

  it('sends the read-only role when no user was resolved', async () => {
    expect(await forwardedRole({})).toBe('viewer');
  });

  it('replaces a caller-supplied role when no user was resolved', async () => {
    expect(await forwardedRole({}, 'admin')).toBe('viewer');
  });

  it.each(['admin', 'node-admin', 'deployer', 'viewer', 'auditor'] as const)('sends the resolved %s role', async (role) => {
    expect(await forwardedRole({ role }, 'admin')).toBe(role);
  });

  it('sends the elevation granted for the hop', async () => {
    expect(await forwardedRole({ role: 'viewer', elevated: 'node-admin' })).toBe('node-admin');
  });
});

describe.each(['proxy', 'pilot'] as const)('a %s hop for a request sent with Expect', (transport) => {
  const EXPECT = { expect: '100-continue' };

  it('carries only the headers and path the gateway decided on', async () => {
    const user = seedUser('viewer');
    const nodeId = observedNode(transport);

    const res = await send(hub, 'GET', `/api/stacks?nodeId=${nodeId}&gitopsLocalTarget=1`, {
      ...EXPECT,
      authorization: user.authorization,
      'x-node-id': String(nodeId),
      cookie: 'sencho_token=caller-value',
      connection: `close, ${PROXY_ROLE_HEADER}`,
      'proxy-authorization': 'Basic caller-value',
      'x-forwarded-for': '203.0.113.9',
      'x-forwarded-host': 'caller.example',
      'x-real-ip': '203.0.113.9',
      forwarded: 'for=203.0.113.9',
      [PROXY_ROLE_HEADER]: 'admin',
      [PROXY_TIER_HEADER]: 'caller-tier',
      [PROXY_DEPLOY_SOURCE_HEADER]: 'scheduler',
      [PROXY_DEPLOY_ACTOR_HEADER]: 'system:scheduler',
      [PROXY_HUB_NODE_ID_HEADER]: '999',
      [PROXY_HUB_NODE_NAME_HEADER]: 'caller-name',
      [PROXY_NODE_IDENTITY_HEADER]: 'caller-identity',
      [PROXY_SCOPED_STACK_NAME_HEADER]: 'caller-stack',
      [PROXY_SCOPED_STACK_ACTIONS_HEADER]: 'stack:delete',
    });

    expect(res.status).toBe(200);
    expect(res.connection).toBe('close');
    expect(observed(transport)).toHaveLength(1);
    const { url, headers } = observed(transport)[0];
    expect(url).toBe('/api/stacks');
    expect(headers).toMatchObject({
      [PROXY_ROLE_HEADER]: 'viewer',
      [PROXY_TIER_HEADER]: hubTier,
      [PROXY_DEPLOY_SOURCE_HEADER]: 'manual',
      [PROXY_DEPLOY_ACTOR_HEADER]: user.username,
      [PROXY_HUB_NODE_ID_HEADER]: String(nodeId),
    });
    expect(headers[PROXY_HUB_NODE_NAME_HEADER]).not.toBe('caller-name');
    expect(headers['x-forwarded-for'] ?? '').not.toContain('203.0.113.9');
    for (const name of [
      'expect', 'cookie', 'x-node-id', 'proxy-authorization', 'x-forwarded-host', 'x-real-ip', 'forwarded',
      PROXY_NODE_IDENTITY_HEADER, PROXY_SCOPED_STACK_NAME_HEADER, PROXY_SCOPED_STACK_ACTIONS_HEADER,
    ]) expect(headers[name], name).toBeUndefined();
    expect(headers.connection ?? '').not.toContain(PROXY_ROLE_HEADER);
    // The node's credential on a Proxy hop; the agent's own on a Pilot hop.
    expect(headers.authorization).not.toBe(user.authorization);
    if (transport === 'proxy') expect(headers.authorization).toBe('Bearer node-token');
    else expect(headers.authorization).toMatch(/^Bearer /);
  });

  it.each([undefined, 'admin'])('refuses an admin route to a viewer supplying role %s', async (supplied) => {
    const res = await send(hub, 'GET', ADMIN_ONLY, {
      ...EXPECT,
      authorization: seedUser('viewer').authorization,
      'x-node-id': String(realNode(transport)),
      ...(supplied ? { [PROXY_ROLE_HEADER]: supplied } : {}),
    });
    expect(received.map((hop) => hop.headers[PROXY_ROLE_HEADER])).toEqual(['viewer']);
    expect(res.status).toBe(403);
  });

  it('requires a user session on account administration even for a forwarded admin', async () => {
    const res = await send(hub, 'GET', ADMIN_ONLY, {
      ...EXPECT, authorization: seedUser('admin').authorization, 'x-node-id': String(realNode(transport)),
    });
    expect(received).toHaveLength(1);
    expect(res.status).toBe(403);
  });

  it('refuses machine credentials on settings administration after the gateway reads the body', async () => {
    const user = seedUser('viewer');
    const nodeId = realNode(transport);
    DatabaseService.getInstance().addRoleAssignment({
      user_id: user.id, role: 'node-admin', resource_type: 'node', resource_id: String(nodeId),
    });
    const value = transport === 'proxy' ? '81' : '82';

    const res = await send(hub, 'PATCH', '/api/settings', {
      ...EXPECT, authorization: user.authorization, 'x-node-id': String(nodeId),
    }, JSON.stringify({ host_cpu_limit: value }));

    expect(res.status).toBe(403);
    expect(received.at(-1)?.headers[PROXY_ROLE_HEADER]).toBe('node-admin');
    expect(DatabaseService.getInstance().getGlobalSettings().host_cpu_limit).not.toBe(value);
  });

  it('asks an identity read for a full answer', async () => {
    const res = await send(hub, 'GET', '/api/git-sources', {
      ...EXPECT, authorization: seedUser('admin').authorization, 'x-node-id': String(observedNode(transport)),
      'if-none-match': '"caller"',
    });
    expect(res.status).toBe(200);
    expect(observed(transport)).toHaveLength(1);
    expect(observed(transport)[0].headers['if-none-match']).toBeUndefined();
  });
});

describe('a configured node URL that carries a query', () => {
  /** Query fields a node's configured URL can hold alongside ones the hub decides itself. */
  const CONFIGURED = '?nodeId=77&gitopsLocalTarget=1&custom=kept';
  const captureUrl = (query: string) => `http://127.0.0.1:${portOf(capture)}/${query}`;

  type Shape = 'proxy' | 'pilot-shaped';

  /** Run `check` against a node whose hop target is the capture server at a URL with `query`. */
  async function withTarget(shape: Shape, query: string, check: (nodeId: number) => Promise<void>): Promise<void> {
    const nodeId = DatabaseService.getInstance().addNode({
      name: `hop-query-${++seq}`, type: 'remote', mode: 'proxy', compose_dir: '/tmp', is_default: false,
      api_url: captureUrl(query), api_token: 'node-token',
    });
    const { NodeRegistry } = await import('../services/NodeRegistry');
    const spy = shape === 'pilot-shaped'
      ? vi.spyOn(NodeRegistry.getInstance(), 'getProxyTarget')
        .mockReturnValue({ apiUrl: captureUrl(query), apiToken: '', trustedLoopback: true })
      : null;
    try {
      await check(nodeId);
    } finally {
      spy?.mockRestore();
    }
  }

  const forwardedQuery = () => {
    expect(captured).toHaveLength(1);
    const url = new URL(captured[0].url, 'http://node');
    return { path: url.pathname, query: [...url.searchParams] };
  };

  describe.each(['proxy', 'pilot-shaped'] as const)('on a %s target', (shape) => {
    it.each([
      ['/api/stacks?x=y', [['custom', 'kept'], ['x', 'y']]],
      ['/api/stacks', [['custom', 'kept']]],
      ['/api/stacks?nodeId=3&x=y', [['custom', 'kept'], ['x', 'y']]],
    ])('removes the node selection from the merged query of %s', async (path, expected) => {
      await withTarget(shape, CONFIGURED, async (nodeId) => {
        expect((await throughGateway(nodeId, path, { role: 'admin' })).status).toBe(200);
        expect(forwardedQuery()).toEqual({ path: '/api/stacks', query: expected });
      });
    });

    it('leaves a query with no node selection as it is', async () => {
      await withTarget(shape, '?custom=kept', async (nodeId) => {
        await throughGateway(nodeId, '/api/stacks?x=y', { role: 'admin' });
        expect(captured.map((hop) => hop.url)).toEqual(['/api/stacks?custom=kept&x=y']);
      });
    });

    it('sends an identity read only the query this instance decided', async () => {
      await withTarget(shape, CONFIGURED, async (nodeId) => {
        expect((await throughGateway(nodeId, '/api/git-sources?x=y', { role: 'admin' })).status).toBe(200);
        const { path, query } = forwardedQuery();
        expect(path).toBe('/api/git-sources');
        for (const name of ['nodeId', 'gitopsLocalTarget', 'custom']) {
          expect(query.map(([key]) => key), name).not.toContain(name);
        }
      });
    });
  });

  it('is not part of a hop through a real Pilot tunnel', async () => {
    const db = DatabaseService.getInstance();
    db.updateNode(nodes.pilot, { api_url: captureUrl(CONFIGURED) });
    try {
      expect((await throughGateway(nodes.pilot, '/api/stacks?x=y', { role: 'admin' })).status).toBe(200);
      expect(received.map((hop) => hop.url)).toEqual(['/api/stacks?x=y']);
      expect(captured).toEqual([]);
    } finally {
      db.updateNode(nodes.pilot, { api_url: '' });
    }
  });
});

describe('a Pilot-shaped target', () => {
  it('receives no credential of the caller, whatever the agent then adds', async () => {
    const { NodeRegistry } = await import('../services/NodeRegistry');
    const spy = vi.spyOn(NodeRegistry.getInstance(), 'getProxyTarget')
      .mockReturnValue({ apiUrl: `http://127.0.0.1:${portOf(capture)}`, apiToken: '', trustedLoopback: true });
    try {
      await send(hub, 'GET', '/api/stacks', {
        authorization: seedUser('admin').authorization, 'x-node-id': String(nodes.pilot),
      });
    } finally {
      spy.mockRestore();
    }
    expect(captured).toHaveLength(1);
    expect(captured[0].headers.authorization).toBeUndefined();
  });
});

describe('the receiving node', () => {
  it.each(['proxy', 'pilot'] as const)('refuses an admin route to a %s request with no resolved user', async (transport) => {
    expect((await throughGateway(realNode(transport), ADMIN_ONLY)).status).toBe(403);
    expect(received).toHaveLength(1);
  });

  it.each(['proxy', 'pilot'] as const)('requires a session for a %s admin on account administration', async (transport) => {
    expect((await throughGateway(realNode(transport), ADMIN_ONLY, { role: 'admin' })).status).toBe(403);
  });

  it.each(['node_proxy', 'pilot_tunnel'])('refuses a direct %s credential on account administration', async (scope) => {
    const token = jwt.sign({ scope }, TEST_JWT_SECRET, { expiresIn: '1m' });
    expect((await send(receiver, 'GET', ADMIN_ONLY, { authorization: `Bearer ${token}` })).status).toBe(scope === 'pilot_tunnel' ? 401 : 403);
  });
});
