/**
 * Signing out closes the live connections the session opened.
 *
 * WebSockets and server-sent event streams authenticate once, when they open.
 * Sign out must end them too, or a stolen cookie that opened a stream keeps it
 * after the user signs out. Covers a local WebSocket, a local event stream, a
 * remote node's event stream relayed through the hub, and the refusal of a
 * token without a session id at upgrade.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import http from 'http';
import fs from 'fs';
import path from 'path';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import WebSocket from 'ws';
import { setupTestDb, cleanupTestDb, TEST_USERNAME, TEST_PASSWORD, TEST_JWT_SECRET } from './helpers/setupTestDb';

let tmpDir: string;
let server: http.Server;
let app: import('express').Express;
let upstream: http.Server;
let upstreamStreamClosed: Promise<void>;
let remoteNodeId: number;

beforeAll(async () => {
  tmpDir = await setupTestDb();
  const mod = await import('../index');
  server = mod.server;
  app = mod.app;
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

  // A remote node that answers one long-lived event stream.
  let markClosed: () => void = () => {};
  upstreamStreamClosed = new Promise<void>((resolve) => { markClosed = resolve; });
  upstream = http.createServer((req, res) => {
    if (req.url?.startsWith('/api/meta')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ version: '0.100.0', capabilities: ['cross-node-rbac'] }));
      return;
    }
    if (req.url?.startsWith('/api/mesh/activity/stream')) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(': open\n\n');
      res.on('close', () => markClosed());
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const { DatabaseService } = await import('../services/DatabaseService');
  remoteNodeId = DatabaseService.getInstance().addNode({
    name: 'signout-remote',
    type: 'remote',
    mode: 'proxy',
    compose_dir: '/tmp',
    is_default: false,
    api_url: `http://127.0.0.1:${(upstream.address() as import('net').AddressInfo).port}`,
    api_token: jwt.sign({ scope: 'node_proxy' }, 'remote-secret'),
  });
});

afterAll(async () => {
  server.closeAllConnections();
  upstream.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await new Promise<void>((resolve) => upstream.close(() => resolve()));
  cleanupTestDb(tmpDir);
});

function port(): number {
  return (server.address() as import('net').AddressInfo).port;
}

async function signIn(): Promise<string> {
  const res = await request(app).post('/api/auth/login').send({ username: TEST_USERNAME, password: TEST_PASSWORD });
  const entries = res.headers['set-cookie'] as unknown as string[];
  return entries.find((c) => c.startsWith('sencho_token='))!.split(';')[0].slice('sencho_token='.length);
}

async function signOut(token: string): Promise<void> {
  const res = await request(app).post('/api/auth/logout').set('Cookie', `sencho_token=${token}`);
  expect(res.status).toBe(200);
}

function openSocket(token: string, wsPath: string): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port()}${wsPath}`, { headers: { Cookie: `sencho_token=${token}` } });
    ws.once('open', () => resolve(ws));
    ws.once('unexpected-response', (_req, res) => reject(new Error(`upgrade refused: ${res.statusCode}`)));
    ws.once('error', reject);
  });
}

function upgradeStatus(token: string, wsPath: string): Promise<number> {
  return new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port()}${wsPath}`, { headers: { Cookie: `sencho_token=${token}` } });
    ws.once('open', () => { ws.close(); resolve(101); });
    ws.once('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0));
    ws.once('error', () => resolve(0));
  });
}

function closed(ws: WebSocket): Promise<void> {
  if (ws.readyState === WebSocket.CLOSED) return Promise.resolve();
  return new Promise((resolve) => ws.once('close', () => resolve()));
}

/** Open an event stream through the hub and resolve once its headers arrive. */
function openStream(token: string, streamPath: string, nodeId?: number): Promise<http.IncomingMessage> {
  return new Promise((resolve, reject) => {
    const req = http.get({
      host: '127.0.0.1',
      port: port(),
      path: streamPath,
      headers: { Cookie: `sencho_token=${token}`, ...(nodeId ? { 'x-node-id': String(nodeId) } : {}) },
    }, (res) => {
      if (res.statusCode !== 200) reject(new Error(`stream refused: ${res.statusCode}`));
      res.resume();
      resolve(res);
    });
    req.on('error', () => { /* the stream is torn down on purpose */ });
  });
}

function streamEnded(res: http.IncomingMessage): Promise<void> {
  if (res.destroyed || res.complete) return Promise.resolve();
  return new Promise((resolve) => res.once('close', () => resolve()));
}

function within<T>(promise: Promise<T>, ms = 2000): Promise<T> {
  return Promise.race([promise, new Promise<T>((_, reject) => setTimeout(() => reject(new Error(`not settled within ${ms}ms`)), ms))]);
}

describe('WebSockets of a signed-out session', () => {
  it('closes the session\'s socket, refuses its reconnect, and leaves other sessions\' sockets open', async () => {
    const mine = await signIn();
    const other = await signIn();
    const myWs = await openSocket(mine, '/ws/notifications');
    const otherWs = await openSocket(other, '/ws/notifications');

    await signOut(mine);

    await within(closed(myWs));
    expect(otherWs.readyState).toBe(WebSocket.OPEN);
    expect(await upgradeStatus(mine, '/ws/notifications')).toBe(401);
    otherWs.close();
  });

  it('refuses a token without a session id at upgrade', async () => {
    const legacy = jwt.sign({ username: TEST_USERNAME, role: 'admin', tv: 1 }, TEST_JWT_SECRET, { expiresIn: '1h' });
    expect(await upgradeStatus(legacy, '/ws/notifications')).toBe(401);
    expect(await upgradeStatus(legacy, '/ws')).toBe(401);
  });
});

describe('event streams of a signed-out session', () => {
  it('ends a local event stream', async () => {
    const token = await signIn();
    const stream = await openStream(token, '/api/mesh/activity/stream');

    await signOut(token);

    await within(streamEnded(stream));
  });

  it('ends a remote node\'s event stream on both legs of the hub relay', async () => {
    const token = await signIn();
    const stream = await openStream(token, '/api/mesh/activity/stream', remoteNodeId);

    await signOut(token);

    await within(streamEnded(stream));
    await within(upstreamStreamClosed);
  });
});

describe('every event stream is tied to its session', () => {
  // A new event-stream endpoint that forgets to register itself would keep
  // streaming after sign out. Every file that opens one must call the tracker.
  it('calls trackSessionStream wherever a response is set to text/event-stream', () => {
    const root = path.resolve(__dirname, '..');
    const offenders: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.name === '__tests__' || entry.name === 'node_modules') continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) { walk(full); continue; }
        if (!entry.name.endsWith('.ts')) continue;
        const text = fs.readFileSync(full, 'utf8');
        if (/setHeader\(\s*'Content-Type',\s*'text\/event-stream'/.test(text) && !text.includes('trackSessionStream(')) {
          offenders.push(path.relative(root, full));
        }
      }
    };
    walk(root);
    expect(offenders).toEqual([]);
  });
});
