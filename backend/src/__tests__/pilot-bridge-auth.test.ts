/**
 * The Pilot bridge loopback listener is reachable by any process on the host,
 * so it must authenticate every request before framing anything onto the
 * tunnel. These tests drive the real listener: an unauthenticated HTTP request
 * and an unauthenticated WebSocket upgrade are refused without a tunnel frame,
 * while the authenticated base URL the hub uses still frames the original path.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import http from 'http';
import net from 'net';
import crypto from 'crypto';
import { EventEmitter } from 'events';
import { WebSocket } from 'ws';
import { decodeJsonFrame, type JsonFrame } from '../pilot/protocol';
import { PilotTunnelBridge } from '../services/PilotTunnelBridge';
import { getPilotBridgeSecret } from '../services/pilotBridgeAuth';
import { errorMessageForLog, redactSensitiveText } from '../utils/safeLog';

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

function jsonFramesSent(mockWs: ReturnType<typeof makeMockTunnelWs>): JsonFrame[] {
    return mockWs.sent
        .filter((item): item is string => typeof item === 'string')
        .map((raw) => decodeJsonFrame(raw));
}

async function waitForFrame(
    mockWs: ReturnType<typeof makeMockTunnelWs>,
    type: 'http_req' | 'ws_open',
): Promise<JsonFrame> {
    for (let attempt = 0; attempt < 100; attempt += 1) {
        const frame = jsonFramesSent(mockWs).find((candidate) => candidate.t === type);
        if (frame) return frame;
        await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error(`tunnel frame ${type} was not sent`);
}

function loopbackPort(bridge: PilotTunnelBridge): number {
    return Number(new URL(bridge.getLoopbackUrl()).port);
}

function loopbackBasePath(bridge: PilotTunnelBridge): string {
    return new URL(bridge.getLoopbackUrl()).pathname;
}

function sendUpgrade(port: number, requestPath: string): { socket: net.Socket; response: Promise<string> } {
    const socket = net.connect(port, '127.0.0.1', () => {
        socket.write([
            `GET ${requestPath} HTTP/1.1`,
            `Host: 127.0.0.1:${port}`,
            'Upgrade: websocket',
            'Connection: Upgrade',
            'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
            'Sec-WebSocket-Version: 13',
            '',
            '',
        ].join('\r\n'));
    });
    const response = new Promise<string>((resolve) => {
        let data = '';
        socket.on('data', (chunk) => { data += chunk.toString(); });
        socket.on('error', () => resolve(data));
        socket.on('close', () => resolve(data));
        setTimeout(() => {
            socket.destroy();
            resolve(data);
        }, 2_000);
    });
    return { socket, response };
}

function getHttpStatus(port: number, requestPath: string): Promise<{ status: number; body: string }> {
    return new Promise((resolve, reject) => {
        const req = http.request({
            host: '127.0.0.1',
            port,
            method: 'GET',
            path: requestPath,
        }, (res) => {
            let body = '';
            res.on('data', (chunk: Buffer) => { body += chunk.toString(); });
            res.on('end', () => resolve({ status: res.statusCode || 0, body }));
        });
        req.on('error', reject);
        req.end();
    });
}

describe('PilotTunnelBridge loopback authentication', () => {
    let bridge: PilotTunnelBridge;
    let mockWs: ReturnType<typeof makeMockTunnelWs>;
    let port: number;
    let basePath: string;
    const secret = getPilotBridgeSecret();

    beforeEach(async () => {
        mockWs = makeMockTunnelWs();
        bridge = new PilotTunnelBridge(1, mockWs as unknown as WebSocket);
        await bridge.start();
        port = loopbackPort(bridge);
        basePath = loopbackBasePath(bridge);
    });

    afterEach(() => {
        bridge.close();
    });

    it('carries the per-boot secret in the loopback base URL', () => {
        expect(secret).toMatch(/^[0-9a-f]{64}$/);
        expect(basePath).toBe(`/${secret}`);
    });

    it('refuses an HTTP request with no secret and sends no tunnel frame', async () => {
        const { status, body } = await getHttpStatus(port, '/api/health');

        expect(status).toBe(401);
        expect(body).not.toContain(secret);
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(mockWs.sent).toHaveLength(0);
    });

    it('refuses an HTTP request with a wrong secret and sends no tunnel frame', async () => {
        const wrong = crypto.randomBytes(32).toString('hex');
        const { status } = await getHttpStatus(port, `/${wrong}/api/health`);

        expect(status).toBe(401);
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(mockWs.sent).toHaveLength(0);
    });

    it('refuses a WebSocket upgrade with no secret', async () => {
        const { socket, response } = sendUpgrade(port, '/ws/test');
        const reply = await response;
        socket.destroy();

        expect(reply).toContain('401 Unauthorized');
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(mockWs.sent).toHaveLength(0);
    });

    it('refuses a WebSocket upgrade with a wrong secret', async () => {
        const wrong = crypto.randomBytes(32).toString('hex');
        const { socket, response } = sendUpgrade(port, `/${wrong}/ws/test`);
        const reply = await response;
        socket.destroy();

        expect(reply).toContain('401 Unauthorized');
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(mockWs.sent).toHaveLength(0);
    });

    it('frames the original HTTP path for a request that presents the secret', async () => {
        const request = getHttpStatus(port, `${basePath}/api/stacks?filter=running`);
        const frame = await waitForFrame(mockWs, 'http_req');

        if (frame.t !== 'http_req') throw new Error('expected http_req');
        expect(frame.path).toBe('/api/stacks?filter=running');
        expect(JSON.stringify(frame)).not.toContain(secret);
        // The bridge is waiting for the agent's response; the client is destroyed
        // with the bridge in afterEach.
        request.catch(() => { /* expected when the bridge closes */ });
    });

    it('frames the original path for a WebSocket upgrade that presents the secret', async () => {
        const { socket } = sendUpgrade(port, `${basePath}/ws/console`);
        const frame = await waitForFrame(mockWs, 'ws_open');
        socket.destroy();

        if (frame.t !== 'ws_open') throw new Error('expected ws_open');
        expect(frame.path).toBe('/ws/console');
        expect(JSON.stringify(frame)).not.toContain(secret);
    });

    it('keeps the secret out of process arguments, the environment and refusal logs', async () => {
        const logged: unknown[][] = [];
        const capture = (...args: unknown[]) => { logged.push(args); };
        const spies = [
            vi.spyOn(console, 'log').mockImplementation(capture),
            vi.spyOn(console, 'info').mockImplementation(capture),
            vi.spyOn(console, 'warn').mockImplementation(capture),
            vi.spyOn(console, 'error').mockImplementation(capture),
            vi.spyOn(console, 'debug').mockImplementation(capture),
        ];

        try {
            await getHttpStatus(port, '/api/health');
            const { socket, response } = sendUpgrade(port, '/ws/test');
            await response;
            socket.destroy();
        } finally {
            spies.forEach((spy) => spy.mockRestore());
        }

        const loopbackUrl = bridge.getLoopbackUrl();
        expect(process.argv.join(' ')).not.toContain(secret);
        expect(JSON.stringify(process.env)).not.toContain(secret);
        expect(JSON.stringify(logged)).not.toContain(secret);
        // The routine failure paths echo the loopback URL, not just the refusal
        // path, so the shared log helpers must remove the secret too.
        expect(redactSensitiveText(`GET ${loopbackUrl}/api/meta failed`)).not.toContain(secret);
        expect(errorMessageForLog(new Error(`GET ${loopbackUrl}/api/meta failed`))).not.toContain(secret);
    });
});
