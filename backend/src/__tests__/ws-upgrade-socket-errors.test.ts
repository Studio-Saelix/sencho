/**
 * Socket errors on accepted WebSocket upgrades.
 *
 * The server owns the errors of a socket from the moment it receives the
 * upgrade. These tests go through the real HTTP server and dispatcher, produce
 * an error at each stage of an upgrade, and check that it is handled and that
 * the remote leg is released.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import http from 'http';
import net, { type AddressInfo } from 'net';
import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import WebSocket, { WebSocketServer } from 'ws';
import { setupTestDb, cleanupTestDb, TEST_USERNAME, TEST_JWT_SECRET } from './helpers/setupTestDb';
import { signTestSession } from './helpers/sessionToken';
import { collectUnhandledErrors } from './helpers/collectUnhandledErrors';
import { decodeJsonFrame, type JsonFrame } from '../pilot/protocol';

type UpstreamMode = 'hold' | 'accept' | 'refuse-streaming' | 'hold-console-token';

const PATHS: Array<[string, string]> = [
  ['stack logs', '/api/stacks/web/logs'],
  ['notifications', '/ws/notifications'],
  ['container exec and stats', '/ws'],
  ['host console', '/api/system/host-console'],
];

let tmpDir: string;
let server: http.Server;
let port: number;
let cookie: string;
let proxyNodeId: number;
let pilotNodeId: number;

let upstream: http.Server;
let upstreamWss: WebSocketServer;
let upstreamMode: UpstreamMode = 'hold';
/** One entry per upgrade request the remote saw, with its connection. */
let upstreamUpgrades: net.Socket[] = [];
let consoleTokenRequests = 0;
let releaseConsoleToken: () => void = () => undefined;

const unhandled = collectUnhandledErrors();

async function listen(target: http.Server): Promise<number> {
  await new Promise<void>((resolve) => target.listen(0, '127.0.0.1', resolve));
  return (target.address() as AddressInfo).port;
}

async function until(check: () => boolean, what: string, ms = 5000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/** Let queued socket callbacks run before asserting that nothing was raised. */
const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 100));

/** Open a TCP connection to the server and send a WebSocket upgrade request. */
async function rawUpgrade(
  path: string,
  headers: Record<string, string> = { Cookie: cookie },
): Promise<{ client: net.Socket; hubSocket: net.Socket; received: () => string }> {
  const accepted = new Promise<net.Socket>((resolve) => server.once('connection', resolve));
  const client = net.connect(port, '127.0.0.1');
  client.on('error', () => undefined);
  let data = '';
  client.on('data', (chunk) => { data += chunk.toString('latin1'); });
  const hubSocket = await accepted;
  client.write([
    `GET ${path} HTTP/1.1`,
    `Host: 127.0.0.1:${port}`,
    'Connection: Upgrade',
    'Upgrade: websocket',
    'Sec-WebSocket-Version: 13',
    `Sec-WebSocket-Key: ${crypto.randomBytes(16).toString('base64')}`,
    ...Object.entries(headers).map(([name, value]) => `${name}: ${value}`),
    '', '',
  ].join('\r\n'));
  return { client, hubSocket, received: () => data };
}

beforeAll(async () => {
  tmpDir = await setupTestDb();
  ({ server } = await import('../index'));
  port = await listen(server);

  upstream = http.createServer((req, res) => {
    if (req.url === '/api/system/console-token') {
      consoleTokenRequests += 1;
      const answer = (): void => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ token: 'console-token' }));
      };
      if (upstreamMode === 'hold-console-token') releaseConsoleToken = answer;
      else answer();
      return;
    }
    res.writeHead(404).end();
  });
  upstreamWss = new WebSocketServer({ noServer: true });
  upstream.on('upgrade', (req, socket: net.Socket, head) => {
    socket.on('error', () => undefined);
    // The held socket has no reader, so drain it to observe the hub leaving.
    if (upstreamMode !== 'accept') {
      socket.resume();
      socket.on('end', () => socket.destroy());
    }
    upstreamUpgrades.push(socket);
    if (upstreamMode === 'accept') upstreamWss.handleUpgrade(req, socket, head, () => undefined);
    if (upstreamMode === 'refuse-streaming') {
      socket.write('HTTP/1.1 503 Service Unavailable\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nfirst\r\n');
    }
  });
  const upstreamPort = await listen(upstream);

  const { DatabaseService } = await import('../services/DatabaseService');
  const db = DatabaseService.getInstance();
  // A paid tier skips the host console capability probe, so that path reaches
  // the console token exchange and the bridge like the others.
  db.setSystemState('license_status', 'active');
  proxyNodeId = db.addNode({
    name: 'socket-errors-proxy', type: 'remote', compose_dir: '/tmp', is_default: false,
    api_url: `http://127.0.0.1:${upstreamPort}`, api_token: 'node-token',
  });
  pilotNodeId = db.addNode({
    name: 'socket-errors-pilot', type: 'remote', mode: 'pilot_agent', compose_dir: '/tmp', is_default: false,
    api_url: '', api_token: '',
  });
  cookie = `sencho_token=${signTestSession({ username: TEST_USERNAME }, TEST_JWT_SECRET, { expiresIn: '5m' })}`;
});

