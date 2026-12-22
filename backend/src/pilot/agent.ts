import { consoleSessionPathForPathname, mintConsoleSession } from '../helpers/consoleSession';
import { PROXY_ROLE_HEADER } from '../services/license-headers';
import fs from 'fs';
import path from 'path';
import http from 'http';
import jwt from 'jsonwebtoken';
import WebSocket from 'ws';
import { getSenchoVersion } from '../services/CapabilityRegistry';
import { DatabaseService } from '../services/DatabaseService';
import { NodeRegistry } from '../services/NodeRegistry';
import {
    BinaryFrameType,
    MAX_FRAME_SIZE_BYTES,
    MAX_STREAMS_PER_TUNNEL,
    PROTOCOL_VERSION,
    STREAM_IDLE_TIMEOUT_MS,
    decodeBinaryFrame,
    decodeJsonFrame,
    encodeBinaryFrame,
    encodeJsonFrame,
    wsDataToBuffer,
    wsDataToString,
} from './protocol';
import {
    ReverseTcpStreamHandle,
    TcpStreamSwitchboard,
    attachTcpStreamSwitchboard,
    resolveByComposeLabels,
} from '../mesh/tcpStreamSwitchboard';
import { sanitizeForLog } from '../utils/safeLog';
import { httpUrlToWs } from '../utils/wsUrl';
import { isDebugEnabled } from '../utils/debug';
import { startWsHeartbeat } from '../utils/wsHeartbeat';
import { NodeInstallationIdentity } from '../services/operatorAssertion/nodeIdentity';
import {
    buildNodeKeyringReport,
    installOperatorKeyFromEnvironment,
    installOperatorKeyring,
    verifyOperatorHandshake,
} from '../services/operatorAssertion/distribution';

const RECONNECT_MIN_MS = 1_000;
const RECONNECT_MAX_MS = 60_000;
const LOOPBACK_TOKEN_TTL_SECONDS = 300;
const LOOPBACK_TOKEN_REFRESH_SECONDS = 240;
const PING_INTERVAL_MS = 30_000;
/** Deliberate floor for enroll exp checks; gross host skew surfaces via the degraded operator log. */
const ENROLL_EXP_SKEW_MS = 60_000;
const TOKEN_PATH = path.join(process.env.DATA_DIR || '/app/data', 'pilot.jwt');
/**
 * Tunnel send-buffer level above which the agent stops reading a loopback
 * HTTP response. Lower than the hub's mesh mark because a single download
 * can otherwise fill the buffer far faster than the tunnel drains it, and
 * every buffered byte also delays control frames for other streams.
 */
const RESPONSE_SEND_BUFFER_HIGH_WATER_MARK = 1024 * 1024;
/**
 * Poll cadence while a response is paused on the send buffer. The `ws`
 * client has no usable 'drain' event, so the agent samples
 * `bufferedAmount`; the timer only runs while some response is paused.
 */
const RESPONSE_DRAIN_CHECK_INTERVAL_MS = 100;

interface UpgradeRejectInfo {
    status: number;
    reason?: string;
}

function headerValue(value: string | string[] | undefined): string | undefined {
    return Array.isArray(value) ? value[0] : value;
}

/**
 * True when the enroll JWT payload is still within its expiry window
 * (signature is not checked; the hub verifies on use).
 */
export function isFreshEnrollToken(token: string, nowMs: number = Date.now()): boolean {
    try {
        const payload = jwt.decode(token);
        if (!payload || typeof payload === 'string') return false;
        if (payload.scope !== 'pilot_enroll') return false;
        if (typeof payload.exp !== 'number') return false;
        return payload.exp * 1000 > nowMs - ENROLL_EXP_SKEW_MS;
    } catch {
        return false;
    }
}

/**
 * Pilot agent: dials the primary via outbound WebSocket and tunnels every
 * inbound frame to the agent's own loopback HTTP server (the fully-booted
 * Sencho app). Because the tunnel is the only ingress, the agent needs no
 * open port, no TLS certificate, and no reachable address.
 */
export function startPilotAgent(loopbackPort: number): void {
    const primaryUrl = process.env.SENCHO_PRIMARY_URL;
    if (!primaryUrl) {
        console.error('[Pilot] SENCHO_PRIMARY_URL is required when SENCHO_MODE=pilot');
        process.exit(1);
    }

    const enrollToken = process.env.SENCHO_ENROLL_TOKEN;
    const persistedToken = readPersistedToken();

    if (!enrollToken && !persistedToken) {
        console.error('[Pilot] SENCHO_ENROLL_TOKEN is required on first boot');
        process.exit(1);
    }

    const agent = new PilotAgent({
        primaryUrl,
        loopbackPort,
        initialToken: persistedToken || enrollToken!,
        enrollToken: enrollToken ?? null,
        enrolling: !persistedToken,
    });
    // Register the agent as MeshService's reverse dialer so outbound
    // cross-node mesh traffic from this pilot's MeshForwarder routes via
    // `tcp_open_reverse` over the existing pilot tunnel instead of trying
    // to use the central-only `PilotTunnelManager.getBridge` path. Lazy
    // import keeps `MeshService` outside the cold-boot critical path.
    void import('../services/MeshService').then(({ MeshService }) => {
        MeshService.getInstance().setReverseDialer(agent);
    }).catch((err) => {
        console.warn('[Pilot] reverse dialer registration failed:', sanitizeForLog((err as Error).message));
    });
    agent.start();
}

