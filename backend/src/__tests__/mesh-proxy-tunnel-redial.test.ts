/**
 * Mesh connection to a proxy-mode node whose address or token changes: the
 * dialer replaces the connection with one to the saved target. Runs the real
 * dial path against two local WebSocket peers.
 */
import http from 'http';
import type { AddressInfo } from 'net';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { WebSocketServer } from 'ws';
import { setupTestDb, cleanupTestDb } from './helpers/setupTestDb';
import './helpers/allowLoopbackTargets';
import type { MeshProxyTunnelDialer as Dialer } from '../services/MeshProxyTunnelDialer';

interface Peer {
  url: string;
  /** Upgrade requests received, by the credential they carried. */
  seen: Array<string | undefined>;
  open: () => number;
  /** Hold upgrade requests until the returned function answers them. */
  hold: () => () => void;
  close: () => Promise<void>;
}

async function startPeer(): Promise<Peer> {
  const seen: Peer['seen'] = [];
  const wss = new WebSocketServer({ noServer: true });
  const server = http.createServer();
  let held: Array<() => void> | null = null;
  server.on('upgrade', (req, socket, head) => {
    seen.push(req.headers.authorization);
    const accept = () => wss.handleUpgrade(req, socket, head, (ws) => { ws.on('error', () => ws.terminate()); });
    if (held) held.push(accept);
    else accept();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    seen,
    open: () => wss.clients.size,
    hold: () => {
      const waiting: Array<() => void> = [];
      held = waiting;
      return () => { held = null; for (const accept of waiting) accept(); };
    },
    close: async () => {
      for (const ws of wss.clients) ws.terminate();
      wss.close();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

async function waitFor(check: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !check(); i++) await new Promise((resolve) => setTimeout(resolve, 10));
  expect(check()).toBe(true);
}

let tmpDir: string;
let DatabaseService: typeof import('../services/DatabaseService').DatabaseService;
let MeshProxyTunnelDialer: typeof import('../services/MeshProxyTunnelDialer').MeshProxyTunnelDialer;
let first: Peer;
let second: Peer;
let dialer: Dialer;
let nodeId: number;

beforeAll(async () => {
  tmpDir = await setupTestDb();
  ({ DatabaseService } = await import('../services/DatabaseService'));
  ({ MeshProxyTunnelDialer } = await import('../services/MeshProxyTunnelDialer'));
});

afterAll(() => cleanupTestDb(tmpDir));

beforeEach(async () => {
  [first, second] = [await startPeer(), await startPeer()];
  dialer = MeshProxyTunnelDialer.resetForTest(0);
  nodeId = DatabaseService.getInstance().addNode({
    name: 'mesh-redial', type: 'remote', mode: 'proxy', compose_dir: '', is_default: false,
    api_url: first.url, api_token: 'token',
  });
});

afterEach(async () => {
  MeshProxyTunnelDialer.resetForTest(0);
  DatabaseService.getInstance().deleteNode(nodeId);
  await Promise.all([first.close(), second.close()]);
});

const move = () => DatabaseService.getInstance().updateNode(nodeId, { api_url: second.url });

describe('redialBridge', () => {
  it('closes the open connection and opens one to the new address', async () => {
    const before = await dialer.ensureBridge(nodeId);
    expect(before).not.toBeNull();
    move();

    const after = await dialer.redialBridge(nodeId, 'node address changed');

    expect(after).not.toBeNull();
    expect(after).not.toBe(before);
    expect(dialer.getBridge(nodeId)).toBe(after);
    expect(second.seen).toEqual(['Bearer token']);
    await waitFor(() => first.open() === 0 && second.open() === 1);
  });

  it('drops a connection that was still opening to the old address', async () => {
    const answer = first.hold();
    const opening = dialer.ensureBridge(nodeId);
    await waitFor(() => first.seen.length === 1);
    move();

    const redialed = dialer.redialBridge(nodeId, 'node address changed');
    answer();

    expect(await opening).toBeNull();
    expect(await redialed).not.toBeNull();
    expect(second.seen).toHaveLength(1);
    await waitFor(() => first.open() === 0 && second.open() === 1);
  });

  it('tries the new address at once after a failure at the old one', async () => {
    await first.close();
    expect(await dialer.ensureBridge(nodeId)).toBeNull();
    expect(dialer.getRecentFailure(nodeId)).not.toBeNull();
    move();

    expect(await dialer.redialBridge(nodeId, 'node address changed')).not.toBeNull();
    expect(dialer.getRecentFailure(nodeId)).toBeNull();
  });
});
