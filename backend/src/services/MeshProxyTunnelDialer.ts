import { EventEmitter } from 'events';
import type { ClientRequest, IncomingMessage } from 'http';
import WebSocket from 'ws';
import { MAX_FRAME_SIZE_BYTES } from '../pilot/protocol';
import { PilotTunnelBridge, type MeshTunnelHandle } from './PilotTunnelBridge';
import { PilotTunnelManager } from './PilotTunnelManager';
import { NodeRegistry, type ProxyTarget } from './NodeRegistry';
import { normalizeNodeAddress } from '../helpers/nodeAddress';
import { redactSensitiveText, sanitizeForLog } from '../utils/safeLog';
import { httpUrlToWs } from '../utils/wsUrl';
import { isDebugEnabled } from '../utils/debug';
import { logWsError } from '../utils/wsErrorLog';
import { PilotMetrics } from './PilotMetrics';
import type { MeshActivityType } from './MeshService';
import { LicenseService } from './LicenseService';
import { PROXY_TIER_HEADER } from './license-headers';
import { assertSafeOutboundUrl, safeOutboundLookup, UnsafeOutboundTargetError } from '../utils/outboundTarget';
import { loadMeshProxyDialConfig, MESH_PROXY_HEADERS_ENV, type MeshProxyDialConfig } from '../mesh/proxyDialConfig';
import { MESH_REJECT_HEADER } from '../mesh/rejectReason';

/**
 * Central-side dialer for proxy-mode mesh tunnels.
 *
 * Today's pilot tunnels are agent-initiated: the pilot dials central and
 * the resulting WS is registered in `PilotTunnelManager`. Proxy-mode
 * remotes do not dial; central reaches them via the existing HTTP proxy
 * using the long-lived `api_token`. To carry streaming TCP mesh traffic to
 * a proxy-mode remote, central opens a WebSocket to the remote's new
 * `/api/mesh/proxy-tunnel` endpoint on demand and registers the resulting
 * `PilotTunnelBridge` in the manager under the same nodeId. The rest of
 * the mesh code path (alias dispatch, openTcpStream, reverse-stream relay)
 * is mode-agnostic from there.
 *
 * Lifecycle:
 *   - `ensureBridge(nodeId)` dials if not connected; concurrent callers
 *     dedupe through an in-flight promise map.
 *   - The bridge is a persistent bidirectional control-plane channel:
 *     central → peer `tcp_open` frames and peer → central `tcp_open_reverse`
 *     frames flow over the same WS. The default idle TTL is 0 (no idle
 *     close); `SENCHO_MESH_PROXY_TUNNEL_IDLE_MS` overrides the default for
 *     operators who still want stream-scoped tunnels.
 *   - Recent failures are cached for 60 seconds so a misconfigured remote
 *     does not cause a continuous redial storm; `MeshService.getStatus`
 *     consults the cache to surface a `reachableReason` to the UI.
 */
const DEFAULT_IDLE_TTL_MS = 0;
const IDLE_CHECK_INTERVAL_MS = 60 * 1000;
const HANDSHAKE_TIMEOUT_MS = 15_000;
const FAILURE_CACHE_TTL_MS = 60 * 1000;

/**
 * Why a proxy-mode dial failed. Each code maps to one operator-facing
 * explanation (see `MeshService` REACHABLE_REASON), so the UI can say
 * what to fix instead of a generic "unreachable".
 */