/**
 * One proxied loopback HTTP request. The response is read only while
 * neither cause holds: the hub asked for a pause (its client is slow) or the
 * tunnel send buffer is above its mark.
 */
interface HttpStreamEntry {
    req: http.ClientRequest;
    cancelled?: boolean;
    res?: http.IncomingMessage;
    hubPaused: boolean;
    sendBufferPaused: boolean;
}

interface AgentOptions {
    primaryUrl: string;
    loopbackPort: number;
    initialToken: string;
    enrollToken: string | null;
    enrolling: boolean;
}

export class PilotAgent {
    private readonly options: AgentOptions;
    private token: string;
    /** Fallback credential from SENCHO_ENROLL_TOKEN when the persisted token is rejected. */
    private readonly enrollToken: string | null;
    /**
     * Last-known-good tunnel JWT held in memory so a failed enroll fallback
     * can restore without depending on a readable pilot.jwt (persist may have
     * failed or the volume may be absent).
     */
    private tunnelToken: string | null = null;
    /** At most one enroll-fallback attempt per credential generation. */
    private enrollFallbackAttempted = false;
    /** True after we have logged the degraded "re-enrollment required" state. */
    private degradedLogged = false;
    private backoff = RECONNECT_MIN_MS;
    private ws: WebSocket | null = null;
    private stopHeartbeat?: () => void;
    private reconnectTimer?: NodeJS.Timeout;
    private readonly httpStreams = new Map<number, HttpStreamEntry>();
    private responseDrainTimer?: NodeJS.Timeout;
    private readonly wsStreams = new Map<number, WebSocket>();
    /** Per-connection mesh frame handler. Created on `connect()`, cleaned up on disconnect. */
    private switchboard: TcpStreamSwitchboard | null = null;
    /** Idle timers for HTTP and WebSocket streams only; mesh streams keep their own timers inside the switchboard. */
    private readonly idleTimers = new Map<number, NodeJS.Timeout>();
    private shuttingDown = false;
    private readonly agentVersion: string;
    /**
     * Optional CA bundle read once at agent construction. Cached so that a
     * later rotation (file renamed, secret rotated) does not surprise the
     * agent with a process exit on the next reconnect; container restart is
     * the documented way to pick up a new CA bundle.
     */
    private readonly customCa: Buffer | null;
    /**
     * Whether the tunnel transport authenticates the hub (https/wss). On a
     * plain transport a first-use hub key is refused; the node must already
     * have a pin from enrollment or a local confirmation.
     */
    private readonly secureTransport: boolean;

    /** Cached node_proxy machine token signed by the LOCAL Sencho's `auth_jwt_secret`, used to authenticate forwarded HTTP and WS requests against the local loopback Sencho. */
    private loopbackToken: string | null = null;
    private loopbackTokenIssuedAt = 0;

    constructor(options: AgentOptions) {
        this.options = options;
        this.token = options.initialToken;
        this.enrollToken = options.enrollToken;
        if (!options.enrolling) {
            this.tunnelToken = options.initialToken;
        }
        this.agentVersion = getSenchoVersion() || '0.0.0';
        this.customCa = readPilotCaBundle();
        this.secureTransport = /^https:\/\//i.test(options.primaryUrl) || /^wss:\/\//i.test(options.primaryUrl);
        // The enrollment payload's pin is installed before the first connect.
        installOperatorKeyFromEnvironment();
    }

    /**
     * Mint a local HTTP machine credential independently of the hub's tunnel
     * credential. Forwarded actor headers preserve the hub's authorization.
     */
    private getLoopbackAuthHeader(): string | null {
        const now = Math.floor(Date.now() / 1000);
        if (this.loopbackToken && now - this.loopbackTokenIssuedAt < LOOPBACK_TOKEN_REFRESH_SECONDS) {
            return `Bearer ${this.loopbackToken}`;
        }
        try {
            const secret = DatabaseService.getInstance().getGlobalSettings().auth_jwt_secret;
            if (!secret) return null;
            const nodeId = NodeRegistry.getInstance().getDefaultNodeId();
            this.loopbackToken = jwt.sign({ scope: 'node_proxy', nodeId }, secret, { expiresIn: LOOPBACK_TOKEN_TTL_SECONDS });
            this.loopbackTokenIssuedAt = now;
            return `Bearer ${this.loopbackToken}`;
        } catch (err) {
            if (isDebugEnabled()) console.warn('[Pilot:diag] loopback token mint failed:', sanitizeForLog((err as Error).message));
            return null;
        }
    }

