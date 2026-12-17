/**
 * A bridged WebSocket closes on both legs.
 *
 * The hub relays a browser's socket to a remote node through http-proxy. When
 * the hub destroys the browser-side socket (signing out closes the session's
 * sockets this way), the upstream leg to the node must close too, for a proxy
 * node and for a Pilot node reached through its loopback bridge. Closing the
 * upstream leg must close the browser side as well.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import http from 'http';
import type { Duplex } from 'stream';
import WebSocket, { WebSocketServer } from 'ws';
import { handleRemoteForwarder } from '../websocket/remoteForwarder';
import { SessionConnectionRegistry, trackSessionSocket } from '../services/SessionConnectionRegistry';
import type { ProxyTarget } from '../services/NodeRegistry';

let upstream: http.Server;
let upstreamWss: WebSocketServer;
let hub: http.Server;
let target: ProxyTarget;
const upstreamSockets: WebSocket[] = [];
let lastSid = '';
let lastHubSocket: Duplex | undefined;

beforeAll(async () => {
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
    trackSessionSocket(lastSid, socket);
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
    expect(lastHubSocket?.destroyed).toBe(true);
  });
});
