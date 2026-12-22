import http, { IncomingMessage, Server as HttpServer, ServerResponse } from 'http';
import net, { Socket } from 'net';
import { EventEmitter } from 'events';
import { WebSocket, WebSocketServer } from 'ws';
import {
    AGENT_REVERSE_ID_BASE,
    BinaryFrameType,
    DecodedBinaryFrame,
    MAX_STREAMS_PER_TUNNEL,
    STREAM_IDLE_TIMEOUT_MS,
    STREAM_PENDING_DATA_MAX_BYTES,
    StreamIdAllocator,
    decodeBinaryFrame,
    decodeJsonFrame,
    encodeBinaryFrame,
    encodeJsonFrame,
    wsDataToBuffer,
    wsDataToString,
} from '../pilot/protocol';
import { isDebugEnabled } from '../utils/debug';
import { sanitizeForLog } from '../utils/safeLog';
import { FORWARDING_HEADER_NAMES } from '../helpers/trustedProxyCidrs';
import { PilotMetrics } from './PilotMetrics';
import { startWsHeartbeat } from '../utils/wsHeartbeat';
import { TUNNEL_SEND_BUFFER_HIGH_WATER_MARK } from '../mesh/tcpStreamSwitchboard';
import { bridgePathFromRequest, getPilotBridgeSecret } from './pilotBridgeAuth';

const PING_INTERVAL_MS = 30_000;
/**
 * Poll cadence for the backpressure drain check. The `ws` WebSocket does not
 * surface a usable 'drain' event, so when at least one stream is paused we
 * sample `bufferedAmount` at this rate and resume / fan out 'drain' as soon
 * as the buffer drops below the high-water mark. Dormant when nothing is
 * paused, so steady-state cost is zero.
 */
const DRAIN_CHECK_INTERVAL_MS = 100;

const FORWARDING_HEADER_SET = new Set<string>([...FORWARDING_HEADER_NAMES, 'forwarded']);

/**
 * Copy request headers into a tunnel frame, dropping forwarding headers.
 *
 * Forwarding headers have no trust context across the tunnel: the agent's
 * loopback listener sees the replayed request from its own loopback peer, so
 * relaying `X-Forwarded-*` would ask the agent to trust a client address it
 * cannot verify. The hub's own request pipeline has already applied its
 * trusted-proxy policy to the original request. `Forwarded` (RFC 7239) is
 * stripped defensively: no reader honors it today, and it must not become a
 * spoofable client address if one ever does.
 */
function tunnelFrameHeaders(req: IncomingMessage): Record<string, string> {
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(req.headers)) {
        if (FORWARDING_HEADER_SET.has(k)) continue;
        if (typeof v === 'string') headers[k] = v;
        else if (Array.isArray(v)) headers[k] = v.join(', ');
    }
    return headers;
}

/**
 * Longest close reason the WebSocket framing allows: a control frame body is
 * two status bytes plus at most 123 bytes of UTF-8 reason text.
 */
const MAX_CLOSE_REASON_BYTES = 123;

/**
 * The agent reports the upstream close code verbatim, but the WebSocket
 * protocol only allows 1000-1014 (except the internal 1004-1006) and
 * 3000-4999 on the wire. `ws` enforces exactly that set and throws for every
 * other value, including 1004, 1015, codes a peer picked outside the
 * registered ranges, and values outside 1000-4999. Close codes are integers,
 * so a fractional value is refused too. Ask whether a code is sendable rather
 * than enumerating the individual rejected values, so a new upstream code
 * cannot silently take the swallowed path.
 */
function isSendableCloseCode(code: number): boolean {
    if (!Number.isInteger(code)) return false;
    return (
        (code >= 1000 && code <= 1014 && code !== 1004 && code !== 1005 && code !== 1006) ||
        (code >= 3000 && code <= 4999)
    );
}

/**
 * Map an upstream close code onto one the browser can receive. Codes 1005 (no
 * status received) and 1006 (abnormal closure) are informational values that
 * the protocol forbids on the wire; 1004, 1015, and any code outside the
 * sendable ranges are refused by `ws` as well. Passing one to `close()`
 * throws, and the browser never learns the stream ended, so they all become
 * 1011 (internal error). The browser then sees a failure close, matching the
 * signal a local node gives when its upstream connection drops.
 */
function browserCloseCode(code: number): number {
    return isSendableCloseCode(code) ? code : 1011;
}

/**
 * Truncate a close reason to the control frame limit without splitting a
 * UTF-8 sequence. `close()` throws when the reason exceeds 123 bytes, which
 * would leave the browser socket open. Reasons already within the limit pass
 * through unchanged.
 */
function browserCloseReason(reason: string | undefined): string | undefined {
    if (reason === undefined || reason === '') return reason;
    if (Buffer.byteLength(reason, 'utf8') <= MAX_CLOSE_REASON_BYTES) return reason;
    let truncated = '';
    let bytes = 0;
    for (const char of reason) {
        const charBytes = Buffer.byteLength(char, 'utf8');
        if (bytes + charBytes > MAX_CLOSE_REASON_BYTES) break;
        truncated += char;
        bytes += charBytes;
    }
    return truncated;
}

interface StreamMeta {
    idleTimer?: NodeJS.Timeout;
}

interface HttpStreamState extends StreamMeta {
    kind: 'http';
    res: ServerResponse;
    headersWritten: boolean;
    /** True while the agent has been asked (`http_res_pause`) to stop sending body for this stream. */
    agentPaused: boolean;
}

interface WsStreamState extends StreamMeta {
    kind: 'ws';
    rawSocket?: Socket;
    rawHead?: Buffer;
    upgradeRequest: IncomingMessage;
    clientWs?: WebSocket;
}

interface TcpStreamState extends StreamMeta {
    kind: 'tcp';
    handle: TcpStream;
    bytesIn: number;
    bytesOut: number;
    openedAt: number;
    accepted: boolean;
}

/**
 * Pilot-initiated reverse stream where the agent's mesh forwarder asked the
 * primary to dial a service ON the primary's local Docker host. The primary
 * holds the resulting `net.Socket` and pumps bytes between the socket and
 * the tunnel `TcpData` frames keyed on the agent-allocated `s`.
 */