export type DialFailureCode =
    | 'no_target'
    /** The remote has no /api/mesh/proxy-tunnel route (older Sencho, or a proxy route missing). */
    | 'endpoint_not_found'
    /** The remote Sencho rejected the API token. */
    | 'auth_failed'
    /** The remote Sencho refused: token not full-admin. */
    | 'scope_denied'
    /** The remote Sencho refused: license tier does not include mesh. */
    | 'tier_denied'
    /**
     * Refused or redirected by something in front of the remote Sencho, with
     * evidence that identifies it: a redirect to the Cloudflare Access login
     * host, or a 407 proxy-authentication challenge.
     */
    | 'blocked_by_proxy'
    /** The remote Sencho itself refused the upgrade for a reason it did not classify. */
    | 'remote_refused'
    /**
     * Something refused or redirected the upgrade without identifying itself.
     * Older Sencho receivers have no rejection marker, so in a mixed-version
     * fleet a 401/403/429 can be their credential refusal or a gateway in
     * front of them. An arbitrary redirect is equally unattributable, and
     * ordinary Cloudflare edge headers only prove the response passed through
     * Cloudflare, not which hop produced it. Do not claim either.
     */
    | 'refused_unverified'
    /** A reverse proxy or tunnel in front of the remote answered but could not reach Sencho. */
    | 'proxy_upstream_error'
    /** The HTTP response was not a WebSocket upgrade (proxy not forwarding Upgrade headers, wrong port). */
    | 'upgrade_rejected'
    | 'tls_failed'
    | 'dns_failed'
    | 'connection_refused'
    | 'timeout'
    /** The remote resolves to a loopback, link-local or reserved address Sencho refuses to dial. */
    | 'blocked_address'
    /** SENCHO_MESH_PROXY_HEADERS or SENCHO_MESH_PROXY_CA_FILE is invalid. */
    | 'config_invalid'
    | 'network_error';

/**
 * Reason union for `proxy-bridge-down` events. Centralizes the categories
 * the dialer emits so subscribers (reactive redial, metrics, UI) can branch
 * deterministically without parsing free-form strings.
 *   - `idle`: idle sweeper closed the bridge after no streams for `idleTtlMs`.
 *   - `remote_closed`: peer closed the WS cleanly (1000/1001) or with an
 *     unclassified non-error code.
 *   - `network_error`: WS dropped abnormally (1006).
 *   - `protocol_error`: WS closed for protocol/policy reasons (1007/1008/1009).
 *   - `auth_failed`: dial-time auth rejection (terminal, no redial).
 */
export type BridgeDownReason =
    | 'idle'
    | 'remote_closed'
    | 'network_error'
    | 'protocol_error'
    | 'auth_failed';

function classifyCloseCode(code?: number): BridgeDownReason {
    if (code === 1000 || code === 1001) return 'remote_closed';
    if (code === 1006) return 'network_error';
    if (code === 1007 || code === 1008 || code === 1009) return 'protocol_error';
    return 'remote_closed';
}

/**
 * Activity-log reason. Wider than `DialFailureCode` because some failures
 * share a wire-level code (e.g., `network_error`) but deserve a more
 * specific label in the operator-facing log to distinguish a network-
 * layer failure from a post-handshake bridge failure or a manager
 * rejection.
 */
type DialFailureReason = DialFailureCode | 'bridge_start_failed' | 'manager_rejected';

type ProxyTunnelEvent = 'open.ok' | 'open.fail' | 'close';

const ACTIVITY_TYPE: Record<ProxyTunnelEvent, MeshActivityType> = {
    'open.ok': 'proxy-tunnel.open.ok',
    'open.fail': 'proxy-tunnel.open.fail',
    'close': 'proxy-tunnel.close',
};

export interface DialFailure {
    code: DialFailureCode;
    message?: string;
    ts: number;
}

export class MeshProxyTunnelDialer extends EventEmitter {
    private static instance: MeshProxyTunnelDialer | null = null;

    private readonly bridges = new Map<number, PilotTunnelBridge>();
    private readonly inflight = new Map<number, Promise<MeshTunnelHandle | null>>();
    private readonly idleSince = new Map<number, number>();
    private readonly recentFailures = new Map<number, DialFailure>();
    private readonly redialAttempts = new Map<number, number>();
    private readonly redialTimers = new Map<number, NodeJS.Timeout>();
    private readonly idleTtlMs: number;
    private idleCheckTimer: NodeJS.Timeout | null = null;
    private stopped = false;