    private buildLoopbackHeaders(frameHeaders: Record<string, string>): Record<string, string> {
        const auth = this.getLoopbackAuthHeader();
        const headers: Record<string, string> = {
            ...frameHeaders,
            host: `127.0.0.1:${this.options.loopbackPort}`,
        };
        if (auth) headers.authorization = auth;
        return headers;
    }

    public start(): void {
        this.connect();
        process.on('SIGTERM', () => this.shutdown());
        process.on('SIGINT', () => this.shutdown());
    }

    private shutdown(): void {
        this.shuttingDown = true;
        if (this.stopHeartbeat) { this.stopHeartbeat(); this.stopHeartbeat = undefined; }
        if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = undefined; }
        try { this.ws?.close(1000, 'agent shutdown'); } catch { /* ignore */ }
    }

    private connect(): void {
        if (this.shuttingDown) return;

        const wsUrl = httpUrlToWs(this.options.primaryUrl) + '/api/pilot/tunnel';
        // Which hub keys this node trusts, and which it holds but has retired.
        // The trusted set drives keyring delivery: once a retirement has been
        // applied the report matches the hub's trusted set and the hub sends the
        // keyring only when something is actually new. The retired disclosure
        // keeps a retired-only node distinct from a truly pinless one, so the
        // hub never sends it a handshake it cannot verify.
        const keyringReport = buildNodeKeyringReport();
        const ws = new WebSocket(wsUrl, {
            headers: {
                Authorization: `Bearer ${this.token}`,
                'x-sencho-agent-version': this.agentVersion,
                // The per-installation identity is presented on every
                // authenticated connect. The hub binds it on the first one and
                // refuses a later value that differs.
                'x-sencho-installation-id': NodeInstallationIdentity.getInstance().getInstallationId(),
                'x-sencho-keyring-kids': keyringReport.trustedKids.join(','),
                'x-sencho-keyring-retired-kids': keyringReport.retiredKids.join(','),
                // This agent understands the keyring control frame. Older agents
                // omit it and the hub sends nothing extra they would ignore.
                'x-sencho-supports-operator-assertion': '1',
            },
            handshakeTimeout: 15_000,
            maxPayload: MAX_FRAME_SIZE_BYTES,
            // Self-signed deployments can supply an internal CA bundle via
            // SENCHO_PILOT_CA_FILE; rejectUnauthorized stays true. There is
            // intentionally no env var to disable TLS verification, which
            // would defeat the entire trust model of the tunnel credential.
            // The bundle is read once at agent construction (this.customCa);
            // rotate by restarting the container.
            ...(this.customCa ? { ca: this.customCa } : {}),
        });
        this.ws = ws;

        // Per-attempt locals so a late close cannot schedule a second reconnect.
        let disconnectHandled = false;
        let rejectInfo: UpgradeRejectInfo | null = null;

        const handleDisconnect = (code?: number, reason?: Buffer): void => {
            if (disconnectHandled) return;
            disconnectHandled = true;
            console.log('[Pilot] Tunnel closed:', code ?? '', reason?.toString?.() ?? '');
            this.cleanupAfterDisconnect();
            this.maybeAttemptEnrollFallback(rejectInfo);
            this.scheduleReconnect();
        };

        // Primary path for HTTP upgrade rejects: this listener suppresses
        // ws abortHandshake, so error/close alone would never fire. Capture
        // status (+ optional X-Sencho-Pilot-Reject), drain, terminate, then
        // run the single guarded disconnect path (later close is a no-op).
        ws.on('unexpected-response', (_req, res) => {
            const status = res.statusCode ?? 0;
            rejectInfo = {
                status,
                reason: headerValue(res.headers['x-sencho-pilot-reject']),
            };
            try { res.resume(); } catch { /* ignore */ }
            try { ws.terminate(); } catch { /* ignore */ }
            handleDisconnect(status);
        });

        // Fallback if abortHandshake still emits without unexpected-response.
        ws.on('error', (err) => {
            console.warn('[Pilot] Tunnel error:', err.message);
            const match = /Unexpected server response: (401|404)/.exec(err.message);
            if (match && !rejectInfo) {
                rejectInfo = { status: Number(match[1]) };
            }
        });

        this.switchboard = attachTcpStreamSwitchboard({
            ws,
            resolveTarget: resolveByComposeLabels,
            extraStreamCount: () => this.httpStreams.size + this.wsStreams.size,
            logLabel: 'Pilot',
        });

        ws.on('open', () => {
            // Backoff intentionally NOT reset here: a TCP-level connect that
            // immediately fails the protocol handshake (incompatible version,
            // bad token consumed at upgrade) would otherwise reset the
            // backoff and tight-loop reconnects. The reset moves to the
            // handleJsonFrame 'hello' case once we have a clean handshake.
            console.log('[Pilot] Tunnel connected to', sanitizeForLog(this.options.primaryUrl));
            try {
                ws.send(encodeJsonFrame({
                    t: 'hello',
                    version: PROTOCOL_VERSION,
                    role: 'agent',
                    agentVersion: this.agentVersion,
                }));
            } catch (err) {
                console.error('[Pilot] Failed to send hello:', (err as Error).message);
            }
            this.stopHeartbeat = startWsHeartbeat(ws, PING_INTERVAL_MS);
        });

        ws.on('message', (data, isBinary) => this.handleFrame(data, isBinary));
        ws.on('close', handleDisconnect);
    }

    /**
     * Attempt an in-memory swap to SENCHO_ENROLL_TOKEN after an upgrade 401/404.
     * Never clears pilot.jwt here; disk is overwritten only on enroll_ack.
     * Non-401/404 disconnects never start a fallback; a failed enroll dial
     * restores the last-known tunnel token on any disconnect.
     */
    private maybeAttemptEnrollFallback(rejectInfo: UpgradeRejectInfo | null): void {
        // Enroll dial failed (any disconnect): restore the last-known tunnel token.
        if (this.enrollToken && this.token === this.enrollToken && this.enrollFallbackAttempted) {
            this.restoreTunnelTokenAfterFailedEnroll();
            return;
        }

        const status = rejectInfo?.status;
        if (status !== 401 && status !== 404) return;

        const reason = rejectInfo?.reason;
        const enroll = this.enrollToken;
        if (this.enrollFallbackAttempted || !enroll || enroll === this.token || !isFreshEnrollToken(enroll)) {
            this.logDegraded(reason);
            return;
        }

        console.log(
            '[Pilot] Tunnel upgrade rejected'
            + (reason ? ' (' + sanitizeForLog(reason) + ')' : '')
            + '; trying fresh enroll token from SENCHO_ENROLL_TOKEN (disk unchanged until enroll_ack)',
        );
        this.enrollFallbackAttempted = true;
        this.token = enroll;
        this.backoff = RECONNECT_MIN_MS;
    }

    private restoreTunnelTokenAfterFailedEnroll(): void {
        const restored = this.tunnelToken ?? readPersistedToken();
        if (restored) {
            this.token = restored;
        }
        this.logDegraded();
    }

    private logDegraded(reason?: string): void {
        if (this.degradedLogged) return;
        this.degradedLogged = true;
        const detail = reason ? ` (reason: ${sanitizeForLog(reason)})` : '';
        console.warn(
            `[Pilot] Tunnel upgrade rejected${detail}; re-enrollment required.`
            + ' Regenerate enrollment on the control instance, update the agent compose'
            + ' SENCHO_ENROLL_TOKEN, and restart the agent.',
        );
    }

    private clearDegradedState(): void {
        if (this.degradedLogged) {
            console.log('[Pilot] Tunnel credential recovered; leaving degraded state');
        }
        this.degradedLogged = false;
    }

    private cleanupAfterDisconnect(): void {
        if (this.stopHeartbeat) { this.stopHeartbeat(); this.stopHeartbeat = undefined; }
        for (const [, entry] of this.httpStreams) {
            try { entry.req.destroy(); } catch { /* ignore */ }
        }
        this.httpStreams.clear();
        this.stopResponseDrainTimer();
        for (const id of this.wsStreams.keys()) this.onWsClose(id, 1011, 'tunnel closed');
        if (this.switchboard) {
            this.switchboard.cleanup('pilot tunnel closed');
            this.switchboard = null;
        }
        for (const [, timer] of this.idleTimers) clearTimeout(timer);
        this.idleTimers.clear();
    }

    private streamCount(): number {
        return this.httpStreams.size + this.wsStreams.size + (this.switchboard?.tcpStreamCount() ?? 0);
    }

    private refreshIdleTimer(streamId: number): void {
        const existing = this.idleTimers.get(streamId);
        if (existing) clearTimeout(existing);
        const timer = setTimeout(() => this.onStreamIdle(streamId), STREAM_IDLE_TIMEOUT_MS);
        this.idleTimers.set(streamId, timer);
    }

    private clearIdleTimer(streamId: number): void {
        const timer = this.idleTimers.get(streamId);
        if (timer) {
            clearTimeout(timer);
            this.idleTimers.delete(streamId);
        }
    }

    private onStreamIdle(streamId: number): void {
        this.idleTimers.delete(streamId);
        const ws = this.ws;
        const httpEntry = this.httpStreams.get(streamId);
        if (httpEntry) {
            try { httpEntry.req.destroy(); } catch { /* ignore */ }
            this.httpStreams.delete(streamId);
            if (ws) {
                try { ws.send(encodeJsonFrame({ t: 'http_err', s: streamId, code: 'timeout', message: 'agent idle timeout' })); } catch { /* ignore */ }
            }
            return;
        }
        const wsEntry = this.wsStreams.get(streamId);
        if (wsEntry) {
            try { wsEntry.close(1001, 'idle'); } catch { /* ignore */ }
            this.wsStreams.delete(streamId);
            if (ws) {
                try { ws.send(encodeJsonFrame({ t: 'ws_close', s: streamId, code: 1001, reason: 'idle' })); } catch { /* ignore */ }
            }
        }
    }

    private scheduleReconnect(): void {
        if (this.shuttingDown) return;
        const jitter = Math.floor(Math.random() * 500);
        const delay = this.backoff + jitter;
        this.reconnectTimer = setTimeout(() => {
            this.reconnectTimer = undefined;
            this.connect();
        }, delay);
        this.backoff = Math.min(this.backoff * 2, RECONNECT_MAX_MS);
    }

    private handleFrame(data: unknown, isBinary: boolean): void {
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
            // Per-frame; diag-gated to avoid log floods from a misbehaving
            // primary or a malformed frame arriving in a tight loop.
            if (isDebugEnabled()) console.warn('[Pilot:diag] Malformed frame from primary:', sanitizeForLog((err as Error).message));
        }
    }

    private handleJsonFrame(frame: ReturnType<typeof decodeJsonFrame>): void {
        const ws = this.ws;
        if (!ws) return;
        if (this.switchboard?.handleJsonFrame(frame)) return;
        switch (frame.t) {
            case 'hello': {
                if (frame.version !== PROTOCOL_VERSION) {
                    console.error(`[Pilot] Protocol version ${sanitizeForLog(frame.version)} from primary is incompatible with agent (${PROTOCOL_VERSION}); exiting.`);
                    this.shuttingDown = true;
                    try { ws.close(1002, 'incompatible version'); } catch { /* ignore */ }
                    process.exit(1);
                }
                // Clean handshake: it is now safe to reset the reconnect
                // backoff. Doing this earlier (in 'open') would let a peer
                // that always rejects the handshake drive us into a tight
                // reconnect loop.
                this.backoff = RECONNECT_MIN_MS;
                this.clearDegradedState();
                break;
            }
            case 'ctrl': {
                if (frame.op === 'enroll_ack' && frame.payload && typeof frame.payload.token === 'string') {
                    this.token = frame.payload.token;
                    this.tunnelToken = frame.payload.token;
                    this.enrollFallbackAttempted = false;
                    persistToken(this.token);
                    this.clearDegradedState();
                    console.log('[Pilot] Enrollment complete; long-lived token persisted.');
                }
                if (frame.op === 'operator_keyring' && frame.payload) {
                    // Verify before installing. The payload is signed by a
                    // currently trusted hub key; the agent only forwards the
                    // bytes, so a compromised agent cannot choose a key. On a
                    // non-confidential transport a first-use keyring is refused:
                    // there is no pin and no TLS to authenticate the hub.
                    const result = installOperatorKeyring(frame.payload, Date.now(), {
                        allowFirstUse: this.secureTransport,
                    });
                    if (!result.ok) {
                        console.warn('[Pilot] Refused hub operator keyring:', result.reason ?? 'unknown');
                        if (result.reason === 'first_use_denied') {
                            console.warn('[Pilot] No hub operator key is pinned and this tunnel is not confidential. Pin the hub key through enrollment or local confirmation before connecting.');
                        }
                    } else if (result.firstUse) {
                        console.log('[Pilot] Installed the hub operator key on first use over a confidential tunnel.');
                    } else if (isDebugEnabled()) {
                        console.log('[Pilot:diag] Hub operator keyring installed:', result.installed);
                    }
                }
                if (frame.op === 'operator_handshake' && frame.payload) {
                    // The hub proves possession of the active key with a fresh
                    // nonce. This is the direction that matters on a plain
                    // transport: the agent verifies, the hub signs, and the
                    // private key never leaves the hub.
                    const proof = verifyOperatorHandshake(frame.payload);
                    if (!proof.ok) {
                        console.warn('[Pilot] Hub operator handshake proof failed:', proof.reason);
                        try { ws.close(1008, 'hub operator handshake proof failed'); } catch { /* ignore */ }
                    }
                }
                break;
            }
            case 'http_req': this.onHttpReq(frame); break;
            case 'http_req_end': this.onHttpReqEnd(frame.s); break;
            case 'http_cancel': this.onHttpCancel(frame.s); break;
            case 'http_res_pause': this.setHubPaused(frame.s, true); break;
            case 'http_res_resume': this.setHubPaused(frame.s, false); break;
            case 'ws_open': this.onWsOpen(frame); break;
            case 'ws_msg_text': this.onWsMsgText(frame.s, frame.data); break;
            case 'ws_close': this.onWsClose(frame.s, frame.code, frame.reason); break;
            default:
                // Other frame types are primary-bound only; agent ignores.
                break;
        }
    }

    private handleBinaryFrame(frame: ReturnType<typeof decodeBinaryFrame>): void {
        if (this.switchboard?.handleBinaryFrame(frame)) return;
        switch (frame.type) {
            case BinaryFrameType.HttpReqBody: {
                const entry = this.httpStreams.get(frame.streamId);
                if (!entry || entry.cancelled) return;
                try { entry.req.write(frame.payload); } catch { /* ignore */ }
                this.refreshIdleTimer(frame.streamId);
                break;
            }
            case BinaryFrameType.WsMessageBinary: {
                const ws = this.wsStreams.get(frame.streamId);
                if (!ws) return;
                try { ws.send(frame.payload, { binary: true }); } catch { /* ignore */ }
                this.refreshIdleTimer(frame.streamId);
                break;
            }
            default:
                break;
        }
    }

    // --- HTTP dispatch (tunnel -> loopback) ---

    private onHttpReq(frame: Extract<ReturnType<typeof decodeJsonFrame>, { t: 'http_req' }>): void {
        const ws = this.ws;
        if (!ws) return;
        if (this.streamCount() >= MAX_STREAMS_PER_TUNNEL) {
            try {
                ws.send(encodeJsonFrame({
                    t: 'http_err',
                    s: frame.s,
                    code: 'agent_error',
                    message: 'agent stream cap reached',
                }));
            } catch { /* ignore */ }
            return;
        }

        const req = http.request({
            host: '127.0.0.1',
            port: this.options.loopbackPort,
            method: frame.method,
            path: frame.path,
            headers: this.buildLoopbackHeaders(frame.headers),
        }, (res) => {
            const entry = this.httpStreams.get(frame.s);
            if (entry) {
                entry.res = res;
                // A pause that arrived before the response did still holds.
                this.applyResponseFlow(entry);
            }
            const outHeaders: Record<string, string> = {};
            for (const [k, v] of Object.entries(res.headers)) {
                if (typeof v === 'string') outHeaders[k] = v;
                else if (Array.isArray(v)) outHeaders[k] = v.join(', ');
            }
            try {
                ws.send(encodeJsonFrame({
                    t: 'http_res',
                    s: frame.s,
                    status: res.statusCode || 200,
                    headers: outHeaders,
                }));
            } catch { /* ignore */ }
            this.refreshIdleTimer(frame.s);

            res.on('data', (chunk: Buffer) => {
                try { ws.send(encodeBinaryFrame(BinaryFrameType.HttpResBody, frame.s, chunk), { binary: true }); } catch { /* ignore */ }
                this.refreshIdleTimer(frame.s);
                if (ws.bufferedAmount > RESPONSE_SEND_BUFFER_HIGH_WATER_MARK) this.pauseForSendBuffer(frame.s);
            });
            res.on('end', () => {
                try { ws.send(encodeJsonFrame({ t: 'http_res_end', s: frame.s })); } catch { /* ignore */ }
                this.httpStreams.delete(frame.s);
                this.clearIdleTimer(frame.s);
            });
            res.on('error', () => {
                try { ws.send(encodeJsonFrame({ t: 'http_err', s: frame.s, code: 'bad_response', message: 'upstream error' })); } catch { /* ignore */ }
                this.httpStreams.delete(frame.s);
                this.clearIdleTimer(frame.s);
            });
        });

        req.on('error', (err) => {
            try {
                ws.send(encodeJsonFrame({
                    t: 'http_err',
                    s: frame.s,
                    code: 'agent_error',
                    message: err.message || 'agent request failed',
                }));
            } catch { /* ignore */ }
            this.httpStreams.delete(frame.s);
            this.clearIdleTimer(frame.s);
        });

        this.httpStreams.set(frame.s, { req, hubPaused: false, sendBufferPaused: false });
        this.refreshIdleTimer(frame.s);
    }

    private onHttpReqEnd(streamId: number): void {
        const entry = this.httpStreams.get(streamId);
        if (!entry || entry.cancelled) return;
        try { entry.req.end(); } catch { /* ignore */ }
        this.refreshIdleTimer(streamId);
    }

    private onHttpCancel(streamId: number): void {
        const entry = this.httpStreams.get(streamId);
        if (!entry || entry.cancelled) return;
        entry.cancelled = true;
        try { entry.req.destroy(); } catch { /* ignore */ }
        this.httpStreams.delete(streamId);
        this.clearIdleTimer(streamId);
    }

    // --- HTTP response flow control ---

    private applyResponseFlow(entry: HttpStreamEntry): void {
        if (!entry.res) return;
        if (entry.hubPaused || entry.sendBufferPaused) entry.res.pause();
        else entry.res.resume();
    }

    private setHubPaused(streamId: number, paused: boolean): void {
        const entry = this.httpStreams.get(streamId);
        if (!entry || entry.cancelled) return;
        entry.hubPaused = paused;
        this.applyResponseFlow(entry);
    }

    private pauseForSendBuffer(streamId: number): void {
        const entry = this.httpStreams.get(streamId);
        if (!entry || entry.sendBufferPaused) return;
        entry.sendBufferPaused = true;
        this.applyResponseFlow(entry);
        if (!this.responseDrainTimer) {
            this.responseDrainTimer = setInterval(() => this.checkResponseDrain(), RESPONSE_DRAIN_CHECK_INTERVAL_MS);
        }
    }

    private checkResponseDrain(): void {
        const waiting = [...this.httpStreams.values()].filter((entry) => entry.sendBufferPaused);
        // Streams that ended or errored while paused leave the map, so an
        // empty list means nothing is left to wake.
        if (waiting.length === 0 || !this.ws) {
            this.stopResponseDrainTimer();
            return;
        }
        if (this.ws.bufferedAmount > RESPONSE_SEND_BUFFER_HIGH_WATER_MARK) return;
        for (const entry of waiting) {
            entry.sendBufferPaused = false;
            this.applyResponseFlow(entry);
        }
        this.stopResponseDrainTimer();
    }

    private stopResponseDrainTimer(): void {
        if (this.responseDrainTimer) {
            clearInterval(this.responseDrainTimer);
            this.responseDrainTimer = undefined;
        }
    }

    // --- WebSocket dispatch (tunnel -> loopback) ---

    private onWsOpen(frame: Extract<ReturnType<typeof decodeJsonFrame>, { t: 'ws_open' }>): void {
        const ws = this.ws;
        if (!ws) return;
        if (this.streamCount() >= MAX_STREAMS_PER_TUNNEL) {
            try {
                ws.send(encodeJsonFrame({
                    t: 'ws_reject',
                    s: frame.s,
                    status: 503,
                    message: 'agent stream cap reached',
                }));
            } catch { /* ignore */ }
            return;
        }

        const target = `ws://127.0.0.1:${this.options.loopbackPort}${frame.path}`;
        const headers = this.buildLoopbackHeaders(frame.headers);
        const consolePath = consoleSessionPathForPathname(new URL(target).pathname);
        if (consolePath && headers[PROXY_ROLE_HEADER] === 'admin') {
            headers.authorization = `Bearer ${mintConsoleSession({ path: consolePath })}`;
        }
        const client = new WebSocket(target, {
            headers,
            maxPayload: MAX_FRAME_SIZE_BYTES,
        });
        // A disconnect can arrive before the loopback handshake completes.
        this.wsStreams.set(frame.s, client);
        const isCurrent = () => this.wsStreams.get(frame.s) === client;
        let accepted = false;

        client.on('open', () => {
            if (!isCurrent()) return;
            accepted = true;
            try { ws.send(encodeJsonFrame({ t: 'ws_accept', s: frame.s, headers: {} })); } catch { /* ignore */ }
            this.refreshIdleTimer(frame.s);
        });
        client.on('message', (data, isBinary) => {
            if (!isCurrent()) return;
            if (isBinary) {
                try { ws.send(encodeBinaryFrame(BinaryFrameType.WsMessageBinary, frame.s, wsDataToBuffer(data) ?? Buffer.alloc(0)), { binary: true }); } catch { /* ignore */ }
            } else {
                try { ws.send(encodeJsonFrame({ t: 'ws_msg_text', s: frame.s, data: wsDataToString(data) ?? '' })); } catch { /* ignore */ }
            }
            this.refreshIdleTimer(frame.s);
        });
        client.on('close', (code, reason) => {
            if (!isCurrent()) return;
            try { ws.send(encodeJsonFrame({ t: 'ws_close', s: frame.s, code, reason: reason?.toString?.() })); } catch { /* ignore */ }
            this.wsStreams.delete(frame.s);
            this.clearIdleTimer(frame.s);
        });
        client.on('error', () => {
            // After acceptance the close event reports the failure to the hub.
            if (accepted || !isCurrent()) return;
            try { ws.send(encodeJsonFrame({ t: 'ws_reject', s: frame.s, status: 502, message: 'agent websocket failed' })); } catch { /* ignore */ }
            this.wsStreams.delete(frame.s);
            this.clearIdleTimer(frame.s);
        });
    }

    private onWsMsgText(streamId: number, data: string): void {
        const ws = this.wsStreams.get(streamId);
        if (!ws) return;
        try { ws.send(data); } catch { /* ignore */ }
        this.refreshIdleTimer(streamId);
    }

    private onWsClose(streamId: number, code: number, reason?: string): void {
        const ws = this.wsStreams.get(streamId);
        if (!ws) return;
        this.wsStreams.delete(streamId);
        this.clearIdleTimer(streamId);
        try {
            ws.close(code, reason);
        } catch {
            // Older hubs report reserved codes such as 1006. No close frame
            // can carry them, so release the loopback socket directly.
            ws.terminate();
        }
    }

    // --- Sencho Mesh TCP dispatch ---
    //
    // Mesh frame handling lives in `backend/src/mesh/tcpStreamSwitchboard.ts`
    // and is shared with the proxy-mode WS handler. The agent owns a
    // switchboard per WS connection and delegates the public reverse-dial
    // surface used by MeshService.

    /**
     * Allocates a reverse stream id, sends `tcp_open_reverse`, and returns
     * a handle MeshService can splice bytes through. Returns null if the
     * tunnel is not currently open or the per-tunnel stream cap is
     * reached. Delegates to the per-connection switchboard.
     */
    public openMeshTcpStream(target: { nodeId: number; stack: string; service: string; port: number }): ReverseTcpStreamHandle | null {
        const ws = this.ws;
        if (!ws || ws.readyState !== WebSocket.OPEN) return null;
        if (this.streamCount() >= MAX_STREAMS_PER_TUNNEL) return null;
        return this.switchboard?.openReverseStream(target) ?? null;
    }
}