interface ReverseLocalTcpStreamState extends StreamMeta {
    kind: 'reverse_local';
    /**
     * Null between the synchronous reservation in `handleTcpOpenReverse`
     * and `net.createConnection` inside `acceptReverseLocal`. Filled in
     * once the dial begins. Any `TcpData` for `s` arriving in that window
     * is held in `pendingData` so the lookup-miss path in handleBinaryFrame
     * does not silently drop the peer's request bytes.
     */
    socket: Socket | null;
    bytesIn: number;
    bytesOut: number;
    pendingData: Buffer[];
    pendingBytes: number;
}

/**
 * Pilot-initiated reverse stream where the target is *another* pilot. The
 * primary acts as a transparent relay: it allocates a forward `TcpStream`
 * on the target pilot's bridge and splices bytes between this bridge's
 * incoming `TcpData` frames (keyed on the source agent's `s`) and the
 * target stream's `write` / `'data'`.
 */
interface ReverseRelayTcpStreamState extends StreamMeta {
    kind: 'reverse_relay';
    target: TcpStream;
    /**
     * False between `acceptReverseRelay` swapping the reservation for this
     * state and the target stream emitting `'open'`. `TcpData` frames
     * arriving in that window are queued in `pendingData` rather than
     * written into the target stream, whose own remote ack may not yet
     * have landed.
     */
    targetOpen: boolean;
    pendingData: Buffer[];
    pendingBytes: number;
    bytesIn: number;
    bytesOut: number;
}

type StreamState = HttpStreamState | WsStreamState | TcpStreamState | ReverseLocalTcpStreamState | ReverseRelayTcpStreamState;

/**
 * Sencho Mesh TCP stream handle. EventEmitter-based duplex-like surface that
 * MeshService consumes to bridge a local socket to a Compose service on the
 * remote node behind this pilot tunnel.
 *
 * Events:
 *   'open'         tcp_open_ack ok received; safe to write/read
 *   'data' (Buffer) bytes from the remote socket
 *   'drain'        send buffer below high-water mark
 *   'error' (err)  open rejected or mid-stream tunnel error
 *   'close'        stream closed (graceful or otherwise)
 */
export class TcpStream extends EventEmitter {
    public readonly streamId: number;
    private readonly bridge: PilotTunnelBridge;

    constructor(streamId: number, bridge: PilotTunnelBridge) {
        super();
        this.streamId = streamId;
        this.bridge = bridge;
    }

    /**
     * Returns false when the underlying tunnel buffer is above the high-water
     * mark; caller should pause its source until 'drain' fires.
     */
    public write(chunk: Buffer): boolean {
        return this.bridge._writeTcpData(this.streamId, chunk);
    }

    public end(): void {
        this.bridge._closeTcpStream(this.streamId);
    }

    public destroy(): void {
        this.end();
    }
}

/**
 * Narrow surface that Sencho Mesh consumes from a registered pilot tunnel.
 * `PilotTunnelManager.getBridge` returns this interface (not the concrete
 * bridge) so MeshService cannot reach into transport internals: close code,
 * loopback URL, the per-stream maps, the underscored helpers, etc.
 * Keep this set minimal: it is the contract a future alternative transport
 * (a stub for tests, a different routing strategy) would have to implement.
 */
export interface MeshTunnelHandle {
    openTcpStream(target: { stack: string; service: string; port: number }): TcpStream | null;
    getBufferedAmount(): number;
}

/**
 * Per-tunnel bridge: hosts a loopback HTTP server that demuxes requests into
 * wire frames sent over the pilot WebSocket, and remuxes response frames back
 * to the loopback caller.
 *
 * The primary's existing http-proxy-middleware setup treats the loopback URL
 * as just another remote target, so HTTP and WebSocket proxy logic, header
 * stripping/injection, and license-tier propagation all work unchanged.
 */
export class PilotTunnelBridge extends EventEmitter implements MeshTunnelHandle {
    private readonly nodeId: number;
    private readonly tunnelWs: WebSocket;
    private readonly loopback: HttpServer;
    private readonly wsUpgradeServer: WebSocketServer;
    private readonly streamIds = new StreamIdAllocator();
    private readonly streams = new Map<number, StreamState>();
    private readonly connectedAt = Date.now();
    private readonly pausedReqs = new Map<number, IncomingMessage>();
    private readonly tcpAwaitingDrain = new Set<number>();
    private loopbackUrl = '';
    private stopHeartbeat?: () => void;
    /** Local TCP sockets paused because the tunnel's send buffer is full. */
    private readonly pausedTcpSockets = new Set<net.Socket>();
    private drainTimer?: NodeJS.Timeout;
    private closed = false;

    constructor(nodeId: number, tunnelWs: WebSocket) {
        super();
        this.nodeId = nodeId;
        this.tunnelWs = tunnelWs;
        this.loopback = http.createServer();
        this.wsUpgradeServer = new WebSocketServer({ noServer: true });

        this.loopback.on('request', (req, res) => this.handleLoopbackRequest(req, res));
        this.loopback.on('upgrade', (req, socket, head) => this.handleLoopbackUpgrade(req, socket as Socket, head));
        this.loopback.on('clientError', (_err, socket) => {
            try { socket.destroy(); } catch { /* ignore */ }
        });

        this.tunnelWs.on('message', (data, isBinary) => this.handleTunnelMessage(data, isBinary));
        this.tunnelWs.on('close', () => this.onTunnelClose());
        this.tunnelWs.on('error', () => this.onTunnelClose());
    }

    public async start(): Promise<void> {
        await new Promise<void>((resolve, reject) => {
            const onError = (err: Error) => reject(err);
            this.loopback.once('error', onError);
            this.loopback.listen(0, '127.0.0.1', () => {
                const addr = this.loopback.address();
                if (!addr || typeof addr === 'string') {
                    reject(new Error('loopback server returned unexpected address'));
                    return;
                }
                // The secret is a path segment so every caller of this base URL
                // presents it, whichever HTTP client it uses.
                this.loopbackUrl = `http://127.0.0.1:${addr.port}/${getPilotBridgeSecret()}`;
                this.loopback.removeListener('error', onError);
                resolve();
            });
        });
        // The WS can die while the loopback listener is still coming up, in
        // which case close() already ran and there is no heartbeat to stop.
        if (this.closed) return;
        this.stopHeartbeat = startWsHeartbeat(this.tunnelWs, PING_INTERVAL_MS);
    }