    private constructor(idleTtlOverrideMs?: number) {
        super();
        // Reactive redial: any non-terminal teardown triggers a backoff redial.
        // `idle` is intentional and `auth_failed` is terminal, so both skip.
        this.on('proxy-bridge-down', (nodeId: number, reason: BridgeDownReason) => {
            if (reason === 'idle' || reason === 'auth_failed') return;
            this.scheduleReactiveRedial(nodeId);
        });
        if (typeof idleTtlOverrideMs === 'number') {
            this.idleTtlMs = idleTtlOverrideMs;
        } else {
            const raw = process.env.SENCHO_MESH_PROXY_TUNNEL_IDLE_MS;
            const parsed = raw === undefined ? Number.NaN : Number(raw);
            this.idleTtlMs = Number.isFinite(parsed) && parsed >= 0 ? parsed : DEFAULT_IDLE_TTL_MS;
        }
        this.startIdleCheck();
    }

    public static getInstance(): MeshProxyTunnelDialer {
        if (!this.instance) this.instance = new MeshProxyTunnelDialer();
        return this.instance;
    }

    /** Test hook: reset the singleton with an optional idle-TTL override. */
    public static resetForTest(idleTtlOverrideMs?: number): MeshProxyTunnelDialer {
        if (this.instance) this.instance.stop();
        this.instance = new MeshProxyTunnelDialer(idleTtlOverrideMs);
        return this.instance;
    }

    public hasBridge(nodeId: number): boolean {
        return this.bridges.has(nodeId);
    }

    public getBridge(nodeId: number): MeshTunnelHandle | null {
        return this.bridges.get(nodeId) ?? null;
    }

    /** True when a dial for this node is currently in flight. */
    public isDialing(nodeId: number): boolean {
        return this.inflight.has(nodeId);
    }

    public getRecentFailure(nodeId: number): DialFailure | null {
        const entry = this.recentFailures.get(nodeId);
        if (!entry) return null;
        if (Date.now() - entry.ts > FAILURE_CACHE_TTL_MS) {
            this.recentFailures.delete(nodeId);
            return null;
        }
        return entry;
    }

    /**
     * Dial-if-needed. Concurrent callers dedupe through `inflight`; a
     * cached recent failure short-circuits the dial so a misconfigured
     * remote does not see one upgrade attempt per cross-node TCP open.
     */
    public async ensureBridge(nodeId: number): Promise<MeshTunnelHandle | null> {
        const existing = this.bridges.get(nodeId);
        if (existing) {
            this.idleSince.set(nodeId, Date.now());
            return existing;
        }
        if (this.getRecentFailure(nodeId)) return null;
        const inflight = this.inflight.get(nodeId);
        if (inflight) return inflight;
        const dial = this.dial(nodeId).finally(() => {
            this.inflight.delete(nodeId);
        });
        this.inflight.set(nodeId, dial);
        return dial;
    }

    /** Force-close a bridge (e.g., on node deletion or scope change). */
    public closeBridge(nodeId: number, reason = 'closed by dialer'): void {
        const bridge = this.bridges.get(nodeId);
        if (!bridge) return;
        this.bridges.delete(nodeId);
        this.idleSince.delete(nodeId);
        try { bridge.close(1000, reason); } catch { /* ignore */ }
    }

    /**
     * Replace the bridge after the node's address or token changed: close the
     * open one, wait for a dial already under way (it drops its connection when
     * it finds the node changed), and dial the saved target. A failure cached
     * for the old target does not hold the new one back.
     */
    public async redialBridge(nodeId: number, reason: string): Promise<MeshTunnelHandle | null> {
        this.closeBridge(nodeId, reason);
        await this.inflight.get(nodeId);
        this.recentFailures.delete(nodeId);
        return this.ensureBridge(nodeId);
    }

    /** Stop the idle-check timer and tear down every open bridge. */
    public stop(): void {
        this.stopped = true;
        if (this.idleCheckTimer) {
            clearInterval(this.idleCheckTimer);
            this.idleCheckTimer = null;
        }
        for (const [nodeId, bridge] of this.bridges) {
            this.bridges.delete(nodeId);
            try { bridge.close(1000, 'dialer shutdown'); } catch { /* ignore */ }
        }
        for (const t of this.redialTimers.values()) clearTimeout(t);
        this.redialTimers.clear();
        this.redialAttempts.clear();
        this.idleSince.clear();
        this.recentFailures.clear();
        this.inflight.clear();
    }

