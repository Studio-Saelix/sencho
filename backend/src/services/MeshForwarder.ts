import net from 'net';
import { isDebugEnabled } from '../utils/debug';
import { sanitizeForLog } from '../utils/safeLog';

/**
 * In-process mesh TCP forwarder. Owns per-port `net.Server` listeners and
 * delegates accepted sockets to the host (MeshService) for resolve +
 * splice. All routing and splicing logic lives on MeshService;
 * MeshForwarder is a thin lifecycle layer that opens and closes ports.
 *
 * Sencho runs in standard Docker bridge mode and attaches its own
 * container to the shared `sencho_mesh` network at a stable IP. Meshed
 * user containers are attached to the same network, so they reach the
 * forwarder by the Sencho IP without `network_mode: host` or the
 * `extra_hosts: <alias>:host-gateway` indirection an older sidecar
 * design required.
 */

export interface MeshForwarderHost {
    /** Called on each accepted inbound socket. The host owns the splice
     *  lifecycle; MeshForwarder only manages listener boilerplate. */
    handleAccept(port: number, source: net.Socket): Promise<void>;
}

export class MeshForwarder {
    private readonly listeners = new Map<number, net.Server>();
    /**
     * In-flight `listen(port)` promises so concurrent callers race-safely
     * deduplicate. Without this guard, two concurrent calls to listen on
     * the same port would both pass the `listeners.has(port)` check (which
     * is only populated after the listening event resolves) and the second
     * would fail with EADDRINUSE.
     */
    private readonly pending = new Map<number, Promise<void>>();
    private shuttingDown = false;

    /**
     * @param resolveBindAddress Returns the address listeners bind to. The
     *   service passes Sencho's static `sencho_mesh` IP so mesh ports are
     *   reachable only from the mesh bridge, never from other networks the
     *   Sencho container joins (a reverse proxy's network, or the host's
     *   interfaces under `network_mode: host`). Returning null refuses the
     *   bind. Required with no default on purpose: a construction that
     *   forgets it would otherwise bind loopback, report itself listening,
     *   and break mesh traffic with no error anywhere.
     */
    constructor(
        private readonly host: MeshForwarderHost,
        private readonly resolveBindAddress: () => string | null,
    ) {}

    public async listen(port: number): Promise<void> {
        if (this.shuttingDown) return;
        if (this.listeners.has(port)) return;
        const inflight = this.pending.get(port);
        if (inflight) return inflight;
        const bindAddress = this.resolveBindAddress();
        if (!bindAddress) {
            throw new Error('mesh forwarder has no bind address (mesh data plane not ready)');
        }
        const promise = (async () => {
            const server = net.createServer((socket) => this.acceptConnection(port, socket));
            try {
                await new Promise<void>((resolve, reject) => {
                    const onError = (err: Error) => { server.removeListener('listening', onListening); reject(err); };
                    const onListening = () => { server.removeListener('error', onError); resolve(); };
                    server.once('error', onError);
                    server.once('listening', onListening);
                    // Bind only on Sencho's mesh-network IP: meshed user
                    // containers reach the listener there, while containers on
                    // any other network Sencho is attached to cannot.
                    server.listen(port, bindAddress);
                });
                this.listeners.set(port, server);
            } finally {
                this.pending.delete(port);
            }
        })();
        this.pending.set(port, promise);
        return promise;
    }

    public async unlisten(port: number): Promise<void> {
        const server = this.listeners.get(port);
        if (!server) return;
        this.listeners.delete(port);
        await new Promise<void>((resolve) => server.close(() => resolve()));
    }

    public async shutdown(): Promise<void> {
        this.shuttingDown = true;
        const ports = Array.from(this.listeners.keys());
        await Promise.all(ports.map((p) => this.unlisten(p)));
    }

    public getListenerPorts(): number[] {
        return Array.from(this.listeners.keys());
    }

    public isListening(port: number): boolean {
        return this.listeners.has(port);
    }

    /** Address a port's listener is bound to, or null when not listening. */
    public boundAddress(port: number): string | null {
        const address = this.listeners.get(port)?.address();
        return typeof address === 'object' && address ? address.address : null;
    }

    private acceptConnection(port: number, source: net.Socket): void {
        if (this.shuttingDown) {
            try { source.destroy(); } catch { /* ignore */ }
            return;
        }
        // The host resolves the target before it attaches its own listeners,
        // so handle source errors from the start. Node destroys the socket
        // itself; the host checks for that once the target is known.
        source.on('error', (err) => {
            if (isDebugEnabled()) console.debug('[MeshForwarder:diag] source socket error:', sanitizeForLog(err.message));
        });
        // Defer to the host for resolve + splice. MeshForwarder itself does
        // not look at the source bytes; routing lives on MeshService where
        // the alias map and the cross-node bridge dispatch are.
        this.host.handleAccept(port, source).catch((err) => {
            console.warn('[MeshForwarder] accept handler failed:', sanitizeForLog((err as Error).message));
            try { source.destroy(); } catch { /* ignore */ }
        });
    }
}