    /** Authenticated loopback base URL; it carries the per-boot bridge secret. */
    public getLoopbackUrl(): string { return this.loopbackUrl; }
    public getConnectedAt(): number { return this.connectedAt; }
    public getBufferedAmount(): number { return this.tunnelWs.bufferedAmount; }
    /** Total active stream count across HTTP, WebSocket, forward TCP, and reverse TCP. Used by the proxy-tunnel dialer to detect idle bridges eligible for teardown. */
    public getActiveStreamCount(): number { return this.streams.size; }
    public isOpen(): boolean { return !this.closed && this.tunnelWs.readyState === WebSocket.OPEN; }

    /**
     * Open a TCP stream to a Compose service on the remote node. Caller listens
     * on the returned TcpStream for 'open' (when the remote agent has accepted),
     * 'data', 'error', and 'close'. Returns null if the tunnel is not open.
     */
    public openTcpStream(target: { stack: string; service: string; port: number }): TcpStream | null {
        if (!this.isOpen()) return null;
        if (this.streams.size >= MAX_STREAMS_PER_TUNNEL) return null;
        const streamId = this.streamIds.allocate();
        const handle = new TcpStream(streamId, this);
        const state: TcpStreamState = {
            kind: 'tcp',
            handle,
            bytesIn: 0,
            bytesOut: 0,
            openedAt: Date.now(),
            accepted: false,
        };
        this.streams.set(streamId, state);
        this.refreshIdleTimer(streamId, state);
        this.sendJson({
            t: 'tcp_open',
            s: streamId,
            stack: target.stack,
            service: target.service,
            port: target.port,
        });
        return handle;
    }

    /**
     * @internal Called only by TcpStream.write; applies the same 4 MB
     * backpressure rule used by HTTP request bodies. Public for cross-class
     * access only; not part of the bridge's outward API.
     */
    public _writeTcpData(streamId: number, payload: Buffer): boolean {
        const s = this.streams.get(streamId);
        if (!s || s.kind !== 'tcp') return false;
        if (!this.isOpen()) return false;
        this.sendBinary(BinaryFrameType.TcpData, streamId, payload);
        s.bytesOut += payload.length;
        this.refreshIdleTimer(streamId, s);
        const ok = this.tunnelWs.bufferedAmount <= TUNNEL_SEND_BUFFER_HIGH_WATER_MARK;
        if (!ok) {
            // Backpressure: caller will pause until 'drain'. Track this TCP
            // stream so checkDrain knows to fire 'drain' on it (and so the
            // drain timer keeps running for TCP-only backpressure scenarios).
            this.tcpAwaitingDrain.add(streamId);
            this.ensureDrainTimer();
        }
        return ok;
    }

    /** @internal Called only by TcpStream.end / .destroy. */
    public _closeTcpStream(streamId: number): void {
        if (!this.streams.has(streamId)) return;
        this.removeStream(streamId);
        this.sendJson({ t: 'tcp_close', s: streamId });
    }

    public close(code = 1000, reason = 'closed by primary'): void {
        if (this.closed) return;
        this.closed = true;
        if (this.stopHeartbeat) { this.stopHeartbeat(); this.stopHeartbeat = undefined; }
        this.stopDrainTimer();
        // Resume any paused IncomingMessage so its end event can fire and
        // its parser unwinds; the loopback close below will tear down the
        // socket either way, but this avoids holding a dangling parser
        // state across teardown.
        for (const [, req] of this.pausedReqs) {
            try { req.resume(); } catch { /* ignore */ }
        }
        this.pausedReqs.clear();
        for (const socket of this.pausedTcpSockets) {
            try { socket.resume(); } catch { /* ignore */ }
        }
        this.pausedTcpSockets.clear();
        this.tcpAwaitingDrain.clear();

        for (const [, state] of this.streams) {
            this.clearIdleTimer(state);
            this.teardownStream(state);
        }
        this.streams.clear();

        try { this.tunnelWs.close(browserCloseCode(code), browserCloseReason(reason)); } catch { /* ignore */ }
        try { this.loopback.close(); } catch { /* ignore */ }
        try { this.wsUpgradeServer.close(); } catch { /* ignore */ }
        this.emit('closed');
    }

    // --- Loopback HTTP ingress ---

    private handleLoopbackRequest(req: IncomingMessage, res: ServerResponse): void {
        const path = bridgePathFromRequest(req.url);
        if (path === null) {
            this.refuseLoopbackRequest(req, res);
            return;
        }
        if (this.closed || this.tunnelWs.readyState !== WebSocket.OPEN) {
            res.statusCode = 502;
            res.end('pilot tunnel not ready');
            return;
        }
        if (this.streams.size >= MAX_STREAMS_PER_TUNNEL) {
            res.statusCode = 503;
            res.setHeader('content-type', 'text/plain');
            res.end('pilot tunnel: stream cap reached');
            return;
        }

        const streamId = this.streamIds.allocate();
        const state: HttpStreamState = { kind: 'http', res, headersWritten: false, agentPaused: false };
        this.streams.set(streamId, state);
        this.refreshIdleTimer(streamId, state);

        const headers = tunnelFrameHeaders(req);

        this.sendJson({
            t: 'http_req',
            s: streamId,
            method: req.method || 'GET',
            path,
            headers,
        });

        req.on('data', (chunk: Buffer) => {
            const s = this.streams.get(streamId);
            if (!s) return;
            this.sendBinary(BinaryFrameType.HttpReqBody, streamId, chunk);
            this.refreshIdleTimer(streamId, s);
            if (this.tunnelWs.bufferedAmount > TUNNEL_SEND_BUFFER_HIGH_WATER_MARK) {
                this.pauseRequest(streamId, req);
            }
        });
        req.on('end', () => {
            if (!this.streams.has(streamId)) return;
            this.sendJson({ t: 'http_req_end', s: streamId });
        });
        req.on('error', () => {
            const s = this.streams.get(streamId);
            if (s) this.teardownStream(s);
            this.removeStream(streamId);
        });
        req.on('aborted', () => {
            if (this.streams.has(streamId)) {
                this.notifyHttpClientAbort(streamId);
                this.removeStream(streamId);
            }
        });

        res.on('close', () => {
            // Client disconnected before response finished.
            if (this.streams.has(streamId)) {
                this.notifyHttpClientAbort(streamId);
                this.removeStream(streamId);
            }
        });
    }