    /** Test hook: count active bridges. */
    public get activeBridgeCount(): number {
        return this.bridges.size;
    }

    private async dial(nodeId: number): Promise<MeshTunnelHandle | null> {
        const target = NodeRegistry.getInstance().getProxyTarget(nodeId);
        if (!target || !target.apiToken) {
            this.recordFailure(nodeId, 'no_target', 'no proxy target configured');
            return null;
        }

        if (this.stopped) return null;
        const dialStartedAt = Date.now();
        if (isDebugEnabled()) {
            console.log(`[MeshProxyDialer:diag] dialing node=${nodeId} url=${sanitizeForLog(redactSensitiveText(target.apiUrl))}`.replace(/[\n\r]/g, ''));
        }

        // Pass the peer's nodeId in central's namespace as a query param so
        // the remote MeshService can dispatch its own `handleAccept` correctly:
        // overlay aliases carry central-namespace nodeIds, and without this
        // the peer falls back to its local DB default (always 1) and treats
        // cross-node aliases as same-node.
        const wsUrl = httpUrlToWs(target.apiUrl) + `/api/mesh/proxy-tunnel?nodeId=${nodeId}`;
        // Mesh is not tier-gated and current receivers ignore this header.
        // Peers on an older release still reject the tunnel unless the
        // central's forwarded tier is paid, so keep sending it while fleets
        // can run mixed versions (it only helps a paid central there).
        const proxyHeaders = LicenseService.getInstance().getProxyHeaders();
        let dialConfig: MeshProxyDialConfig;
        try {
            dialConfig = this.getDialConfig();
        } catch (err) {
            this.recordFailure(nodeId, 'config_invalid', (err as Error).message);
            return null;
        }
        const nodeName = NodeRegistry.getInstance().getNode(nodeId)?.name;
        const nodeHeaders = dialConfig.headersFor(nodeName);
        // `SENCHO_MESH_PROXY_HEADERS` exists to carry a gateway credential
        // (a Cloudflare Access service token, an SSO header). A node URL on
        // http:// turns into ws://, which would put that credential on the
        // wire in cleartext for anything on the path to read it. Refuse the
        // combination instead of silently leaking it.
        if (Object.keys(nodeHeaders).length > 0 && !/^wss:\/\//i.test(wsUrl)) {
            this.recordFailure(
                nodeId,
                'config_invalid',
                `${MESH_PROXY_HEADERS_ENV}: headers are only sent over a TLS node URL, and this node dials ${wsUrl}`,
            );
            return null;
        }
        let ws: WebSocket;
        try {
            await assertSafeOutboundUrl(target.apiUrl);
            ws = new WebSocket(wsUrl, {
                lookup: safeOutboundLookup,
                headers: {
                    // Operator headers first so Sencho's own always win.
                    ...nodeHeaders,
                    Authorization: `Bearer ${target.apiToken}`,
                    [PROXY_TIER_HEADER]: proxyHeaders.tier,
                },
                ...(dialConfig.ca ? { ca: dialConfig.ca } : {}),
                handshakeTimeout: HANDSHAKE_TIMEOUT_MS,
                maxPayload: MAX_FRAME_SIZE_BYTES,
            });
            // Stays for the life of the socket: `awaitOpen` and the bridge
            // only listen for the part of it they own.
            ws.on('error', (err) => logWsError('MeshProxyDialer', err));
        } catch (err) {
            const failure = classifyDialError(err);
            this.recordFailure(nodeId, failure.code, failure.message);
            return null;
        }

        try {
            await this.awaitOpen(ws);
        } catch (err) {
            try { ws.close(); } catch { /* ignore */ }
            const failure = classifyDialError(err);
            this.recordFailure(nodeId, failure.code, failure.message);
            return null;
        }

        if (this.stopped) {
            try { ws.close(1001, 'dialer shutdown'); } catch { /* ignore */ }
            return null;
        }

        const bridge = new PilotTunnelBridge(nodeId, ws);
        try {
            await bridge.start();
        } catch (err) {
            this.recordFailure(nodeId, 'network_error', (err as Error).message, 'bridge_start_failed');
            try { bridge.close(1011, 'bridge start failed'); } catch { /* ignore */ }
            return null;
        }

        if (this.stopped) {
            try { bridge.close(1001, 'dialer shutdown'); } catch { /* ignore */ }
            return null;
        }

        // The node can move, get another token or be removed while its dial is
        // opening. This connection then belongs to the old target.
        if (!this.isCurrentTarget(nodeId, target)) {
            try { bridge.close(1000, 'node changed'); } catch { /* ignore */ }
            return null;
        }

        try {
            PilotTunnelManager.getInstance().registerProxyBridge(nodeId, bridge);
        } catch (err) {
            // Cap hit or a pilot tunnel concurrently claimed this nodeId.
            this.recordFailure(nodeId, 'network_error', (err as Error).message, 'manager_rejected');
            try { bridge.close(1013, 'manager rejected'); } catch { /* ignore */ }
            return null;
        }

        // Mirror the registration in the dialer's own map so the idle
        // sweeper can call `getActiveStreamCount()` (not on the narrow
        // MeshTunnelHandle interface) without poking into the manager.
        this.bridges.set(nodeId, bridge);
        this.attachBridgeCloseListener(nodeId, bridge);
        this.idleSince.set(nodeId, Date.now());
        this.recentFailures.delete(nodeId);
        // A successful open clears any prior reactive-redial backoff so the
        // next failure starts fresh from attempt #1.
        this.redialAttempts.delete(nodeId);
        void this.logActivity(nodeId, 'open.ok', {});
        this.emit('proxy-bridge-up', nodeId);
        if (isDebugEnabled()) {
            console.log(`[MeshProxyDialer:diag] dial ok node=${nodeId} elapsedMs=${Date.now() - dialStartedAt}`.replace(/[\n\r]/g, ''));
        }
        return bridge;
    }

