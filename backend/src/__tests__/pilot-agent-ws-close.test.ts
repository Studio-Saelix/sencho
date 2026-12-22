import { once } from 'node:events';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';
import { PilotAgent } from '../pilot/agent';
import { decodeJsonFrame, encodeJsonFrame, MAX_FRAME_SIZE_BYTES } from '../pilot/protocol';
import { cleanupTestDb, setupTestDb } from './helpers/setupTestDb';

describe('Pilot agent loopback WebSocket cleanup', () => {
    let tmpDir: string;
    let server: WebSocketServer;
    let agent: PilotAgent;
    let tunnel: WebSocket;
    const open = { t: 'ws_open', s: 1, path: '/api/stacks/example/logs', headers: {} } as const;

    beforeAll(async () => {
        tmpDir = await setupTestDb();
    });

    beforeEach(async () => {
        server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
        await once(server, 'listening');
        const address = server.address();
        if (!address || typeof address === 'string') throw new Error('Expected TCP listener');
        agent = new PilotAgent({
            primaryUrl: `http://127.0.0.1:${address.port}`,
            loopbackPort: address.port,
            initialToken: 'test-token',
            enrollToken: null,
            enrolling: false,
        });
        const connected = once(server, 'connection');
        agent['connect']();
        [tunnel] = await connected;
        await once(tunnel, 'message'); // agent hello
    });

    afterEach(async () => {
        agent['shutdown']();
        for (const client of server.clients) client.terminate();
        await new Promise<void>(resolve => server.close(() => resolve()));
    });

    afterAll(() => cleanupTestDb(tmpDir));

    async function openStream(): Promise<WebSocket> {
        const accepted = once(tunnel, 'message');
        const connected = once(server, 'connection');
        tunnel.send(encodeJsonFrame(open));
        const [peer] = await connected;
        const [message] = await accepted;
        expect(decodeJsonFrame(message.toString()).t).toBe('ws_accept');
        return peer;
    }

    it.each([1006, 1005])('closes the local peer for reserved code %i from an older hub', async code => {
        const peer = await openStream();
        tunnel.send(encodeJsonFrame({ t: 'ws_close', s: 1, code }));
        await vi.waitFor(() => expect(peer.readyState).toBe(WebSocket.CLOSED));
    });

    it('reports a close to the hub if an accepted loopback stream fails', async () => {
        const peer = await openStream();
        const response = once(tunnel, 'message');
        peer.send(Buffer.alloc(MAX_FRAME_SIZE_BYTES + 1));
        const [message] = await response;
        expect(decodeJsonFrame(message.toString())).toMatchObject({ t: 'ws_close', s: 1 });
    });

    it('closes the local peer when the tunnel drops', async () => {
        const peer = await openStream();
        tunnel.terminate();
        await vi.waitFor(() => expect(peer.readyState).toBe(WebSocket.CLOSED));
    });

    it('cancels the loopback connection before the agent receives the upgrade response', async () => {
        // At server acceptance the client is still waiting for its handshake.
        server.once('connection', () => agent['handleJsonFrame']({ t: 'ws_close', s: 1, code: 1001 }));
        const connected = once(server, 'connection');
        tunnel.send(encodeJsonFrame(open));
        const [peer] = await connected;
        await vi.waitFor(() => expect(peer.readyState).toBe(WebSocket.CLOSED));
    });
});