    /**
     * Refuse a loopback request that did not present this boot's bridge
     * secret, before any stream is allocated or frame is sent.
     *
     * Resume the request first so a client that keeps sending a body is read
     * and cannot pin the socket behind an unread stream while the response
     * closes it.
     */
    private refuseLoopbackRequest(req: IncomingMessage, res: ServerResponse): void {
        req.resume();
        res.statusCode = 401;
        res.setHeader('content-type', 'text/plain');
        res.setHeader('connection', 'close');
        res.end('pilot bridge: authentication required');
    }

    /** Notify the agent that the loopback HTTP client disconnected mid-request. */
    private notifyHttpClientAbort(streamId: number): void {
        this.sendJson({ t: 'http_cancel', s: streamId });
        this.sendJson({ t: 'http_err', s: streamId, code: 'tunnel_down', message: 'client aborted' });
    }

    private handleLoopbackUpgrade(req: IncomingMessage, socket: Socket, head: Buffer): void {
        const path = bridgePathFromRequest(req.url);
        if (path === null) {
            socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
            socket.destroy();
            return;
        }
        if (this.closed || this.tunnelWs.readyState !== WebSocket.OPEN) {
            socket.write('HTTP/1.1 502 Bad Gateway\r\n\r\n');
            socket.destroy();
            return;
        }
        if (this.streams.size >= MAX_STREAMS_PER_TUNNEL) {
            socket.write('HTTP/1.1 503 Service Unavailable\r\n\r\n');
            socket.destroy();
            return;
        }

        const streamId = this.streamIds.allocate();
        const state: WsStreamState = {
            kind: 'ws',
            rawSocket: socket,
            rawHead: head,
            upgradeRequest: req,
        };
        this.streams.set(streamId, state);
        this.refreshIdleTimer(streamId, state);

        const headers = tunnelFrameHeaders(req);

        this.sendJson({
            t: 'ws_open',
            s: streamId,
            path,
            headers,
        });

        socket.on('error', () => {
            this.closeClientStream(streamId);
            socket.destroy();
        });
        // A viewer that leaves before the agent accepts half-closes the socket:
        // `end` fires and `close` may not, so close the stream here too.
        // closeClientStream is idempotent, so a following `close` is a no-op.
        // The upgrade socket allows half-open, so release it as well: once the
        // stream is gone nothing else would. rawSocket is cleared on accept,
        // so an upgraded socket is left to the ws close handshake.
        socket.on('end', () => {
            const state = this.streams.get(streamId);
            this.closeClientStream(streamId);
            if (state?.kind === 'ws' && state.rawSocket) socket.destroy();
        });
        socket.on('close', () => this.closeClientStream(streamId));
    }

    private closeClientStream(streamId: number, code = 1001, reason = 'client closed'): void {
        if (!this.streams.has(streamId)) return;
        this.removeStream(streamId);
        // Older agents pass this code directly to the loopback WebSocket.
        this.sendJson({ t: 'ws_close', s: streamId, code: isSendableCloseCode(code) ? code : 1001, reason });
    }

    // --- Tunnel ingress (frames from agent) ---

    private handleTunnelMessage(data: unknown, isBinary: boolean): void {
        if (this.closed) return;
        try {
            if (isBinary) {
                const buf = wsDataToBuffer(data);
                if (!buf) return;
                this.handleBinaryFrame(decodeBinaryFrame(buf));
            } else {
                const text = wsDataToString(data);
                if (text == null) return;
                const frame = decodeJsonFrame(text);
                this.handleJsonFrame(frame);
            }
        } catch (err) {
            // Malformed frame: kill the tunnel to force re-sync. Diag-gated
            // so a flood of malformed frames cannot drown the log; the
            // tunnel close itself is the loud signal.
            PilotMetrics.increment('frame_decode_errors');
            if (isDebugEnabled()) {
                console.warn('[PilotBridge:diag] Malformed frame from agent:', sanitizeForLog((err as Error).message));
            }
            this.close(1002, 'protocol error');
        }
    }