    private isCurrentTarget(nodeId: number, target: ProxyTarget): boolean {
        const current = NodeRegistry.getInstance().getProxyTarget(nodeId);
        return current !== null
            && current.apiToken === target.apiToken
            && normalizeNodeAddress(current.apiUrl) === normalizeNodeAddress(target.apiUrl);
    }

    /** Loaded lazily on the first dial and cached once it parses; a failed parse is retried on the next dial, and changing a loaded configuration needs a restart. */
    private dialConfig: MeshProxyDialConfig | null = null;

    private getDialConfig(): MeshProxyDialConfig {
        if (!this.dialConfig) this.dialConfig = loadMeshProxyDialConfig();
        return this.dialConfig;
    }

    private awaitOpen(ws: WebSocket): Promise<void> {
        return new Promise<void>((resolve, reject) => {
            const onOpen = () => { cleanup(); resolve(); };
            const onError = (err: Error) => { cleanup(); reject(err); };
            const onUnexpectedResponse = (_req: ClientRequest, res: IncomingMessage) => {
                cleanup();
                const err = new Error(`upgrade failed: HTTP ${res.statusCode}`) as UpgradeFailure;
                err.httpStatus = res.statusCode ?? 0;
                err.httpHeaders = res.headers;
                try { res.resume(); } catch { /* ignore */ }
                reject(err);
            };
            const cleanup = () => {
                ws.off('open', onOpen);
                ws.off('error', onError);
                ws.off('unexpected-response', onUnexpectedResponse);
            };
            ws.once('open', onOpen);
            ws.once('error', onError);
            ws.once('unexpected-response', onUnexpectedResponse);
        });
    }

    /**
     * Cache a dial failure and emit at most one activity-log entry per
     * cache window per `(nodeId, code)`. The dedupe bounds operator log
     * noise when a meshed container retries cross-node TCP opens against
     * a misconfigured remote.
     */
    private recordFailure(nodeId: number, code: DialFailureCode, rawMessage?: string, reasonOverride?: DialFailureReason): void {
        const message = rawMessage ? sanitizeForLog(redactSensitiveText(rawMessage)) : undefined;
        const previous = this.recentFailures.get(nodeId);
        const reason = reasonOverride ?? code;
        const isFresh = !previous
            || Date.now() - previous.ts > FAILURE_CACHE_TTL_MS
            || previous.code !== code;
        this.recentFailures.set(nodeId, { code, message, ts: Date.now() });
        PilotMetrics.increment('proxy_dials_failed');
        if (isFresh) {
            void this.logActivity(nodeId, 'open.fail', message ? { reason, message } : { reason });
        }
        if (isDebugEnabled()) {
            console.warn(`[MeshProxyDialer:diag] dial failure node=${nodeId} code=${code} reason=${reason}${message ? ` message=${message}` : ''}`.replace(/[\n\r]/g, ''));
        }
    }

