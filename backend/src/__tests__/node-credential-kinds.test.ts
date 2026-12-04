/**
 * A node credential has to be a credential the receiving node can act on as a
 * machine caller: an API token, or a node_proxy / pilot_tunnel node token. A
 * user session token is not one. This file covers the three places that keeps
 * true: the node form, a receiving node, and a hub relaying for someone else.
 */
import './helpers/allowLoopbackTargets';
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import http from 'http';
import type { AddressInfo } from 'net';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import WebSocket from 'ws';
import { setupTestDb, cleanupTestDb, TEST_JWT_SECRET, TEST_USERNAME } from './helpers/setupTestDb';
import { createTestApiToken } from './helpers/apiTokenTestHelper';
import {
  PROXY_HUB_NODE_ID_HEADER,
  PROXY_HUB_NODE_NAME_HEADER,
  PROXY_ROLE_HEADER,
} from '../services/license-headers';
import type { UserRole } from '../services/DatabaseService';

const ADMIN_ONLY = '/api/gitops-metrics';
const READ = '/api/stacks';

let tmpDir: string;
let app: import('express').Express;
let server: http.Server;
let port: number;
let DatabaseService: typeof import('../services/DatabaseService').DatabaseService;

/** A 200 answer from the old receiver, which records every request that reaches it. */
let oldReceiver: http.Server;
let oldReceiverRequests: string[] = [];
let oldReceiverNode: number;

let adminSession: string;
let viewerSession: string;
let receiverUserSession: string;
let apiCredential: string;
let nodeTokenCredential: string;

let seq = 0;

function seedSession(role: UserRole): { session: string; userId: number } {
  const db = DatabaseService.getInstance();
  const username = `credential-kind-${role}-${++seq}`;
  const userId = db.addUser({ username, password_hash: 'unused', role });
  const session = jwt.sign(
    { username, role, tv: db.getUser(userId)!.token_version },
    TEST_JWT_SECRET,
    { expiresIn: '5m' },
  );
  return { session, userId };
}

const bearer = (value: string) => ({ Authorization: `Bearer ${value}` });

function direct(method: 'get' | 'post', path: string, credential: string, headers: Record<string, string> = {}) {
  return request(app)[method](path).set(bearer(credential)).set(headers);
}

function relayed(method: 'get', path: string, session: string, nodeId: number) {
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

async function addNode(name: string, apiUrl: string, credential: string): Promise<number> {
  return DatabaseService.getInstance().addNode({
    name, type: 'remote', mode: 'proxy', compose_dir: '/tmp', is_default: false,
    api_url: apiUrl, api_token: credential,
  });
}

beforeAll(async () => {
  tmpDir = await setupTestDb();
  ({ DatabaseService } = await import('../services/DatabaseService'));
  ({ app, server } = await import('../index'));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;

  adminSession = seedSession('admin').session;
  viewerSession = seedSession('viewer').session;
  receiverUserSession = seedSession('admin').session;

  const adminRow = DatabaseService.getInstance().getUserByUsername(TEST_USERNAME)!;
  apiCredential = createTestApiToken({ db: DatabaseService, scope: 'full-admin', userId: adminRow.id });
  nodeTokenCredential = jwt.sign({ scope: 'node_proxy' }, TEST_JWT_SECRET, { expiresIn: '10m' });

  oldReceiver = http.createServer((req, res) => {
    if (req.url?.startsWith('/api/meta')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ version: '0.98.4', capabilities: ['cross-node-rbac'] }));
      return;
    }
    oldReceiverRequests.push(`${req.method} ${req.url}`);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('[]');
  });
  oldReceiver.on('upgrade', (req, socket) => {
    oldReceiverRequests.push(`UPGRADE ${req.url}`);
    socket.end('HTTP/1.1 418 Reached\r\nConnection: close\r\n\r\n');
  });
  await new Promise<void>((resolve) => oldReceiver.listen(0, '127.0.0.1', resolve));

  oldReceiverNode = await addNode(
    'credential-kind-old-receiver',
    `http://127.0.0.1:${(oldReceiver.address() as AddressInfo).port}`,
    receiverUserSession,
  );
});

afterAll(async () => {
  for (const each of [server, oldReceiver]) {
    each.closeAllConnections();
    await new Promise<void>((resolve) => each.close(() => resolve()));
  }
  cleanupTestDb(tmpDir);
});

beforeEach(() => {
  oldReceiverRequests = [];
});