    private handleJsonFrame(frame: ReturnType<typeof decodeJsonFrame>): void {
        switch (frame.t) {
            case 'http_res': {
                const s = this.streams.get(frame.s);
                if (!s || s.kind !== 'http') return;
                if (!s.headersWritten) {
                    try {
                        s.res.writeHead(frame.status, frame.headers);
                    } catch { /* headers already sent or invalid */ }
                    s.headersWritten = true;
                }
                this.refreshIdleTimer(frame.s, s);
                break;
            }
            case 'http_res_end': {
                const s = this.streams.get(frame.s);
                if (!s || s.kind !== 'http') return;
                try { s.res.end(); } catch { /* ignore */ }
                this.removeStream(frame.s);
                break;
            }
            case 'http_err': {
                const s = this.streams.get(frame.s);
                if (!s) return;
                if (s.kind === 'http' && !s.headersWritten) {
                    try {
                        s.res.writeHead(502, { 'content-type': 'text/plain' });
                        s.res.end(`pilot tunnel error: ${frame.code} ${frame.message}`);
                    } catch { /* ignore */ }
                } else {
                    this.teardownStream(s);
                }
                this.removeStream(frame.s);
                break;
            }
            case 'ws_accept': {
                const s = this.streams.get(frame.s);
                if (!s || s.kind !== 'ws' || !s.rawSocket || !s.rawHead) return;
                this.wsUpgradeServer.handleUpgrade(s.upgradeRequest, s.rawSocket, s.rawHead, (ws) => {
                    s.clientWs = ws;
                    s.rawSocket = undefined;
                    s.rawHead = undefined;
                    this.refreshIdleTimer(frame.s, s);
                    ws.on('message', (msg, isBin) => {
                        const cur = this.streams.get(frame.s);
                        if (cur) this.refreshIdleTimer(frame.s, cur);
                        if (isBin) {
                            this.sendBinary(BinaryFrameType.WsMessageBinary, frame.s, wsDataToBuffer(msg) ?? Buffer.alloc(0));
                        } else {
                            this.sendJson({ t: 'ws_msg_text', s: frame.s, data: wsDataToString(msg) ?? '' });
                        }
                    });
                    ws.on('close', (code, reason) => this.closeClientStream(frame.s, code, reason.toString()));
                    ws.on('error', () => this.closeClientStream(frame.s));
                });
                break;
            }
            case 'ws_reject': {
                const s = this.streams.get(frame.s);
                if (!s || s.kind !== 'ws' || !s.rawSocket) return;
                try {
                    s.rawSocket.write(`HTTP/1.1 ${frame.status} ${frame.message}\r\n\r\n`);
                    s.rawSocket.destroy();
                } catch { /* ignore */ }
                this.removeStream(frame.s);
                break;
            }
            case 'ws_msg_text': {
                const s = this.streams.get(frame.s);
                if (!s || s.kind !== 'ws' || !s.clientWs) return;
                try { s.clientWs.send(frame.data); } catch { /* ignore */ }
                this.refreshIdleTimer(frame.s, s);
                break;
            }
            case 'ws_close': {
                const s = this.streams.get(frame.s);
                if (!s || s.kind !== 'ws') return;
                if (s.clientWs) {
                    try { s.clientWs.close(browserCloseCode(frame.code), browserCloseReason(frame.reason)); } catch { /* ignore */ }
                } else if (s.rawSocket) {
                    try { s.rawSocket.destroy(); } catch { /* ignore */ }
                }
                this.removeStream(frame.s);
                break;
            }
            case 'ctrl': {
                // Primary-side bridge does not act on control ops today; the
                // upgrade handler consumes enroll_ack before registerTunnel is
                // called, and ping/pong are handled by the WS layer.
                break;
            }
            case 'tcp_open_ack': {
                const s = this.streams.get(frame.s);
                if (!s || s.kind !== 'tcp') return;
                if (frame.ok) {
                    s.accepted = true;
                    this.refreshIdleTimer(frame.s, s);
                    s.handle.emit('open');
                } else {
                    this.removeStream(frame.s);
                    s.handle.emit('error', new Error(frame.err ?? 'tcp_open rejected'));
                    s.handle.emit('close');
                }
                break;
            }
            case 'tcp_open_reverse': {
                this.handleTcpOpenReverse(frame);
                break;
            }
            case 'tcp_close': {
                const s = this.streams.get(frame.s);
                if (!s) return;
                if (s.kind === 'tcp') {
                    this.removeStream(frame.s);
                    s.handle.emit('close');
                } else if (s.kind === 'reverse_local') {
                    this.removeStream(frame.s);
                    // socket may be null if the peer sends tcp_close while
                    // resolveContainerIp is still in flight; the in-flight
                    // acceptReverseLocal sees the missing reservation and
                    // aborts the dial.
                    if (s.socket) {
                        try { s.socket.destroy(); } catch { /* ignore */ }
                    }
                } else if (s.kind === 'reverse_relay') {
                    this.removeStream(frame.s);
                    try { s.target.destroy(); } catch { /* ignore */ }
                }
                break;
            }
            default:
                // Ignore unknown JSON frame types for forward compatibility.
                break;
        }
    }

    private handleBinaryFrame(frame: DecodedBinaryFrame): void {
        const s = this.streams.get(frame.streamId);
        if (!s) return;
        switch (frame.type) {
            case BinaryFrameType.HttpResBody: {
                if (s.kind !== 'http') return;
                if (!s.headersWritten) {
                    // Agent sent body before headers; synthesize 200 so we don't drop data.
                    try { s.res.writeHead(200); } catch { /* ignore */ }
                    s.headersWritten = true;
                }
                let flushed = true;
                try { flushed = s.res.write(frame.payload); } catch { /* ignore */ }
                this.refreshIdleTimer(frame.streamId, s);
                if (!flushed) this.pauseAgentResponse(frame.streamId, s);
                break;
            }
            case BinaryFrameType.WsMessageBinary: {
                if (s.kind !== 'ws' || !s.clientWs) return;
                try { s.clientWs.send(frame.payload, { binary: true }); } catch { /* ignore */ }
                this.refreshIdleTimer(frame.streamId, s);
                break;
            }
            case BinaryFrameType.HttpReqBody:
                // Agent never originates request bodies; ignore for defense-in-depth.
                break;
            case BinaryFrameType.TcpData: {
                if (s.kind === 'tcp') {
                    s.bytesIn += frame.payload.length;
                    this.refreshIdleTimer(frame.streamId, s);
                    s.handle.emit('data', frame.payload);
                } else if (s.kind === 'reverse_local') {
                    s.bytesIn += frame.payload.length;
                    this.refreshIdleTimer(frame.streamId, s);
                    if (s.socket) {
                        try { s.socket.write(frame.payload); } catch { /* ignore */ }
                    } else {
                        // Reservation exists but the local socket is not
                        // created yet (still inside resolveContainerIp /
                        // pre-connect). Buffer up to the cap; over the cap,
                        // drop the stream and tell the peer to tear down.
                        // Copy the payload because decodeBinaryFrame returns
                        // a subarray view of the WS frame; holding the view
                        // would pin the parent buffer past its lifecycle.
                        if (s.pendingBytes + frame.payload.length > STREAM_PENDING_DATA_MAX_BYTES) {
                            this.removeStream(frame.streamId);
                            this.sendJson({ t: 'tcp_close', s: frame.streamId });
                            break;
                        }
                        s.pendingData.push(Buffer.from(frame.payload));
                        s.pendingBytes += frame.payload.length;
                    }
                } else if (s.kind === 'reverse_relay') {
                    s.bytesIn += frame.payload.length;
                    this.refreshIdleTimer(frame.streamId, s);
                    if (s.targetOpen) {
                        s.target.write(frame.payload);
                    } else {
                        // Mirror the reverse_local pending-data path: between
                        // the state swap in acceptReverseRelay and the target
                        // stream's 'open' event, buffer up to the cap. Without
                        // this, a peer that sends body bytes immediately after
                        // tcp_open_reverse would drop them into a stream that
                        // is still waiting for its remote ack.
                        if (s.pendingBytes + frame.payload.length > STREAM_PENDING_DATA_MAX_BYTES) {
                            this.removeStream(frame.streamId);
                            this.sendJson({ t: 'tcp_close', s: frame.streamId });
                            break;
                        }
                        s.pendingData.push(Buffer.from(frame.payload));
                        s.pendingBytes += frame.payload.length;
                    }
                }
                break;
            }
            default:
                break;
        }
    }