    private startIdleCheck(): void {
        if (this.idleCheckTimer || this.stopped) return;
        if (this.idleTtlMs <= 0) return; // 0 disables idle close
        this.idleCheckTimer = setInterval(() => this.runIdleCheck(), IDLE_CHECK_INTERVAL_MS);
        this.idleCheckTimer.unref?.();
    }

    private runIdleCheck(): void {
        const now = Date.now();
        for (const [nodeId, bridge] of this.bridges) {
            if (bridge.getActiveStreamCount() > 0) {
                this.idleSince.set(nodeId, now);
                continue;
            }
            const last = this.idleSince.get(nodeId) ?? now;
            if (now - last >= this.idleTtlMs) {
                this.tearDownBridge(nodeId, 'idle', { code: 1000, message: 'idle timeout' });
                if (isDebugEnabled()) {
                    console.log(`[MeshProxyDialer:diag] idle close node=${nodeId} idleMs=${now - last}`);
                }
            }
        }
    }

    /**
     * Single teardown path for any bridge close. Removes the bridge from
     * the map, optionally invokes `bridge.close()` (skipped when the close
     * originated from the bridge itself), records the activity log entry,
     * bumps the idle-close metric when applicable, and emits a reason-tagged
     * `proxy-bridge-down`. The self-listener installed in the constructor
     * decides whether to schedule a reactive redial.
     */
    private tearDownBridge(
        nodeId: number,
        reason: BridgeDownReason,
        closeArgs?: { code: number; message: string },
    ): void {
        const bridge = this.bridges.get(nodeId);
        if (!bridge) return;
        this.bridges.delete(nodeId);
        this.idleSince.delete(nodeId);
        if (closeArgs) {
            // Best-effort: closing an already-closed WS is idempotent and
            // can throw on edge states; we never want teardown to propagate.
            try { bridge.close(closeArgs.code, closeArgs.message); } catch { /* best-effort */ }
        }
        if (reason === 'idle') PilotMetrics.increment('proxy_idle_closes');
        void this.logActivity(nodeId, 'close', { reason });
        this.emit('proxy-bridge-down', nodeId, reason);
    }

    /**
     * Wire the `closed` listener that classifies the WS close code and
     * routes through `tearDownBridge` without re-closing the bridge. Called
     * from `dial()` after registration; also reachable from tests via a
     * private cast so they can exercise the close-code mapping without
     * spinning up a real WebSocket.
     */
    private attachBridgeCloseListener(nodeId: number, bridge: EventEmitter): void {
        bridge.once('closed', (info?: { code?: number }) => {
            if (this.bridges.get(nodeId) !== bridge) return;
            const reason = classifyCloseCode(info?.code);
            this.tearDownBridge(nodeId, reason);
        });
    }

    /**
     * Schedule a reactive redial with exponential backoff + jitter. Caps at
     * 8 attempts (~5 minutes between the last few). A successful `dial()`
     * clears `redialAttempts[nodeId]`, so the counter only grows during a
     * sustained outage.
     */
    private scheduleReactiveRedial(nodeId: number): void {
        if (this.stopped) return;
        const attempt = (this.redialAttempts.get(nodeId) ?? 0) + 1;
        if (attempt > 8) {
            this.redialAttempts.delete(nodeId);
            void this.logActivity(nodeId, 'open.fail', { reason: 'redial_exhausted', attempts: 8 });
            return;
        }
        this.redialAttempts.set(nodeId, attempt);
        const baseMs = Math.min(5_000 * 2 ** (attempt - 1), 5 * 60_000);
        const jitter = Math.floor(Math.random() * baseMs * 0.3);
        const delay = baseMs + jitter;
        const existing = this.redialTimers.get(nodeId);
        if (existing) clearTimeout(existing);
        const timer = setTimeout(() => {
            this.redialTimers.delete(nodeId);
            void this.ensureBridge(nodeId);
        }, delay);
        timer.unref?.();
        this.redialTimers.set(nodeId, timer);
    }

