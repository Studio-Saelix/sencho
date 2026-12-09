import { EventEmitter } from 'events';
import WebSocket from 'ws';
import { PilotTunnelBridge, type MeshTunnelHandle } from './PilotTunnelBridge';
import { DatabaseService } from './DatabaseService';
import { PilotCloseCode } from '../pilot/protocol';
import { isDebugEnabled } from '../utils/debug';
import { PilotMetrics } from './PilotMetrics';
import { buildOperatorKeyringFrame } from './operatorAssertion/distribution';

/**
 * Soft warning threshold: a single instance handling more than this many
 * concurrent pilot tunnels is unusual and likely indicates a reconnect storm
 * or operator misconfiguration. Logged at WARN.
 */
const PILOT_TUNNEL_SOFT_LIMIT = 128;

/**
 * Hard ceiling on concurrent pilot tunnels per primary. Beyond this the
 * gateway refuses to register new tunnels (the upgrade handler closes the
 * socket with 1013 try-again-later) so a runaway reconnect storm cannot
 * exhaust gateway memory.
 */
const PILOT_TUNNEL_HARD_LIMIT = 256;

/**
 * Thrown by registerTunnel when the system-wide cap is exceeded. The pilot
 * upgrade handler catches this and closes the WebSocket cleanly so the agent
 * backs off rather than tight-looping.
 */
export class PilotTunnelCapacityError extends Error {
    constructor(public readonly limit: number) {
        super(`pilot tunnel cap (${limit}) reached`);
        this.name = 'PilotTunnelCapacityError';
    }
}

/**
 * Discriminator for the two flavors of bridge that share the `bridges`
 * map: `'pilot'` is set by `registerTunnel` (agent-initiated long-lived
 * tunnel); `'proxy'` is set by `registerProxyBridge` (central-initiated
 * persistent bridge dialed by `MeshProxyTunnelDialer`). Used by the
 * rejection-message formatter so a pilot tunnel and a proxy bridge for the
 * same nodeId cannot coexist silently.
 */
export type BridgeKind = 'pilot' | 'proxy';

/**
 * PilotTunnelManager: singleton registry of active mesh-capable bridges.
 *
 * Two flavors of bridge live in the same `bridges` map, keyed by nodeId:
 *
 *   - **Pilot-agent tunnels** (the original use case): long-lived,
 *     agent-initiated. The pilot dials central; `registerTunnel` accepts
 *     the WS, starts a loopback HTTP server, and emits `tunnel-up` so
 *     downstream observers (capability cache, status badges) refresh. A
 *     pilot-agent bridge stays open for the agent's lifetime and supports
 *     HTTP, WebSocket, and TCP multiplexing.
 *
 *   - **Proxy-mode tunnels** (Phase C): short-lived, central-initiated.
 *     `ensureBridge` delegates to `MeshProxyTunnelDialer`, which opens a
 *     WebSocket to the remote's `/api/mesh/proxy-tunnel` endpoint using
 *     the long-lived `api_token`. Carries only TCP mesh frames; the
 *     loopback HTTP server is left running on the bridge but unused
 *     because proxy-mode HTTP traffic flows through the existing
 *     `remoteNodeProxy`. Idle close after a configurable TTL.
 *
 * Mesh dispatch is mode-agnostic: `MeshService.dialMeshTcpStream` awaits
 * `ensureBridge(nodeId)` and consumes the resulting `MeshTunnelHandle`.
 *
 * Events:
 *   - 'tunnel-up'   (nodeId) when a pilot-agent tunnel is accepted (NOT
 *     emitted for proxy-mode bridges, which are opened on demand and
 *     should not trigger pilot-specific listeners like the F9 capability
 *     cache invalidation).
 *   - 'tunnel-down' (nodeId) when a pilot-agent tunnel closes.
 *   - 'proxy-bridge-up' / 'proxy-bridge-down' (nodeId) for observability
 *     on proxy-mode bridge lifecycle. No current consumer.
 */
export class PilotTunnelManager extends EventEmitter {
    private static instance: PilotTunnelManager;
    private bridges: Map<number, PilotTunnelBridge> = new Map();
    private bridgeKinds: Map<number, BridgeKind> = new Map();
    private tunnelConfidential: Map<number, boolean> = new Map();
    private softWarned = false;