afterAll(async () => {
  server.closeAllConnections();
  upstream.closeAllConnections();
  upstreamWss.close();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await new Promise<void>((resolve) => upstream.close(() => resolve()));
  cleanupTestDb(tmpDir);
});

beforeEach(() => {
  upstreamMode = 'hold';
  upstreamUpgrades = [];
  consoleTokenRequests = 0;
});

afterEach(() => {
  for (const socket of upstreamUpgrades) socket.destroy();
  vi.restoreAllMocks();
});

describe('a client socket error while a remote WebSocket is being bridged', () => {
  it.each(PATHS)('is handled before the node answers, and the node leg is closed (%s)', async (_label, path) => {
    const { client, hubSocket } = await rawUpgrade(`${path}?nodeId=${proxyNodeId}`);
    await until(() => upstreamUpgrades.length === 1, 'the node to see the upgrade');

    client.resetAndDestroy();

    await until(() => hubSocket.destroyed, 'the hub to release the client socket');
    await until(() => upstreamUpgrades[0].destroyed, 'the node leg to close');
    await settle();
    expect(unhandled).toEqual([]);
  });

  it('is handled while the hub waits for a console token, and the node leg is never opened', async () => {
    upstreamMode = 'hold-console-token';
    const { client, hubSocket } = await rawUpgrade(`/api/system/host-console?nodeId=${proxyNodeId}`);
    await until(() => consoleTokenRequests === 1, 'the console token request');

    client.resetAndDestroy();
    await until(() => hubSocket.destroyed, 'the hub to release the client socket');
    releaseConsoleToken();
    await settle();

    expect(unhandled).toEqual([]);
    expect(upstreamUpgrades).toHaveLength(0);
  });

  it('is handled while the node is still sending a refusal', async () => {
    upstreamMode = 'refuse-streaming';
    const { client, hubSocket, received } = await rawUpgrade(`/api/stacks/web/logs?nodeId=${proxyNodeId}`);
    await until(() => received().includes('first'), 'the start of the refusal');

    client.resetAndDestroy();

    await until(() => hubSocket.destroyed, 'the hub to release the client socket');
    await until(() => upstreamUpgrades[0].destroyed, 'the node leg to close');
    await settle();
    expect(unhandled).toEqual([]);
  });

  it('is handled once the bridge is open, and the node leg is closed', async () => {
    upstreamMode = 'accept';
    const { client, received } = await rawUpgrade(`/api/stacks/web/logs?nodeId=${proxyNodeId}`);
    await until(() => received().includes('101 Switching Protocols'), 'the bridge to open');

    client.resetAndDestroy();

    await until(() => upstreamUpgrades[0].destroyed, 'the node leg to close');
    await settle();
    expect(unhandled).toEqual([]);
  });
});

describe('a client socket error while a Pilot WebSocket is being bridged', () => {
  it('is handled before the agent accepts, and the agent is told the stream is over', async () => {
    const { PilotTunnelManager } = await import('../services/PilotTunnelManager');
    // The agent end of a real tunnel WebSocket, held by the test.
    const tunnelServer = http.createServer();
    const tunnelWss = new WebSocketServer({ server: tunnelServer });
    const tunnelPort = await listen(tunnelServer);
    const hubEnd = new Promise<WebSocket>((resolve) => tunnelWss.once('connection', resolve));
    const agent = new WebSocket(`ws://127.0.0.1:${tunnelPort}`);
    const frames: JsonFrame[] = [];
    agent.on('message', (data, isBinary) => {
      if (!isBinary) frames.push(decodeJsonFrame(data.toString()));
    });
    await PilotTunnelManager.getInstance().registerTunnel(pilotNodeId, await hubEnd);

    try {
      const { client, hubSocket } = await rawUpgrade(`/api/stacks/web/logs?nodeId=${pilotNodeId}`);
      await until(() => frames.some((frame) => frame.t === 'ws_open'), 'the stream to reach the agent');
      const opened = frames.find((frame) => frame.t === 'ws_open') as Extract<JsonFrame, { t: 'ws_open' }>;

      client.resetAndDestroy();
      await until(() => hubSocket.destroyed, 'the hub to release the client socket');
      await until(() => frames.some((frame) => frame.t === 'ws_close' && frame.s === opened.s), 'the agent to be told');
      await settle();
      expect(unhandled).toEqual([]);
    } finally {
      PilotTunnelManager.getInstance().closeTunnel(pilotNodeId);
      agent.terminate();
      tunnelWss.close();
      tunnelServer.closeAllConnections();
      await new Promise<void>((resolve) => tunnelServer.close(() => resolve()));
    }
  });
});

