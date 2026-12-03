/**
 * Every request the gateway proxies names an actor role. When no user or
 * elevation was resolved for it, the role is the read-only one, so the remote
 * never mistakes a proxied request for one of this instance's own background
 * calls (which carry no role). Covers both remote transports.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import http from 'http';
import express from 'express';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import type { AddressInfo } from 'net';
import { setupTestDb, cleanupTestDb, TEST_JWT_SECRET } from './helpers/setupTestDb';
import { PROXY_ROLE_HEADER } from '../services/license-headers';
import type { UserRole } from '../services/DatabaseService';

type Transport = 'proxy' | 'pilot';

let tmpDir: string;
let receiver: http.Server;
let capture: http.Server;
let createRemoteProxyMiddleware: typeof import('../proxy/remoteNodeProxy').createRemoteProxyMiddleware;
let captured: http.IncomingHttpHeaders[] = [];
const captureNodes = {} as Record<Transport, number>;
let receiverNodeId: number;

const portOf = (server: http.Server) => (server.address() as AddressInfo).port;
const listen = (server: http.Server) => new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
const nodeToken = () => jwt.sign({ scope: 'node_proxy' }, TEST_JWT_SECRET, { expiresIn: '5m' });

/** The gateway alone, with the request identity under the test's control. */
function gateway(nodeId: number, identity: { role?: UserRole; elevated?: 'node-admin' } = {}): express.Express {
  const app = express();
  app.use((req, _res, next) => {
    req.nodeId = nodeId;
    if (identity.role) req.user = { username: 'gateway-user', role: identity.role, userId: 1 };
    if (identity.elevated) req.proxyElevatedRole = identity.elevated;
    next();
  });
  app.use('/api/', createRemoteProxyMiddleware());
  return app;
}

beforeAll(async () => {
  tmpDir = await setupTestDb();
  const { app } = await import('../index');
  ({ createRemoteProxyMiddleware } = await import('../proxy/remoteNodeProxy'));
  const { DatabaseService } = await import('../services/DatabaseService');
  const { NodeRegistry } = await import('../services/NodeRegistry');

  capture = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (req.url?.startsWith('/api/meta')) {
      res.end(JSON.stringify({ version: '0.98.0', capabilities: ['cross-node-rbac'] }));
      return;
    }
    captured.push(req.headers);
    res.end('[]');
  });
  receiver = http.createServer(app);
  await Promise.all([listen(capture), listen(receiver)]);

  const addRemote = (name: string, mode: 'proxy' | 'pilot_agent', apiUrl: string, apiToken: string) =>
    DatabaseService.getInstance().addNode({
      name, type: 'remote', mode, compose_dir: '/tmp', is_default: false, api_url: apiUrl, api_token: apiToken,
    });
  captureNodes.proxy = addRemote('role-default-proxy', 'proxy', `http://127.0.0.1:${portOf(capture)}`, 'node-token');
  captureNodes.pilot = addRemote('role-default-pilot', 'pilot_agent', '', '');
  receiverNodeId = addRemote('role-default-receiver', 'proxy', `http://127.0.0.1:${portOf(receiver)}`, nodeToken());

  // A Pilot node resolves to its tunnel's loopback URL with an empty token.
  const registry = NodeRegistry.getInstance();
  const resolve = registry.getProxyTarget.bind(registry);
  vi.spyOn(registry, 'getProxyTarget').mockImplementation((id: number) => (
    id === captureNodes.pilot
      ? { apiUrl: `http://127.0.0.1:${portOf(capture)}`, apiToken: '', trustedLoopback: true }
      : resolve(id)
  ));
});

afterAll(async () => {
  vi.restoreAllMocks();
  for (const server of [capture, receiver]) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  cleanupTestDb(tmpDir);
});

describe.each(['proxy', 'pilot'] as const)('actor role on a %s hop', (transport) => {
  async function forwardedRole(identity: Parameters<typeof gateway>[1], supplied?: string) {
    captured = [];
    const pending = request(gateway(captureNodes[transport], identity)).get('/api/stacks');
    const res = await (supplied ? pending.set(PROXY_ROLE_HEADER, supplied) : pending);
    expect(res.status).toBe(200);
    expect(captured).toHaveLength(1);
    return captured[0][PROXY_ROLE_HEADER];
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

describe('the receiving node', () => {
  const ADMIN_ONLY = '/api/users';

  it('refuses an admin route to a proxied request with no resolved user', async () => {
    expect((await request(gateway(receiverNodeId)).get(ADMIN_ONLY)).status).toBe(403);
  });

  it('serves an admin route to a proxied admin', async () => {
    expect((await request(gateway(receiverNodeId, { role: 'admin' })).get(ADMIN_ONLY)).status).toBe(200);
  });

  it.each(['node_proxy', 'pilot_tunnel'])('still runs a direct %s call without a role as this instance', async (scope) => {
    const token = jwt.sign({ scope }, TEST_JWT_SECRET, { expiresIn: '1m' });
    const res = await request(receiver).get(ADMIN_ONLY).set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(200);
  });
});