    private constructor() {
        super();
        this.setMaxListeners(50);
    }

    public static getInstance(): PilotTunnelManager {
        if (!PilotTunnelManager.instance) {
            PilotTunnelManager.instance = new PilotTunnelManager();
        }
        return PilotTunnelManager.instance;
    }

    /**
     * Test-only: drop the singleton and any held bridges so every test
     * starts from a clean registry. Closes outstanding bridges best-effort.
     */
    public static resetForTest(): void {
        if (PilotTunnelManager.instance) {
            for (const [, b] of PilotTunnelManager.instance.bridges) {
                try { b.close(1000, 'test reset'); } catch { /* ignore */ }
            }
            PilotTunnelManager.instance.bridges.clear();
            PilotTunnelManager.instance.bridgeKinds.clear();
            PilotTunnelManager.instance.tunnelConfidential.clear();
        }
        PilotTunnelManager.instance = undefined as unknown as PilotTunnelManager;
    }

    /**
     * Test-only: inject a pre-constructed bridge with an explicit kind.
     * Bypasses capacity / lifecycle hooks so unit tests can prime the
     * registry without owning a real WebSocket.
     */
    public injectBridgeForTest(nodeId: number, bridge: PilotTunnelBridge, kind: BridgeKind): void {
        this.bridges.set(nodeId, bridge);
        this.bridgeKinds.set(nodeId, kind);
    }

    /**
     * Accept a newly handshaked pilot tunnel. Replaces any prior tunnel for the
     * same node (split-brain prevention): the previous bridge is closed
     * before the new one is installed.
     *
     * Resolves once the loopback HTTP server is listening.
     */
    public async registerTunnel(
        nodeId: number,
        ws: WebSocket,
        agentVersion?: string,
        tunnelConfidential = false,
    ): Promise<void> {
        const existing = this.bridges.get(nodeId);
        const replaced = existing != null;
        if (existing) {
            existing.close(PilotCloseCode.Replaced, 'replaced by newer tunnel');
            this.bridges.delete(nodeId);
            this.bridgeKinds.delete(nodeId);
            this.tunnelConfidential.delete(nodeId);
        }

        // Hard cap: only counts tunnels for *other* nodes since we just
        // released the matching slot above. A reconnect by the same node
        // does not consume new capacity.
        if (this.bridges.size >= PILOT_TUNNEL_HARD_LIMIT) {
            PilotMetrics.increment('tunnels_rejected_capacity');
            throw new PilotTunnelCapacityError(PILOT_TUNNEL_HARD_LIMIT);
        }

        // Bump the replaced counter only after the cap check passes, so a
        // rejection does not double-count as both a replacement and a
        // capacity rejection.
        if (replaced) PilotMetrics.increment('tunnels_replaced');
        if (this.bridges.size >= PILOT_TUNNEL_SOFT_LIMIT && !this.softWarned) {
            console.warn(`[Pilot] Active tunnel count at soft limit (${this.bridges.size}/${PILOT_TUNNEL_HARD_LIMIT}); reconnect storm or runaway enrollment likely.`);
            this.softWarned = true;
        } else if (this.bridges.size < PILOT_TUNNEL_SOFT_LIMIT) {
            this.softWarned = false;
        }

        const bridge = new PilotTunnelBridge(nodeId, ws);
        bridge.once('closed', () => {
            if (this.bridges.get(nodeId) === bridge) {
                this.bridges.delete(nodeId);
                this.bridgeKinds.delete(nodeId);
                this.tunnelConfidential.delete(nodeId);
                this.markPilotDown(nodeId);
                this.emit('tunnel-down', nodeId);
            }
        });
        await bridge.start();

        this.bridges.set(nodeId, bridge);
        this.bridgeKinds.set(nodeId, 'pilot');
        this.tunnelConfidential.set(nodeId, tunnelConfidential);
        const db = DatabaseService.getInstance();
        db.updateNodeStatus(nodeId, 'online');
        db.updateNode(nodeId, {
            pilot_last_seen: Date.now(),
            pilot_agent_version: agentVersion ?? null,
        });
        PilotMetrics.increment('tunnels_total');
        if (isDebugEnabled()) {
            console.log('[PilotMgr:diag] Tunnel registered:', { nodeId, active: this.bridges.size });
        }
        this.emit('tunnel-up', nodeId);
    }

