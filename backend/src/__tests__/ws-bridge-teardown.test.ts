/**
 * A bridged WebSocket closes on both legs.
 *
 * The hub relays a browser's socket to a remote node through http-proxy. When
 * the hub destroys the browser-side socket (signing out closes the session's
 * sockets this way), the upstream leg to the node must close too, for a proxy
 * node and for a Pilot node reached through its loopback bridge. Closing the
 * upstream leg must close the browser side as well.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import http from 'http';
import type { Duplex } from 'stream';
import WebSocket, { WebSocketServer } from 'ws';
import { handleRemoteForwarder } from '../websocket/remoteForwarder';
import { SessionConnectionRegistry } from '../services/SessionConnectionRegistry';
import type { ProxyTarget } from '../services/NodeRegistry';
import { setupTestDb, cleanupTestDb } from './helpers/setupTestDb';

let tmpDir: string;
let upstream: http.Server;
let upstreamWss: WebSocketServer;
let hub: http.Server;
let target: ProxyTarget;
const upstreamSockets: WebSocket[] = [];
let lastSid = '';
let lastHubSocket: Duplex | undefined;

beforeAll(async () => {
  tmpDir = await setupTestDb();
  upstream = http.createServer();
  upstreamWss = new WebSocketServer({ server: upstream });
  upstreamWss.on('connection', (ws) => { upstreamSockets.push(ws); });
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));

  hub = http.createServer();
  let counter = 0;
  hub.on('upgrade', (req, socket, head) => {
    counter += 1;
    lastSid = `bridge-session-${counter}`;
    lastHubSocket = socket;
    // The registry entry that sign out tears down; the session row check in
    // trackSessionSocket is covered by the sign-out connection tests.
    SessionConnectionRegistry.getInstance().register(lastSid, () => socket.destroy());
    void handleRemoteForwarder(req, socket, head, { pathname: '/ws/notifications', target });
  });
  await new Promise<void>((resolve) => hub.listen(0, '127.0.0.1', resolve));
});

afterEach(() => {
  for (const ws of upstreamSockets.splice(0)) ws.terminate();
});

afterAll(async () => {
  hub.closeAllConnections();
  await new Promise<void>((resolve) => hub.close(() => resolve()));
  await new Promise<void>((resolve) => upstreamWss.close(() => resolve()));
  upstream.closeAllConnections();
  await new Promise<void>((resolve) => upstream.close(() => resolve()));
  cleanupTestDb(tmpDir);
});

function upstreamUrl(): string {
  return `http://127.0.0.1:${(upstream.address() as import('net').AddressInfo).port}`;
}

async function connectThroughHub(): Promise<{ client: WebSocket; remote: WebSocket }> {
  const before = upstreamSockets.length;
  const client = new WebSocket(`ws://127.0.0.1:${(hub.address() as import('net').AddressInfo).port}/ws/notifications`);
  await new Promise<void>((resolve, reject) => {
    client.once('open', () => resolve());
    client.once('error', reject);
  });
  for (let i = 0; i < 100 && upstreamSockets.length === before; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  const remote = upstreamSockets[upstreamSockets.length - 1];
  if (!remote) throw new Error('upstream never saw the bridged socket');
  return { client, remote };
}

function closed(ws: WebSocket, ms = 2000): Promise<void> {
  if (ws.readyState === WebSocket.CLOSED) return Promise.resolve();
  return Promise.race([
    new Promise<void>((resolve) => ws.once('close', () => resolve())),
    new Promise<void>((_, reject) => setTimeout(() => reject(new Error('leg stayed open')), ms)),
  ]);
}

const TARGETS: Array<[string, () => ProxyTarget]> = [
  ['proxy node', () => ({ apiUrl: upstreamUrl(), apiToken: 'node-token', trustedLoopback: false })],
  ['Pilot loopback bridge', () => ({ apiUrl: upstreamUrl(), apiToken: '', trustedLoopback: true })],
];

describe.each(TARGETS)('bridge to a %s', (_label, makeTarget) => {
  it('closes the upstream leg when the session\'s client socket is destroyed', async () => {
    target = makeTarget();
    const { client, remote } = await connectThroughHub();

    expect(SessionConnectionRegistry.getInstance().closeSession(lastSid)).toBe(1);

    await closed(remote);
    await closed(client);
  });

  it('closes the client leg when the upstream leg is destroyed', async () => {
    target = makeTarget();
    const { client, remote } = await connectThroughHub();

    remote.terminate();

    await closed(client);
    const hubSocket = lastHubSocket!;
    if (!hubSocket.destroyed) await new Promise((resolve) => hubSocket.once('close', resolve));
    expect(hubSocket.destroyed).toBe(true);
  });
});

describe('a bridge whose client is already gone', () => {
  it('aborts the upstream request instead of opening the remote leg', async () => {
    const { EventEmitter } = await import('events');
    const { PassThrough } = await import('stream');
    const { bindBridgedSocketLifetimes } = await import('../proxy/websocketProxy');
    const proxyReq = Object.assign(new EventEmitter(), { destroy: vi.fn() });
    const socket = new PassThrough();
    socket.destroy();

    bindBridgedSocketLifetimes(proxyReq as unknown as import('http').ClientRequest, socket);

    expect(proxyReq.destroy).toHaveBeenCalledTimes(1);
  });

  it('never forwards a client socket destroyed while the forwarder was still preparing', async () => {
    const { PassThrough } = await import('stream');
    const { IncomingMessage } = await import('http');
    const { Socket } = await import('net');
    const { wsProxyServer } = await import('../proxy/websocketProxy');
    const proxySpy = vi.spyOn(wsProxyServer, 'ws').mockImplementation(() => {});
    const req = new IncomingMessage(new Socket());
    req.url = '/ws/notifications';
    req.headers.host = 'hub.example';
    const socket = new PassThrough();
    socket.destroy();

    try {
      await handleRemoteForwarder(req, socket, Buffer.alloc(0), {
        pathname: '/ws/notifications',
        target: { apiUrl: upstreamUrl(), apiToken: '', trustedLoopback: true },
      });
      expect(proxySpy).not.toHaveBeenCalled();
    } finally {
      proxySpy.mockRestore();
    }
  });

  it('mints no console token for a client that left during the target check', async () => {
    const { IncomingMessage } = await import('http');
    const { Socket } = await import('net');
    const { PassThrough } = await import('stream');
    const tokenRequests: string[] = [];
    const tokenServer = http.createServer((req, res) => {
      tokenRequests.push(req.url ?? '');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ token: 'console-token' }));
    });
    await new Promise<void>((resolve) => tokenServer.listen(0, '127.0.0.1', resolve));
    try {
      const req = new IncomingMessage(new Socket());
      req.url = '/api/system/host-console';
      req.headers.host = 'hub.example';
      const socket = new PassThrough();
      const forwarding = handleRemoteForwarder(req, socket, Buffer.alloc(0), {
        pathname: '/api/system/host-console',
        target: {
          apiUrl: `http://127.0.0.1:${(tokenServer.address() as import('net').AddressInfo).port}`,
          apiToken: 'node-token',
          trustedLoopback: false,
        },
      });
      // The forwarder is now awaiting its target check; the client leaves.
      socket.destroy();
      await forwarding;
      expect(tokenRequests).toEqual([]);
    } finally {
      tokenServer.closeAllConnections();
      await new Promise<void>((resolve) => tokenServer.close(() => resolve()));
    }
  });
});