/**
 * Read the persisted long-lived tunnel token from disk if present. ENOENT is
 * the normal first-boot case and stays silent. Any other error class
 * (EACCES, EIO, EISDIR, etc.) almost certainly means the volume is
 * misconfigured or corrupt; log at ERROR with the path and the errno so the
 * operator has an actionable signal, then return null. Returning null here
 * lets the caller fall back to SENCHO_ENROLL_TOKEN if one is set, or exit
 * with a clear "no credentials" message if not.
 *
 * Calls readFileSync directly rather than racing existsSync + readFileSync
 * to avoid TOCTOU and to surface the actual errno on real failures.
 *
 * Exposed for unit tests.
 */
export function readPersistedToken(): string | null {
    try {
        return fs.readFileSync(TOKEN_PATH, 'utf8').trim() || null;
    } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === 'ENOENT') return null;
        console.error(
            `[Pilot] Failed to read persisted tunnel token at ${sanitizeForLog(TOKEN_PATH)}: ${sanitizeForLog(code ?? 'unknown')} - ${sanitizeForLog((err as Error).message)}`,
        );
        return null;
    }
}

/**
 * Load the optional CA bundle pointed at by SENCHO_PILOT_CA_FILE so a pilot
 * agent can verify a self-signed primary cert without disabling TLS
 * verification globally. Returns the file contents or null if the var is
 * unset; surfaces a clear error and exits if the file cannot be read so the
 * operator does not silently fall back to the default trust store.
 */