    /**
     * Push the current hub operator keyring to every connected Pilot.
     *
     * Used after a rotation. Each bridge carries the frame to its agent, which
     * verifies it against the key it already trusts before installing it. A node
     * that is not connected receives it on its next connect.
     */
    public broadcastOperatorKeyring(): void {
        let frame: ReturnType<typeof buildOperatorKeyringFrame>;
        try {
            frame = buildOperatorKeyringFrame();
        } catch (error) {
            console.warn('[Pilot] Could not build the operator keyring frame:', error instanceof Error ? error.message : 'unknown');
            return;
        }
        for (const bridge of this.bridges.values()) {
            bridge.sendControl(frame);
        }
    }

    /** Whether the active pilot tunnel was established over confidential transport. */
    public isTunnelConfidential(nodeId: number): boolean {
        return this.tunnelConfidential.get(nodeId) === true;
    }

    /**
     * Per-tunnel breakdown for the metrics endpoint. Includes the
     * loopback-relative connectedAt and bufferedAmount so one-bad-node cases
     * stay visible (an aggregate hides a single tunnel sitting on a stuck
     * write buffer).
     */
    public getMetricsSnapshot(): {
        counters: ReturnType<typeof PilotMetrics.snapshot>;
        tunnels_open: number;
        per_node: Array<{ nodeId: number; connectedAt: number; bufferedAmount: number }>;
    } {
        return {
            counters: PilotMetrics.snapshot(),
            tunnels_open: this.bridges.size,
            per_node: Array.from(this.bridges.entries()).map(([nodeId, bridge]) => ({
                nodeId,
                connectedAt: bridge.getConnectedAt(),
                bufferedAmount: bridge.getBufferedAmount(),
            })),
        };
    }

    /**
     * Return the authenticated loopback base URL for a node's active tunnel,
     * or null if no tunnel is currently registered. The URL carries this
     * boot's bridge secret as its first path segment.
     */
    public getLoopbackUrl(nodeId: number): string | null {
        const bridge = this.bridges.get(nodeId);
        return bridge ? bridge.getLoopbackUrl() : null;
    }

    /**
     * True if a tunnel for this node is registered and healthy.
     */
    public hasActiveTunnel(nodeId: number): boolean {
        return this.bridges.has(nodeId);
    }

    /**
     * Per-node tunnel handle, returned to MeshService. Returns the bridge
     * narrowed to the MeshTunnelHandle surface so callers cannot reach
     * into transport internals (loopback URL, per-stream maps, close API).
     */
    public getBridge(nodeId: number): MeshTunnelHandle | null {
        return this.bridges.get(nodeId) ?? null;
    }

    /**
     * Dial-if-needed: return the existing pilot or proxy bridge, or open
     * a new proxy-mode bridge on demand. Used by `MeshService` so cross-
     * node TCP dispatch works for both pilot-agent remotes (long-lived
     * tunnel) and proxy-mode remotes (on-demand tunnel) without any
     * mode-specific branching at the call site.
     *
     * Returns null if the node has no active pilot tunnel AND cannot be
     * dialed as a proxy-mode remote (missing api_url / api_token, scope
     * insufficient, remote offline, or remote pre-Phase-C).
     */
    public async ensureBridge(nodeId: number): Promise<MeshTunnelHandle | null> {
        const existing = this.bridges.get(nodeId);
        if (existing) return existing;
        // Lazy import to avoid a cycle: MeshProxyTunnelDialer imports
        // PilotTunnelBridge, which imports PilotTunnelManager via the
        // existing tcp_open_reverse relay path.
        const { MeshProxyTunnelDialer } = await import('./MeshProxyTunnelDialer');
        return MeshProxyTunnelDialer.getInstance().ensureBridge(nodeId);
    }