    private async logActivity(
        nodeId: number,
        event: ProxyTunnelEvent,
        details: Record<string, unknown>,
    ): Promise<void> {
        try {
            // Lazy import to avoid a circular dependency with MeshService.
            const { MeshService } = await import('./MeshService');
            const message = typeof details.message === 'string'
                ? details.message
                : `proxy tunnel ${event} for node ${nodeId}`;
            MeshService.getInstance().logActivity({
                source: 'mesh',
                level: event === 'open.fail' ? 'error' : 'info',
                type: ACTIVITY_TYPE[event],
                nodeId,
                message,
                details,
            });
        } catch {
            // Activity logging is best-effort; never let it propagate.
        }
    }
}

type UpgradeFailure = Error & {
    httpStatus?: number;
    httpHeaders?: Record<string, string | string[] | undefined>;
};

const TLS_ERROR_CODES = new Set([
    'CERT_HAS_EXPIRED',
    'CERT_NOT_YET_VALID',
    'CERT_UNTRUSTED',
    'CERT_SIGNATURE_FAILURE',
    'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
    'UNABLE_TO_GET_ISSUER_CERT',
    'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
    'DEPTH_ZERO_SELF_SIGNED_CERT',
    'SELF_SIGNED_CERT_IN_CHAIN',
    'ERR_TLS_CERT_ALTNAME_INVALID',
    'ERR_SSL_WRONG_VERSION_NUMBER',
    'EPROTO',
]);

function headerValue(headers: UpgradeFailure['httpHeaders'], name: string): string | undefined {
    const v = headers?.[name.toLowerCase()];
    return Array.isArray(v) ? v[0] : v;
}

/**
 * True when a redirect destination is Cloudflare Access's login host.
 *
 * The Location value is parsed and its host compared, rather than looking for
 * the Access domain anywhere in the string. A redirect whose query or path
 * merely mentions that domain is not an Access login, and treating it as one
 * would send the operator after a gateway that is not in the path.
 *
 * Only the host establishes an Access login. Ordinary Cloudflare edge headers
 * (`Server: cloudflare`, `CF-Ray`) appear on every response Cloudflare
 * forwards, including the remote's own refusal, so they prove transit and
 * nothing about which hop produced the status code. They must not upgrade an
 * unmarked refusal or an arbitrary redirect into a gateway diagnosis.
 *
 * A scheme-relative Location (`//team.cloudflareaccess.com/...`) is a valid
 * network-path reference to that host, and a trailing-dot FQDN is the same
 * name in absolute form, so both are parsed against a placeholder base and a
 * normalized host. A path-relative destination resolves to the placeholder; a
 * network-path reference resolves to its own host. Only the Access host
 * matches.
 */
const LOCATION_PARSE_BASE = 'https://sencho.invalid/';

function isCloudflareAccessLogin(location: string | undefined): boolean {
    if (!location) return false;
    try {
        const host = new URL(location, LOCATION_PARSE_BASE).hostname.toLowerCase().replace(/\.$/, '');
        return host === 'cloudflareaccess.com' || host.endsWith('.cloudflareaccess.com');
    } catch {
        return false;
    }
}

/** Statuses that carry a redirect destination. 304 is not a redirect. */
const REDIRECT_STATUSES = new Set([300, 301, 302, 303, 305, 307, 308]);