    private onTunnelClose(): void {
        if (this.closed) return;
        this.close(1011, 'tunnel closed');
    }

    // --- Helpers ---

    /**
     * The client response's write buffer is full: ask the agent to stop
     * reading the loopback response until it drains. Without this, a large
     * download to a slow client piles up in this process's memory. One pause
     * per stall; the next pause can only go out after the resume.
     */
    private pauseAgentResponse(streamId: number, state: HttpStreamState): void {
        if (state.agentPaused) return;
        state.agentPaused = true;
        this.sendJson({ t: 'http_res_pause', s: streamId });
        state.res.once('drain', () => {
            if (this.streams.get(streamId) !== state) return;
            state.agentPaused = false;
            this.refreshIdleTimer(streamId, state);
            this.sendJson({ t: 'http_res_resume', s: streamId });
        });
    }

    private pauseRequest(streamId: number, req: IncomingMessage): void {
        if (this.pausedReqs.has(streamId)) return;
        try { req.pause(); } catch { /* ignore */ }
        this.pausedReqs.set(streamId, req);
        this.ensureDrainTimer();
    }

    private ensureDrainTimer(): void {
        if (this.drainTimer || this.closed) return;
        this.drainTimer = setInterval(() => this.checkDrain(), DRAIN_CHECK_INTERVAL_MS);
    }

    private checkDrain(): void {
        if (this.closed) {
            this.stopDrainTimer();
            return;
        }
        if (this.tunnelWs.bufferedAmount > TUNNEL_SEND_BUFFER_HIGH_WATER_MARK) return;
        for (const [, req] of this.pausedReqs) {
            try { req.resume(); } catch { /* ignore */ }
        }
        this.pausedReqs.clear();
        for (const socket of this.pausedTcpSockets) {
            try { socket.resume(); } catch { /* ignore */ }
        }
        this.pausedTcpSockets.clear();
        // Fire 'drain' only on TCP streams that signaled backpressure; do not
        // wake every accepted TCP stream because that violates the documented
        // event contract on TcpStream.
        for (const streamId of this.tcpAwaitingDrain) {
            const s = this.streams.get(streamId);
            if (s && s.kind === 'tcp' && s.accepted) s.handle.emit('drain');
        }
        this.tcpAwaitingDrain.clear();
        this.stopDrainTimer();
    }

    private stopDrainTimer(): void {
        if (this.drainTimer) {
            clearInterval(this.drainTimer);
            this.drainTimer = undefined;
        }
    }

    private refreshIdleTimer(streamId: number, state: StreamState): void {
        if (state.idleTimer) clearTimeout(state.idleTimer);
        state.idleTimer = setTimeout(() => this.onStreamIdle(streamId), STREAM_IDLE_TIMEOUT_MS);
    }

    private clearIdleTimer(state: StreamState): void {
        if (state.idleTimer) {
            clearTimeout(state.idleTimer);
            state.idleTimer = undefined;
        }
    }

    private removeStream(streamId: number): void {
        const s = this.streams.get(streamId);
        if (!s) return;
        this.clearIdleTimer(s);
        this.streams.delete(streamId);
        this.pausedReqs.delete(streamId);
        this.tcpAwaitingDrain.delete(streamId);
    }

    private onStreamIdle(streamId: number): void {
        const s = this.streams.get(streamId);
        if (!s) return;
        // Tear down the loopback side and tell the agent to release its half.
        this.teardownStream(s);
        this.streams.delete(streamId);
        this.pausedReqs.delete(streamId);
        this.tcpAwaitingDrain.delete(streamId);
        if (s.kind === 'tcp') {
            this.sendJson({ t: 'tcp_close', s: streamId });
        } else if (s.kind === 'ws') {
            this.sendJson({ t: 'ws_close', s: streamId, code: 1001, reason: 'idle' });
        } else {
            this.sendJson({ t: 'http_err', s: streamId, code: 'timeout', message: 'stream idle timeout' });
        }
    }

    private sendJson(frame: Parameters<typeof encodeJsonFrame>[0]): void {
        if (this.tunnelWs.readyState !== WebSocket.OPEN) return;
        try { this.tunnelWs.send(encodeJsonFrame(frame)); } catch { /* ignore */ }
    }

    private sendBinary(type: BinaryFrameType, streamId: number, payload: Buffer): void {
        if (this.tunnelWs.readyState !== WebSocket.OPEN) return;
        try { this.tunnelWs.send(encodeBinaryFrame(type, streamId, payload), { binary: true }); } catch { /* ignore */ }
    }

    private teardownStream(state: StreamState): void {
        if (state.kind === 'http') {
            try {
                if (!state.headersWritten) {
                    state.res.writeHead(502, { 'content-type': 'text/plain' });
                    state.res.end('pilot tunnel closed');
                } else {
                    // The status line and part of the body are already on
                    // the wire, so a clean end would hand the client a
                    // truncated body that looks complete. Destroying the
                    // socket makes the client see an aborted response.
                    state.res.destroy();
                }
            } catch { /* ignore */ }
        } else if (state.kind === 'ws') {
            if (state.clientWs) {
                try { state.clientWs.close(1011, 'tunnel closed'); } catch { /* ignore */ }
            } else if (state.rawSocket) {
                try { state.rawSocket.destroy(); } catch { /* ignore */ }
            }
        } else if (state.kind === 'tcp') {
            try {
                if (!state.accepted) state.handle.emit('error', new Error('tunnel closed before accept'));
                state.handle.emit('close');
            } catch { /* ignore */ }
        } else if (state.kind === 'reverse_local') {
            // socket may be null if teardown fires while the resolve is
            // still in flight; the pending buffer goes away with the state.
            if (state.socket) {
                try { state.socket.destroy(); } catch { /* ignore */ }
            }
        } else if (state.kind === 'reverse_relay') {
            try { state.target.destroy(); } catch { /* ignore */ }
        }
    }

