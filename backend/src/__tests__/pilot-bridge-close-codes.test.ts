/**
 * Regression for browser-facing WebSocket closes over a pilot tunnel.
 *
 * The agent forwards the upstream close code and reason verbatim. The
 * WebSocket protocol reserves several codes (1004, 1005, 1006, 1015) and
 * limits a close reason to 123 bytes, so calling `close()` with one of those
 * values throws. Previously the failure was swallowed and the browser socket
 * stayed open, so the page could not show that the stream had failed. These
 * tests drive the bridge with a mock tunnel and assert the browser sees a
 * legal failure close, while legal codes and normal reasons pass through.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { EventEmitter } from 'events';
import net from 'net';
import { WebSocket } from 'ws';
import { decodeJsonFrame, encodeJsonFrame } from '../pilot/protocol';
import { PilotTunnelBridge } from '../services/PilotTunnelBridge';

function makeMockTunnelWs(): EventEmitter & {
    sent: unknown[];
    readyState: number;
    bufferedAmount: number;
    send: (data: unknown) => void;
    ping: () => void;
    close: () => void;
} {
    const ws = new EventEmitter() as EventEmitter & {
        sent: unknown[];
        readyState: number;
        bufferedAmount: number;
        send: (data: unknown) => void;
        ping: () => void;
        close: () => void;
    };
    ws.sent = [];
    ws.readyState = WebSocket.OPEN;
    ws.bufferedAmount = 0;
    ws.send = (data: unknown) => { ws.sent.push(data); };
    ws.ping = () => { /* no-op */ };
    ws.close = () => { ws.readyState = WebSocket.CLOSED; ws.emit('close'); };
    return ws;
}