describe('a protocol error on an accepted WebSocket', () => {
  /** A text frame without the mask every client frame must carry. */
  const UNMASKED_FRAME = Buffer.from([0x81, 0x01, 0x61]);

  async function sendInvalidFrame(path: string, headers?: Record<string, string>): Promise<net.Socket> {
    const { client, hubSocket, received } = await rawUpgrade(path, headers);
    await until(() => received().includes('101 Switching Protocols'), 'the upgrade');
    client.write(UNMASKED_FRAME);
    await settle();
    client.end();
    return hubSocket;
  }

  it.each(PATHS)('closes only that connection (%s)', async (_label, path) => {
    // Keep the handlers off Docker and the host shell.
    const { ComposeService } = await import('../services/ComposeService');
    const { HostTerminalService } = await import('../services/HostTerminalService');
    vi.spyOn(ComposeService.prototype, 'streamLogs').mockImplementation(() => undefined);
    vi.spyOn(HostTerminalService, 'spawnTerminal').mockImplementation(() => undefined);

    const hubSocket = await sendInvalidFrame(path);

    await until(() => hubSocket.destroyed, 'the connection to close');
    expect(unhandled).toEqual([]);
  });

  it('closes only that connection (mesh tunnel)', async () => {
    const token = jwt.sign({ scope: 'node_proxy' }, TEST_JWT_SECRET, { expiresIn: '1m' });
    const hubSocket = await sendInvalidFrame('/api/mesh/proxy-tunnel?nodeId=1', { Authorization: `Bearer ${token}` });
    await until(() => hubSocket.destroyed, 'the connection to close');
    expect(unhandled).toEqual([]);
  });

  it('closes only that connection (Pilot tunnel refused for capacity)', async () => {
    const { DatabaseService } = await import('../services/DatabaseService');
    const { PilotTunnelManager, PilotTunnelCapacityError } = await import('../services/PilotTunnelManager');
    vi.spyOn(PilotTunnelManager.getInstance(), 'registerTunnel').mockRejectedValue(new PilotTunnelCapacityError(1));
    const token = jwt.sign(
      { scope: 'pilot_enroll', nodeId: pilotNodeId, enrollNonce: crypto.randomUUID() },
      TEST_JWT_SECRET, { expiresIn: '5m' },
    );
    DatabaseService.getInstance().createPilotEnrollment(
      pilotNodeId, crypto.createHash('sha256').update(token).digest('hex'), Date.now() + 300_000,
    );

    const hubSocket = await sendInvalidFrame('/api/pilot/tunnel', { Authorization: `Bearer ${token}` });

    await until(() => hubSocket.destroyed, 'the connection to close');
    expect(unhandled).toEqual([]);
  });
});

describe('a protocol error on a mesh tunnel this server dialed', () => {
  it('is handled when it arrives together with the handshake answer', async () => {
    const { DatabaseService } = await import('../services/DatabaseService');
    const { MeshProxyTunnelDialer } = await import('../services/MeshProxyTunnelDialer');
    // Answers the upgrade and sends a frame with reserved bits set in one write.
    const node = http.createServer();
    const nodeSockets: net.Socket[] = [];
    node.on('upgrade', (req, socket: net.Socket) => {
      socket.on('error', () => undefined);
      socket.resume();
      socket.on('end', () => socket.destroy());
      nodeSockets.push(socket);
      const accept = crypto.createHash('sha1')
        .update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
      socket.write(Buffer.concat([
        Buffer.from(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`),
        Buffer.from([0xff, 0x01, 0x61]),
      ]));
    });
    const nodePort = await listen(node);
    const nodeId = DatabaseService.getInstance().addNode({
      name: 'socket-errors-dialed', type: 'remote', compose_dir: '/tmp', is_default: false,
      api_url: `http://127.0.0.1:${nodePort}`, api_token: 'node-token',
    });

    const dialer = MeshProxyTunnelDialer.getInstance();
    try {
      await dialer.ensureBridge(nodeId);
      await until(() => nodeSockets[0]?.destroyed === true, 'the dialed connection to close');
      await settle();
      expect(unhandled).toEqual([]);
    } finally {
      MeshProxyTunnelDialer.resetForTest();
      for (const socket of nodeSockets) socket.destroy();
      node.closeAllConnections();
      await new Promise<void>((resolve) => node.close(() => resolve()));
    }
  });
});