    /**
     * Register a central-initiated proxy-mode bridge for an existing
     * remote. Distinct from `registerTunnel`: skips the pilot-only side
     * effects (DB node-status update, `pilot_last_seen` write,
     * `tunnel-up` event, replacement of any prior pilot tunnel). Still
     * honors the hard tunnel cap so a dial storm cannot exhaust gateway
     * memory.
     *
     * Throws `PilotTunnelCapacityError` when the cap is reached.
     */
    public registerProxyBridge(nodeId: number, bridge: PilotTunnelBridge): void {
        const existing = this.bridges.get(nodeId);
        if (existing) {
            // Kind-accurate rejection so the dialer logs the actual conflict
            // instead of always blaming a pilot tunnel.
            throw new Error(this.formatBridgeConflict(nodeId, this.bridgeKinds.get(nodeId)));
        }
        if (this.bridges.size >= PILOT_TUNNEL_HARD_LIMIT) {
            PilotMetrics.increment('tunnels_rejected_capacity');
            throw new PilotTunnelCapacityError(PILOT_TUNNEL_HARD_LIMIT);
        }
        bridge.once('closed', () => {
            if (this.bridges.get(nodeId) === bridge) {
                this.bridges.delete(nodeId);
                this.bridgeKinds.delete(nodeId);
                this.emit('proxy-bridge-down', nodeId);
            }
        });
        this.bridges.set(nodeId, bridge);
        this.bridgeKinds.set(nodeId, 'proxy');
        PilotMetrics.increment('proxy_bridges_total');
        this.emit('proxy-bridge-up', nodeId);
    }

    /**
     * Single source of truth for the "slot already held" rejection
     * message thrown by `registerProxyBridge`. Picks the bridge-kind
     * subject and the rejection tail. `undefined` collapses to the pilot
     * branch defensively; production code always sets `bridgeKinds`
     * whenever `bridges` is set, so this is unreachable in practice.
     */
    private formatBridgeConflict(nodeId: number, existingKind: BridgeKind | undefined): string {
        return existingKind === 'proxy'
            ? `proxy bridge already registered for node ${nodeId}; concurrent dial refused`
            : `pilot tunnel already registered for node ${nodeId}; proxy bridge refused`;
    }

    /**
     * Persist that a pilot tunnel is gone. `pilot_last_seen` is stamped with the
     * close time, so the Fleet overview can tell a brief reconnect from a gone
     * agent. A failed write is logged and never blocks `tunnel-down`: listeners
     * (mesh, monitor) must hear the tunnel is down even if the DB is busy.
     */
    private markPilotDown(nodeId: number): void {
        try {
            const db = DatabaseService.getInstance();
            db.updateNodeStatus(nodeId, 'offline');
            db.updateNode(nodeId, { pilot_last_seen: Date.now() });
        } catch {
            console.error('[Pilot] Failed to persist tunnel-down');
        }
    }

    /**
     * Force-close every live pilot-agent tunnel, leaving central-initiated
     * proxy bridges alone. Used when a credential every tunnel was
     * authenticated with is replaced: an upgrade is authenticated once, so a
     * live tunnel would otherwise keep working with the old credential.
     *
     * Returns how many pilot tunnels were closed.
     */
    public closeAll(code = 1000, reason = 'closed by primary'): number {
        const nodeIds = [...this.bridges.keys()]
            .filter((nodeId) => this.bridgeKinds.get(nodeId) === 'pilot');
        for (const nodeId of nodeIds) {
            this.closeTunnel(nodeId, code, reason);
        }
        return nodeIds.length;
    }

    /**
     * Force-close a tunnel (e.g., on node deletion, enrollment regenerate).
     *
     * Mirrors the cleanup the bridge's natural `'closed'` event handler runs
     * so explicit closure and natural disconnect produce identical state:
     * pilot tunnels write `nodes.status='offline'` and emit `tunnel-down`;
     * proxy bridges emit `proxy-bridge-down`. The maps are cleared before
     * `bridge.close()` so the natural handler's `=== bridge` check
     * short-circuits and we do not double-emit.
     */
    public closeTunnel(nodeId: number, code = 1000, reason = 'closed by primary'): void {
        const bridge = this.bridges.get(nodeId);
        if (!bridge) return;
        const kind = this.bridgeKinds.get(nodeId);
        this.bridges.delete(nodeId);
        this.bridgeKinds.delete(nodeId);
        if (kind === 'pilot') {
            this.markPilotDown(nodeId);
            this.emit('tunnel-down', nodeId);
        } else if (kind === 'proxy') {
            this.emit('proxy-bridge-down', nodeId);
        }
        bridge.close(code, reason);
    }

}