describe('PilotTunnelBridge browser close codes', () => {
    let bridge: PilotTunnelBridge;
    let mockWs: ReturnType<typeof makeMockTunnelWs>;
    let loopbackUrl: string;

    beforeAll(async () => {
        mockWs = makeMockTunnelWs();
        bridge = new PilotTunnelBridge(1, mockWs as unknown as WebSocket);
        await bridge.start();
        loopbackUrl = bridge.getLoopbackUrl();
    });

    afterAll(() => {
        bridge.close();
    });

    function jsonFramesSent() {
        return mockWs.sent
            .filter((item): item is string => typeof item === 'string')
            .map((raw) => decodeJsonFrame(raw));
    }

    async function waitForWsOpen(): Promise<number> {
        for (let attempt = 0; attempt < 100; attempt += 1) {
            const frame = jsonFramesSent().find((candidate) => candidate.t === 'ws_open');
            if (frame) return frame.s;
            await new Promise((resolve) => setTimeout(resolve, 10));
        }
        throw new Error('tunnel ws_open frame was not sent');
    }

    async function openBrowserStream(): Promise<{ client: WebSocket; streamId: number }> {
        mockWs.sent.length = 0;
        const client = new WebSocket(`${loopbackUrl.replace(/^http/, 'ws')}/ws/test`);
        const opened = new Promise<void>((resolve, reject) => {
            client.once('open', () => resolve());
            client.once('error', reject);
        });
        const streamId = await waitForWsOpen();
        mockWs.emit('message', encodeJsonFrame({ t: 'ws_accept', s: streamId, headers: {} }), false);
        await opened;
        return { client, streamId };
    }

    function waitForClose(client: WebSocket): Promise<{ code: number; reason: string }> {
        return new Promise((resolve) => {
            client.once('close', (code, reason) => resolve({ code, reason: reason.toString() }));
        });
    }

    it('sends one usable close to the agent when the browser disappears', async () => {
        const { client, streamId } = await openBrowserStream();
        client.terminate();
        await vi.waitFor(() => {
            const closes = jsonFramesSent().filter(f => f.t === 'ws_close' && f.s === streamId);
            expect(closes).toEqual([expect.objectContaining({ code: 1001 })]);
        });
    });

    it('sends exactly one close to the agent when the browser leaves before the agent accepts', async () => {
        mockWs.sent.length = 0;
        const url = new URL(loopbackUrl);
        const socket = net.connect(Number(url.port), url.hostname);
        socket.on('error', () => { /* the bridge may reset the socket */ });
        await new Promise<void>((resolve) => socket.once('connect', () => resolve()));
        socket.write(
            `GET ${url.pathname.replace(/\/$/, '')}/ws/test${url.search} HTTP/1.1\r\n` +
            `Host: ${url.host}\r\n` +
            'Connection: Upgrade\r\nUpgrade: websocket\r\n' +
            'Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n',
        );
        const streamId = await waitForWsOpen();
        let released = false;
        socket.once('close', () => { released = true; });
        // Half-close without accepting: the bridge sees `end`, not `close`.
        socket.end();
        await vi.waitFor(() => {
            const closes = jsonFramesSent().filter(f => f.t === 'ws_close' && f.s === streamId);
            expect(closes).toHaveLength(1);
        });
        // Let any trailing `close` event land, then confirm it did not double up.
        await new Promise((resolve) => setTimeout(resolve, 100));
        expect(jsonFramesSent().filter(f => f.t === 'ws_close' && f.s === streamId)).toHaveLength(1);
        // A late accept finds no stream, so the bridge must already have
        // released the half-open upgrade socket by itself.
        mockWs.emit('message', encodeJsonFrame({ t: 'ws_accept', s: streamId, headers: {} }), false);
        await vi.waitFor(() => expect(released).toBe(true));
        expect(jsonFramesSent().filter(f => f.t === 'ws_close' && f.s === streamId)).toHaveLength(1);
        socket.destroy();
    });

    it('maps an abnormal 1006 upstream close to a legal failure close', async () => {
        const { client, streamId } = await openBrowserStream();
        const closed = waitForClose(client);
        mockWs.emit('message', encodeJsonFrame({ t: 'ws_close', s: streamId, code: 1006, reason: 'upstream gone' }), false);
        const result = await closed;
        expect(result.code).toBe(1011);
        expect(result.reason).toBe('upstream gone');
    }, 10_000);

    it('maps a no-status 1005 upstream close to a legal failure close', async () => {
        const { client, streamId } = await openBrowserStream();
        const closed = waitForClose(client);
        mockWs.emit('message', encodeJsonFrame({ t: 'ws_close', s: streamId, code: 1005 }), false);
        expect((await closed).code).toBe(1011);
    }, 10_000);

    it.each([1004, 1015, 999, 1000.5, 2000, 5000])(
        'maps unsendable upstream close code %i to a legal failure close',
        async (code) => {
            const { client, streamId } = await openBrowserStream();
            const closed = waitForClose(client);
            mockWs.emit('message', encodeJsonFrame({ t: 'ws_close', s: streamId, code, reason: 'upstream gone' }), false);
            const result = await closed;
            expect(result.code).toBe(1011);
            expect(result.reason).toBe('upstream gone');
        },
        10_000,
    );

    it('truncates an overlong reason and still delivers the close', async () => {
        const { client, streamId } = await openBrowserStream();
        const closed = waitForClose(client);
        mockWs.emit('message', encodeJsonFrame({
            t: 'ws_close',
            s: streamId,
            code: 4001,
            reason: 'r'.repeat(200),
        }), false);
        const result = await closed;
        expect(result.code).toBe(4001);
        expect(result.reason).toBe('r'.repeat(123));
        expect(Buffer.byteLength(result.reason, 'utf8')).toBe(123);
    }, 10_000);

    it('truncates an overlong reason without splitting a UTF-8 sequence', async () => {
        const { client, streamId } = await openBrowserStream();
        const closed = waitForClose(client);
        mockWs.emit('message', encodeJsonFrame({
            t: 'ws_close',
            s: streamId,
            code: 4001,
            reason: 'a'.repeat(120) + '\u20ac\u20ac',
        }), false);
        const result = await closed;
        expect(result.code).toBe(4001);
        expect(result.reason).toBe('a'.repeat(120) + '\u20ac');
        expect(Buffer.byteLength(result.reason, 'utf8')).toBe(123);
    }, 10_000);

    it('normalizes an unsendable code and an overlong reason together', async () => {
        const { client, streamId } = await openBrowserStream();
        const closed = waitForClose(client);
        mockWs.emit('message', encodeJsonFrame({
            t: 'ws_close',
            s: streamId,
            code: 1004,
            reason: 'x'.repeat(200),
        }), false);
        const result = await closed;
        expect(result.code).toBe(1011);
        expect(result.reason).toBe('x'.repeat(123));
    }, 10_000);

    it.each([1011, 1014, 3000, 4999])(
        'forwards legal upstream close code %i unchanged',
        async (code) => {
            const { client, streamId } = await openBrowserStream();
            const closed = waitForClose(client);
            mockWs.emit('message', encodeJsonFrame({ t: 'ws_close', s: streamId, code, reason: 'upstream gone' }), false);
            const result = await closed;
            expect(result.code).toBe(code);
            expect(result.reason).toBe('upstream gone');
        },
        10_000,
    );

    it('forwards a legal reason at the length limit unchanged', async () => {
        const { client, streamId } = await openBrowserStream();
        const closed = waitForClose(client);
        const reason = 'r'.repeat(123);
        mockWs.emit('message', encodeJsonFrame({ t: 'ws_close', s: streamId, code: 4001, reason }), false);
        const result = await closed;
        expect(result.reason).toBe(reason);
    }, 10_000);
});