describe('adding or updating a node credential', () => {
  const proxyBody = (name: string, apiToken: unknown) => ({
    name,
    type: 'remote',
    mode: 'proxy',
    api_url: 'http://192.168.1.77:1852',
    compose_dir: '/app/compose',
    api_token: apiToken,
  });

  it.each([
    ['a user session token', () => receiverUserSession],
    ['an unrecognised value', () => 'not-a-token'],
    ['a value with a bad API token checksum', () => `${apiCredential.slice(0, -1)}${apiCredential.endsWith('A') ? 'B' : 'A'}`],
  ])('refuses %s with an actionable error', async (_label, credential) => {
    const res = await request(app)
      .post('/api/nodes')
      .set(bearer(adminSession))
      .send(proxyBody(`credential-kind-refused-${++seq}`, credential()));
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/node token/i);
    expect(res.body.error).toMatch(/API token/i);
  });

  it('refuses a credential that is not a string without a server error', async () => {
    const res = await request(app)
      .post('/api/nodes')
      .set(bearer(adminSession))
      .send(proxyBody(`credential-kind-number-${++seq}`, 42));
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/node token/i);
  });

  it('accepts a node token or an API token', async () => {
    for (const [kind, credential] of [
      ['node', nodeTokenCredential],
      ['api', apiCredential],
    ] as const) {
      const name = `credential-kind-${kind}-${++seq}`;
      const res = await request(app)
        .post('/api/nodes')
        .set(bearer(adminSession))
        .send(proxyBody(name, credential));
      expect(res.status).toBe(200);
      const created = DatabaseService.getInstance().getNode(res.body.id as number)!;
      expect(created.api_token).toBe(credential);
      expect(created.name).toBe(name);
    }
  });

  it('refuses to rotate a saved credential to a user session token and keeps the old one', async () => {
    const id = await addNode(`credential-kind-rotate-${++seq}`, 'http://192.168.1.77:1852', nodeTokenCredential);
    const res = await request(app)
      .put(`/api/nodes/${id}`)
      .set(bearer(adminSession))
      .send({ api_token: receiverUserSession });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/node token/i);
    expect(DatabaseService.getInstance().getNode(id)!.api_token).toBe(nodeTokenCredential);
  });

  it('rotates a saved credential to another node token', async () => {
    const id = await addNode(`credential-kind-rotate-ok-${++seq}`, 'http://192.168.1.77:1852', nodeTokenCredential);
    const rotated = jwt.sign({ scope: 'pilot_tunnel', nodeId: id }, TEST_JWT_SECRET, { expiresIn: '10m' });
    const res = await request(app)
      .put(`/api/nodes/${id}`)
      .set(bearer(adminSession))
      .send({ api_token: rotated });
    expect(res.status).toBe(200);
    expect(DatabaseService.getInstance().getNode(id)!.api_token).toBe(rotated);
  });
});

describe('a receiving node and a user session credential', () => {
  it('refuses a user session on a request that names a forwarded role', async () => {
    const res = await direct('get', READ, receiverUserSession, { [PROXY_ROLE_HEADER]: 'viewer' });
    expect(res.status).toBe(403);
    expect(res.body.error).toMatch(/node token|API token/i);
  });

  it('refuses a user session on a request that carries relayed machine headers without a role', async () => {
    const res = await direct('get', READ, receiverUserSession, {
      [PROXY_HUB_NODE_ID_HEADER]: '1',
      [PROXY_HUB_NODE_NAME_HEADER]: 'hub',
    });
    expect(res.status).toBe(403);
    expect(res.body.error).toMatch(/node token|API token/i);
  });

  it('keeps an ordinary user session working', async () => {
    expect((await direct('get', READ, receiverUserSession)).status).toBe(200);
    expect((await direct('get', ADMIN_ONLY, adminSession)).status).toBe(200);
  });

  it('keeps an API token and a node token working when they name a role', async () => {
    expect((await direct('get', READ, apiCredential, { [PROXY_ROLE_HEADER]: 'viewer' })).status).toBe(200);
    expect((await direct('get', READ, nodeTokenCredential, { [PROXY_ROLE_HEADER]: 'viewer' })).status).toBe(200);
  });

  it('refuses a user session on a WebSocket upgrade that names a role', async () => {
    expect(await upgradeStatus(adminSession, '/ws/notifications', { [PROXY_ROLE_HEADER]: 'viewer' })).toBe(403);
    expect(await upgradeStatus(adminSession, '/ws/notifications')).toBe(101);
  });
});

describe('a hub relaying a non-admin with a saved user session credential', () => {
  it('refuses before reaching the node, for a node that does not enforce this itself', async () => {
    const res = await relayed('get', READ, viewerSession, oldReceiverNode);
    expect(res.status).toBe(403);
    expect(res.body.error).toMatch(/user session/i);
    expect(res.body.error).toMatch(/node token|API token/i);
    expect(oldReceiverRequests).toEqual([]);
  });

  it('still relays an admin to the same node', async () => {
    const res = await relayed('get', READ, adminSession, oldReceiverNode);
    expect(res.status).toBe(200);
    expect(oldReceiverRequests).toEqual([`GET ${READ}`]);
  });

  it('refuses a WebSocket upgrade for a non-admin before reaching the node', async () => {
    const status = await upgradeStatus(viewerSession, `/ws/notifications?nodeId=${oldReceiverNode}`);
    expect(status).toBe(403);
    expect(oldReceiverRequests).toEqual([]);
  });
});