export function classifyDialError(err: unknown): { code: DialFailureCode; message: string } {
    const outbound = err instanceof UnsafeOutboundTargetError
        ? err
        : ((err as { cause?: unknown })?.cause instanceof UnsafeOutboundTargetError
            ? (err as { cause: UnsafeOutboundTargetError }).cause
            : null);
    if (outbound) {
        return outbound.reason === 'unresolved'
            ? { code: 'dns_failed', message: 'remote hostname could not be resolved' }
            : { code: 'blocked_address', message: 'remote resolves to a loopback, link-local or reserved address Sencho does not dial' };
    }
    const message = sanitizeForLog((err as Error).message || String(err));
    const failure = err as UpgradeFailure;
    const httpStatus = failure.httpStatus;
    if (httpStatus !== undefined) {
        const headers = failure.httpHeaders;
        const senchoReason = headerValue(headers, MESH_REJECT_HEADER);
        if (senchoReason === 'unauthorized') return { code: 'auth_failed', message: 'api token rejected by remote' };
        if (senchoReason === 'scope') return { code: 'scope_denied', message: 'remote refused: node token is not full-admin' };
        if (senchoReason === 'tier') return { code: 'tier_denied', message: 'remote refused: license tier does not include mesh' };
        // A Sencho rejection marker identifies the remote as the component
        // that answered, so it outranks the status-based branches below. That
        // includes `forbidden`, which would otherwise become
        // `endpoint_not_found` on a 404 or be blamed on the gateway or left
        // unidentified on a redirect.
        if (senchoReason === 'forbidden') {
            return { code: 'remote_refused', message: 'remote refused the mesh upgrade without a stated reason' };
        }
        if (httpStatus === 404) return { code: 'endpoint_not_found', message: 'remote does not expose /api/mesh/proxy-tunnel' };
        if (REDIRECT_STATUSES.has(httpStatus)) {
            const location = headerValue(headers, 'location');
            if (isCloudflareAccessLogin(location)) {
                return {
                    code: 'blocked_by_proxy',
                    message: `redirected to the Cloudflare Access login (HTTP ${httpStatus}); the gateway wants its own credential`,
                };
            }
            // Any other destination is not evidence of a login gateway. A
            // relative path, another host, or a malformed value can come from
            // the remote itself or a proxy that does not identify itself.
            return {
                code: 'refused_unverified',
                message: location
                    ? `redirected with HTTP ${httpStatus} to a destination that is not a recognized access-gateway login, so neither the destination nor the response headers identify the hop that redirected`
                    : `redirected with HTTP ${httpStatus} without a usable Location header, so neither the destination nor the response headers identify the hop that redirected`,
            };
        }
        if (httpStatus === 407) {
            // 407 is by definition a proxy authentication challenge, so this
            // one does identify something in front of the remote.
            return { code: 'blocked_by_proxy', message: 'proxy authentication required (HTTP 407) by a proxy in front of the remote' };
        }
        // Unmarked 401/403/429: an older Sencho receiver emits its credential
        // refusals without a marker too, and ordinary Cloudflare edge headers
        // are forwarded with the origin's response. Marker absence and edge
        // headers both leave the refusing hop unknown, so keep the uncertainty
        // instead of sending the operator to the gateway when the token is the
        // actual problem.
        if (httpStatus === 401 || httpStatus === 403 || httpStatus === 429) {
            return {
                code: 'refused_unverified',
                message: `refused or rate-limited with HTTP ${httpStatus} without identifying whether the remote Sencho or a proxy in front of it answered`,
            };
        }
        if (httpStatus === 502 || httpStatus === 503 || httpStatus === 504 || (httpStatus >= 520 && httpStatus <= 530)) {
            return { code: 'proxy_upstream_error', message: `proxy in front of the remote could not reach Sencho (HTTP ${httpStatus})` };
        }
        return { code: 'upgrade_rejected', message: `WebSocket upgrade rejected (HTTP ${httpStatus})` };
    }
    const errno = (err as NodeJS.ErrnoException).code;
    if (errno && TLS_ERROR_CODES.has(errno)) return { code: 'tls_failed', message };
    if (errno === 'ENOTFOUND' || errno === 'EAI_AGAIN') return { code: 'dns_failed', message };
    if (errno === 'ECONNREFUSED') return { code: 'connection_refused', message };
    if (errno === 'ETIMEDOUT' || /handshake has timed out/i.test(message)) return { code: 'timeout', message };
    return { code: 'network_error', message };
}