    // ---- Phase B: pilot-initiated reverse mesh streams ----

    /**
     * Handle an inbound `tcp_open_reverse` from the agent. The agent's
     * `MeshForwarder` accepted a connection destined for a node other than
     * the agent's own and is asking the primary to dial the target. Two
     * cases:
     *
     *   - target is the primary's own node: dial a local container directly
     *     and splice bytes between the resulting socket and the tunnel.
     *   - target is another pilot: open a forward `TcpStream` on the target
     *     pilot's bridge and relay bytes between the two tunnels (primary
     *     in the middle).
     *
     * Stream id is allocated by the agent; the primary stores state keyed
     * on the agent's id. Agent ids are required to be in the upper half of
     * the 32-bit space so they cannot collide with primary-allocated ids
     * for forward `tcp_open` streams on the same tunnel.
     */
    private handleTcpOpenReverse(frame: { s: number; targetNodeId: number; stack: string; service: string; port: number }): void {
        const { s, targetNodeId, stack, service, port } = frame;
        if (s < AGENT_REVERSE_ID_BASE) {
            this.sendJson({ t: 'tcp_open_ack', s, ok: false, err: 'agent_error' });
            return;
        }
        if (this.streams.has(s) || this.streams.size >= MAX_STREAMS_PER_TUNNEL) {
            this.sendJson({ t: 'tcp_open_ack', s, ok: false, err: 'agent_error' });
            return;
        }
        // Reserve the slot synchronously here, BEFORE the IIFE awaits the
        // NodeRegistry / MeshService dynamic imports plus resolveContainerIp.
        // Without this, a TcpData frame the agent sends back-to-back with
        // tcp_open_reverse lands while this.streams is empty for `s` and is
        // dropped by the lookup-miss path in handleBinaryFrame. The
        // reservation is reverse_local-shaped because that is the common
        // case; the relay path discards it and sets up its own state when
        // it discovers targetNodeId is remote.
        const reservation: ReverseLocalTcpStreamState = {
            kind: 'reverse_local', socket: null,
            bytesIn: 0, bytesOut: 0, pendingData: [], pendingBytes: 0,
        };
        this.streams.set(s, reservation);
        this.refreshIdleTimer(s, reservation);
        // Lazy-import services that import this module to avoid a cycle.
        void (async () => {
            const { NodeRegistry } = await import('./NodeRegistry');
            const localNodeId = NodeRegistry.getInstance().getDefaultNodeId();
            if (targetNodeId === localNodeId) {
                await this.acceptReverseLocal(s, { stack, service, port });
            } else {
                // Leave the local-shaped reservation in place so any
                // TcpData arriving while ensureBridge + openTcpStream
                // resolve keeps buffering through the reverse_local
                // branch in handleBinaryFrame. acceptReverseRelay
                // transplants the buffered frames into the relay state
                // and flushes them before the open ack.
                await this.acceptReverseRelay(s, targetNodeId, { stack, service, port });
            }
        })().catch((err) => {
            if (isDebugEnabled()) console.warn('[PilotBridge:diag] reverse-open dispatch failed:', sanitizeForLog((err as Error).message));
            if (this.streams.get(s) === reservation) this.removeStream(s);
            this.sendJson({ t: 'tcp_open_ack', s, ok: false, err: 'agent_error' });
        });
    }

