/**
 * Signing out closes the live connections the session opened.
 *
 * WebSockets and server-sent event streams authenticate once, when they open.
 * Sign out must end them too, or a stolen cookie that opened a stream keeps it
 * after the user signs out. Covers a local WebSocket, a local event stream, a
 * remote node's event stream relayed through the hub, and the refusal of a
 * token without a session id at upgrade.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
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
// A remote stream whose headers wait until the test releases them. The test
// arms these before it opens the stream; the remote resolves them.
let releaseSlowHeaders: () => void = () => {};
let markSlowArrived: () => void = () => {};
let markSlowClosed: () => void = () => {};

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
    if (req.url?.startsWith('/api/mesh/activity/stream?slow=1')) {
      res.on('close', () => markSlowClosed());
      releaseSlowHeaders = () => {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write(': open\n\n');
      };
      markSlowArrived();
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
    // A stream torn down before its headers reach the client rejects here.
    req.on('error', reject);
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

  it('reads the session once per upgrade', async () => {
    const { DatabaseService } = await import('../services/DatabaseService');
    const token = await signIn();
    const spy = vi.spyOn(DatabaseService.getInstance(), 'getUserSession');
    try {
      const ws = await openSocket(token, '/ws/notifications');
      expect(spy).toHaveBeenCalledTimes(1);
      ws.close();
    } finally {
      spy.mockRestore();
    }
  });

  it('refuses a token without a session id at upgrade, and an unscoped token that names no user', async () => {
    const legacy = jwt.sign({ username: TEST_USERNAME, role: 'admin', tv: 1 }, TEST_JWT_SECRET, { expiresIn: '1h' });
    expect(await upgradeStatus(legacy, '/ws/notifications')).toBe(401);
    expect(await upgradeStatus(legacy, '/ws')).toBe(401);
    const nameless = jwt.sign({ role: 'admin' }, TEST_JWT_SECRET, { expiresIn: '1h' });
    expect(await upgradeStatus(nameless, '/ws/notifications')).toBe(401);
  });

  it('keeps an API token\'s socket working after its owner signs out', async () => {
    const { DatabaseService } = await import('../services/DatabaseService');
    const { createTestApiToken } = await import('./helpers/apiTokenTestHelper');
    const owner = DatabaseService.getInstance().getUserByUsername(TEST_USERNAME)!;
    const apiToken = createTestApiToken({ db: DatabaseService, scope: 'read-only', userId: owner.id, name: `ws-signout-${Date.now()}` });
    await signOut(await signIn());
    const status = await new Promise<number>((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port()}/ws/notifications`, { headers: { Authorization: `Bearer ${apiToken}` } });
      ws.once('open', () => { ws.close(); resolve(101); });
      ws.once('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0));
      ws.once('error', () => resolve(0));
    });
    expect(status).toBe(101);
  });

  it('leaves live sockets alone on a password change, as before', async () => {
    const bcrypt = (await import('bcrypt')).default;
    const { DatabaseService } = await import('../services/DatabaseService');
    DatabaseService.getInstance().addUser({ username: 'ws-pw-user', password_hash: await bcrypt.hash('first-password-123', 1), role: 'admin' });
    const login = async () => {
      const res = await request(app).post('/api/auth/login').send({ username: 'ws-pw-user', password: 'first-password-123' });
      return (res.headers['set-cookie'] as unknown as string[]).find((c) => c.startsWith('sencho_token='))!.split(';')[0].slice('sencho_token='.length);
    };
    const changer = await login();
    const otherDevice = await login();
    const otherWs = await openSocket(otherDevice, '/ws/notifications');

    const res = await request(app)
      .put('/api/auth/password')
      .set('Cookie', `sencho_token=${changer}`)
      .send({ oldPassword: 'first-password-123', newPassword: 'second-password-456' });
    expect(res.status).toBe(200);
    // Longer than BRIDGE_CLOSE_GRACE_MS (proxy/websocketProxy.ts), so a
    // delayed close would show.
    await new Promise((resolve) => setTimeout(resolve, 1500));

    // The other device's requests are refused, but its open socket stays.
    expect((await request(app).get('/api/auth/check').set('Cookie', `sencho_token=${otherDevice}`)).status).toBe(401);
    expect(otherWs.readyState).toBe(WebSocket.OPEN);
    otherWs.close();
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

  it('closes a remote stream whose headers arrive only after the sign out', async () => {
    const token = await signIn();
    const slowRequestArrived = new Promise<void>((resolve) => { markSlowArrived = resolve; });
    const slowStreamClosed = new Promise<void>((resolve) => { markSlowClosed = resolve; });
    // Settles to undefined when the hub tears the stream down before headers.
    const opened = openStream(token, '/api/mesh/activity/stream?slow=1', remoteNodeId).catch(() => undefined);
    await within(slowRequestArrived);

    await signOut(token);
    releaseSlowHeaders();

    await within(slowStreamClosed);
    const stream = await opened;
    if (stream) await within(streamEnded(stream));
  });

  it('closes at once a connection registered under a session that has already ended', async () => {
    const { DatabaseService } = await import('../services/DatabaseService');
    const { startUserSession, endUserSession } = await import('../helpers/userSession');
    const { trackSessionSocket, SessionConnectionRegistry } = await import('../services/SessionConnectionRegistry');
    const { PassThrough } = await import('stream');
    const owner = DatabaseService.getInstance().getUserByUsername(TEST_USERNAME)!;
    const sid = startUserSession(owner.id, 'session', false, Date.now() + 60_000);
    endUserSession(sid);
    const socket = new PassThrough();

    trackSessionSocket(sid, socket);

    expect(socket.destroyed).toBe(true);
    await new Promise((resolve) => setImmediate(resolve));
    expect(SessionConnectionRegistry.getInstance().count(sid)).toBe(0);
  });

  it('closes an event stream registered under an unknown session, or when the session cannot be read', async () => {
    const { DatabaseService } = await import('../services/DatabaseService');
    const { trackSessionStream } = await import('../services/SessionConnectionRegistry');
    const { EventEmitter } = await import('events');
    const fakeStream = () => Object.assign(new EventEmitter(), { writableEnded: false, destroyed: false, destroy: vi.fn() });
    const unknown = fakeStream();
    trackSessionStream({ sessionId: 'no-such-session' } as unknown as import('express').Request, unknown as unknown as import('express').Response);
    expect(unknown.destroy).toHaveBeenCalledTimes(1);

    const db = DatabaseService.getInstance();
    const spy = vi.spyOn(db, 'getUserSession').mockImplementation(() => { throw new Error('database is locked'); });
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const unreadable = fakeStream();
      trackSessionStream({ sessionId: 'any-session' } as unknown as import('express').Request, unreadable as unknown as import('express').Response);
      expect(unreadable.destroy).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
      errorSpy.mockRestore();
    }
  });
});

describe('every event stream is tied to its session', () => {
  // A new event-stream endpoint that forgets to register itself would keep
  // streaming after sign out. Every file that opens one must call the tracker.
  // Remote streams relayed by the hub are registered in remoteNodeProxy.ts,
  // which is covered by the relay test above.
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
        if (/(setHeader|writeHead)\([\s\S]{0,160}?text\/event-stream/.test(text) && !text.includes('trackSessionStream(')) {
          offenders.push(path.relative(root, full));
        }
      }
    };
    walk(root);
    expect(offenders).toEqual([]);
  });
});

describe('the container log stream', () => {
  async function streamWith(beforeLogs: (res: import('events').EventEmitter & { destroyed: boolean }) => void, sessionId?: string) {
    const { default: DockerController } = await import('../services/DockerController');
    const { DatabaseService } = await import('../services/DatabaseService');
    const { EventEmitter } = await import('events');
    const { PassThrough } = await import('stream');
    const controller = DockerController.getInstance(DatabaseService.getInstance().getLocalNodeId() ?? undefined);
    const logStream = new PassThrough();
    const logs = vi.fn(async () => logStream);
    const docker = (controller as unknown as { docker: { getContainer: (id: string) => unknown } }).docker;
    const spy = vi.spyOn(docker, 'getContainer').mockReturnValue({ logs } as never);
    const res = Object.assign(new EventEmitter(), {
      destroyed: false,
      writableEnded: false,
      setHeader: vi.fn(),
      flushHeaders: vi.fn(),
      write: vi.fn(),
      end: vi.fn(),
      destroy: (): void => { res.destroyed = true; res.emit('close'); },
    });
    const req = Object.assign(new EventEmitter(), { sessionId });
    logs.mockImplementation(async () => { beforeLogs(res); return logStream; });
    try {
      await controller.streamContainerLogs('demo', req, res);
    } finally {
      spy.mockRestore();
    }
    return { logStream, logs };
  }

  it('ends the docker stream when the response closed while it was being opened', async () => {
    const { logStream } = await streamWith((res) => { res.destroyed = true; res.emit('close'); });
    expect(logStream.destroyed).toBe(true);
  });

  it('never opens a docker stream for a session that has already ended', async () => {
    const { logs } = await streamWith(() => {}, 'ended-or-unknown-session');
    expect(logs).not.toHaveBeenCalled();
  });
});