function readPilotCaBundle(): Buffer | null {
    const caFile = process.env.SENCHO_PILOT_CA_FILE;
    if (!caFile) return null;
    try {
        return fs.readFileSync(caFile);
    } catch (err) {
        console.error('[Pilot] Failed to read SENCHO_PILOT_CA_FILE:', sanitizeForLog((err as Error).message));
        process.exit(1);
    }
}

/**
 * Persist the long-lived tunnel token so the agent can reconnect after a
 * container restart without re-enrolling. On failure we log at ERROR (not
 * WARN) with an explicit "next agent restart will require re-enrollment"
 * message: a silent warning here meant the operator saw the next-boot
 * re-enrollment loop with no signal pointing at the disk. The current
 * tunnel session continues with the in-memory token regardless.
 *
 * mkdirSync with recursive:true is idempotent on existing directories, so
 * the prior existsSync guard was redundant and added a TOCTOU window.
 *
 * Exposed for unit tests.
 */
export function persistToken(token: string): void {
    try {
        fs.mkdirSync(path.dirname(TOKEN_PATH), { recursive: true });
        fs.writeFileSync(TOKEN_PATH, token, { mode: 0o600 });
    } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        console.error(
            `[Pilot] Failed to persist tunnel token at ${sanitizeForLog(TOKEN_PATH)} (${sanitizeForLog(code ?? 'unknown')}: ${sanitizeForLog((err as Error).message)}). Continuing with the in-memory token; the next agent restart will require re-enrollment until the volume is writable.`,
        );
    }
}

/**
 * Remove the persisted long-lived tunnel token from disk.
 * Not used by the reconnect path (failed upgrades leave pilot.jwt in place
 * until a successful enroll_ack overwrites it via persistToken). Kept for
 * tests and explicit operator cleanup. ENOENT is normal when no file exists.
 *
 * Exposed for unit tests.
 */
export function clearPersistedToken(): void {
    try {
        fs.unlinkSync(TOKEN_PATH);
    } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === 'ENOENT') return;
        console.warn(
            `[Pilot] Failed to remove persisted tunnel token at ${sanitizeForLog(TOKEN_PATH)} (${sanitizeForLog(code ?? 'unknown')}: ${sanitizeForLog((err as Error).message)})`,
        );
    }
}