    private async acceptReverseLocal(s: number, target: { stack: string; service: string; port: number }): Promise<void> {
        // The reservation was placed in `this.streams` synchronously by
        // handleTcpOpenReverse so any TcpData arriving in the resolve
        // window is already buffered in state.pendingData by
        // handleBinaryFrame. Recover it here and abort if it's gone
        // (cleanup ran, idle-evicted, or a concurrent close removed it).
        const state = this.streams.get(s);
        if (!state || state.kind !== 'reverse_local') return;
        const { MeshService } = await import('./MeshService');
        const meshSvc = MeshService.getInstance();
        // Shared discriminator + target metadata so the Routing tab can
        // separate peer-to-central (reverse) dispatch from central-to-peer
        // (forward) dispatch when both flow through the same activity feed.
        const baseDetails = {
            direction: 'reverse' as const,
            streamId: s,
            targetStack: target.stack,
            targetService: target.service,
            targetPort: target.port,
            peerNodeId: this.nodeId,
        };
        const ip = await meshSvc.resolveContainerIp({ stack: target.stack, service: target.service });
        if (!ip) {
            // Drop the reservation before acking the failure so the stream
            // map stays honest and any over-cap-evicted pending frames do
            // not strand on an empty entry.
            if (this.streams.get(s) === state) this.removeStream(s);
            meshSvc.logActivity({
                source: 'mesh', level: 'error', type: 'route.resolve.fail',
                nodeId: this.nodeId,
                message: `reverse dial failed: container ${target.stack}/${target.service} not found`,
                details: { ...baseDetails, reason: 'container_not_found' },
            });
            this.sendJson({ t: 'tcp_open_ack', s, ok: false, err: 'no_target' });
            return;
        }
        // The reservation may have been evicted under the pending-bytes cap
        // (see handleBinaryFrame's reverse_local branch) while we were
        // resolving. If so, do not dial: the peer has already been told via
        // tcp_close to tear down.
        if (this.streams.get(s) !== state) return;

        const socket = net.createConnection({ host: ip, port: target.port });
        state.socket = socket;

        const teardown = (sendClose: boolean) => {
            if (!this.streams.has(s)) return;
            this.removeStream(s);
            try { socket.destroy(); } catch { /* ignore */ }
            if (sendClose) this.sendJson({ t: 'tcp_close', s });
        };

        // One persistent 'error' listener attached at socket creation,
        // branching on `connected`, instead of swapping a pre-connect handler
        // for a post-connect one inside the 'connect' callback. A swap leaves
        // a window (real under some schedulers, e.g. CI runners) where the
        // socket briefly has zero 'error' listeners between removing the old
        // one and attaching the new one; a Node EventEmitter 'error' with no
        // listener throws instead of being swallowed. Keeping a single
        // listener for the socket's whole lifetime removes that window
        // entirely rather than narrowing it.
        let connected = false;
        socket.on('error', (err?: Error) => {
            if (!connected) {
                if (!this.streams.has(s)) return;
                this.streams.delete(s);
                meshSvc.logActivity({
                    source: 'mesh', level: 'error', type: 'route.resolve.fail',
                    nodeId: this.nodeId,
                    message: `reverse dial failed pre-connect: ${err?.message ?? 'socket error'}`,
                    details: { ...baseDetails, reason: 'connect_error' },
                });
                this.sendJson({ t: 'tcp_open_ack', s, ok: false, err: 'unreachable' });
                return;
            }
            teardown(true);
        });
        socket.once('connect', () => {
            connected = true;
            meshSvc.logActivity({
                source: 'mesh', level: 'info', type: 'route.resolve.ok',
                nodeId: this.nodeId,
                message: `reverse dial ok: ${target.stack}/${target.service}:${target.port}`,
                details: baseDetails,
            });
            // Ack only after buffered bytes are queued on the socket so
            // peer sees a clean "ack + data" sequence rather than racing
            // post-ack data ahead of the request body it carried in.
            if (state.pendingData.length > 0) {
                for (const buf of state.pendingData) {
                    try { socket.write(buf); } catch { /* ignore */ }
                }
                state.pendingData = [];
                state.pendingBytes = 0;
            }
            this.sendJson({ t: 'tcp_open_ack', s, ok: true });
            socket.on('data', (chunk: Buffer) => {
                const cur = this.streams.get(s);
                if (!cur || cur.kind !== 'reverse_local') return;
                this.sendBinary(BinaryFrameType.TcpData, s, chunk);
                cur.bytesOut += chunk.length;
                this.refreshIdleTimer(s, cur);
                // Backpressure: stop reading the local container while the
                // tunnel is saturated; checkDrain resumes it.
                if (this.tunnelWs.bufferedAmount > TUNNEL_SEND_BUFFER_HIGH_WATER_MARK) {
                    socket.pause();
                    this.pausedTcpSockets.add(socket);
                    this.ensureDrainTimer();
                }
            });
            socket.on('close', () => { this.pausedTcpSockets.delete(socket); teardown(true); });
        });
    }

    private async acceptReverseRelay(s: number, targetNodeId: number, target: { stack: string; service: string; port: number }): Promise<void> {
        // Pull the reverse_local-shaped reservation that handleTcpOpenReverse
        // placed synchronously. Its pendingData buffer holds any TcpData
        // frames that arrived while we were dispatching, which we transplant
        // into the relay state so they can be flushed once the target stream
        // opens.
        const reservation = this.streams.get(s);
        if (!reservation || reservation.kind !== 'reverse_local') return;

        const { PilotTunnelManager } = await import('./PilotTunnelManager');
        // ensureBridge resolves either an existing pilot tunnel or a fresh
        // proxy-mode tunnel dialed on demand, so proxy <-> proxy relays
        // succeed even when neither remote has a pilot agent.
        const targetBridge = await PilotTunnelManager.getInstance().ensureBridge(targetNodeId);
        if (!targetBridge) {
            if (this.streams.get(s) === reservation) this.removeStream(s);
            this.sendJson({ t: 'tcp_open_ack', s, ok: false, err: 'unreachable' });
            return;
        }
        // Reservation may have been evicted under the pending-bytes cap
        // while ensureBridge was resolving. If so, the peer has already
        // been told via tcp_close to tear down; bail out cleanly.
        if (this.streams.get(s) !== reservation) return;

        const targetStream = targetBridge.openTcpStream(target);
        if (!targetStream) {
            if (this.streams.get(s) === reservation) this.removeStream(s);
            this.sendJson({ t: 'tcp_open_ack', s, ok: false, err: 'unreachable' });
            return;
        }
        const state: ReverseRelayTcpStreamState = {
            kind: 'reverse_relay',
            target: targetStream,
            targetOpen: false,
            pendingData: reservation.pendingData,
            pendingBytes: reservation.pendingBytes,
            bytesIn: reservation.bytesIn,
            bytesOut: 0,
        };
        this.streams.set(s, state);
        this.refreshIdleTimer(s, state);

        targetStream.once('open', () => {
            const cur = this.streams.get(s);
            if (!cur || cur.kind !== 'reverse_relay') return;
            // Flush buffered early data into the target stream BEFORE
            // acking so the peer sees a clean "ack + data" sequence and
            // the upstream receives the request body ahead of anything
            // that arrives post-ack.
            if (cur.pendingData.length > 0) {
                for (const buf of cur.pendingData) {
                    try { cur.target.write(buf); } catch { /* ignore */ }
                }
                cur.pendingData = [];
                cur.pendingBytes = 0;
            }
            cur.targetOpen = true;
            this.sendJson({ t: 'tcp_open_ack', s, ok: true });
        });
        targetStream.on('data', (chunk: Buffer) => {
            const cur = this.streams.get(s);
            if (!cur || cur.kind !== 'reverse_relay') return;
            this.sendBinary(BinaryFrameType.TcpData, s, chunk);
            cur.bytesOut += chunk.length;
            this.refreshIdleTimer(s, cur);
        });
        targetStream.once('error', () => {
            if (!this.streams.has(s)) return;
            this.streams.delete(s);
            this.sendJson({ t: 'tcp_open_ack', s, ok: false, err: 'unreachable' });
        });
        targetStream.once('close', () => {
            if (!this.streams.has(s)) return;
            this.removeStream(s);
            this.sendJson({ t: 'tcp_close', s });
        });
    }
}
