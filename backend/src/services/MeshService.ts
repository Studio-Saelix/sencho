import net from 'net';
import path from 'path';
import fs from 'fs/promises';
import { randomUUID } from 'crypto';
import { EventEmitter } from 'events';
import * as YAML from 'yaml';
import { ComposeService } from './ComposeService';
import { StackOpLockService } from './StackOpLockService';
import { awaitHubPostUpdateVerification } from './hubPostUpdateVerification';
import { DatabaseService, type NodeMode } from './DatabaseService';
import DockerController from './DockerController';
import { FileSystemService } from './FileSystemService';
import { LicenseService } from './LicenseService';
import { PROXY_TIER_HEADER, deployProvenanceHeaders } from './license-headers';
import { MeshForwarder, type MeshForwarderHost } from './MeshForwarder';
import { NodeRegistry } from './NodeRegistry';
import { PilotTunnelManager } from './PilotTunnelManager';
import { MeshProxyTunnelDialer, type DialFailureCode } from './MeshProxyTunnelDialer';
import { generateOverrideYaml, MeshAlias, SENCHO_MESH_NETWORK, type MeshServiceNetworkShape } from './MeshComposeOverride';
import { lookupContainerIp } from '../mesh/containerLookup';
import { STREAM_PENDING_DATA_MAX_BYTES } from '../pilot/protocol';
import { redactSensitiveText, sanitizeForLog } from '../utils/safeLog';
import { isDebugEnabled } from '../utils/debug';
import { safeRemoteFetch } from '../utils/outboundTarget';
import { isPathWithinBase, isValidStackName, isValidRelativeStackPath } from '../utils/validation';
import { getErrorMessage } from '../utils/errors';
import { composeFileEnvVarSelectsLayers } from '../utils/authoredComposeArgs';
import { PORT as SENCHO_LISTEN_PORT } from '../helpers/constants';
import { assertPolicyGateAllows, buildSystemPolicyGateOptions, evaluatedDeployCandidateVerification } from '../helpers/policyGate';
import {
    appendRegistryDeliveryCode,
    prepareOutboundRegistryDeliveryBody,
} from '../helpers/registryDeliveryOutbound';

const ACTIVITY_BUFFER_SIZE = 1000;
const ALIAS_REFRESH_INTERVAL_MS = 60_000;
const PROBE_TIMEOUT_MS = 5_000;
const SLOW_PROBE_THRESHOLD_MS = 500;
const DEFAULT_MESH_SUBNET = '172.30.0.0/24';
// Cadence at which `revalidateDataPlane` re-evaluates the Docker network and
// Sencho's attachment. Bounds the staleness of `getDataPlaneStatus()` between
// runtime mesh changes (operator `docker network rm`, external recreate at a
// different subnet, container detach) and the next /api/health response.
export const DATA_PLANE_REVALIDATE_INTERVAL_MS = 10_000;
// After a failed in-place recreate attempt, refuse to retry within this
// window so a persistent CIDR overlap does not spam the Docker daemon on
// every 10s tick. Matches the cadence pattern used by other notification
// dedup paths (e.g. PolicyEnforcement.notifyTrivyMissingOnce).
export const MESH_RECREATE_THROTTLE_MS = 60_000;

/**
 * Subnets attempted in order when SENCHO_MESH_SUBNET is unset and no
 * `sencho_mesh` network already exists. Each is a `/24` chosen to dodge the
 * usual homelab Docker patterns: `172.30.0.0/24` matches the prior default,
 * `172.31.0.0/24` sits one above it, and the `10.42`/`10.43` pair lands well
 * outside both the linuxserver/* `172.30.0.0/16` family and the typical
 * `192.168.x` LAN range. The first candidate that Docker accepts wins; the
 * chosen subnet persists implicitly through the `sencho_mesh` network on the
 * Docker daemon (next boot adopts it via the inspect path).
 */
export const MESH_SUBNET_CANDIDATES = [
    '172.30.0.0/24',
    '172.31.0.0/24',
    '10.42.0.0/24',
    '10.43.0.0/24',
];

/** Operator-facing explanation for each dial failure, shown on the node card. */
const REACHABLE_REASON: Record<DialFailureCode, string> = {
    auth_failed: 'api token rejected by remote',
    scope_denied: 'node token is not full-admin; generate a full-admin Node Token on the remote',
    tier_denied: 'license tier does not include mesh',
    endpoint_not_found: 'remote does not support proxy mesh (update it, or check the proxy forwards /api/mesh/proxy-tunnel)',
    blocked_by_proxy: 'blocked by an access proxy in front of the remote (Cloudflare Access, SSO); add a bypass or SENCHO_MESH_PROXY_HEADERS',
    remote_refused: 'the remote Sencho refused the mesh connection; check the node token scope and the remote mesh setup',
    refused_unverified: 'the remote or a proxy in front of it refused or redirected the mesh connection without identifying itself; check the node token first, then the access gateway or WAF',
    proxy_upstream_error: 'reverse proxy or tunnel in front of the remote cannot reach Sencho',
    upgrade_rejected: 'WebSocket upgrade refused; check the proxy forwards Upgrade and Connection headers',
    tls_failed: 'TLS handshake failed. For a private CA, set SENCHO_MESH_PROXY_CA_FILE for the mesh dial; fleet requests need NODE_EXTRA_CA_CERTS pointed at the same file and a restart. Otherwise check the URL scheme matches the server',
    dns_failed: 'remote hostname does not resolve',
    connection_refused: 'connection refused by remote host',
    timeout: 'remote did not answer in time',
    blocked_address: 'remote address is loopback or reserved and cannot be dialed',
    config_invalid: 'mesh dial settings are invalid (SENCHO_MESH_PROXY_HEADERS or SENCHO_MESH_PROXY_CA_FILE)',
    no_target: 'proxy target missing',
    network_error: 'remote unreachable',
};

/**
 * Operator-facing explanation for a dial failure code. Kept as a function so
 * tests can assert the wording the node card will show, not only the enum.
 */
export function meshReachableReason(code: DialFailureCode): string {
    return REACHABLE_REASON[code] ?? 'remote unreachable';
}

/**
 * One service in a meshed stack, with the container ports the mesh routes.
 * `running` is set by live inspection only: false means the service was
 * observed solely as a stopped container, whose port list is empty because
 * the bindings are gone, not because the service publishes nothing. It is
 * absent on values read back from the saved snapshot and on responses from a
 * peer that predates the field.
 */
export interface MeshStackService {
    service: string;
    ports: number[];
    running?: boolean;
}

function isValidMeshPort(port: unknown): port is number {
    return Number.isInteger(port) && (port as number) > 0 && (port as number) < 65536;
}

/**
 * Read one service entry from a snapshot or a peer response. Returns null
 * when the entry is not readable, so each boundary can decide whether to skip
 * it (saved snapshot) or reject the whole answer (live peer).
 * `rejectInvalidPorts` is for a live answer: one unreadable port value makes
 * the entry unusable, rather than a service that publishes fewer ports.
 */
function toMeshStackService(value: unknown, rejectInvalidPorts = false): MeshStackService | null {
    if (!value || typeof value !== 'object') return null;
    const { service, ports, running } = value as { service?: unknown; ports?: unknown; running?: unknown };
    if (typeof service !== 'string' || !Array.isArray(ports)) return null;
    if (rejectInvalidPorts && !ports.every(isValidMeshPort)) return null;
    return {
        service,
        ports: ports.filter(isValidMeshPort),
        ...(typeof running === 'boolean' ? { running } : {}),
    };
}

/**
 * Parse the JSON column holding a mesh stack's last known services. Returns
 * [] for missing or malformed values so a bad row never breaks the refresh.
 */
export function parseLastKnownServices(raw: string | null | undefined): MeshStackService[] {
    if (!raw) return [];
    try {
        const parsed: unknown = JSON.parse(raw);
        if (!Array.isArray(parsed)) return [];
        return parsed
            .map((entry) => toMeshStackService(entry))
            .filter((svc): svc is MeshStackService => svc !== null);
    } catch (err) {
        // Without this the failure is invisible: the refresh would silently
        // drop that stack's aliases, which is the exact symptom the
        // last-known snapshot exists to prevent.
        console.warn(
            '[MeshService] parseLastKnownServices: discarding malformed value:',
            sanitizeForLog((err as Error).message),
        );
        return [];
    }
}

/**
 * Reconcile a live observation with the saved snapshot so a service that is
 * stopped, or temporarily absent mid-teardown, keeps the ports it previously
 * held. A running service's port list is authoritative, so an empty one
 * releases its ports. A stopped container reports no bindings at all, which
 * makes its empty list missing information rather than a claim, so its saved
 * ports carry forward while the stack still declares it.
 *
 * A saved service that is absent from the observation entirely is ambiguous:
 * Docker may have removed the container a moment before recreating it, so
 * stating "not there" is not evidence that the stack stopped claiming the
 * port. The claim is released only when `declared` is a known declaration
 * that no longer names the service, which is what an authored removal looks
 * like. The same holds for a stopped container whose service has left the
 * compose file: it is an orphan, not a claim. `declared` is null when the
 * declaration could not be read, including on a peer that does not report
 * one, and that unknown state keeps the claim. `running` is likewise absent
 * on snapshots and on responses from a peer that predates the field, and
 * keeps the saved ports too.
 */
function mergeObservedServices(
    live: MeshStackService[],
    lastKnown: MeshStackService[],
    declared: ReadonlySet<string> | null,
): MeshStackService[] {
    const known = new Map(lastKnown.map((svc) => [svc.service, svc.ports]));
    const observed = new Set(live.map((svc) => svc.service));
    const merged = live.map((svc) => {
        if (svc.ports.length > 0 || svc.running === true) {
            return { service: svc.service, ports: svc.ports };
        }
        if (declared !== null && !declared.has(svc.service)) {
            return { service: svc.service, ports: [] };
        }
        return { service: svc.service, ports: [...(known.get(svc.service) ?? [])] };
    });
    for (const svc of lastKnown) {
        if (observed.has(svc.service)) continue;
        if (declared !== null && !declared.has(svc.service)) continue;
        merged.push({ service: svc.service, ports: [...svc.ports] });
    }
    return merged;
}

/**
 * Parse a peer's inspection response. Unlike the saved snapshot, a live
 * answer must be complete: one unreadable entry makes the whole answer an
 * unusable observation, so the caller treats the node as unreachable and
 * keeps the saved snapshot instead.
 */
function parseRemoteStackServices(value: unknown): MeshStackService[] | null {
    if (!Array.isArray(value)) return null;
    const services: MeshStackService[] = [];
    for (const entry of value) {
        const svc = toMeshStackService(entry, true);
        if (!svc) return null;
        services.push(svc);
    }
    return services;
}

/** A YAML mapping, as distinct from an array or a scalar. */
function isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * True for a compose file whose only content is whitespace, comments, or YAML
 * document markers. Compose treats that as an empty layer. An explicit null
 * scalar (`null`, `~`) also parses to null but is not a document Compose
 * accepts, so the reader keeps the two apart.
 */
function isBlankComposeDocument(content: string): boolean {
    for (const line of content.split('\n')) {
        const trimmed = line.trim();
        if (trimmed === '' || trimmed === '---' || trimmed === '...' || trimmed.startsWith('#')) continue;
        return false;
    }
    return true;
}

/**
 * True for a Compose `services` value: a service name to definition mapping,
 * where every definition is itself a mapping. Compose rejects a sequence or a
 * scalar here, and the stack save route stores raw text, so such content can
 * exist on disk. It says nothing about which services the stack still owns,
 * so the declaration reader treats it as unknown rather than reading names
 * off it.
 */
function isDeclaredServiceMap(value: unknown): value is Record<string, unknown> {
    return isRecord(value) && Object.values(value).every(isRecord);
}

/**
 * Returns the static IPv4 address Sencho will pin itself to on the mesh
 * Docker network: `<network address> + 2`. The Docker daemon assigns
 * `<network> + 1` to the bridge gateway, so `+2` is the first usable host
 * address. For the default `172.30.0.0/24` this is `172.30.0.2`. Throws
 * on invalid CIDR or a prefix too narrow to host two addresses.
 */
export function getSenchoIpFromSubnet(subnet: string): string {
    const cidr = subnet.trim().match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)\/(\d+)$/);
    if (!cidr) throw new Error(`Invalid mesh subnet CIDR: ${subnet}`);
    const octets = [Number(cidr[1]), Number(cidr[2]), Number(cidr[3]), Number(cidr[4])];
    const prefix = Number(cidr[5]);
    if (octets.some((o) => o < 0 || o > 255) || prefix < 8 || prefix > 30) {
        throw new Error(`Invalid mesh subnet CIDR: ${subnet}`);
    }
    const ipInt = (octets[0] << 24) | (octets[1] << 16) | (octets[2] << 8) | octets[3];
    const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
    const network = (ipInt & mask) >>> 0;
    const sencho = (network + 2) >>> 0;
    return [
        (sencho >>> 24) & 0xff,
        (sencho >>> 16) & 0xff,
        (sencho >>> 8) & 0xff,
        sencho & 0xff,
    ].join('.');
}

/**
 * Returns the `IPRange` CIDR that biases Docker's IPAM auto-allocation to
 * the upper half of `subnet`, leaving the lower half (which contains
 * Sencho's static `<network>+2`) free for explicit pins only. For the
 * default `172.30.0.0/24` this is `172.30.0.128/25`.
 *
 * The IPRange constrains auto-allocation only: workload containers without
 * an explicit `ipv4Address` get `<network>+128` and up, never the reserved
 * low addresses. Explicit pins inside the Subnet but outside the IPRange
 * still succeed (libnetwork's `RequestAddress` checks the bitmap, not the
 * IPRange, when the caller supplies a preferred address), so Sencho's own
 * `ensureSelfAttached` can still bind `<network>+2`.
 *
 * Throws on invalid CIDR or a prefix narrower than `/30` (no upper half to
 * carve). The candidate list is `/24` so this never trips in practice.
 */
export function getMeshIpRangeFromSubnet(subnet: string): string {
    const cidr = subnet.trim().match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)\/(\d+)$/);
    if (!cidr) throw new Error(`Invalid mesh subnet CIDR: ${subnet}`);
    const octets = [Number(cidr[1]), Number(cidr[2]), Number(cidr[3]), Number(cidr[4])];
    const prefix = Number(cidr[5]);
    if (octets.some((o) => o < 0 || o > 255) || prefix < 8 || prefix > 29) {
        throw new Error(`Invalid mesh subnet CIDR: ${subnet}`);
    }
    const ipInt = (octets[0] << 24) | (octets[1] << 16) | (octets[2] << 8) | octets[3];
    const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
    const network = (ipInt & mask) >>> 0;
    const upperHalfStart = (network + (1 << (32 - prefix - 1))) >>> 0;
    return [
        (upperHalfStart >>> 24) & 0xff,
        (upperHalfStart >>> 16) & 0xff,
        (upperHalfStart >>> 8) & 0xff,
        upperHalfStart & 0xff,
    ].join('.') + '/' + (prefix + 1);
}

/**
 * Discriminator for why the mesh data plane is or is not healthy. Set by
 * `setupMeshNetwork` and exposed through `getDataPlaneStatus()` so
 * `/api/health` and `/api/meta` can surface the state without parsing the
 * raw error string.
 */
export type MeshDataPlaneReason =
    | 'ok'
    | 'not_started'      // MeshService.start() has not finished setupMeshNetwork yet
    | 'subnet_invalid'   // SENCHO_MESH_SUBNET did not parse
    | 'subnet_overlap'   // Docker refused the IPAM pool, another network owns the CIDR
    | 'subnet_mismatch'  // sencho_mesh already exists with a different subnet
    | 'ip_in_use'        // another container squats <network>+2
    | 'attach_failed'    // self-attach failed for any other reason
    | 'not_in_docker'    // HOSTNAME unset or self-container lookup returned 404
    | 'not_found';       // sencho_mesh was removed after boot (revalidator-only)

export interface MeshDataPlaneStatus {
    ok: boolean;
    reason: MeshDataPlaneReason;
    message: string | null;
    subnet: string;
}

export type MeshActivitySource = 'pilot' | 'mesh';
export type MeshActivityLevel = 'info' | 'warn' | 'error';
export type MeshActivityType =
    | 'route.dispatch' | 'route.resolve.ok' | 'route.resolve.denied' | 'route.resolve.fail'
    | 'tunnel.open' | 'tunnel.fail' | 'tunnel.backpressure'
    | 'opt_in' | 'opt_out'
    | 'mesh.enable' | 'mesh.disable'
    | 'mesh.override.preserved'
    | 'probe.ok' | 'probe.fail'
    | 'forwarder.listen' | 'forwarder.unlisten' | 'forwarder.error'
    | 'proxy-tunnel.open.ok' | 'proxy-tunnel.open.fail' | 'proxy-tunnel.close'
    | 'mesh.proxy_tunnel.identify'
    | 'mesh.reconcile.fail';

export interface MeshActivityEvent {
    ts: number;
    source: MeshActivitySource;
    level: MeshActivityLevel;
    type: MeshActivityType;
    nodeId?: number;
    alias?: string;
    streamId?: number;
    message: string;
    details?: Record<string, unknown>;
}

export interface MeshGlobalAlias {
    /** `<service>.<stack>.<nodeName>.sencho` */
    host: string;
    nodeId: number;
    nodeName: string;
    stackName: string;
    serviceName: string;
    port: number;
}

export interface MeshTarget {
    nodeId: number;
    stack: string;
    service: string;
    port: number;
    alias: string;
}

export interface MeshRegenFailure {
    nodeId: number;
    stackName: string;
    message: string;
}

export interface MeshRegenSummary {
    regenerated: number;
    failures: MeshRegenFailure[];
    skipped: boolean;
    reason?: string;
}

/**
 * How a node participates in mesh routing right now:
 *   - `local`: the Sencho serving this request.
 *   - `pilot`: a remote with a pilot agent. Live-tunnel state is captured
 *      separately in `pilotConnected`.
 *   - `proxy`: a remote that central reaches via the long-lived api_token.
 *      Central maintains a persistent bidirectional WS to each mesh-enabled
 *      proxy peer, reconciled periodically; the operator sees no badge while
 *      the bridge is up.
 *   - `unreachable`: configuration or runtime problem keeps mesh traffic
 *      from flowing. `reachableReason` carries an actionable hint.
 */
export type MeshReachableMode = 'local' | 'pilot' | 'proxy' | 'unreachable';

/**
 * State of the peer→central reverse path. The forward WS to a proxy-mode
 * peer is bidirectional; peer→central traffic flows over the same WS via
 * `tcp_open_reverse`. This discriminator surfaces whether that bridge is
 * currently usable so the Routing tab can show a transient pill while the
 * dialer is reconnecting.
 *   - `connected`: forward WS is open; peer can dispatch reverse streams.
 *   - `connecting`: dial in flight; transient.
 *   - `unavailable`: no bridge and no dial in flight (peer just rebooted, or
 *     last dial cached a failure).
 *   - `not_applicable`: not a proxy-mode peer, or mesh disabled on this node.
 */
export type MeshReverseCallbackStatus = 'connected' | 'connecting' | 'unavailable' | 'not_applicable';

export interface MeshNodeStatus {
    nodeId: number;
    nodeName: string;
    enabled: boolean;
    /** Forwarder state for the LOCAL node (the Sencho instance answering this request). Always `null` for any non-local node — fetching the remote forwarder state requires a cross-node call which lands in Phase B. */
    localForwarderListening: boolean | null;
    /**
     * True iff a pilot tunnel is currently registered for this node. Only
     * meaningful when `reachableMode === 'pilot'`. Kept for diagnostic
     * surfaces; the Routing tab badge logic consumes `reachableMode` and
     * ignores this field for proxy / local nodes.
     * TODO: collapse into `reachableMode` (introduce `pilot_offline` value)
     * once no remaining caller reads `pilotConnected` directly.
     */
    pilotConnected: boolean;
    /** Canonical reachability classification consumed by the Routing tab. */
    reachableMode: MeshReachableMode;
    /** Short, operator-facing reason when `reachableMode === 'unreachable'`. Null otherwise. */
    reachableReason: string | null;
    /** Peer→central reverse path state. `not_applicable` for non-proxy peers. */
    reverseCallbackStatus: MeshReverseCallbackStatus;
    /**
     * Stacks opted into the mesh on this node, with a per-stack resolvability
     * flag. `currentlyResolvable` is `true` iff the alias cache currently
     * carries at least one alias for that (nodeId, stackName) pair, i.e. the
     * stack's services were inspectable and exposed at least one port the
     * last time `refreshAliasCache()` ran (every 60 s on a timer, plus on
     * opt-in / opt-out and pilot reconnect). A suspended opt-in (stack
     * stopped, services not running) reports `currentlyResolvable: false` so
     * the Routing tab can surface the asymmetry between the persistent
     * registry and the live alias list.
     */
    optedInStacks: Array<{ stackName: string; currentlyResolvable: boolean }>;
    activeStreamCount: number;
}

export interface MeshNodeDiagnostic {
    nodeId: number;
    forwarder: { listening: boolean; listenerCount: number };
    pilot: { connected: boolean; bufferedAmount: number; lastSeen: number | null };
    activeStreams: Array<{ streamId: number; alias?: string; bytesIn: number; bytesOut: number; ageMs: number }>;
    aliasCache: Array<{ host: string; targetNodeId: number; port: number }>;
}

export interface MeshRouteDiagnostic {
    alias: string;
    target: MeshTarget | null;
    pilot: { connected: boolean; lastSeen: number | null };
    lastError: { ts: number; message: string } | null;
    lastProbeMs: number | null;
    /** Wall-clock ms epoch of the last probe for this alias; null when no probe has ever run. */
    lastProbeAt: number | null;
    state: 'healthy' | 'degraded' | 'unreachable' | 'tunnel down' | 'not authorized';
}

export interface MeshProbeResult {
    ok: boolean;
    latencyMs?: number;
    where?: 'no_route' | 'pilot_tunnel' | 'agent_resolve' | 'agent_dial' | 'target_port';
    code?: string;
    message?: string;
}

interface ActiveStreamRecord {
    streamId: number;
    alias?: string;
    bytesIn: number;
    bytesOut: number;
    openedAt: number;
}

/**
 * Sencho Mesh orchestrator. Owns:
 *   - in-process TCP forwarder (`MeshForwarder`) that binds per-alias
 *     listeners on Sencho's `sencho_mesh` bridge-network IP.
 *   - opt-in / opt-out persistence and cascading override regeneration
 *   - global alias aggregation (across the fleet via the existing HTTP
 *     proxy chain, see `inspectStackServices`)
 *   - cross-node TCP forwarding via `PilotTunnelManager` (central-side)
 *   - probe + diagnostics + activity ring buffer
 *
 * V1 limitations:
 *   - one cross-node alias per TCP port across the fleet (port-collision
 *     check at opt-in)
 *   - aliases resolve to Sencho's static IP on the internal `sencho_mesh`
 *     Docker bridge network. Meshed user services join `sencho_mesh` so
 *     that IP is reachable from inside their containers without any
 *     host-firewall coordination.
 */
export class MeshService extends EventEmitter implements MeshForwarderHost {
    private static instance: MeshService;
    private started = false;
    private aliasCache = new Map<string, MeshGlobalAlias>();
    private aliasByPort = new Map<number, MeshGlobalAlias>();
    /**
     * Ports claimed by any opted-in stack, including stopped stacks and
     * stacks on unreachable nodes (from their last known services). The
     * opt-in collision check uses this instead of `aliasByPort` so a port
     * is never handed out twice while its owner is offline.
     */
    private reservedPorts = new Map<number, MeshGlobalAlias>();
    /**
     * Counts refresh starts. A run that began earlier can finish later, and
     * its observation is then older than one already applied, so it must not
     * persist or publish anything. See `runAliasRefresh`.
     */
    private refreshGeneration = 0;
    /**
     * The refresh holding the highest generation, which a superseded run waits
     * for. It is assigned together with the generation, so the two always name
     * the same run.
     */
    private latestAliasRefresh: Promise<void> = Promise.resolve();
    /**
     * Snapshots a refresh computed but could not store, by membership row id.
     * The replay for an unreachable node reads the saved snapshot, and a stale
     * one would drop the alias and reservation of a service that arrived since:
     * the newer snapshot is replayed from here until a write succeeds. Row ids
     * are never reused (AUTOINCREMENT), and the refresh drops the ids of rows
     * that no longer exist.
     */
    private unpersistedSnapshots = new Map<number, string>();
    // Populated on pilot nodes via the D-1 override push. Central's
    // db.listMeshStacks() is authoritative on central; pilots have no
    // mesh_stacks rows (C-3 design), so the push payload carries the alias
    // data they need to bind forwarder listeners for the reverse direction.
    private pilotAliasOverlay = new Map<string, MeshGlobalAlias[]>();
    private activity: MeshActivityEvent[] = [];
    private activeStreams = new Map<number, ActiveStreamRecord>();
    private aliasRefreshTimer?: NodeJS.Timeout;
    private bridgeReconcileTimer?: NodeJS.Timeout;
    private routeErrorMap = new Map<string, { ts: number; message: string }>();
    private routeLatencyMap = new Map<string, number>();
    // Lets the route diagnostic distinguish a fresh "healthy" verdict from a
    // stale one carried over from a past probe; written in lockstep with the
    // latency/error maps by every probe outcome.
    private routeProbeAtMap = new Map<string, number>();
    private activityListeners = new Set<(e: MeshActivityEvent) => void>();
    private readonly forwarder: MeshForwarder;
    private senchoIp: string | null = null;
    private meshSubnet: string = DEFAULT_MESH_SUBNET;
    private networkSetupError: string | null = null;
    // Discriminator-typed mirror of networkSetupError. Both stay in sync via
    // `recordSetupFailure` / the setupMeshNetwork success path. The discriminator
    // is consumed by /api/health and the Routing tab; networkSetupError is
    // preserved for callers that already read the raw error string (optInStack,
    // applyLocalOverride, regenerateAllOverrides).
    private dataPlaneStatus: MeshDataPlaneStatus = {
        ok: false,
        reason: 'not_started',
        message: 'mesh data plane has not initialized yet',
        subnet: '',
    };
    // On a pilot node, central's DB id for this node (e.g. 14). Used by
    // handleAccept to decide same-node vs cross-node; the pilotAliasOverlay
    // carries nodeIds from central's perspective, so comparing against the
    // pilot's own local DB id (always 1) inverts dispatch. Null on central
    // (fallback to getDefaultNodeId()). Populated from SENCHO_ENROLL_TOKEN.
    private selfCentralNodeId: number | null = null;
    // On a proxy-mode peer, central's DB id for this node, communicated
    // through the `?nodeId=` query param on the `/api/mesh/proxy-tunnel` WS
    // upgrade. Same purpose as `selfCentralNodeId` but for proxy peers,
    // where there is no SENCHO_ENROLL_TOKEN to read at boot. Takes
    // precedence in `handleAccept`'s self-id resolution because the active
    // upstream tunnel is the most authoritative source. Cleared on tunnel
    // close.
    private proxyTunnelSelfCentralNodeId: number | null = null;
    // 10s revalidator timer that re-evaluates the mesh data plane against
    // Docker's current state so `/api/health` and the dashboard banner do
    // not serve stale values after the operator removes or recreates
    // sencho_mesh while Sencho is running.
    private dataPlaneRevalidateTimer?: NodeJS.Timeout;
    // Re-entrancy guard: two ticks of the revalidator can in principle
    // overlap if a Docker inspect takes longer than the cadence. Skip the
    // overlapping tick rather than fire concurrent network inspects.
    private dataPlaneRevalidateInFlight = false;
    // Wall-clock of the last auto-recreate attempt (success or failure).
    // Used by `attemptInPlaceRecreate` to enforce MESH_RECREATE_THROTTLE_MS
    // so a persistent overlap does not spam createNetwork on every tick.
    private lastRecreateAttemptAt = 0;

    private constructor() {
        super();
        this.setMaxListeners(50);
        this.forwarder = new MeshForwarder(this, () => this.senchoIp);
    }

    public static getInstance(): MeshService {
        if (!MeshService.instance) MeshService.instance = new MeshService();
        return MeshService.instance;
    }

    private resolveSelfCentralNodeId(): number {
        const tok = process.env.SENCHO_ENROLL_TOKEN;
        if (tok) {
            try {
                // Extract payload only — signature verification not needed here;
                // we only need the nodeId claim, not auth.
                const [, b64] = tok.split('.');
                const payload = JSON.parse(
                    Buffer.from(b64, 'base64url').toString('utf8'),
                ) as Record<string, unknown>;
                if (typeof payload.nodeId === 'number') return payload.nodeId;
            } catch {
                // Malformed token; fall through to local default.
            }
        }
        return NodeRegistry.getInstance().getDefaultNodeId();
    }

    public async start(): Promise<void> {
        if (this.started) return;
        this.started = true;

        const ptm = PilotTunnelManager.getInstance();
        ptm.on('tunnel-down', (nodeId: number) => this.onTunnelDown(nodeId));
        ptm.on('tunnel-up', (nodeId: number) => {
            this.logActivity({
                source: 'pilot', level: 'info', type: 'tunnel.open',
                nodeId, message: `pilot tunnel up for node ${nodeId}`,
            });
            // Boot regen runs before any pilot tunnel comes up, so any
            // pilot-mode node misses its initial override push. Now that
            // the tunnel is live, retry the regen for this node so its
            // overrides on disk match what central holds. Idempotent:
            // pushOverrideToNode writes the same file every time, and a
            // tunnel reconnect during runtime regenerates harmlessly.
            void this.regenerateOverridesForNode(nodeId).catch((err) => {
                this.logActivity({
                    source: 'mesh', level: 'warn', type: 'forwarder.error',
                    nodeId,
                    message: `tunnel-up regen failed for node ${nodeId}: ${sanitizeForLog((err as Error).message)}`,
                });
            });
        });

        this.selfCentralNodeId = this.resolveSelfCentralNodeId();

        await this.setupMeshNetwork();
        try {
            await this.refreshAliasCache();
        } catch (err) {
            this.logActivity({
                source: 'mesh', level: 'error', type: 'forwarder.error',
                message: `boot refreshAliasCache failed: ${sanitizeForLog((err as Error).message)}`,
            });
        }
        try {
            await this.syncForwarderListeners();
        } catch (err) {
            this.logActivity({
                source: 'mesh', level: 'error', type: 'forwarder.error',
                message: `boot syncForwarderListeners failed: ${sanitizeForLog((err as Error).message)}`,
            });
        }
        await this.regenerateAllOverrides();
        // Proactively dial every mesh-enabled proxy peer so the forward WS
        // (which also carries peer→central reverse traffic) is up before any
        // user request hits it. Fire-and-forget so start() does not block on
        // remote I/O.
        void this.proactiveBridgeFanout();
        this.startBridgeReconcileLoop();
        this.aliasRefreshTimer = setInterval(() => {
            void (async () => {
                try {
                    await this.refreshAliasCache();
                    await this.syncForwarderListeners();
                } catch (err) {
                    console.warn('[MeshService] alias refresh failed:', sanitizeForLog((err as Error).message));
                }
            })();
        }, ALIAS_REFRESH_INTERVAL_MS);
        // Data-plane revalidator: bounds /api/health staleness at
        // DATA_PLANE_REVALIDATE_INTERVAL_MS when the operator removes,
        // recreates, or disconnects Sencho from sencho_mesh at runtime.
        this.dataPlaneRevalidateTimer = setInterval(() => {
            void this.revalidateDataPlane().catch((err) => {
                console.warn(
                    '[MeshService] data plane revalidate failed:',
                    sanitizeForLog((err as Error).message),
                );
            });
        }, DATA_PLANE_REVALIDATE_INTERVAL_MS);

        const dpReason = this.dataPlaneStatus.reason;
        const dataPlane = this.senchoIp ? 'ok' : `unavailable (${dpReason}: ${this.networkSetupError ?? 'unknown'})`;
        const subnetSuffix = this.senchoIp ? `, subnet ${this.meshSubnet}` : '';
        const ipSuffix = this.senchoIp ? `, self attached at ${this.senchoIp}` : '';
        const summaryLevel: MeshActivityLevel = dpReason === 'ok'
            ? 'info'
            : dpReason === 'not_in_docker' ? 'warn' : 'error';
        const summaryMessage = `MeshService started (data plane ${dataPlane}${subnetSuffix}, self nodeId ${this.selfCentralNodeId})`;
        this.logActivity({
            source: 'mesh', level: summaryLevel, type: 'mesh.enable',
            message: summaryMessage,
        });
        // Mirror to console so `docker logs sencho` surfaces the boot state.
        // The activity entry above feeds the Routing tab; this line feeds the
        // operator's `docker logs` workflow. Same content, different surface.
        const consoleLine = `[Mesh] data plane ${dataPlane}${ipSuffix}${subnetSuffix}`;
        if (summaryLevel === 'error') console.error(consoleLine);
        else if (summaryLevel === 'warn') console.warn(consoleLine);
        else console.log(consoleLine);
    }

    public async stop(): Promise<void> {
        if (!this.started) return;
        this.started = false;
        if (this.aliasRefreshTimer) {
            clearInterval(this.aliasRefreshTimer);
            this.aliasRefreshTimer = undefined;
        }
        if (this.dataPlaneRevalidateTimer) {
            clearInterval(this.dataPlaneRevalidateTimer);
            this.dataPlaneRevalidateTimer = undefined;
        }
        this.stopBridgeReconcileLoop();
        await this.forwarder.shutdown();
    }

    /**
     * Walk every mesh-enabled proxy-mode peer and call
     * `MeshProxyTunnelDialer.ensureBridge(nodeId)` on each. The bridge is
     * the persistent bidirectional control-plane channel: central→peer
     * `tcp_open` and peer→central `tcp_open_reverse` both flow over the
     * same WS. Bounded concurrency 4 with a 250 ms stagger; failures are
     * logged and never abort the fan-out. Called both at startup and on
     * every reconcile tick. `ensureBridge` short-circuits on already-open
     * bridges, so steady-state cost is one Map lookup per peer.
     */
    private async proactiveBridgeFanout(): Promise<void> {
        const rows = DatabaseService.getInstance().getDb().prepare(`
            SELECT id FROM nodes
            WHERE type = 'remote' AND mode = 'proxy' AND mesh_enabled = 1
            ORDER BY id
        `).all() as Array<{ id: number }>;

        const queue = rows.map((r) => r.id);
        const dialer = MeshProxyTunnelDialer.getInstance();
        const worker = async (): Promise<void> => {
            for (;;) {
                const nodeId = queue.shift();
                if (nodeId === undefined) return;
                try {
                    await dialer.ensureBridge(nodeId);
                } catch (err) {
                    this.logActivity({
                        source: 'mesh', level: 'warn', type: 'proxy-tunnel.open.fail',
                        nodeId,
                        message: `proxy-tunnel reconcile dial failed: ${sanitizeForLog((err as Error).message)}`,
                        details: { trigger: 'reconcile' },
                    });
                }
                await new Promise((r) => setTimeout(r, 250));
            }
        };
        const workerCount = Math.min(4, Math.max(1, queue.length));
        await Promise.all(Array.from({ length: workerCount }, () => worker()));
    }

    /**
     * Schedule the proxy-tunnel reconcile tick. Interval is overridable via
     * `SENCHO_MESH_RECONCILE_INTERVAL_MS` (default 60_000 ms) so an operator
     * can tune the peer-reboot detection window. Idempotent: a second call
     * is a no-op while the timer is live.
     */
    private startBridgeReconcileLoop(): void {
        if (this.bridgeReconcileTimer) return;
        const raw = process.env.SENCHO_MESH_RECONCILE_INTERVAL_MS;
        const parsed = raw === undefined ? Number.NaN : Number(raw);
        const intervalMs = Number.isFinite(parsed) && parsed >= 1000 ? parsed : 60_000;
        this.bridgeReconcileTimer = setInterval(() => {
            void this.proactiveBridgeFanout().catch((err) => {
                this.logActivity({
                    source: 'mesh', level: 'error', type: 'mesh.reconcile.fail',
                    message: `bridge reconcile threw: ${sanitizeForLog((err as Error).message)}`,
                });
            });
        }, intervalMs);
        this.bridgeReconcileTimer.unref?.();
    }

    private stopBridgeReconcileLoop(): void {
        if (this.bridgeReconcileTimer) {
            clearInterval(this.bridgeReconcileTimer);
            this.bridgeReconcileTimer = undefined;
        }
    }

    public getSenchoIp(): string | null {
        return this.senchoIp;
    }

    public getMeshSubnet(): string {
        return this.meshSubnet;
    }

    public getNetworkSetupError(): string | null {
        return this.networkSetupError;
    }

    /**
     * Typed mirror of `networkSetupError` for consumers that need a
     * discriminator (e.g. `/api/health` and the Routing tab). Always returns
     * a value: `{ ok: true, reason: 'ok' }` once `setupMeshNetwork` completes
     * successfully, otherwise a typed failure shape.
     */
    public getDataPlaneStatus(): MeshDataPlaneStatus {
        return this.dataPlaneStatus;
    }

    /**
     * Single recording path for every mesh-setup failure. Keeps the legacy
     * `networkSetupError` string in sync, sets the typed `dataPlaneStatus`,
     * and emits a `mesh.disable` activity entry. Callers pass `level: 'warn'`
     * for expected conditions (`not_in_docker` in dev mode) and `'error'` for
     * real failures.
     */
    private recordSetupFailure(
        reason: Exclude<MeshDataPlaneReason, 'ok' | 'not_started' | 'not_found'>,
        err: unknown,
        level: MeshActivityLevel,
        // The subnet_invalid path fires before `this.meshSubnet` is assigned,
        // so callers must pass the value they tried explicitly; deriving from
        // the field would silently report DEFAULT_MESH_SUBNET instead of the
        // bad CIDR the operator actually configured.
        subnet: string,
    ): void {
        const message = err instanceof Error ? err.message : String(err);
        this.networkSetupError = message;
        this.dataPlaneStatus = { ok: false, reason, message, subnet };
        this.senchoIp = null;
        const sanitized = sanitizeForLog(message);
        this.logActivity({
            source: 'mesh',
            level,
            type: 'mesh.disable',
            message: `mesh data plane unavailable (${reason}): ${sanitized}`,
            details: { reason, subnet },
        });
        // Mirror to console so the failure shows in `docker logs sencho`. The
        // start() summary will also emit a boot line after setupMeshNetwork
        // returns; this per-failure line gives the specific reason + Docker
        // error message for diagnostic purposes.
        const consoleLine = `[Mesh] data plane unavailable (${reason}, subnet ${subnet}): ${sanitized}`;
        if (level === 'warn') console.warn(consoleLine);
        else console.error(consoleLine);
    }

    /**
     * Classify a throw from `ensureMeshNetwork` into a typed reason by matching
     * on the error message. Docker's "pool overlaps with other one on this
     * address space" surfaces as a 500 when another bridge owns the requested
     * CIDR; the subnet-mismatch error is thrown synchronously from
     * `ensureMeshNetwork` itself and contains the literal "exists with subnet".
     */
    private classifyMeshNetworkError(err: unknown): 'subnet_overlap' | 'subnet_mismatch' | 'attach_failed' {
        const m = err instanceof Error ? err.message : String(err);
        if (/overlap/i.test(m)) return 'subnet_overlap';
        if (/exists with subnet/i.test(m)) return 'subnet_mismatch';
        return 'attach_failed';
    }

    /**
     * Classify a throw from `ensureSelfAttached` (after its non-throwing
     * not-in-Docker paths). Docker's "Address already in use" /
     * "no available addresses" come back when another container squats
     * `<network>+2`; anything else is a generic attach failure.
     */
    private classifySelfAttachError(err: unknown): 'ip_in_use' | 'attach_failed' {
        const m = err instanceof Error ? err.message : String(err);
        if (/already in use|no available addresses|address already/i.test(m)) return 'ip_in_use';
        return 'attach_failed';
    }

    /**
     * Idempotent setup of the shared `sencho_mesh` Docker bridge network and
     * Sencho's static attachment to it. Called once at boot before alias
     * cache refresh. Failures here disable mesh routing for the lifetime of
     * the process: with no mesh IP, `ensureStackOverride` short-circuits
     * because there is no address to point user containers at, and
     * `syncForwarderListeners` binds nothing.
     *
     * Skipped entirely when Sencho is not running inside Docker (dev mode,
     * detected by an unset HOSTNAME env var or by the inspect lookup
     * failing). The forwarder is unit-tested directly in that case, since it
     * no longer binds without a resolved mesh address.
     *
     * Three subnet-resolution paths:
     *   1. **Operator-explicit.** `SENCHO_MESH_SUBNET` is set. Use exactly
     *      that subnet; a pre-existing `sencho_mesh` with a different subnet
     *      raises `subnet_mismatch`. Preserves the loud-config-error case.
     *   2. **Adopt-existing.** `SENCHO_MESH_SUBNET` is unset and
     *      `sencho_mesh` already exists on the Docker daemon. Adopt its
     *      subnet (Docker is the source of truth across restarts).
     *   3. **Candidate iteration.** Neither of the above. Walk
     *      `MESH_SUBNET_CANDIDATES` in order; first subnet Docker accepts
     *      wins. If every candidate overlaps an existing network, record
     *      `subnet_overlap` with a message naming every attempted subnet.
     */
    private async setupMeshNetwork(): Promise<void> {
        const envSubnet = process.env.SENCHO_MESH_SUBNET?.trim() || null;

        // Validate the operator-supplied CIDR before any Docker call. An
        // invalid env var is the operator's problem, not the daemon's, and
        // reporting `subnet_invalid` from here means the diagnostic stays
        // accurate even if the daemon is also broken.
        if (envSubnet) {
            try {
                this.senchoIp = getSenchoIpFromSubnet(envSubnet);
                this.meshSubnet = envSubnet;
            } catch (err) {
                this.recordSetupFailure('subnet_invalid', err, 'error', envSubnet);
                return;
            }
        }

        let existingSubnet: { subnet: string; ipRange: string | null } | null;
        try {
            existingSubnet = await this.inspectExistingMeshSubnet();
        } catch (err) {
            // A genuinely broken Docker daemon (404s return null, see
            // `inspectExistingMeshSubnet`). Classify as `attach_failed`;
            // calling create would just hit the same error one layer down.
            this.recordSetupFailure(
                'attach_failed',
                err,
                'error',
                envSubnet ?? DEFAULT_MESH_SUBNET,
            );
            return;
        }

        if (envSubnet) {
            if (existingSubnet && existingSubnet.subnet !== envSubnet) {
                this.recordSetupFailure(
                    'subnet_mismatch',
                    new Error(
                        `${SENCHO_MESH_NETWORK} exists with subnet ${existingSubnet.subnet}, ` +
                        `expected ${envSubnet}. Remove the network or set SENCHO_MESH_SUBNET to match.`,
                    ),
                    'error',
                    envSubnet,
                );
                return;
            }
            if (!existingSubnet) {
                try {
                    await this.createMeshNetwork(envSubnet);
                } catch (err) {
                    // TOCTOU: another process may have created `sencho_mesh`
                    // between our inspect (returned null) and our create
                    // (rejected with 409). Re-inspect; if the existing
                    // subnet matches what the operator requested, treat
                    // this as idempotent success (matches the prior
                    // ensureMeshNetwork 409-then-inspect behavior). Any
                    // other error or a mismatch reverts to the typed
                    // failure path.
                    const dockerErr = err as { statusCode?: number };
                    if (dockerErr?.statusCode === 409) {
                        const raceWinner = await this.inspectExistingMeshSubnet().catch(() => null);
                        if (raceWinner && raceWinner.subnet === envSubnet) {
                            // Adopt the race-winner's network; proceed to attach.
                            // Defer the legacy-reservation check to the shared
                            // helper below so the warn message is identical
                            // regardless of which branch arrived here.
                            existingSubnet = raceWinner;
                        } else if (raceWinner) {
                            this.recordSetupFailure(
                                'subnet_mismatch',
                                new Error(
                                    `${SENCHO_MESH_NETWORK} exists with subnet ${raceWinner.subnet}, ` +
                                    `expected ${envSubnet}. Remove the network or set SENCHO_MESH_SUBNET to match.`,
                                ),
                                'error',
                                envSubnet,
                            );
                            return;
                        } else {
                            this.recordSetupFailure('attach_failed', err, 'error', envSubnet);
                            return;
                        }
                    } else {
                        this.recordSetupFailure(
                            this.classifyMeshNetworkError(err),
                            err,
                            'error',
                            envSubnet,
                        );
                        return;
                    }
                }
            }
        } else if (existingSubnet) {
            try {
                this.senchoIp = getSenchoIpFromSubnet(existingSubnet.subnet);
                this.meshSubnet = existingSubnet.subnet;
            } catch (err) {
                this.recordSetupFailure('subnet_invalid', err, 'error', existingSubnet.subnet);
                return;
            }
        } else {
            const tried: string[] = [];
            let chosen: string | null = null;
            let lastErr: unknown = null;
            for (const candidate of MESH_SUBNET_CANDIDATES) {
                tried.push(candidate);
                try {
                    await this.createMeshNetwork(candidate);
                    chosen = candidate;
                    break;
                } catch (err) {
                    const cls = this.classifyMeshNetworkError(err);
                    if (cls === 'subnet_overlap') {
                        lastErr = err;
                        continue;
                    }
                    // Non-overlap failures (e.g. daemon attach error) are not
                    // helped by trying another candidate; bail with the typed
                    // reason for this candidate. A 409 from another process
                    // racing to create `sencho_mesh` between our inspect and
                    // our create will classify as `attach_failed` here; the
                    // race is rare enough that we accept the bail and let the
                    // next process start adopt the now-existing network.
                    this.recordSetupFailure(cls, err, 'error', candidate);
                    return;
                }
            }
            if (!chosen) {
                this.recordSetupFailure(
                    'subnet_overlap',
                    new Error(
                        `every candidate subnet overlaps an existing Docker network on this host ` +
                        `(tried ${tried.join(', ')}). Set SENCHO_MESH_SUBNET to a free /24 and restart.` +
                        (lastErr instanceof Error ? ` Last error: ${lastErr.message}` : ''),
                    ),
                    'error',
                    tried[tried.length - 1],
                );
                return;
            }
            try {
                this.senchoIp = getSenchoIpFromSubnet(chosen);
                this.meshSubnet = chosen;
            } catch (err) {
                // Hard-coded candidates are well-formed; defensive only.
                this.recordSetupFailure('subnet_invalid', err, 'error', chosen);
                return;
            }
        }

        // Legacy-network advisory: if we adopted an existing `sencho_mesh`
        // (rather than creating a fresh one) AND its IPAM block lacks the
        // upper-half IPRange that biases Docker's auto-allocation away from
        // `<network>+2`, warn the operator that a meshed workload
        // restarting while Sencho is offline can squat that IP (F-13
        // failure mode). The data plane still comes up; the warn is
        // advisory and rides at `level: 'warn'` on the existing
        // `mesh.enable` activity type plus a console mirror so it appears
        // in `docker logs sencho`. Fresh-created networks always carry
        // the bias (see `createMeshNetwork`).
        if (existingSubnet && this.senchoIp) {
            const expectedIpRange = getMeshIpRangeFromSubnet(this.meshSubnet);
            if (existingSubnet.ipRange !== expectedIpRange) {
                this.warnLegacyMeshReservation(existingSubnet.ipRange);
            }
        }

        try {
            await this.ensureSelfAttached();
        } catch (err) {
            this.recordSetupFailure(
                this.classifySelfAttachError(err),
                err,
                'error',
                this.meshSubnet,
            );
            return;
        }

        // `ensureSelfAttached` has non-throwing paths for the not-in-Docker
        // case (HOSTNAME unset / inspect 404). Those paths call
        // `recordSetupFailure` directly and leave `senchoIp` null, so a
        // null here means the data plane is intentionally disabled (dev
        // mode), not that the success path should run.
        if (!this.senchoIp) return;

        this.networkSetupError = null;
        this.dataPlaneStatus = { ok: true, reason: 'ok', message: null, subnet: this.meshSubnet };
    }

    /**
     * Emit the F-13 advisory: the operator is running on a `sencho_mesh`
     * that pre-dates the upper-half IPRange bias, so Docker's auto-
     * allocation can still hand Sencho's `<network>+2` IP to another
     * meshed workload while Sencho is offline. Logged once per process at
     * boot (this is only called from `setupMeshNetwork`, which itself
     * runs once per `start()`). Mirrored to `console.warn` so it appears
     * in `docker logs sencho`.
     */
    private warnLegacyMeshReservation(actualIpRange: string | null): void {
        const expected = this.senchoIp ? getMeshIpRangeFromSubnet(this.meshSubnet) : null;
        const msg = `${SENCHO_MESH_NETWORK} adopted without the upper-half IPAM IPRange `
            + `(expected ${expected ?? 'a constrained IPRange'}); another container can squat ${this.senchoIp} `
            + `while Sencho is offline. To apply the bias: stop every meshed stack, `
            + `run \`docker network rm ${SENCHO_MESH_NETWORK}\`, then restart Sencho.`;
        this.logActivity({
            source: 'mesh',
            level: 'warn',
            type: 'mesh.enable',
            message: msg,
            details: {
                subnet: this.meshSubnet,
                expectedIpRange: expected,
                actualIpRange,
            },
        });
        console.warn(`[Mesh] ${msg}`);
    }

    /**
     * Return the subnet and the IPRange of an existing `sencho_mesh`
     * network, or null if the network does not exist. The `ipRange` field
     * reflects `IPAM.Config[0].IPRange` on the daemon: null when the
     * network pre-dates the upper-half bias or the operator chose not to
     * set one, the configured CIDR otherwise. The adopt-existing path
     * uses this to surface a one-time warn when running on a legacy
     * network that is vulnerable to IP squatting while Sencho is offline.
     * Docker's inspect endpoint surfaces 404 for the missing-network
     * case; any other error is re-raised so the caller can classify it
     * as `attach_failed`.
     */
    private async inspectExistingMeshSubnet(): Promise<
        { subnet: string; ipRange: string | null } | null
    > {
        const dc = DockerController.getInstance(NodeRegistry.getInstance().getDefaultNodeId());
        try {
            const info = await dc.inspectNetwork(SENCHO_MESH_NETWORK) as {
                IPAM?: {
                    Config?: Array<{
                        Subnet?: string;
                        IPRange?: string;
                    }>;
                };
            } | undefined;
            const cfg = info?.IPAM?.Config?.[0];
            if (!cfg?.Subnet) return null;
            return {
                subnet: cfg.Subnet,
                ipRange: cfg.IPRange ?? null,
            };
        } catch (err) {
            const e = err as { statusCode?: number };
            if (e?.statusCode === 404) return null;
            throw err;
        }
    }

    /**
     * Create the `sencho_mesh` bridge network with the given subnet. Throws
     * the raw Dockerode error (including the 500 pool-overlap that
     * `classifyMeshNetworkError` recognises) so callers can decide whether
     * to retry on another candidate or bail.
     *
     * The IPAM block sets `IPRange` to the upper half of the subnet so
     * Docker's auto-allocation pulls from `<network>+128` and up, leaving
     * the lower half (which contains Sencho's static `<network>+2`) free
     * for explicit pins only. This stops a meshed workload that restarts
     * while Sencho is offline from grabbing `.2` by default. Sencho's own
     * attach via `connectContainerToNetwork({ ipv4Address })` still binds
     * `.2` because explicit pins can land anywhere in the subnet, not
     * just inside the IPRange. (Aux-address reservation would also block
     * the IP from auto-allocation, but libnetwork's `RequestAddress`
     * rejects explicit pins to aux-reserved addresses too, which would
     * defeat Sencho's own self-attach — verified against Docker 29.4.3.)
     */
    private async createMeshNetwork(subnet: string): Promise<void> {
        const dc = DockerController.getInstance(NodeRegistry.getInstance().getDefaultNodeId());
        const ipRange = getMeshIpRangeFromSubnet(subnet);
        await dc.createNetwork({
            Name: SENCHO_MESH_NETWORK,
            Driver: 'bridge',
            Attachable: true,
            IPAM: {
                Config: [{
                    Subnet: subnet,
                    IPRange: ipRange,
                }],
            },
            Labels: { 'io.sencho.mesh': 'true' },
        });
    }

    /**
     * Connect Sencho's own container to `sencho_mesh` at the static IP. Uses
     * the `HOSTNAME` env var (which Docker sets to the container's short ID
     * by default) to identify the container, mirroring the
     * SelfUpdateService pattern. Skipped in dev mode where HOSTNAME is
     * the laptop hostname and the inspect lookup would fail.
     */
    private async ensureSelfAttached(): Promise<void> {
        if (!this.senchoIp) return;
        const hostname = process.env.HOSTNAME;
        if (!hostname) {
            this.recordSetupFailure(
                'not_in_docker',
                new Error('HOSTNAME unset; mesh routing disabled (not running in Docker?)'),
                'warn',
                this.meshSubnet,
            );
            return;
        }
        const dc = DockerController.getInstance(NodeRegistry.getInstance().getDefaultNodeId());
        try {
            await dc.connectContainerToNetwork(SENCHO_MESH_NETWORK, hostname, { ipv4Address: this.senchoIp });
        } catch (err) {
            const e = err as { statusCode?: number; message?: string };
            if (e?.statusCode === 404) {
                this.recordSetupFailure(
                    'not_in_docker',
                    new Error('self-container lookup failed (404); mesh routing disabled (not running in Docker?)'),
                    'warn',
                    this.meshSubnet,
                );
                return;
            }
            throw err;
        }
    }

    /**
     * One-shot snapshot of `sencho_mesh`: subnet, IPRange, and the set of
     * attached containers (full ID + Name). Returns `null` when the
     * network does not exist (Docker inspect 404). Used by the
     * revalidator to keep `/api/health` fresh after the operator
     * removes, recreates, or disconnects Sencho from the mesh at
     * runtime. Real daemon errors propagate so the revalidator can
     * preserve the prior status rather than flap it on a single
     * transient.
     */
    private async inspectMeshNetworkSnapshot(): Promise<
        {
            subnet: string;
            ipRange: string | null;
            containers: Array<{ id: string; name: string | null }>;
        } | null
    > {
        const dc = DockerController.getInstance(NodeRegistry.getInstance().getDefaultNodeId());
        try {
            const info = await dc.inspectNetwork(SENCHO_MESH_NETWORK) as {
                IPAM?: { Config?: Array<{ Subnet?: string; IPRange?: string }> };
                Containers?: Record<string, { Name?: string }>;
            } | undefined;
            const cfg = info?.IPAM?.Config?.[0];
            if (!cfg?.Subnet) return null;
            const containers = Object.entries(info?.Containers ?? {}).map(([id, c]) => ({
                id,
                name: c?.Name ?? null,
            }));
            return {
                subnet: cfg.Subnet,
                ipRange: cfg.IPRange ?? null,
                containers,
            };
        } catch (err) {
            const e = err as { statusCode?: number };
            if (e?.statusCode === 404) return null;
            throw err;
        }
    }

    /**
     * Result of the self-attachment check during revalidation:
     *   - `attached`: Sencho's container is in the network's Containers map.
     *   - `detached`: Sencho's identity was determinable AND not present.
     *   - `unknown`: cannot determine (HOSTNAME unset / too short to be a
     *      safe container-ID prefix). Caller preserves prior status.
     */
    private isSelfStillAttached(
        containers: Array<{ id: string; name: string | null }>,
    ): 'attached' | 'detached' | 'unknown' {
        const hostname = process.env.HOSTNAME;
        if (!hostname) return 'unknown';
        // Match either by container Name (operator set `--hostname`, the
        // container's `Name` in the network's Containers map equals that
        // value with a leading `/`) or by full container-ID prefix
        // (Docker's default HOSTNAME is the 12-char short ID; the
        // Containers map keys are the full 64-char IDs).
        //
        // The ID-prefix path is gated by two checks to avoid false
        // positives: HOSTNAME must be all hex (`0-9a-f`) AND at least 12
        // chars. Container IDs are pure hex, so a non-hex HOSTNAME (e.g.
        // operator-set `--hostname sencho`) cannot collide with any
        // container ID regardless of length, and a short hex HOSTNAME
        // (e.g. `--hostname ab`) could match unrelated containers.
        //
        // Network-inspect's `Name` field carries a leading `/`; normalize
        // before comparing against HOSTNAME which never has it.
        const matchByName = (name: string | null): boolean => {
            if (!name) return false;
            const normalized = name.startsWith('/') ? name.slice(1) : name;
            return normalized === hostname;
        };
        const isHexOnly = /^[0-9a-f]+$/.test(hostname);
        const idPrefixUsable = isHexOnly && hostname.length >= 12;
        for (const c of containers) {
            if (matchByName(c.name)) return 'attached';
            if (idPrefixUsable && c.id.startsWith(hostname)) return 'attached';
        }
        // No match.
        // - Non-hex HOSTNAME (e.g. `sencho`, `mynode`): the operator set
        //   it explicitly. It cannot be a container-ID prefix. The Name
        //   path was the only reliable signal and it failed, so we are
        //   detached.
        // - Hex HOSTNAME >= 12 chars: ID-prefix path was run and missed.
        //   Detached.
        // - Hex HOSTNAME < 12 chars (rare, only when an operator passes
        //   `--hostname` with a hex string shorter than 12 chars): we
        //   could not safely ID-prefix-match and Name did not match. We
        //   genuinely do not know; preserve the prior status.
        if (!isHexOnly) return 'detached';
        if (hostname.length >= 12) return 'detached';
        return 'unknown';
    }

    /**
     * Reads the persisted `mesh_auto_recreate` global setting. Defaults to
     * off (`'0'`); only `'1'` enables the auto-recreate behaviour in
     * `attemptInPlaceRecreate`. Wrapped in try/catch so a transient DB
     * failure (e.g. SQLite briefly locked during a backup) cannot crash
     * the revalidator timer; on failure we default to off so a missing
     * read never accidentally triggers a Docker mutation.
     */
    private isMeshAutoRecreateEnabled(): boolean {
        try {
            const settings = DatabaseService.getInstance().getGlobalSettings();
            return settings['mesh_auto_recreate'] === '1';
        } catch (err) {
            console.warn(
                '[MeshService] could not read mesh_auto_recreate setting:',
                sanitizeForLog((err as Error).message),
            );
            return false;
        }
    }

    /**
     * Single transition path for `dataPlaneStatus`. Two-tier semantics:
     *   - Fields (`message`, `subnet`) are always refreshed when they
     *     drift, so `/api/health` never carries stale numbers (e.g. two
     *     consecutive `subnet_mismatch` observations against different
     *     external subnets both show their own remote subnet).
     *   - Activity ring + `console.{log,warn}` mirrors fire only when
     *     the `reason` discriminator actually changes, so the 10s timer
     *     can tick indefinitely on a stable mesh without spamming the
     *     log surface.
     * `networkSetupError` follows the same coherence rule it had before
     * the revalidator landed: cleared on recovery to `ok`, otherwise
     * tracks the typed status's `message`.
     */
    private transitionDataPlane(next: MeshDataPlaneStatus): void {
        const prev = this.dataPlaneStatus;
        const reasonChanged = prev.reason !== next.reason;
        const fieldsChanged =
            reasonChanged ||
            prev.message !== next.message ||
            prev.subnet !== next.subnet ||
            prev.ok !== next.ok;
        if (!fieldsChanged) return;
        this.dataPlaneStatus = next;
        if (next.ok) {
            this.networkSetupError = null;
        } else if (next.message) {
            // Keep the legacy raw-error string in step with the typed
            // discriminator so callers that still read `networkSetupError`
            // (optInStack, applyLocalOverride, regenerateAllOverrides) see
            // the same message the typed status surfaces.
            this.networkSetupError = next.message;
        }
        if (!reasonChanged) return;
        const line = next.ok
            ? `[Mesh] data plane recovered (reason ${prev.reason} -> ${next.reason}, subnet ${next.subnet})`
            : `[Mesh] data plane changed (reason ${prev.reason} -> ${next.reason}, subnet ${next.subnet}): ${next.message ?? 'no detail'}`;
        if (next.ok) console.log(line);
        else console.warn(line);
        this.logActivity({
            source: 'mesh',
            level: next.ok ? 'info' : 'warn',
            type: next.ok ? 'mesh.enable' : 'mesh.disable',
            message: line,
            details: { prevReason: prev.reason, nextReason: next.reason, subnet: next.subnet },
        });
    }

    /**
     * 10s tick body. Reports current Docker reality into
     * `dataPlaneStatus`; never mutates `senchoIp` or `meshSubnet`
     * (those are pinned at boot to keep override files stable). The
     * `mesh_auto_recreate` setting opts into a single bounded
     * recreate-on-the-same-subnet attempt via `attemptInPlaceRecreate`
     * when the network has been removed. Public so unit tests can call
     * it directly without manipulating timers.
     *
     * Short-circuits in states where the truth cannot have changed
     * within this process: `not_started` (boot still in flight),
     * `not_in_docker` (dev mode; HOSTNAME unset for the whole process),
     * and `subnet_invalid` (env config error; resolved only by restart
     * with new env).
     */
    public async revalidateDataPlane(): Promise<void> {
        if (this.dataPlaneRevalidateInFlight) return;
        const reason = this.dataPlaneStatus.reason;
        if (reason === 'not_started' || reason === 'not_in_docker' || reason === 'subnet_invalid') {
            return;
        }
        this.dataPlaneRevalidateInFlight = true;
        try {
            let snapshot: Awaited<ReturnType<typeof this.inspectMeshNetworkSnapshot>>;
            try {
                snapshot = await this.inspectMeshNetworkSnapshot();
            } catch {
                // Transient Docker daemon failure. Preserve current status;
                // next tick retries. Anti-flap by design.
                return;
            }

            if (snapshot === null) {
                // Anti-flap during the auto-recreate throttle window:
                // `attemptInPlaceRecreate` may have just classified the
                // failure (`subnet_overlap`, `ip_in_use`, `attach_failed`).
                // Those reasons are more actionable than the generic
                // `not_found`, and the network is still missing because the
                // recreate could not finish, not because the operator just
                // removed it. Preserve the recreate-failure status until
                // the throttle elapses and the next attempt re-classifies.
                const prev = this.dataPlaneStatus;
                const inThrottleWindow =
                    this.lastRecreateAttemptAt > 0 &&
                    Date.now() - this.lastRecreateAttemptAt < MESH_RECREATE_THROTTLE_MS;
                const isRecreateFailureReason =
                    prev.reason === 'subnet_overlap' ||
                    prev.reason === 'subnet_mismatch' ||
                    prev.reason === 'ip_in_use' ||
                    prev.reason === 'attach_failed';
                if (inThrottleWindow && isRecreateFailureReason) {
                    return;
                }
                this.transitionDataPlane({
                    ok: false,
                    reason: 'not_found',
                    message: `${SENCHO_MESH_NETWORK} is not present on this host. Mesh routing is offline; restart Sencho to recreate the network.`,
                    subnet: this.meshSubnet,
                });
                if (this.isMeshAutoRecreateEnabled()) {
                    await this.attemptInPlaceRecreate();
                }
                return;
            }

            if (this.meshSubnet && snapshot.subnet !== this.meshSubnet) {
                this.transitionDataPlane({
                    ok: false,
                    reason: 'subnet_mismatch',
                    message: `${SENCHO_MESH_NETWORK} now uses ${snapshot.subnet}, Sencho is configured for ${this.meshSubnet}. Restart Sencho to adopt the new subnet.`,
                    subnet: this.meshSubnet,
                });
                return;
            }

            if (this.senchoIp) {
                const attachment = this.isSelfStillAttached(snapshot.containers);
                if (attachment === 'unknown') {
                    // Cannot determine our own identity (HOSTNAME unset or
                    // too short to be a safe ID prefix). Preserve the prior
                    // status; the boot-time `ensureSelfAttached` already
                    // classified the not-in-Docker case.
                    return;
                }
                if (attachment === 'detached') {
                    this.transitionDataPlane({
                        ok: false,
                        reason: 'attach_failed',
                        message: `Sencho is no longer attached to ${SENCHO_MESH_NETWORK}; restart Sencho to re-attach.`,
                        subnet: this.meshSubnet,
                    });
                    return;
                }
            }

            this.transitionDataPlane({
                ok: true,
                reason: 'ok',
                message: null,
                subnet: this.meshSubnet,
            });
        } finally {
            this.dataPlaneRevalidateInFlight = false;
        }
    }

    /**
     * Records a runtime recreate failure WITHOUT clearing `senchoIp`.
     * Distinct from `recordSetupFailure`, which is boot-only and clears
     * the IP as part of the failure-disables-mesh contract. At runtime
     * the boot-resolved IP must survive a transient failure so a later
     * successful attempt can drive `ensureSelfAttached` and re-bind
     * Sencho to the freshly created network. Otherwise the next
     * revalidator tick that observes the new network would skip the
     * attachment check (gated on `this.senchoIp`) and silently report
     * `ok` while Sencho is in fact detached.
     */
    private recordRecreateFailure(
        reason: Exclude<MeshDataPlaneReason, 'ok' | 'not_started' | 'not_found'>,
        err: unknown,
        subnet: string,
    ): void {
        const message = err instanceof Error ? err.message : String(err);
        this.transitionDataPlane({
            ok: false,
            reason,
            message,
            subnet,
        });
    }

    /**
     * Opt-in auto-recreate path. Only invoked from the revalidator when
     * the network was observed missing AND the operator has flipped
     * `mesh_auto_recreate` to `'1'` in Settings -> System. Hard-prefers
     * `this.meshSubnet` (the subnet chosen at boot) and never iterates
     * the candidate list, because changing the chosen subnet here would
     * invalidate every existing `extra_hosts` override on disk and
     * silently break cross-node routing for opted-in stacks. A real
     * overlap on the prior subnet is reported via `subnet_overlap` so
     * the operator can take action.
     *
     * Throttled by MESH_RECREATE_THROTTLE_MS to keep a persistent
     * conflict from spamming the daemon on every 10s tick.
     */
    private async attemptInPlaceRecreate(): Promise<void> {
        const now = Date.now();
        if (now - this.lastRecreateAttemptAt < MESH_RECREATE_THROTTLE_MS) {
            return;
        }
        this.lastRecreateAttemptAt = now;
        // A revalidator-driven recreate is only meaningful when the
        // boot-resolved Sencho IP is known. If `senchoIp` is null,
        // setupMeshNetwork either never ran (impossible: revalidator
        // short-circuits on `not_started`) or recorded a hard failure
        // (`subnet_invalid` / `not_in_docker`, both of which also
        // short-circuit). Defensive bail.
        if (!this.senchoIp) return;
        this.logActivity({
            source: 'mesh',
            level: 'info',
            type: 'mesh.enable',
            message: `attempting auto-recreate of ${SENCHO_MESH_NETWORK} at ${this.meshSubnet}`,
            details: { subnet: this.meshSubnet },
        });
        try {
            await this.createMeshNetwork(this.meshSubnet);
        } catch (err) {
            // Preserve `senchoIp` so a later successful retry (after the
            // throttle elapses + the overlap clears) can re-attach.
            this.recordRecreateFailure(
                this.classifyMeshNetworkError(err),
                err,
                this.meshSubnet,
            );
            return;
        }
        try {
            await this.ensureSelfAttached();
        } catch (err) {
            // Same preservation rationale; the attach can succeed on a
            // later attempt (e.g. when whatever was squatting the IP
            // gets out of the way). The network now exists, so the next
            // revalidator tick will surface the attachment failure
            // honestly through the snapshot path.
            this.recordRecreateFailure(
                this.classifySelfAttachError(err),
                err,
                this.meshSubnet,
            );
            return;
        }
        this.transitionDataPlane({
            ok: true,
            reason: 'ok',
            message: null,
            subnet: this.meshSubnet,
        });
    }

    /**
     * Bind the forwarder's listeners to every alias port across the fleet
     * and release any listeners no longer in the alias set. Called from
     * `start`, after each `refreshAliasCache` tick, and after every
     * opt-in / opt-out / disable so the bound port set follows the DB
     * state.
     *
     * Every meshed node binds every alias port (not just ports it owns)
     * because alias DNS entries resolve to the SOURCE node's Sencho IP, so
     * the source node is where the inbound TCP connection lands.
     * `handleAccept` then dispatches to the same-node fast path or the
     * cross-node bridge based
     * on the resolved alias's owner. Fleet-wide port collisions are
     * blocked at opt-in time (`optInStack` checks `reservedPorts`, which
     * is a superset of the live aliases: it also holds ports claimed by
     * stopped stacks and by nodes that are currently offline), so
     * binding every alias port is unambiguous.
     */
    private async syncForwarderListeners(): Promise<void> {
        const localNodeId = NodeRegistry.getInstance().getDefaultNodeId();
        const wantPorts = new Set<number>(this.aliasByPort.keys());
        const havePorts = new Set(this.forwarder.getListenerPorts());
        for (const port of havePorts) {
            if (!wantPorts.has(port)) {
                await this.forwarder.unlisten(port);
                this.logActivity({
                    source: 'mesh', level: 'info', type: 'forwarder.unlisten',
                    nodeId: localNodeId, message: `forwarder released port ${port}`,
                });
            }
        }
        // Listeners bind to Sencho's mesh IP only; without a working data
        // plane there is nothing safe to bind to, so wait for the next tick.
        if (!this.senchoIp) return;
        for (const port of wantPorts) {
            if (havePorts.has(port)) continue;
            try {
                await this.forwarder.listen(port);
                this.logActivity({
                    source: 'mesh', level: 'info', type: 'forwarder.listen',
                    nodeId: localNodeId, message: `forwarder listening on port ${port}`,
                });
            } catch (err) {
                this.logActivity({
                    source: 'mesh', level: 'error', type: 'forwarder.error',
                    nodeId: localNodeId,
                    message: `forwarder bind failed on port ${port}: ${sanitizeForLog((err as Error).message)}`,
                    details: { port },
                });
            }
        }
    }

    // --- Activity log ---

    public logActivity(event: Omit<MeshActivityEvent, 'ts'>): void {
        const full: MeshActivityEvent = { ts: Date.now(), ...event };
        this.activity.push(full);
        if (this.activity.length > ACTIVITY_BUFFER_SIZE) this.activity.shift();
        for (const listener of this.activityListeners) {
            try { listener(full); } catch { /* ignore */ }
        }
        if (event.alias && event.level === 'error') {
            this.routeErrorMap.set(event.alias, { ts: full.ts, message: event.message });
        }
    }

    /**
     * Developer-mode diagnostic log for the mesh data plane. Off in production
     * by default; gated on the shared `developer_mode` setting via
     * isDebugEnabled(). Each value is run through redactSensitiveText and then
     * sanitizeForLog, so a secret-shaped value (Bearer token, JWT, credentialed
     * URL) is redacted and control characters are stripped before it reaches the
     * log surface, even if a future caller passes one. Safe at per-operation,
     * per-accept (once per new TCP connection), and per-60s-tick cadences; never
     * call it from the per-frame relay loops in openSameNode / openCrossNode.
     */
    private logDiag(message: string, details: Record<string, unknown> = {}): void {
        if (!isDebugEnabled()) return;
        const cleaned = Object.fromEntries(
            Object.entries(details).map(([key, value]) => [key, sanitizeForLog(redactSensitiveText(value))]),
        );
        console.debug(`[Mesh:diag] ${message}`, cleaned);
    }

    public getActivity(filter?: { alias?: string; source?: MeshActivitySource; level?: MeshActivityLevel; limit?: number }): MeshActivityEvent[] {
        let out = this.activity;
        if (filter?.alias) out = out.filter((e) => e.alias === filter.alias);
        if (filter?.source) out = out.filter((e) => e.source === filter.source);
        if (filter?.level) out = out.filter((e) => e.level === filter.level);
        const limit = filter?.limit ?? 200;
        return out.slice(-limit);
    }

    public subscribeActivity(listener: (e: MeshActivityEvent) => void): () => void {
        this.activityListeners.add(listener);
        return () => { this.activityListeners.delete(listener); };
    }

    // --- Opt-in / opt-out ---

    public async optInStack(nodeId: number, stackName: string, actor: string): Promise<void> {
        return this.runMeshNodeMutation(nodeId, () => this.optInStackExclusive(nodeId, stackName, actor));
    }

    private async optInStackExclusive(nodeId: number, stackName: string, actor: string): Promise<void> {
        this.logDiag('opt-in start', { nodeId, stackName, actor });
        const t0 = Date.now();
        if (!isValidStackName(stackName)) {
            throw new MeshError('denied', `invalid stack name: ${stackName}`);
        }
        if (!this.senchoIp) {
            throw new MeshError(
                'denied',
                this.networkSetupError || 'mesh data plane unavailable (mesh network setup did not complete)',
            );
        }
        const db = DatabaseService.getInstance();
        if (db.isMeshStackEnabled(nodeId, stackName)) return;

        const services = await this.inspectStackServices(nodeId, stackName);
        if (services.length === 0) {
            throw new MeshError('no_target', `stack ${stackName} has no running services on this node`);
        }

        const newPorts = new Set<number>();
        for (const svc of services) for (const p of svc.ports) newPorts.add(p);
        if (newPorts.size === 0) {
            throw new MeshError(
                'no_target',
                `stack ${stackName} has no service ports to mesh (every service declared ports: [])`,
            );
        }
        if (newPorts.has(SENCHO_LISTEN_PORT)) {
            throw new MeshError(
                'port_collision',
                `port ${SENCHO_LISTEN_PORT} is reserved for the Sencho API and cannot be used by a meshed service`,
            );
        }
        for (const port of newPorts) {
            const existing = this.reservedPorts.get(port);
            if (existing) {
                throw new MeshError(
                    'port_collision',
                    `port ${port} is already claimed by ${existing.host}`,
                );
            }
        }

        const rowId = db.insertMeshStack(nodeId, stackName, actor);
        try {
            // Seed the new membership from the observation opt-in already
            // made. The refresh below re-inspects, but a Docker failure or a
            // stop in between must not leave the membership with no saved
            // ports and no reservation: the stack was accepted on the strength
            // of that first observation, so it is the snapshot the replay and
            // collision check need from the start. A failure to store it rolls
            // the membership back like any other opt-in failure.
            if (rowId !== null) {
                db.setMeshStackLastKnownServices(
                    rowId,
                    JSON.stringify(services.map(({ service, ports }) => ({ service, ports }))),
                );
            }
            await this.refreshAliasCache();
            await this.syncForwarderListeners();
        } catch (error) {
            db.deleteMeshStack(nodeId, stackName);
            try {
                await this.refreshAliasCache();
                await this.syncForwarderListeners();
            } catch (rollbackError) {
                console.warn('[MeshService] Failed to refresh aliases after opt-in rollback:', sanitizeForLog(getErrorMessage(rollbackError, 'unknown')));
            }
            throw error;
        }

        // Push the just-opted-in stack's override loudly. Explicit target
        // rejection rolls back the row. A remote transport failure is
        // ambiguous because the target may already have committed, so retain
        // authority and let normal regeneration reconcile it.
        try {
            await this.pushOverrideToNode(nodeId, stackName);
        } catch (err) {
            const node = db.getNode(nodeId);
            const explicitlyRejected = node?.type !== 'remote' || err instanceof MeshError;
            if (explicitlyRejected) {
                db.deleteMeshStack(nodeId, stackName);
                await this.refreshAliasCache();
                await this.syncForwarderListeners();
            } else {
                this.logActivity({
                    source: 'mesh', level: 'warn', type: 'forwarder.error',
                    nodeId,
                    message: `mesh override push outcome unknown for ${stackName}; retaining opt-in authority for reconciliation`,
                    details: { stackName },
                });
            }
            throw err;
        }
        // Regenerate every other meshed stack's override across the fleet
        // so they pick up the new alias entry. The just-opted-in stack was
        // already pushed above; skip the (nodeId, stackName) tuple to
        // avoid a duplicate round-trip. Best-effort; per-stack failures
        // surface as forwarder.error activity events.
        await this.regenerateOverridesAcrossFleet(nodeId, stackName);
        // Recompose every previously-meshed container so the new alias
        // actually lands in /etc/hosts. The override file alone is not
        // enough: extra_hosts is read at container creation, so prior
        // containers need to be recreated. Skip the just-opted-in tuple
        // because the explicit triggerRedeploy below already covers it.
        this.cascadeRecomposeAcrossFleet(nodeId, stackName, actor);
        this.triggerRedeploy(nodeId, stackName, actor);

        this.logDiag('opt-in complete', { nodeId, stackName, services: services.length, ms: Date.now() - t0 });
        this.logActivity({
            source: 'mesh', level: 'info', type: 'opt_in',
            nodeId, message: `opt-in ${stackName}`, details: { actor },
        });
        db.insertAuditLog({
            timestamp: Date.now(), username: actor, method: 'POST',
            path: `/api/mesh/nodes/${nodeId}/stacks/${stackName}/opt-in`,
            status_code: 200, node_id: nodeId, ip_address: '127.0.0.1',
            summary: `Sencho Mesh: opted ${stackName} into the mesh`,
        });
    }

    public async optOutStack(nodeId: number, stackName: string, actor: string): Promise<void> {
        return this.runMeshNodeMutation(nodeId, () => this.optOutStackExclusive(nodeId, stackName, actor));
    }

    private async optOutStackExclusive(nodeId: number, stackName: string, actor: string): Promise<void> {
        this.logDiag('opt-out start', { nodeId, stackName, actor });
        if (!isValidStackName(stackName)) {
            throw new MeshError('denied', `invalid stack name: ${stackName}`);
        }
        const db = DatabaseService.getInstance();
        if (!db.isMeshStackEnabled(nodeId, stackName)) return;
        // Remove the override first: a failed removal must leave the opt-in
        // record untouched. Deleting it first and restoring on failure loses
        // the saved services, the actor, the creation time, and the row
        // identity that orders contested-port ownership.
        await this.removeOverrideFromNode(nodeId, stackName);
        db.deleteMeshStack(nodeId, stackName);
        try {
            await this.refreshAliasCache();
            await this.syncForwarderListeners();
        } catch (error) {
            console.warn('[MeshService] Failed to refresh aliases after committed opt-out:', sanitizeForLog(getErrorMessage(error, 'unknown')));
        }
        // The opted-out row is already deleted, so listMeshStacks() will not
        // include it. Walk the remaining fleet-wide rows so every other
        // meshed stack regenerates its override without the dropped alias.
        await this.regenerateOverridesAcrossFleet();
        // Recompose every still-meshed container so the dropped alias
        // exits /etc/hosts. Skip args are absent because the opted-out
        // row is already gone from listMeshStacks; the explicit
        // triggerRedeploy below recomposes the opted-out stack itself
        // (with the override file removed) so its container drops the
        // entries it owned.
        this.cascadeRecomposeAcrossFleet(undefined, undefined, actor);
        this.triggerRedeploy(nodeId, stackName, actor);

        this.logActivity({
            source: 'mesh', level: 'info', type: 'opt_out',
            nodeId, message: `opt-out ${stackName}`, details: { actor },
        });
        db.insertAuditLog({
            timestamp: Date.now(), username: actor, method: 'POST',
            path: `/api/mesh/nodes/${nodeId}/stacks/${stackName}/opt-out`,
            status_code: 200, node_id: nodeId, ip_address: '127.0.0.1',
            summary: `Sencho Mesh: opted ${stackName} out of the mesh`,
        });
    }

    public async enableForNode(nodeId: number): Promise<void> {
        return this.runMeshNodeMutation(nodeId, () => this.enableForNodeExclusive(nodeId));
    }

    private async enableForNodeExclusive(nodeId: number): Promise<void> {
        this.logDiag('enable-for-node', { nodeId });
        DatabaseService.getInstance().setNodeMeshEnabled(nodeId, true);
        this.logActivity({
            source: 'mesh', level: 'info', type: 'mesh.enable',
            nodeId, message: `mesh enabled on node ${nodeId}`,
        });
        // When mesh is enabled on a proxy peer, dial the persistent bridge
        // immediately so the next forward (or peer-initiated reverse)
        // request has the WS already up. Fire-and-forget; failures are
        // logged by the dialer.
        const node = DatabaseService.getInstance().getNode(nodeId);
        if (node && node.type === 'remote' && node.mode === 'proxy') {
            void MeshProxyTunnelDialer.getInstance().ensureBridge(nodeId).catch((err) => {
                console.warn(`[Mesh] proxy-tunnel dial on mesh-enable failed for node ${nodeId}: ${(err as Error).message}`);
            });
        }
    }

    public async disableForNode(
        nodeId: number,
        actor: string = 'system:mesh.disable',
    ): Promise<void> {
        return this.runMeshNodeMutation(nodeId, () => this.disableForNodeExclusive(nodeId, actor));
    }

    private async disableForNodeExclusive(nodeId: number, actor: string): Promise<void> {
        this.logDiag('disable-for-node start', { nodeId, actor });
        const t0 = Date.now();
        const db = DatabaseService.getInstance();
        const stacks = db.listMeshStacks(nodeId);
        // Dispatch DELETE /api/mesh/local-override/:stack for remote nodes
        // (pilot or proxy) so the override file pushed earlier via
        // applyLocalOverride is removed; falls back to local deletion for
        // local nodes. Parallelize per the regenerateOverridesForNode
        // rationale: each remote call is its own HTTP round-trip, so
        // awaiting sequentially turns N stacks into N serialised DELETEs.
        // `allSettled` so a single failure does not abort the others.
        const removals = await Promise.allSettled(
            stacks.map((s) => this.removeOverrideFromNode(nodeId, s.stack_name)),
        );
        const failed: string[] = [];
        const removed: typeof stacks = [];
        removals.forEach((result, index) => {
            const stack = stacks[index];
            if (result.status === 'fulfilled') {
                db.deleteMeshStack(nodeId, stack.stack_name);
                removed.push(stack);
            } else {
                failed.push(stack.stack_name);
            }
        });
        if (failed.length === 0) db.setNodeMeshEnabled(nodeId, false);
        try {
            await this.refreshAliasCache();
            await this.syncForwarderListeners();
        } catch (error) {
            console.warn('[MeshService] Failed to refresh aliases after committed node disable changes:', sanitizeForLog(getErrorMessage(error, 'unknown')));
        }
        // Mirror optOutStack: regenerate every remaining node's override
        // without the dropped aliases, recompose the rest of the fleet so
        // their containers shed the stale extra_hosts, and redeploy the
        // disabled node's own stacks so their containers detach from the
        // sencho_mesh network and lose the alias entries they owned.
        await this.regenerateOverridesAcrossFleet();
        this.cascadeRecomposeAcrossFleet(undefined, undefined, actor);
        for (const s of removed) {
            this.triggerRedeploy(nodeId, s.stack_name, actor);
        }
        if (failed.length > 0) {
            throw new MeshError(
                'push_failed',
                `Could not disable Mesh on node ${nodeId}: override removal failed for ${failed.join(', ')}.`,
            );
        }
        this.logDiag('disable-for-node complete', { nodeId, stacks: stacks.length, ms: Date.now() - t0 });
        this.logActivity({
            source: 'mesh', level: 'info', type: 'mesh.disable',
            nodeId, message: `mesh disabled on node ${nodeId}`,
        });
    }

    private readonly meshNodeMutations = new Map<number, Promise<void>>();

    private async runMeshNodeMutation<T>(nodeId: number, operation: () => Promise<T>): Promise<T> {
        const previous = this.meshNodeMutations.get(nodeId) ?? Promise.resolve();
        let release!: () => void;
        const pending = new Promise<void>((resolve) => {
            release = resolve;
        });
        this.meshNodeMutations.set(nodeId, pending);
        await previous;
        try {
            return await operation();
        } finally {
            release();
            if (this.meshNodeMutations.get(nodeId) === pending) this.meshNodeMutations.delete(nodeId);
        }
    }

    // --- Override file management ---

    /**
     * Whether the stack's Compose commands carry a Mesh override layer, so they
     * name their compose files with `-f` instead of letting Compose discover
     * them: a Mesh row, or on a Pilot node the override central pushed. Reads
     * only; `ensureStackOverride` is what writes the layer.
     */
    public async stackOverrideApplies(nodeId: number, stackName: string): Promise<boolean> {
        if (!isValidStackName(stackName)) return false;
        if (DatabaseService.getInstance().isMeshStackEnabled(nodeId, stackName)) return true;
        return (await this.pilotStackOverride(nodeId, stackName)) !== null;
    }

    /**
     * Pilot nodes intentionally have no mesh_stacks rows (opt-in state lives on
     * central per the C-3 design). Use file-presence as the fallback: if central
     * pushed an override via applyLocalOverride, return that path so
     * ComposeService picks it up on the next deploy.
     */
    private async pilotStackOverride(nodeId: number, stackName: string): Promise<string | null> {
        if (process.env.SENCHO_MODE !== 'pilot') return null;
        const dir = this.overrideDirFor(nodeId);
        const file = path.resolve(dir, `${path.basename(stackName)}.override.yml`);
        if (!isPathWithinBase(file, dir)) return null;
        try {
            await fs.access(file);
            return file;
        } catch {
            return null;
        }
    }

    public async ensureStackOverride(nodeId: number, stackName: string): Promise<string | null> {
        if (!isValidStackName(stackName)) return null;
        const db = DatabaseService.getInstance();
        const dir = this.overrideDirFor(nodeId);
        if (!db.isMeshStackEnabled(nodeId, stackName)) {
            return this.pilotStackOverride(nodeId, stackName);
        }
        if (!this.senchoIp) return null;

        const aliases: MeshAlias[] = Array.from(this.aliasCache.values()).map((a) => ({ host: a.host }));
        const serviceShapes = await this.getDeclaredStackServices(stackName, nodeId);
        const serviceNames = Object.keys(serviceShapes);

        await fs.mkdir(dir, { recursive: true });
        // path.basename mirrors the applyLocalOverride pattern (and is
        // the form CodeQL's path-injection model recognizes).
        const file = path.resolve(dir, `${path.basename(stackName)}.override.yml`);
        if (!isPathWithinBase(file, dir)) return null;

        // Defensive fallback: a deploy that runs `compose down` immediately
        // before `compose up` removes the containers, but the compose file
        // is still on disk so getDeclaredStackServices returns the
        // declared services. The fallback below covers the much narrower
        // case where the compose file itself is unreadable (permission
        // glitch, transient FS error, mid-write rename); in that case
        // keep any existing override rather than overwrite with `services: {}`.
        if (serviceNames.length === 0) {
            const existing = await this.readExistingOverrideServiceNames(dir, stackName);
            if (existing.length > 0) {
                this.logActivity({
                    source: 'mesh', level: 'warn', type: 'mesh.override.preserved',
                    nodeId,
                    message: `mesh override preserved for ${stackName}: declared services unreadable, keeping ${existing.length} existing entries`,
                    details: { stackName, preservedServices: existing },
                });
                return file;
            }
        }

        const yaml = generateOverrideYaml({
            services: serviceNames,
            serviceShapes,
            aliases,
            senchoIp: this.senchoIp,
        });
        await fs.writeFile(file, yaml, 'utf8');
        return file;
    }

    /**
     * Render and write a mesh override on the LOCAL node's filesystem from
     * a fleet-wide alias list supplied by central. The pilot looks up its
     * own service names and uses its own static IP, so each node's
     * override resolves alias hostnames to that node's local Sencho.
     * This is critical because each node has its own `sencho_mesh`
     * network with its own subnet. Returns the absolute path on success
     * or null if path validation rejects the input.
     */
    public async applyLocalOverride(
        stackName: string,
        aliases: MeshAlias[],
        portAliases?: MeshGlobalAlias[],
    ): Promise<string | null> {
        if (!isValidStackName(stackName)) return null;
        const senchoIp = this.senchoIp;
        if (!senchoIp) {
            throw new MeshError(
                'push_failed',
                this.networkSetupError || 'mesh data plane unavailable on this node',
            );
        }
        const localNodeId = NodeRegistry.getInstance().getDefaultNodeId();
        const lock = await StackOpLockService.getInstance().runExclusive(
            localNodeId,
            stackName,
            'deploy',
            'system:mesh.override',
            () => this.applyLocalOverrideExclusive(localNodeId, stackName, aliases, senchoIp, portAliases),
        );
        if (!lock.ran) {
            throw new MeshError(
                'push_failed',
                `Cannot apply Mesh override for "${stackName}": another operation (${lock.existing.action}) is already in progress.`,
            );
        }
        return lock.result;
    }

    private async applyLocalOverrideExclusive(
        localNodeId: number,
        stackName: string,
        aliases: MeshAlias[],
        senchoIp: string,
        portAliases?: MeshGlobalAlias[],
    ): Promise<string | null> {
        const serviceShapes = await this.getDeclaredStackServices(stackName, localNodeId);
        const serviceNames = Object.keys(serviceShapes);

        const dir = this.overrideDirFor(localNodeId);
        await fs.mkdir(dir, { recursive: true });
        // path.basename strips any directory component as defense-in-depth
        // on top of isValidStackName + isPathWithinBase. Recognized by
        // CodeQL's path-injection model.
        const file = path.resolve(dir, `${path.basename(stackName)}.override.yml`);
        if (!isPathWithinBase(file, dir)) return null;

        // Defensive fallback (mirror of ensureStackOverride): keep any
        // existing override when the compose file is transiently
        // unreadable. The remote that pushed this update will retry on
        // its next regen tick, so a one-shot read failure should not
        // wipe out a working override.
        if (serviceNames.length === 0) {
            const existing = await this.readExistingOverrideServiceNames(dir, stackName);
            if (existing.length > 0) {
                this.logActivity({
                    source: 'mesh', level: 'warn', type: 'mesh.override.preserved',
                    nodeId: localNodeId,
                    message: `mesh override preserved for ${stackName}: declared services unreadable, keeping ${existing.length} existing entries`,
                    details: { stackName, preservedServices: existing },
                });
                this.recordLocalOverrideIntent(localNodeId, stackName);
                return file;
            }
        }

        const yaml = generateOverrideYaml({
            services: serviceNames,
            serviceShapes,
            aliases,
            senchoIp,
        });
        const previousYaml = await this.readOverrideContent(file);
        await this.writeOverrideAtomically(file, yaml);
        try {
            this.recordLocalOverrideIntent(localNodeId, stackName);
        } catch (error) {
            await this.restoreOverrideAfterAuthorityFailure(file, previousYaml);
            throw error;
        }
        if (portAliases && portAliases.length > 0) {
            this.pilotAliasOverlay.set(stackName, portAliases);
            try {
                await this.refreshAliasCache();
                await this.syncForwarderListeners();
            } catch (error) {
                console.warn('[MeshService] Failed to refresh aliases after committed override apply:', sanitizeForLog(getErrorMessage(error, 'unknown')));
            }
        }
        return file;
    }

    /**
     * Delete a previously applied local override (mirror of
     * `applyLocalOverride`). Used by central when a stack is opted out.
     */
    public async removeLocalOverride(stackName: string): Promise<void> {
        if (!isValidStackName(stackName)) return;
        const localNodeId = NodeRegistry.getInstance().getDefaultNodeId();
        const lock = await StackOpLockService.getInstance().runExclusive(
            localNodeId,
            stackName,
            'deploy',
            'system:mesh.override',
            () => this.removeLocalOverrideExclusive(localNodeId, stackName),
        );
        if (!lock.ran) {
            throw new MeshError(
                'push_failed',
                `Cannot remove Mesh override for "${stackName}": another operation (${lock.existing.action}) is already in progress.`,
            );
        }
    }

    private async removeLocalOverrideExclusive(localNodeId: number, stackName: string): Promise<void> {
        const dir = this.overrideDirFor(localNodeId);
        const file = path.resolve(dir, `${path.basename(stackName)}.override.yml`);
        if (!isPathWithinBase(file, dir)) return;
        const db = DatabaseService.getInstance();
        const hadIntent = db.isMeshStackEnabled(localNodeId, stackName);
        // Unlink first. A failed unlink keeps the record, including its saved
        // services and row identity; deleting it first and reinserting on
        // failure would silently reset both.
        try {
            await fs.unlink(file);
        } catch (error) {
            if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
        }
        if (hadIntent) db.deleteMeshStack(localNodeId, stackName);
        if (this.pilotAliasOverlay.delete(stackName)) {
            try {
                await this.refreshAliasCache();
                await this.syncForwarderListeners();
            } catch (error) {
                console.warn('[MeshService] Failed to refresh aliases after committed override removal:', sanitizeForLog(getErrorMessage(error, 'unknown')));
            }
        }
    }

    private async writeOverrideAtomically(file: string, yaml: string): Promise<void> {
        const dir = path.dirname(file);
        const tempFile = path.resolve(dir, `.${path.basename(file)}.${randomUUID()}.tmp`);
        if (!isPathWithinBase(tempFile, dir)) throw new Error('Invalid Mesh override temporary path');

        let handle: Awaited<ReturnType<typeof fs.open>> | null = null;
        try {
            handle = await fs.open(tempFile, 'wx');
            await handle.writeFile(yaml, 'utf8');
            await handle.sync();
            await handle.close();
            handle = null;
            await fs.rename(tempFile, file);
        } catch (error) {
            if (handle) {
                try { await handle.close(); } catch (closeError) {
                    console.warn('[MeshService] Failed to close temporary override:', sanitizeForLog(getErrorMessage(closeError, 'unknown')));
                }
            }
            try {
                await fs.unlink(tempFile);
            } catch (cleanupError) {
                if (!(cleanupError instanceof Error && 'code' in cleanupError && cleanupError.code === 'ENOENT')) {
                    console.warn('[MeshService] Failed to clean up temporary override:', sanitizeForLog(getErrorMessage(cleanupError, 'unknown')));
                }
            }
            throw error;
        }
    }

    private async readOverrideContent(file: string): Promise<string | null> {
        try {
            return await fs.readFile(file, 'utf8');
        } catch (error) {
            if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return null;
            throw error;
        }
    }

    private async restoreOverrideAfterAuthorityFailure(file: string, previousYaml: string | null): Promise<void> {
        try {
            if (previousYaml === null) {
                await fs.unlink(file);
            } else {
                await this.writeOverrideAtomically(file, previousYaml);
            }
        } catch (error) {
            if (previousYaml === null && error instanceof Error && 'code' in error && error.code === 'ENOENT') return;
            console.warn('[MeshService] Failed to restore override after authority error:', sanitizeForLog(getErrorMessage(error, 'unknown')));
        }
    }

    private async removeStackOverride(nodeId: number, stackName: string): Promise<void> {
        if (!isValidStackName(stackName)) return;
        const dir = this.overrideDirFor(nodeId);
        const file = path.resolve(dir, `${path.basename(stackName)}.override.yml`);
        if (!isPathWithinBase(file, dir)) return;
        try {
            await fs.unlink(file);
        } catch (error) {
            if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
        }
    }

    private overrideDirFor(nodeId: number): string {
        const dataDir = process.env.DATA_DIR || '/app/data';
        return path.join(dataDir, 'mesh', 'overrides', String(nodeId));
    }

    private recordLocalOverrideIntent(nodeId: number, stackName: string): void {
        if (process.env.SENCHO_MODE === 'pilot') return;
        const db = DatabaseService.getInstance();
        if (db.isMeshStackEnabled(nodeId, stackName)) return;
        db.insertMeshStack(nodeId, stackName, null);
    }

    private async regenerateOverridesForNode(nodeId: number, skipStack?: string): Promise<void> {
        const db = DatabaseService.getInstance();
        const stacks = db.listMeshStacks(nodeId);
        // Push all overrides in parallel: each remote-node call is its own
        // HTTP round-trip, so awaiting sequentially turns N stacks into N
        // serialised PUTs. `allSettled` so a single failure does not abort
        // the others.
        await Promise.allSettled(
            stacks
                .filter((s) => s.stack_name !== skipStack)
                .map(async (s) => {
                    try {
                        await this.pushOverrideToNode(nodeId, s.stack_name);
                    } catch (err) {
                        console.warn('[MeshService] override push failed:', sanitizeForLog((err as Error).message));
                    }
                }),
        );
    }

    /**
     * Walk every `mesh_stacks` row across the fleet and re-push each override.
     * Called from optInStack / optOutStack so a new or removed alias
     * propagates to every meshed node's override file in one pass, not just
     * the node whose row changed. Best-effort: per-stack failures emit a
     * forwarder.error activity event and the other nodes still get
     * regenerated. An offline remote node leaves stale overrides until the
     * next opt-in / opt-out, the next tunnel reconnect, or a manual
     * `POST /api/mesh/regen-overrides`.
     */
    private async regenerateOverridesAcrossFleet(
        skipNodeId?: number,
        skipStack?: string,
    ): Promise<void> {
        const db = DatabaseService.getInstance();
        const stacks = db.listMeshStacks();
        await Promise.allSettled(
            stacks
                .filter((s) => !(s.node_id === skipNodeId && s.stack_name === skipStack))
                .map(async (s) => {
                    try {
                        await this.pushOverrideToNode(s.node_id, s.stack_name);
                    } catch (err) {
                        const message = sanitizeForLog((err as Error).message);
                        this.logActivity({
                            source: 'mesh', level: 'warn', type: 'forwarder.error',
                            nodeId: s.node_id,
                            message: `cascade override push failed for ${s.stack_name}: ${message}`,
                            details: { stackName: s.stack_name },
                        });
                    }
                }),
        );
    }

    /**
     * Walk every `mesh_stacks` row across the fleet and fire a redeploy for
     * each, skipping the (skipNodeId, skipStack) tuple. Called from
     * optInStack / optOutStack after `regenerateOverridesAcrossFleet` so
     * previously-meshed containers actually pick up the new or removed
     * alias entries in `/etc/hosts`. Without this, override `.yml` files on
     * disk reflect the new alias set but the running containers still hold
     * the alias set they had at last compose, so cross-stack DNS silently
     * fails until an operator redeploys every prior stack by hand.
     *
     * Each `triggerRedeploy` call is fire-and-forget. Local stacks route
     * through `ComposeService.deployStack`, remote stacks through
     * `POST /api/stacks/:name/deploy` via the proxy chain. Failures land in
     * the mesh activity ring buffer and the audit log, so one slow or
     * offline peer cannot block other targets.
     *
     * This is intentionally not invoked from `regenerateAllOverrides`
     * (boot and manual `/regen-overrides`). A Sencho restart must not
     * force a fleet-wide recompose of every meshed stack; the override
     * files alone are sufficient there.
     *
     * Pacing: the cascade fans out in parallel. For the v1 mesh-stack
     * counts (single-digit to low teens per host) this is fine; Docker's
     * daemon serializes the contention that matters. If real-world fleets
     * routinely exceed ~20 meshed stacks on one host, swap the loop for a
     * `p-limit(4)` semaphore keyed on `node_id` (no test rewiring needed).
     */
    private cascadeRecomposeAcrossFleet(
        skipNodeId: number | undefined,
        skipStack: string | undefined,
        actor: string,
    ): void {
        const db = DatabaseService.getInstance();
        const targets = db.listMeshStacks().filter(
            (s) => !(s.node_id === skipNodeId && s.stack_name === skipStack),
        );
        if (targets.length === 0) return;

        for (const t of targets) {
            this.triggerRedeploy(t.node_id, t.stack_name, actor);
        }

        const nodeIds = new Set(targets.map((t) => t.node_id));
        const skippedNote = skipNodeId !== undefined && skipStack !== undefined
            ? ` (skipped ${skipStack} on node ${skipNodeId})`
            : '';
        this.logActivity({
            source: 'mesh', level: 'info', type: 'mesh.enable',
            message: `mesh cascade recompose: ${targets.length} stack${targets.length === 1 ? '' : 's'} across ${nodeIds.size} node${nodeIds.size === 1 ? '' : 's'}${skippedNote}`,
            details: {
                cascadeRecomposes: targets.length,
                nodeCount: nodeIds.size,
                skipNodeId: skipNodeId ?? null,
                skipStack: skipStack ?? null,
            },
        });
    }

    /**
     * Walk every `mesh_stacks` row across the fleet and re-push each override
     * to its owning node. Called once at boot so on-disk override files
     * survive a Sencho restart even if they were lost (image rebuild, volume
     * reset, manual cleanup). Also exposed as `POST /api/mesh/regen-overrides`
     * so an operator can rerun it after fixing a remote node that was offline
     * at boot. Best-effort: failures are logged per-stack and other nodes
     * still get regenerated. An offline remote node leaves stale overrides
     * until the next opt-in / opt-out on that node, or the next manual rerun.
     */
    public async regenerateAllOverrides(): Promise<MeshRegenSummary> {
        if (!this.senchoIp) {
            const reason = this.networkSetupError ?? 'mesh data plane unavailable';
            this.logActivity({
                source: 'mesh', level: 'warn', type: 'mesh.disable',
                message: `mesh override regen skipped: data plane unavailable (${sanitizeForLog(reason)})`,
            });
            return { regenerated: 0, failures: [], skipped: true, reason };
        }
        const db = DatabaseService.getInstance();
        const stacks = db.listMeshStacks();
        const failures: MeshRegenFailure[] = [];
        await Promise.allSettled(
            stacks.map(async (s) => {
                try {
                    await this.pushOverrideToNode(s.node_id, s.stack_name);
                } catch (err) {
                    const message = sanitizeForLog((err as Error).message);
                    failures.push({ nodeId: s.node_id, stackName: s.stack_name, message });
                    this.logActivity({
                        source: 'mesh', level: 'warn', type: 'forwarder.error',
                        nodeId: s.node_id,
                        message: `mesh override regen failed for ${s.stack_name}: ${message}`,
                        details: { stackName: s.stack_name },
                    });
                }
            }),
        );
        const succeeded = stacks.length - failures.length;
        const failedNodeIds = Array.from(new Set(failures.map((f) => f.nodeId))).sort((a, b) => a - b);
        this.logActivity({
            source: 'mesh', level: failures.length === 0 ? 'info' : 'warn', type: 'mesh.enable',
            message: `mesh override regen complete: ${succeeded} succeeded, ${failures.length} failed across ${failedNodeIds.length} node(s)`,
            details: { succeeded, failed: failures.length, failedNodeIds },
        });
        return { regenerated: succeeded, failures, skipped: false };
    }

    // --- Alias aggregation ---

    /**
     * Re-derive the alias, port, and reservation caches from every opted-in
     * stack, and persist the snapshots the replay needs. Resolves only once a
     * refresh that started no earlier than this call has published: a caller
     * goes on to write overrides from `aliasCache`, so it must not resume
     * while the cache still describes the world from before its mutation.
     * A call that a newer one supersedes shares that newer call's outcome,
     * including its failure: nothing was published for it, so the caller must
     * not carry on as if the cache were current.
     */
    public refreshAliasCache(): Promise<void> {
        // The generation and the latest run are set in the same turn, before
        // anything in the run can throw, so a failing run is still the newest
        // one and the runs it supersedes wait for it.
        const generation = ++this.refreshGeneration;
        const run = this.runAliasRefresh(generation);
        this.latestAliasRefresh = run;
        return run;
    }

    private async runAliasRefresh(generation: number): Promise<void> {
        const t0 = Date.now();
        const db = DatabaseService.getInstance();
        const next = new Map<string, MeshGlobalAlias>();
        const portMap = new Map<number, MeshGlobalAlias>();
        // A refresh that started earlier can finish later, and its answer then
        // describes an older state of the world. The generation records the
        // start order so a superseded run can be dropped before it persists or
        // publishes.
        const stacks = db.listMeshStacks();

        // Inspect all stacks in parallel; each remote-node lookup involves an
        // HTTP fetch with its own 5 s AbortSignal. Sequential awaiting would
        // let one slow node stall the whole refresh, which is on a 60 s loop.
        //
        // A node that cannot be reached keeps its last known services: its
        // aliases stay in every override (so a redeploy elsewhere does not
        // drop its hostnames) and its ports stay reserved (so no other stack
        // can claim them while it is away). A stack that is reachable but
        // stopped publishes no aliases, yet keeps its ports reserved.
        const reserved = new Map<number, MeshGlobalAlias>();
        const inspections = await Promise.allSettled(
            stacks.map(async (row) => {
                const node = db.getNode(row.node_id);
                if (!node) return null;
                const reach = { reachable: true };
                const live = await this.inspectStackServices(row.node_id, row.stack_name, reach);
                const { reachable } = reach;
                const lastKnown = parseLastKnownServices(this.savedSnapshotOf(row));
                // Docker reports no port bindings for a stopped container, and
                // a container that is mid-removal is absent from the inventory
                // entirely. Neither is evidence that the stack no longer
                // claims the port, so the saved claim carries forward unless
                // the stack's Compose declaration no longer names the service.
                // A fully stopped stack still has a declaration worth reading,
                // and an exited container can outlive its service's removal.
                // Read it whenever a saved claim cannot be settled from the
                // observation alone, so a running stack with nothing to
                // release pays no extra round trip.
                const needsDeclaration = reachable && lastKnown.some((svc) => {
                    if (svc.ports.length === 0) return false;
                    const observed = live.find((candidate) => candidate.service === svc.service);
                    return !observed || (observed.ports.length === 0 && observed.running !== true);
                });
                const declared = needsDeclaration
                    ? await this.inspectDeclaredServices(row.node_id, row.stack_name)
                    : null;
                const resolved = mergeObservedServices(live, lastKnown, declared);
                // Only an observation that reached the node rewrites the
                // snapshot, and a stopped stack rewrites it only when the
                // declaration was readable enough to reconcile.
                const snapshot = reachable && (live.length > 0 || declared !== null)
                    ? JSON.stringify(resolved)
                    : null;
                const services = reachable ? live : lastKnown;
                return { row, node, services, reservedServices: resolved, snapshot };
            }),
        );
        // Nothing between this check and the cache assignments below awaits,
        // so a newer refresh either started before this block and wins, or
        // starts after it and is ordered behind it. A superseded run leaves
        // both the database and the caches untouched, and hands its caller the
        // newer run's outcome. That run read the membership after this one
        // began, so it includes whatever the caller changed before asking. The
        // newest run is never superseded, so the chain of waits ends and never
        // loops back to itself.
        if (generation !== this.refreshGeneration) {
            this.logDiag('alias cache refresh superseded', { stacks: stacks.length, ms: Date.now() - t0 });
            await this.latestAliasRefresh;
            return;
        }
        const liveRowIds = new Set(stacks.map((row) => row.id));
        for (const id of this.unpersistedSnapshots.keys()) {
            if (!liveRowIds.has(id)) this.unpersistedSnapshots.delete(id);
        }
        for (let index = 0; index < inspections.length; index += 1) {
            const result = inspections[index];
            const row = stacks[index];
            let node: NonNullable<ReturnType<typeof db.getNode>>;
            let services: MeshStackService[];
            let reservedServices: MeshStackService[];
            let snapshot: string | null;
            if (result.status === 'fulfilled' && result.value) {
                ({ node, services, reservedServices, snapshot } = result.value);
            } else {
                // A rejected inspection is a failure to observe, exactly like an
                // unreachable node. Replaying the saved snapshot keeps this
                // stack's hostnames and reservations for the tick instead of
                // dropping them because of one unexpected throw.
                const savedNode = db.getNode(row.node_id);
                if (!savedNode) continue;
                node = savedNode;
                console.warn(
                    `[MeshService] alias refresh inspection failed for ${sanitizeForLog(row.stack_name)}; replaying saved services`,
                );
                services = parseLastKnownServices(this.savedSnapshotOf(row));
                reservedServices = services;
                snapshot = null;
            }
            // A snapshot an earlier tick could not store is tried again here,
            // including on a tick that observed nothing, so the database
            // catches up as soon as it can write.
            const toStore = snapshot ?? this.unpersistedSnapshots.get(row.id) ?? null;
            if (toStore !== null && toStore !== row.last_known_services) {
                try {
                    db.setMeshStackLastKnownServices(row.id, toStore);
                    this.unpersistedSnapshots.delete(row.id);
                } catch (err) {
                    const firstFailure = !this.unpersistedSnapshots.has(row.id);
                    this.unpersistedSnapshots.set(row.id, toStore);
                    console.warn('[MeshService] failed to persist last known mesh services:', sanitizeForLog((err as Error).message));
                    // Once per failing stretch, not once per 60 s tick.
                    if (firstFailure) {
                        this.logActivity({
                            source: 'mesh', level: 'warn', type: 'forwarder.error',
                            nodeId: row.node_id,
                            message: `could not save the last known services of ${row.stack_name}; they are kept in memory and lost on restart`,
                            details: { stackName: row.stack_name },
                        });
                    }
                }
            } else if (toStore !== null) {
                this.unpersistedSnapshots.delete(row.id);
            }
            for (const svc of reservedServices) {
                for (const port of svc.ports) {
                    if (reserved.has(port)) continue;
                    reserved.set(port, {
                        host: `${svc.service}.${row.stack_name}.${node.name}.sencho`,
                        nodeId: row.node_id,
                        nodeName: node.name,
                        stackName: row.stack_name,
                        serviceName: svc.service,
                        port,
                    });
                }
            }
            for (const svc of services) {
                const host = `${svc.service}.${row.stack_name}.${node.name}.sencho`;
                for (const port of svc.ports) {
                    const alias: MeshGlobalAlias = {
                        host,
                        nodeId: row.node_id,
                        nodeName: node.name,
                        stackName: row.stack_name,
                        serviceName: svc.service,
                        port,
                    };
                    next.set(host, alias);
                    if (!portMap.has(port)) portMap.set(port, alias);
                }
            }
        }
        // Merge pilot overlay. Invariant: on central, pilotAliasOverlay is
        // always empty (DB is authoritative); on pilots, db.listMeshStacks()
        // returns empty (C-3), so the two populations are mutually exclusive
        // and the first-write-wins portMap policy is safe.
        for (const overlayAliases of this.pilotAliasOverlay.values()) {
            for (const alias of overlayAliases) {
                next.set(alias.host, alias);
                if (!portMap.has(alias.port)) portMap.set(alias.port, alias);
            }
        }
        // A live alias is the routable owner, so it takes ownership back from
        // a stopped stack that is only holding the port on last-known
        // services. Without this a port collision error would name a stopped
        // stack while inbound traffic actually goes to the live one.
        for (const [port, alias] of portMap) {
            reserved.set(port, alias);
        }
        this.aliasCache = next;
        this.aliasByPort = portMap;
        this.reservedPorts = reserved;
        this.logDiag('alias cache refreshed', {
            stacks: stacks.length,
            aliases: next.size,
            ports: portMap.size,
            ms: Date.now() - t0,
        });
    }

    /** The snapshot a replay starts from: the newest one computed, stored or not. */
    private savedSnapshotOf(row: { id: number; last_known_services?: string | null }): string | null | undefined {
        return this.unpersistedSnapshots.get(row.id) ?? row.last_known_services;
    }

    public async listAliases(): Promise<MeshGlobalAlias[]> {
        return Array.from(this.aliasCache.values());
    }

    /**
     * Resolve the compose file(s) that define a stack, relative to the
     * node's compose base dir. For a multi-file Git stack this is every
     * materialized file, so a service or a `network_mode` declared only in
     * an override file is still seen. Single-file stacks resolve the one
     * compose file. Each entry passes `isValidRelativeStackPath` before the
     * caller joins it onto the base dir.
     */
    private async resolveStackComposeFiles(fsSvc: FileSystemService, stackName: string): Promise<string[]> {
        const spec = DatabaseService.getInstance().getGitSource(stackName)?.applied_deploy_spec;
        const relFiles = spec && spec.files.length > 0
            ? spec.files
            : [await fsSvc.getComposeFilename(stackName)];
        return relFiles.filter((relFile) => relFile !== '' && isValidRelativeStackPath(relFile));
    }

    /**
     * Read the stack's compose file(s) and return each declared service
     * together with its network shape. Used by the override-write paths so a
     * deploy that has just torn containers down still emits a complete
     * services map even though Dockerode briefly returns no containers.
     * Independent of runtime container state, so the override stays correct
     * across the deploy lifecycle.
     *
     * Names and shapes come from one read on purpose: two separate readers
     * would re-read and re-parse every compose file on every write, and a
     * file rewritten between the two reads could pair a service's old name
     * list with its new network shape, producing an override Compose
     * rejects.
     *
     * Returns {} when the compose file is missing, unreadable, or fails to
     * parse. Combined with the defensive fallback in
     * {@link ensureStackOverride} / {@link applyLocalOverride} a transient
     * empty result does not clobber a known-good override.
     *
     * LIMITATION: stacks that pull services in via compose `extends:` or
     * `include:` will not have those external services covered. The
     * top-level YAML.parse is sufficient for the supported compose
     * shapes; if extends/include usage emerges, swap to
     * `docker compose config --services` (subprocess).
     */
    public async getDeclaredStackServices(
        stackName: string,
        nodeId?: number,
    ): Promise<Record<string, MeshServiceNetworkShape>> {
        if (!isValidStackName(stackName)) return {};
        const targetNodeId = nodeId ?? NodeRegistry.getInstance().getDefaultNodeId();
        const shapes: Record<string, MeshServiceNetworkShape> = {};
        try {
            const fsSvc = FileSystemService.getInstance(targetNodeId);
            for (const relFile of await this.resolveStackComposeFiles(fsSvc, stackName)) {
                // Same containment, regular-file, and stability guard the
                // declaration reader uses. One layer that cannot be read as a
                // complete document is skipped rather than parsed as a partial
                // service list.
                let parsed: { services?: Record<string, unknown> } | null;
                try {
                    // merge: true resolves YAML 1.1 merge keys (`<<: *anchor`).
                    // Compose files pull shared service fields in that way, and
                    // without it a service inheriting `network_mode` or
                    // `networks` through an anchor looks like it declares
                    // neither, so the override adds networks and extra_hosts
                    // to a service Compose refuses to start with them.
                    const layer = await fsSvc.readComposeLayer(stackName, relFile);
                    parsed = YAML.parse(layer.content, { merge: true }) as { services?: Record<string, unknown> } | null;
                } catch {
                    // One unreadable layer makes the union partial, and a
                    // partial shape map would rewrite the override without the
                    // services that layer declares. Unknown is the documented
                    // contract, and the caller keeps its existing override.
                    return {};
                }
                const services = parsed?.services && typeof parsed.services === 'object' ? parsed.services : null;
                if (!services) continue;
                // Later files override earlier ones, mirroring Compose's merge.
                for (const [name, raw] of Object.entries(services)) {
                    if (!/^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(name)) continue;
                    const svc = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
                    const prev = shapes[name] ?? { declaresNetworks: false };
                    const networkMode = typeof svc.network_mode === 'string' && svc.network_mode.trim() !== ''
                        ? svc.network_mode.trim()
                        : prev.networkMode;
                    shapes[name] = {
                        declaresNetworks: prev.declaresNetworks || svc.networks != null,
                        ...(networkMode ? { networkMode } : {}),
                    };
                }
            }
        } catch (err) {
            console.warn(
                '[MeshService] getDeclaredStackServices failed:',
                sanitizeForLog((err as Error).message),
            );
        }
        return shapes;
    }

    /**
     * Read the service names the stack's Compose file(s) declare on a node.
     * Returns null when the declaration cannot be established: a missing,
     * unreadable, unsafe, or still-changing file, or one that does not parse.
     * The alias refresh uses this to tell an authored removal from a container
     * that is merely absent for a tick, so "unknown" must not read as "declares
     * nothing".
     */
    private async readDeclaredServiceNames(stackName: string, nodeId: number): Promise<Set<string> | null> {
        if (!isValidStackName(stackName)) return null;
        const fsSvc = FileSystemService.getInstance(nodeId);
        // Each layer is published on its own, so a Git apply or a rollback
        // restore that is moving a service between layers shows a union that
        // misses it until the last layer lands. The declaration is unknown
        // while such an operation is open or was abandoned, and a read that an
        // operation overlapped is discarded. The marker is taken before the
        // file list is resolved: an operation that finished in between would
        // otherwise pair the old list with the new files.
        const setBefore = fsSvc.declarationSetEpoch(stackName);
        if (setBefore === null) {
            this.logDiag('compose declaration set is being rewritten', { stackName });
            return null;
        }
        let relFiles: string[];
        try {
            const spec = DatabaseService.getInstance().getGitSource(stackName)?.applied_deploy_spec;
            // An explicit `-f` list is what Compose loads for a Git multi-file
            // stack, so COMPOSE_FILE does not change it. A discovered chain is
            // replaced by COMPOSE_FILE, which this reader does not follow: the
            // files it would read are not the project's files, so the
            // declaration is unknown rather than partial. The effective-anatomy
            // renderer treats the same condition as unverifiable.
            if (!(spec && spec.files.length > 0) && await composeFileEnvVarSelectsLayers(stackName, nodeId)) {
                return null;
            }
            relFiles = await this.resolveStackComposeFiles(fsSvc, stackName);
            // Compose auto-loads the hand-authored override beside a stack it
            // discovers, so a service declared only there is part of the
            // project and must count as declared. An explicit `-f` list,
            // including a one-file Git spec, suppresses that discovery, so an
            // override Compose does not load must not keep a removed
            // service's claim alive.
            if ((!spec || spec.files.length === 0) && relFiles.length === 1) {
                const override = await fsSvc.getOverrideFilename(stackName);
                if (override && !relFiles.includes(override)) relFiles = [...relFiles, override];
            }
        } catch (err) {
            console.warn('[MeshService] readDeclaredServiceNames failed:', sanitizeForLog((err as Error).message));
            return null;
        }
        if (relFiles.length === 0) return null;
        const names = new Set<string>();
        // Folders other than the stack's own that hold a layer's real file,
        // reached through in-root links. A multi-file write brackets the
        // folder it writes, so the declaration is whole only while none of
        // these folders has a publication open or abandoned.
        const sharedFolders = new Set<string>();
        for (const relFile of relFiles) {
            let parsed: unknown;
            let content: string;
            try {
                // Every layer goes through the canonical containment and
                // regular-file guard. A link out of the compose root, a special
                // file, or a layer that changed mid-read is refused, and a
                // refused layer keeps every saved claim.
                const layer = await fsSvc.readComposeLayer(stackName, relFile);
                // The declaration is the only evidence that releases a saved
                // claim, and a file read from disk cannot say whether its
                // writer has finished: an external save that pauses mid-write
                // looks the same as one that completed, however long it has
                // sat. Only a layer Sencho published whole, by rename, is
                // known to be a finished document. Any other layer keeps every
                // claim.
                if (!layer.publishedBySencho) {
                    this.logDiag('compose declaration layer not published by Sencho', { stackName, relFile });
                    return null;
                }
                if (layer.ownerFolder !== null && layer.ownerFolder !== stackName) {
                    sharedFolders.add(layer.ownerFolder);
                }
                content = layer.content;
                parsed = YAML.parse(content, { merge: true });
            } catch (err) {
                this.logDiag('compose declaration layer unreadable', {
                    stackName,
                    relFile,
                    message: (err as Error).message,
                });
                return null;
            }
            // An empty or comment-only document is a valid no-op Compose
            // layer, so it contributes no names. An explicit null scalar
            // (`null`, `~`) also parses to null but is not a document Compose
            // accepts, so it stays unknown.
            if (parsed === null || parsed === undefined) {
                if (isBlankComposeDocument(content)) continue;
                return null;
            }
            if (!isRecord(parsed)) return null;
            // `include` pulls services in from other files this reader does
            // not follow. The parsed map is then partial, and a partial
            // declaration must not release anything.
            if (parsed.include !== undefined) return null;
            // `services` is optional in an auxiliary layer. A file that only
            // adjusts networks or volumes is valid, and it contributes no
            // service names to the union.
            const declaredServices = parsed.services;
            if (declaredServices === undefined) continue;
            // Anything else is not Compose content. Reading names off an array
            // would treat its indexes as services and release real claims.
            if (!isDeclaredServiceMap(declaredServices)) return null;
            for (const name of Object.keys(declaredServices)) {
                if (/^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(name)) names.add(name);
            }
        }
        if (fsSvc.declarationSetEpoch(stackName) !== setBefore) {
            this.logDiag('compose declaration set changed while it was being read', { stackName });
            return null;
        }
        // The clock check above covers a bracket that opened or closed during
        // the read, and this one a bracket that was already open or abandoned
        // when it began: a shared layer is whole only if its own folder is.
        // A folder name that is not a stack folder cannot hold a bracket.
        for (const folder of sharedFolders) {
            let whole: boolean;
            try {
                whole = fsSvc.declarationSetEpoch(folder) !== null;
            } catch (err) {
                // Only a folder that cannot be a stack folder is exempt. Any
                // other failure leaves the question open, which keeps claims.
                const code = (err as NodeJS.ErrnoException).code;
                if (code !== 'INVALID_STACK_NAME' && code !== 'INVALID_PATH') throw err;
                whole = true;
            }
            if (!whole) {
                this.logDiag('shared compose layer is being rewritten', { stackName, folder });
                return null;
            }
        }
        // A Compose stack declares at least one service. An empty union means
        // no file contributed a readable services map, not that the stack
        // stopped owning everything, so it is unknown rather than a release.
        return names.size > 0 ? names : null;
    }

    /**
     * Declared service names for a stack on THIS Sencho instance. Central
     * reads this over the peer route while reconciling an alias refresh, so it
     * asks the node that owns the compose file rather than guessing.
     */
    public async getLocalDeclaredServiceNames(stackName: string): Promise<string[] | null> {
        const names = await this.readDeclaredServiceNames(stackName, NodeRegistry.getInstance().getDefaultNodeId());
        return names ? Array.from(names) : null;
    }

    /**
     * Ask the owning node which services a stack declares. Local nodes read
     * the compose file directly; remote nodes use the same authenticated peer
     * transport as the live inspection. Returns null when the node cannot
     * answer, which the refresh treats as an unknown declaration and leaves
     * the saved claims alone.
     */
    private async inspectDeclaredServices(nodeId: number, stackName: string): Promise<Set<string> | null> {
        const node = DatabaseService.getInstance().getNode(nodeId);
        if (!node) return null;
        if (node.type !== 'remote') return this.readDeclaredServiceNames(stackName, nodeId);
        try {
            const res = await this.proxyFetch(
                nodeId,
                'GET',
                `/api/mesh/local-declared-services/${encodeURIComponent(stackName)}`,
                undefined,
                5_000,
            );
            if (!res.ok) {
                console.error(`[MeshService] inspectDeclaredServices: HTTP ${res.status} from node ${nodeId} (${sanitizeForLog(node.name)})`);
                return null;
            }
            const body = await res.json() as { declared?: unknown };
            // A Compose project declares at least one service. An empty list
            // is not a valid answer, and treating it as authoritative would
            // free every saved claim on a peer that answered with an empty
            // body. The local route never returns one; this guards the peer
            // response boundary.
            if (
                !Array.isArray(body.declared)
                || body.declared.length === 0
                || !body.declared.every((name): name is string => typeof name === 'string')
            ) {
                console.error(`[MeshService] inspectDeclaredServices: malformed response from node ${nodeId} (${sanitizeForLog(node.name)})`);
                return null;
            }
            return new Set(body.declared);
        } catch (err) {
            if (err instanceof MeshError && (err.code === 'no_target' || err.code === 'push_failed')) {
                console.warn(`[MeshService] inspectDeclaredServices: unreachable node ${nodeId} (${sanitizeForLog(node.name)}): ${err.code}`);
                return null;
            }
            console.error('[MeshService] inspectDeclaredServices failed:', sanitizeForLog((err as Error).message));
            return null;
        }
    }

    /**
     * Parse an existing mesh override file and extract the service names
     * it already lists. Used by the defensive fallback so a transient
     * empty compose-file read does not clobber a known-good override.
     * Takes (dir, stackName) rather than a pre-built filePath so the
     * path-injection sanitizer pattern (path.basename + isPathWithinBase)
     * lives next to the read sink and stays recognizable to CodeQL.
     */
    private async readExistingOverrideServiceNames(dir: string, stackName: string): Promise<string[]> {
        const file = path.resolve(dir, `${path.basename(stackName)}.override.yml`);
        if (!isPathWithinBase(file, dir)) return [];
        try {
            const content = await fs.readFile(file, 'utf8');
            const parsed = YAML.parse(content) as { services?: Record<string, unknown> } | null;
            const services = parsed?.services && typeof parsed.services === 'object' ? parsed.services : null;
            if (!services) return [];
            return Object.keys(services);
        } catch {
            return [];
        }
    }

    /**
     * Inspect a stack and return its running services with the ports they
     * listen on. For the LOCAL Docker daemon only; callers targeting a
     * remote node must use {@link inspectStackServices}, which dispatches
     * via the HTTP proxy to the remote's `/api/mesh/local-services/:stack`.
     */
    public async inspectLocalStackServices(
        stackName: string,
        reach?: { reachable: boolean },
    ): Promise<MeshStackService[]> {
        try {
            const docker = DockerController.getInstance().getDocker();
            const containers = await docker.listContainers({
                all: true,
                filters: { label: [`com.docker.compose.project=${stackName}`] },
            });
            const byService = new Map<string, { ports: Set<number>; running: boolean }>();
            for (const c of containers) {
                const svc = c.Labels?.['com.docker.compose.service'];
                if (!svc) continue;
                const entry = byService.get(svc) ?? { ports: new Set<number>(), running: false };
                // Only a running container holds live port bindings. An exited
                // container can still carry PrivatePort metadata, and reading
                // it as a binding would keep a stopped service's alias
                // published instead of suspending it.
                if (c.State === 'running') {
                    entry.running = true;
                    for (const p of c.Ports || []) {
                        if (p.PrivatePort) entry.ports.add(p.PrivatePort);
                    }
                }
                byService.set(svc, entry);
            }
            return Array.from(byService.entries()).map(([service, entry]) => ({
                service,
                ports: Array.from(entry.ports),
                running: entry.running,
            }));
        } catch (err) {
            console.warn('[MeshService] inspectLocalStackServices failed:', sanitizeForLog((err as Error).message));
            // A failed Docker inspection is not the same as a stopped stack:
            // mark it so the alias refresh keeps the last known services
            // instead of dropping the stack's hostnames on this tick.
            if (reach) reach.reachable = false;
            return [];
        }
    }

    /**
     * Inspect a stack on a (possibly remote) node and return its running
     * services with the ports they listen on. Local nodes hit Dockerode
     * directly; remote nodes (proxy mode and pilot-agent) reach their own
     * Sencho's `/api/mesh/local-services/:stackName` via the existing
     * `NodeRegistry.getProxyTarget` resolution chain because Dockerode is not
     * directly reachable for remote nodes by design.
     *
     * @param reach Optional out-parameter, set to `reachable: false` on every
     *   path that could not determine the stack's live state: an offline
     *   tunnel, a failed fetch, a non-2xx answer, or a failed local Docker
     *   inspection. A node that answers successfully with an empty service
     *   list is the opposite case, a reachable node whose stack is stopped.
     *   The alias refresh keeps the last known services for the former, so
     *   its hostnames survive into other nodes' overrides and its ports stay
     *   claimed, instead of both being dropped on this tick.
     */
    private async inspectStackServices(
        nodeId: number,
        stackName: string,
        reach?: { reachable: boolean },
    ): Promise<MeshStackService[]> {
        const unreachable = (): MeshStackService[] => {
            if (reach) reach.reachable = false;
            return [];
        };
        const node = DatabaseService.getInstance().getNode(nodeId);
        if (!node) return unreachable();
        if (node.type !== 'remote') return this.inspectLocalStackServices(stackName, reach);

        try {
            const res = await this.proxyFetch(
                nodeId,
                'GET',
                `/api/mesh/local-services/${encodeURIComponent(stackName)}`,
                undefined,
                5_000,
            );
            if (!res.ok) {
                console.error(`[MeshService] inspectStackServices: HTTP ${res.status} from node ${nodeId} (${sanitizeForLog(node.name)})`);
                return unreachable();
            }
            const body = await res.json() as { services?: unknown };
            // A peer that cannot answer the question must say so. A missing
            // array or an unreadable entry is not a stopped stack, and reading
            // it as one would drop that stack's aliases for the tick.
            const services = parseRemoteStackServices(body.services);
            if (!services) {
                console.error(`[MeshService] inspectStackServices: malformed response from node ${nodeId} (${sanitizeForLog(node.name)})`);
                return unreachable();
            }
            return services;
        } catch (err) {
            // proxyFetch throws MeshError('no_target') when getProxyTarget
            // returns null (pilot tunnel offline, proxy bridge unreachable)
            // and MeshError('push_failed') on a non-OK HTTP response. Treat
            // both as a soft "no services to report" so the Routing tab does
            // not surface a stack trace for a node that is simply offline.
            if (err instanceof MeshError && (err.code === 'no_target' || err.code === 'push_failed')) {
                console.warn(`[MeshService] inspectStackServices: unreachable node ${nodeId} (${sanitizeForLog(node.name)}): ${err.code}`);
                return unreachable();
            }
            console.error('[MeshService] inspectStackServices remote unreachable:', sanitizeForLog((err as Error).message));
            return unreachable();
        }
    }

    public async listLocalStacks(): Promise<string[]> {
        const localNodeId = NodeRegistry.getInstance().getDefaultNodeId();
        return FileSystemService.getInstance(localNodeId).getStacks();
    }

    /**
     * Local nodes read the filesystem; remote nodes fetch their own
     * Sencho's `/api/mesh/local-stacks` because the remote's compose
     * directory is not visible from central (pilot's filesystem lives
     * on a different host).
     */
    public async listStacksOnNode(nodeId: number): Promise<string[]> {
        const node = DatabaseService.getInstance().getNode(nodeId);
        if (!node) return [];
        if (node.type !== 'remote') return this.listLocalStacks();

        try {
            const res = await this.proxyFetch(nodeId, 'GET', '/api/mesh/local-stacks', undefined, 5_000);
            if (!res.ok) {
                console.error(`[MeshService] listStacksOnNode: HTTP ${res.status} from node ${nodeId} (${sanitizeForLog(node.name)})`);
                return [];
            }
            const body = await res.json() as { stacks?: unknown };
            if (!Array.isArray(body.stacks)) return [];
            return body.stacks.filter((s): s is string => typeof s === 'string');
        } catch (err) {
            if (err instanceof MeshError && err.code === 'no_target') {
                console.warn(`[MeshService] listStacksOnNode: no proxy target for node ${nodeId} (${sanitizeForLog(node.name)})`);
                return [];
            }
            console.error('[MeshService] listStacksOnNode remote unreachable:', sanitizeForLog((err as Error).message));
            return [];
        }
    }

    /**
     * Build a `fetch` against a remote Sencho's API with the bearer token
     * and the proxy tier header in place. Centralizes the header shape so a
     * future addition (license header, audit context) only needs to land in
     * one place.
     *
     * `x-node-id` is deliberately NOT set: callers target the remote
     * Sencho's own routes, which operate against the remote's local node
     * id. The bearer token alone authenticates.
     */
    private async proxyFetch(
        nodeId: number,
        method: 'GET' | 'PUT' | 'POST' | 'DELETE',
        apiPath: string,
        body: unknown,
        timeoutMs: number,
        extraHeaders?: Record<string, string>,
    ): Promise<Response> {
        const target = NodeRegistry.getInstance().getProxyTarget(nodeId);
        if (!target) throw new MeshError('no_target', `no proxy target for node ${nodeId}`);
        const url = `${target.apiUrl.replace(/\/$/, '')}${apiPath}`;
        const headers: Record<string, string> = { ...extraHeaders };
        if (body !== undefined) headers['Content-Type'] = 'application/json';
        if (target.apiToken) headers['Authorization'] = `Bearer ${target.apiToken}`;
        const proxyHeaders = LicenseService.getInstance().getProxyHeaders();
        headers[PROXY_TIER_HEADER] = proxyHeaders.tier;

        let bodyToSend: unknown = body;
        if (method === 'POST' || method === 'PUT') {
            const bodyRecord = body === undefined || body === null
                ? {}
                : (typeof body === 'object' && !Array.isArray(body) ? body as Record<string, unknown> : null);
            if (bodyRecord !== null) {
                const augmented = await prepareOutboundRegistryDeliveryBody({
                    method,
                    apiPath,
                    nodeId,
                    body: bodyRecord,
                });
                if (!augmented.ok) {
                    // push_failed stays the mesh-level classification; the
                    // machine-readable refusal code rides in the message,
                    // which is the only form triggerRedeploy's activity and
                    // audit trail persist.
                    const err = new MeshError(
                        'push_failed',
                        appendRegistryDeliveryCode(augmented.error, augmented.code),
                    );
                    (err as { status?: number }).status = augmented.status;
                    throw err;
                }
                bodyToSend = augmented.body;
            }
        }

        return await safeRemoteFetch(url, {
            method,
            headers,
            body: bodyToSend === undefined ? undefined : JSON.stringify(bodyToSend),
            signal: AbortSignal.timeout(timeoutMs),
        }, target.trustedLoopback);
    }

    /**
     * Place a mesh override for a stack on whichever node owns it:
     *   - local node: regenerates via `ensureStackOverride`, which uses
     *     central's own senchoIp (correct because central is the node
     *     deploying that stack).
     *   - remote node: sends the fleet-wide alias list to the remote's
     *     `PUT /api/mesh/local-override/:stackName`; the remote renders
     *     the YAML using its OWN local senchoIp and writes it under its
     *     own DATA_DIR. This is essential because each node has its own
     *     `sencho_mesh` network and may be configured with a different
     *     SENCHO_MESH_SUBNET, so alias hostnames must always resolve to
     *     the local Sencho IP on the deploying node.
     *
     * Throws on remote push failure so callers (opt-in / opt-out) can abort
     * cleanly rather than silently leaving stale overrides.
     */
    public async pushOverrideToNode(nodeId: number, stackName: string): Promise<void> {
        const node = DatabaseService.getInstance().getNode(nodeId);
        if (!node) throw new MeshError('denied', `unknown node ${nodeId}`);

        if (node.type !== 'remote') {
            await this.ensureStackOverride(nodeId, stackName);
            return;
        }

        const portAliases: MeshGlobalAlias[] = Array.from(this.aliasCache.values());
        const aliases: MeshAlias[] = portAliases.map((a) => ({ host: a.host }));
        const res = await this.proxyFetch(
            nodeId,
            'PUT',
            `/api/mesh/local-override/${encodeURIComponent(stackName)}`,
            { aliases, portAliases },
            5_000,
        );
        if (res.status === 404) {
            throw new MeshError(
                'push_failed',
                `node ${node.name} does not support mesh override push (upgrade required)`,
            );
        }
        if (!res.ok) {
            const message = `HTTP ${res.status} from node ${node.name}`;
            if (res.status >= 400 && res.status < 500) {
                throw new MeshError('push_failed', message);
            }
            throw new Error(message);
        }
    }

    /**
     * Fire-and-forget redeploy of a stack on whichever node owns it. Used
     * by opt-in and opt-out so the new alias entries reach the user
     * containers' /etc/hosts without an operator manually clicking deploy.
     *
     * For local stacks: invokes `ComposeService.deployStack` directly.
     * For remote stacks: HTTP POSTs to `<apiUrl>/api/stacks/:name/deploy`
     * via the same bearer-token pattern the rest of the proxy chain uses.
     *
     * Errors are logged to the mesh activity buffer rather than thrown so
     * the opt-in or opt-out call site can return success quickly. The
     * operator sees the redeploy progress through the existing deploy
     * stream surfaces; if it fails, the activity log records why.
     */
    public triggerRedeploy(nodeId: number, stackName: string, actor: string): void {
        void this.runRedeploy(nodeId, stackName, actor).catch((err) => {
            const reason = sanitizeForLog((err as Error).message);
            this.logActivity({
                source: 'mesh', level: 'error', type: 'forwarder.error',
                nodeId,
                message: `mesh redeploy failed for ${stackName}: ${reason}`,
                details: { actor, stackName },
            });
            // Also drop a durable audit row so an operator who walks away
            // from the toast still has a trail. The activity ring buffer
            // alone gets pruned at 1000 events.
            DatabaseService.getInstance().insertAuditLog({
                timestamp: Date.now(), username: actor, method: 'POST',
                path: `/api/mesh/nodes/${nodeId}/stacks/${stackName}/redeploy`,
                status_code: 500, node_id: nodeId, ip_address: '127.0.0.1',
                summary: `Sencho Mesh: redeploy failed for ${stackName}: ${reason}`,
            });
        });
    }

    private async runRedeploy(nodeId: number, stackName: string, actor: string): Promise<void> {
        const node = DatabaseService.getInstance().getNode(nodeId);
        if (!node) throw new Error(`unknown node ${nodeId}`);

        if (node.type !== 'remote') {
            const policyOptions = buildSystemPolicyGateOptions(actor, {
                auditPath: `/api/mesh/nodes/${nodeId}/stacks/${stackName}/redeploy`,
                // A mesh redeploy is a plain `up` nobody is watching.
                imageSource: 'compose',
                unattended: true,
            });
            const gate = await assertPolicyGateAllows(stackName, nodeId, policyOptions);
            const lock = await StackOpLockService.getInstance().runExclusive(
                nodeId, stackName, 'deploy', 'system',
                () => ComposeService.getInstance(nodeId).deployStack(
                    stackName,
                    undefined,
                    undefined,
                    { source: 'mesh_redeploy', actor: 'system:mesh' },
                    evaluatedDeployCandidateVerification(
                        stackName, nodeId, gate.evaluatedCandidates, policyOptions,
                        gate.pullServices, gate.noPullOnUp,
                    ),
                ),
            );
            if (!lock.ran) {
                throw new Error(`Cannot redeploy "${stackName}": another operation (${lock.existing.action}) is already in progress.`);
            }
            this.logActivity({
                source: 'mesh', level: 'info', type: 'mesh.enable',
                nodeId,
                message: `mesh redeploy ok for ${stackName}`,
                details: { actor, stackName },
            });
            return;
        }

        // Mesh redeploys are bounded by docker compose's own runtime; pick a
        // generous ceiling rather than the 5 s default used for control-plane
        // calls so a slow image pull does not abort the redeploy.
        const res = await this.proxyFetch(
            nodeId,
            'POST',
            `/api/stacks/${encodeURIComponent(stackName)}/deploy`,
            {},
            10 * 60 * 1000,
            deployProvenanceHeaders('mesh_redeploy', 'system:mesh'),
        );
        if (!res.ok) {
            const body = await res.text().catch(() => '');
            throw new Error(`HTTP ${res.status} from node ${node.name}: ${body.slice(0, 256)}`);
        }
        // Confirm the hub's authoritative view before declaring success: the
        // mutation already happened, so a verification problem must not enter
        // the fire-and-forget failure branch and trigger another redeploy.
        const payload = await res.json().catch(() => ({}));
        const verification = await awaitHubPostUpdateVerification({
            nodeId,
            stack: stackName,
            targetResponse: { status: res.status, body: payload },
            caller: 'mesh',
            transport: { recheckRemoteStack: (id, stack, signal) =>
                import('./RemoteImageUpdateService').then(m => m.RemoteImageUpdateService.getInstance().recheckRemoteStack(id, stack, signal, { verification: true })) },
        });
        // Mesh redeploy success is the mutation result alone. The hub recheck
        // status rides along as an activity detail so a failed verification
        // can never flip this fire-and-forget path into the failure branch
        // and queue a second redeploy.
        this.logActivity({
            source: 'mesh', level: 'info', type: 'mesh.enable',
            nodeId,
            message: `mesh redeploy ok for ${stackName}`,
            details: { actor, stackName, verification: verification.status },
        });
    }

    public async removeOverrideFromNode(nodeId: number, stackName: string): Promise<void> {
        const node = DatabaseService.getInstance().getNode(nodeId);
        if (!node) return;

        if (node.type !== 'remote') {
            await this.removeStackOverride(nodeId, stackName);
            return;
        }

        try {
            const response = await this.proxyFetch(
                nodeId,
                'DELETE',
                `/api/mesh/local-override/${encodeURIComponent(stackName)}`,
                undefined,
                5_000,
            );
            if (!response.ok) {
                const body = await response.text().catch(() => '');
                throw new Error(`HTTP ${response.status} from node ${node.name}: ${body.slice(0, 256)}`);
            }
        } catch (err) {
            console.warn('[MeshService] removeOverrideFromNode failed:', sanitizeForLog((err as Error).message));
            throw err;
        }
    }

    // --- Resolution + forwarding ---

    public resolveByLocalPort(port: number): MeshTarget | null {
        const alias = this.aliasByPort.get(port);
        if (!alias) return null;
        return {
            nodeId: alias.nodeId,
            stack: alias.stackName,
            service: alias.serviceName,
            port: alias.port,
            alias: alias.host,
        };
    }

    /**
     * MeshForwarder calls this on every accepted inbound socket. Resolves
     * the alias by destination port, then dispatches to the same-node fast
     * path or the cross-node bridge path.
     */
    public async handleAccept(port: number, src: net.Socket): Promise<void> {
        const target = this.resolveByLocalPort(port);
        if (!target) {
            this.logActivity({
                source: 'mesh', level: 'warn', type: 'route.resolve.denied',
                message: `inbound on port ${port} has no registered alias`,
                details: { port, remoteAddr: src.remoteAddress ?? '' },
            });
            try { src.destroy(); } catch { /* ignore */ }
            return;
        }
        // Resolution order: active proxy-tunnel install > boot-time enroll
        // token > local DB default. The proxy-tunnel value is the most
        // authoritative when present because the upstream central just told
        // this peer how it sees it; the enroll token covers pilot mode; the
        // default-node fallback covers central itself.
        const selfNodeId =
            this.proxyTunnelSelfCentralNodeId
            ?? this.selfCentralNodeId
            ?? NodeRegistry.getInstance().getDefaultNodeId();
        let selfSource: string;
        if (this.proxyTunnelSelfCentralNodeId != null) selfSource = 'proxy-tunnel';
        else if (this.selfCentralNodeId != null) selfSource = 'enroll-token';
        else selfSource = 'default-node';
        this.logDiag('forwarder dispatch', {
            port,
            alias: target.alias,
            targetNodeId: target.nodeId,
            selfNodeId,
            selfSource,
            path: target.nodeId === selfNodeId ? 'same-node' : 'cross-node',
        });
        if (target.nodeId === selfNodeId) {
            await this.openSameNode(target, src);
        } else {
            await this.openCrossNode(target, src);
        }
    }

    /**
     * Same-node forward: dial the target container's bridge IP directly.
     * Sencho joins the `sencho_mesh` Docker bridge network alongside the
     * meshed user containers, so it can reach their bridge IPs without
     * going through any host-port publish. Looks up the container by
     * Compose's `<project>-<service>-<index>` naming convention; falls
     * back to a label-filtered listContainers if the conventional name
     * is absent (e.g. when the operator overrode the project name).
     */
    private async openSameNode(target: MeshTarget, src: net.Socket): Promise<void> {
        const ip = await this.resolveContainerIp(target);
        if (!ip) {
            this.logActivity({
                source: 'mesh', level: 'error', type: 'route.resolve.denied',
                alias: target.alias,
                message: `cannot resolve container IP for ${target.alias}`,
            });
            try { src.destroy(); } catch { /* ignore */ }
            return;
        }
        // The source can go away during the lookup. Its `close` has already
        // fired then, so nothing would ever release a connection opened now.
        if (src.destroyed) return;
        const upstream = net.createConnection({ host: ip, port: target.port });
        upstream.setTimeout(PROBE_TIMEOUT_MS);
        const stream = this.registerActiveStream(target.alias);
        upstream.once('connect', () => {
            upstream.setTimeout(0);
            this.logActivity({
                source: 'mesh', level: 'info', type: 'route.resolve.ok',
                alias: target.alias, streamId: stream.streamId,
                message: `same-node connect to ${target.alias} (${ip}:${target.port})`,
            });
            src.pipe(upstream);
            upstream.pipe(src);
        });
        const teardown = () => {
            this.activeStreams.delete(stream.streamId);
            try { upstream.destroy(); } catch { /* ignore */ }
            try { src.destroy(); } catch { /* ignore */ }
        };
        upstream.on('error', () => teardown());
        upstream.on('close', () => teardown());
        src.on('error', () => teardown());
        src.on('close', () => teardown());
    }

    /**
     * Find the bridge-network IP of the first container of
     * `<stack>/<service>`. Public so the central-side
     * `PilotTunnelBridge` reverse-open handler (Phase B) can dial the same
     * target shape when a pilot's mesh forwarder routes traffic back to
     * central.
     */
    public async resolveContainerIp(target: { stack: string; service: string }): Promise<string | null> {
        const docker = DockerController.getInstance().getDocker() as unknown as Parameters<typeof lookupContainerIp>[0];
        try {
            return await lookupContainerIp(docker, target.stack, target.service);
        } catch (err) {
            console.warn('[MeshService] container IP lookup failed:', sanitizeForLog((err as Error).message));
            return null;
        }
    }

    /**
     * Pluggable reverse dialer. Set by `PilotAgent` on a pilot host or by
     * the proxy-mode WS handler when a `/api/mesh/proxy-tunnel` upgrade
     * comes in; left null on a central host with no inbound mesh tunnel.
     * When set, `openCrossNode` routes outbound mesh dials through the
     * dialer's `tcp_open_reverse` path; when unset, `openCrossNode` uses
     * the central-side `PilotTunnelManager.getBridge` directly. Lets the
     * same MeshService code work on both sides.
     */
    private reverseDialer: ReverseMeshDialer | null = null;

    /**
     * Install or clear the reverse dialer. Supports compare-and-swap via
     * the optional `expected` argument so a caller (e.g., the proxy-mode
     * WS handler) can install on a null slot and uninstall only if its
     * own dialer is still the active one. Without the `expected` arg the
     * operation is unconditional (used by the pilot agent at boot).
     *
     * Returns true when the swap happened, false when the CAS rejected
     * because `expected` did not match the current dialer.
     */
    public setReverseDialer(dialer: ReverseMeshDialer | null, expected?: ReverseMeshDialer | null): boolean {
        if (expected !== undefined && this.reverseDialer !== expected) return false;
        // Loud warn instead of silent overwrite: pilot and proxy modes are
        // mutually exclusive by topology, so this branch indicates a
        // misconfigured deployment rather than an expected race.
        if (expected === undefined && dialer !== null && this.reverseDialer !== null && this.reverseDialer !== dialer) {
            console.warn('[MeshService] reverse dialer overwritten without CAS; pilot/proxy mode race or duplicate install');
        }
        this.reverseDialer = dialer;
        return true;
    }

    /**
     * Install (or clear) the central-namespace nodeId communicated by the
     * upstream central at proxy-tunnel upgrade. Called by the proxy-tunnel
     * WS handler; cleared on disconnect. Consumed by `handleAccept` to
     * dispatch cross-node aliases correctly on proxy peers.
     *
     * The caller is implicitly single-tenant: it runs only after
     * `setReverseDialer`'s CAS install succeeds (slot already guarded). A
     * second non-null install while a different non-null value is present
     * indicates a misconfigured deployment, so we warn loudly instead of
     * silently overwriting.
     */
    public setProxyTunnelSelfCentralNodeId(nodeId: number | null): void {
        if (
            nodeId !== null
            && this.proxyTunnelSelfCentralNodeId !== null
            && this.proxyTunnelSelfCentralNodeId !== nodeId
        ) {
            console.warn(
                `[MeshService] proxyTunnelSelfCentralNodeId overwritten ${this.proxyTunnelSelfCentralNodeId} -> ${nodeId}; concurrent proxy-tunnel install or misconfigured deployment`,
            );
        }
        if (nodeId !== null && this.proxyTunnelSelfCentralNodeId !== nodeId) {
            this.logActivity({
                source: 'mesh', level: 'info', type: 'mesh.proxy_tunnel.identify',
                message: `proxy-tunnel: this node is nodeId=${nodeId} in central's namespace`,
            });
        }
        // Null-clear (tunnel teardown) is intentionally not logged: it
        // would double the entries on every reconnect cycle without adding
        // signal beyond the existing `proxy-tunnel.close` event.
        this.proxyTunnelSelfCentralNodeId = nodeId;
    }

    private async dialMeshTcpStream(target: MeshTarget): Promise<MeshTcpStreamLike | null> {
        if (this.reverseDialer) {
            return this.reverseDialer.openMeshTcpStream({
                nodeId: target.nodeId,
                stack: target.stack,
                service: target.service,
                port: target.port,
            });
        }
        const ptm = PilotTunnelManager.getInstance();
        // ensureBridge resolves an existing pilot tunnel, an existing
        // proxy-mode tunnel, or dials a fresh proxy-mode tunnel on demand.
        // Returns null for unreachable nodes (no api_url/api_token, scope
        // insufficient, remote pre-Phase-C, network error).
        const bridge = await ptm.ensureBridge(target.nodeId);
        if (!bridge) return null;
        return bridge.openTcpStream({ stack: target.stack, service: target.service, port: target.port });
    }

    private async openCrossNode(target: MeshTarget, src: net.Socket): Promise<void> {
        // Log every dispatch entry. Same-node logs route.resolve.ok on
        // its TCP `connect` event; cross-node only logs route.resolve.ok
        // once tcp_open_ack arrives from the agent. Without this entry
        // log, a stuck cross-node dial leaves zero events in the activity
        // buffer even though the prober's TCP handshake completed.
        this.logActivity({
            source: 'mesh', level: 'info', type: 'route.dispatch',
            nodeId: target.nodeId, alias: target.alias,
            message: `cross-node dispatch to ${target.alias} on node ${target.nodeId}`,
        });

        const tcpStream = await this.dialMeshTcpStream(target);
        if (!tcpStream) {
            // Three failure shapes on this path:
            //   - central with reverseDialer somehow installed (unusual; relay edge case)
            //   - central without reverseDialer (normal): ensureBridge could not reach the target peer
            //   - peer side: target nodeId is central's id, which the peer's NodeRegistry does
            //     not know as a remote proxy target, so ensureBridge returns null. The actionable
            //     condition is "central has not dialed the bridge yet"; tell the operator.
            const targetIsLocalKnownRemote = NodeRegistry.getInstance().getNode(target.nodeId)?.type === 'remote';
            const message = this.reverseDialer
                ? `cannot open reverse mesh stream to node ${target.nodeId}`
                : targetIsLocalKnownRemote
                    ? `no mesh tunnel reachable for node ${target.nodeId}`
                    : `peer cross-node dispatch deferred: waiting for central to dial the reverse bridge`;
            this.logActivity({
                source: 'pilot', level: 'error', type: 'tunnel.fail',
                nodeId: target.nodeId, alias: target.alias, message,
            });
            try { src.destroy(); } catch { /* ignore */ }
            return;
        }
        const record = this.registerActiveStream(target.alias, tcpStream.streamId);
        const t0 = Date.now();

        // Hold src bytes until tcp_open_ack arrives. Writing through to the
        // tunnel before 'open' fires races the first packet ahead of the
        // ack, which breaks protocols that send immediately after connect
        // (HTTP, TLS, Redis, Postgres). Cap matches the bridge's reservation
        // cap so a misbehaving source cannot exhaust gateway memory.
        let tcpOpen = false;
        // Set once the tunnel stream is gone. Bytes that still arrive from the
        // container after that have nowhere to go, and no 'drain' can fire
        // any more, so the src path has to drop them instead of pausing.
        let tcpStreamClosed = false;
        const pending: Buffer[] = [];
        let pendingBytes = 0;

        // Timer guards against the agent never returning a tcp_open_ack
        // (broken pilot, frame dropped, dial stuck after handshake).
        // Without this the stream sits forever and the operator sees
        // nothing in the activity log between dispatch and close.
        let openTimer: NodeJS.Timeout | null = setTimeout(() => {
            openTimer = null;
            this.logActivity({
                source: 'pilot', level: 'warn', type: 'tunnel.fail',
                nodeId: target.nodeId, alias: target.alias, streamId: record.streamId,
                message: `cross-node dial to ${target.alias} timed out waiting for tcp_open_ack`,
            });
            try { tcpStream.destroy(); } catch { /* ignore */ }
            try { src.destroy(); } catch { /* ignore */ }
        }, PROBE_TIMEOUT_MS);
        const clearOpenTimer = () => {
            if (openTimer) { clearTimeout(openTimer); openTimer = null; }
        };
        // Idempotent stream cleanup. F-10: src.on('close'/'error') used to
        // only destroy tcpStream and never delete the activeStreams entry,
        // so failed dials whose remote tcp_close ack was lost (or whose peer
        // was already gone) leaked records until the whole tunnel idle-
        // closed. Map.delete is naturally idempotent, so it's safe for both
        // the src side and the tcpStream side to call this.
        const cleanupRecord = () => {
            clearOpenTimer();
            this.activeStreams.delete(record.streamId);
        };
        // Backpressure below pauses src while the tunnel's send buffer is
        // full. If the tunnel dies before it drains, src would never resume
        // and the half-close below would never flush, stranding the socket.
        const releaseSrc = () => {
            try { src.resume(); } catch { /* ignore */ }
        };

        tcpStream.on('open', () => {
            clearOpenTimer();
            this.logActivity({
                source: 'mesh', level: 'info', type: 'route.resolve.ok',
                nodeId: target.nodeId, alias: target.alias, streamId: record.streamId,
                message: `cross-node connect to ${target.alias}`,
            });
            this.routeLatencyMap.set(target.alias, Date.now() - t0);
            // Flush any bytes that arrived before tcp_open_ack so the upstream
            // sees them in order, ahead of anything that lands post-ack.
            for (const buf of pending) {
                try { tcpStream.write(buf); } catch { /* ignore */ }
            }
            pending.length = 0;
            pendingBytes = 0;
            tcpOpen = true;
        });
        tcpStream.on('data', (chunk: Buffer) => {
            record.bytesIn += chunk.length;
            try { src.write(chunk); } catch { /* ignore */ }
        });
        tcpStream.on('error', (err: Error) => {
            // An error means the tunnel is gone, same as a close: nothing more
            // can be written through it, so the src path must stop pausing.
            tcpStreamClosed = true;
            cleanupRecord();
            this.logActivity({
                source: 'pilot', level: 'error', type: 'tunnel.fail',
                nodeId: target.nodeId, alias: target.alias, streamId: record.streamId,
                message: sanitizeForLog(err.message),
            });
            try { src.destroy(); } catch { /* ignore */ }
        });
        tcpStream.on('close', () => {
            tcpStreamClosed = true;
            cleanupRecord();
            releaseSrc();
            try { src.end(); } catch { /* ignore */ }
        });
        let awaitingDrain = false;
        src.on('data', (chunk: Buffer) => {
            record.bytesOut += chunk.length;
            if (tcpStreamClosed) {
                // The tunnel is gone, so tcpStream.write below can only report
                // backpressure that never clears. Pausing here would strand
                // the socket (leaked fd, container blocked on a zero window);
                // drop the bytes and close the local side instead.
                try { src.destroy(); } catch { /* ignore */ }
                return;
            }
            if (tcpOpen) {
                // Backpressure: pause the local container's socket while the
                // tunnel is saturated so a bulk upload over a slow link does
                // not buffer without bound; resume on the stream's 'drain'.
                if (!tcpStream.write(chunk) && !awaitingDrain) {
                    awaitingDrain = true;
                    src.pause();
                    tcpStream.once('drain', () => {
                        awaitingDrain = false;
                        src.resume();
                    });
                }
                return;
            }
            if (pendingBytes + chunk.length > STREAM_PENDING_DATA_MAX_BYTES) {
                try { src.destroy(); } catch { /* ignore */ }
                try { tcpStream.destroy(); } catch { /* ignore */ }
                return;
            }
            pending.push(Buffer.from(chunk));
            pendingBytes += chunk.length;
        });
        src.on('end', () => tcpStream.end());
        const onSourceGone = () => { cleanupRecord(); try { tcpStream.destroy(); } catch { /* ignore */ } };
        src.on('close', onSourceGone);
        src.on('error', onSourceGone);
        // The source can go away during the dial, before these listeners exist.
        if (src.destroyed) onSourceGone();
    }

    private registerActiveStream(alias: string, streamId?: number): ActiveStreamRecord {
        const id = streamId ?? -Math.floor(Math.random() * 0x7fffffff);
        const record: ActiveStreamRecord = {
            streamId: id, alias, bytesIn: 0, bytesOut: 0, openedAt: Date.now(),
        };
        this.activeStreams.set(id, record);
        return record;
    }

    private onTunnelDown(nodeId: number): void {
        this.logActivity({
            source: 'pilot', level: 'warn', type: 'tunnel.fail',
            nodeId, message: `pilot tunnel down for node ${nodeId}`,
        });
    }

    // --- Probe / Test upstream ---

    public async testUpstream(alias: string, sourceNodeId: number): Promise<MeshProbeResult> {
        const target = this.lookupAliasGlobal(alias);
        if (!target) {
            return { ok: false, where: 'no_route', code: 'no_route', message: 'alias not found' };
        }
        if (!DatabaseService.getInstance().isMeshStackEnabled(target.nodeId, target.stackName)) {
            return { ok: false, where: 'agent_resolve', code: 'denied', message: 'target stack not opted in' };
        }

        if (target.nodeId !== sourceNodeId) {
            // Use ensureBridge so proxy-mode remotes get a bridge dialed
            // on demand. Pre-fix this called hasActiveTunnel + getBridge,
            // which only checked the pilot-tunnel slot and returned
            // tunnel_down for proxy-mode targets even when the regular
            // dialMeshTcpStream path worked.
            const ptm = PilotTunnelManager.getInstance();
            const bridge = await ptm.ensureBridge(target.nodeId);
            if (!bridge) {
                return { ok: false, where: 'pilot_tunnel', code: 'tunnel_down', message: 'no bridge' };
            }
            const t0 = Date.now();
            const stream = bridge.openTcpStream({ stack: target.stackName, service: target.serviceName, port: target.port });
            if (!stream) return { ok: false, where: 'pilot_tunnel', code: 'tunnel_down', message: 'open failed' };
            return new Promise<MeshProbeResult>((resolve) => {
                const timer = setTimeout(() => {
                    stream.destroy();
                    this.routeProbeAtMap.set(target.host, Date.now());
                    resolve({ ok: false, where: 'agent_dial', code: 'timeout', message: 'probe timeout' });
                }, PROBE_TIMEOUT_MS);
                stream.once('open', () => {
                    clearTimeout(timer);
                    const latency = Date.now() - t0;
                    this.routeLatencyMap.set(target.host, latency);
                    this.routeProbeAtMap.set(target.host, Date.now());
                    stream.destroy();
                    this.logActivity({
                        source: 'mesh', level: 'info', type: 'probe.ok',
                        alias: target.host, message: `probe ok ${latency}ms`,
                    });
                    resolve({ ok: true, latencyMs: latency });
                });
                stream.once('error', (err: Error) => {
                    clearTimeout(timer);
                    this.routeProbeAtMap.set(target.host, Date.now());
                    const sanitized = sanitizeForLog(err.message);
                    this.logActivity({
                        source: 'mesh', level: 'error', type: 'probe.fail',
                        alias: target.host, message: sanitized,
                    });
                    resolve({ ok: false, where: 'agent_dial', code: 'unreachable', message: sanitized });
                });
            });
        }

        // The forwarder binds Sencho's `sencho_mesh` address, not loopback,
        // so a probe has to dial that address to reach the same listener
        // real mesh traffic lands on.
        const bindAddress = this.senchoIp;
        if (!bindAddress) {
            return { ok: false, where: 'target_port', code: 'no_route', message: 'mesh data plane not ready' };
        }
        const t0 = Date.now();
        return new Promise<MeshProbeResult>((resolve) => {
            const sock = net.createConnection({ host: bindAddress, port: target.port });
            sock.setTimeout(PROBE_TIMEOUT_MS);
            sock.once('connect', () => {
                const latency = Date.now() - t0;
                this.routeLatencyMap.set(target.host, latency);
                this.routeProbeAtMap.set(target.host, Date.now());
                sock.destroy();
                resolve({ ok: true, latencyMs: latency });
            });
            sock.once('timeout', () => {
                sock.destroy();
                this.routeProbeAtMap.set(target.host, Date.now());
                this.logActivity({
                    source: 'mesh', level: 'error', type: 'probe.fail',
                    alias: target.host, message: 'connect timeout',
                });
                resolve({ ok: false, where: 'target_port', code: 'timeout', message: 'connect timeout' });
            });
            sock.once('error', (err) => {
                this.routeProbeAtMap.set(target.host, Date.now());
                const sanitized = sanitizeForLog(err.message);
                this.logActivity({
                    source: 'mesh', level: 'error', type: 'probe.fail',
                    alias: target.host, message: sanitized,
                });
                resolve({ ok: false, where: 'target_port', code: 'unreachable', message: sanitized });
            });
        });
    }

    private lookupAliasGlobal(host: string): MeshGlobalAlias | null {
        return this.aliasCache.get(host) || null;
    }

    // --- Diagnostics ---

    /**
     * Whether mesh CAN route to a node based on current configuration.
     * Distinct from "live tunnel up right now": for proxy-mode remotes
     * the tunnel is opened on demand, so a caller that demanded a
     * current tunnel would misreport every idle proxy-mode route as
     * `tunnel down`. Live pilot-tunnel state is surfaced separately.
     */
    private isNodeMeshConfigured(node: ReturnType<typeof DatabaseService.prototype.getNode>): boolean {
        if (!node) return false;
        if (node.type !== 'remote') return true;
        if (node.mode === 'pilot_agent') return true;
        if (node.mode === 'proxy') return !!node.api_url && !!node.api_token;
        return false;
    }

    /**
     * Compute the reachability classification surfaced in `MeshNodeStatus`
     * and consumed by the Routing tab. See `MeshReachableMode` for the
     * meaning of each value. Callers pass in the already-fetched node row
     * (and the local nodeId) so this helper is free of DB I/O when
     * `getStatus` iterates the fleet.
     */
    private computeReachable(node: ReturnType<typeof DatabaseService.prototype.getNode>, localNodeId: number): { mode: MeshReachableMode; reason: string | null } {
        if (!node) return { mode: 'unreachable', reason: 'unknown node' };
        if (node.id === localNodeId || node.type !== 'remote') return { mode: 'local', reason: null };
        if (node.mode === 'pilot_agent') return { mode: 'pilot', reason: null };
        if (node.mode === 'proxy') {
            if (!node.api_url) return { mode: 'unreachable', reason: 'api_url not set' };
            if (!node.api_token) return { mode: 'unreachable', reason: 'api token missing' };
            // Recent-failure cache surfaces the last failed dial so the
            // operator sees a clear reason without triggering a redial
            // storm.
            const failure = MeshProxyTunnelDialer.getInstance().getRecentFailure(node.id);
            if (failure) {
                return { mode: 'unreachable', reason: meshReachableReason(failure.code) };
            }
            return { mode: 'proxy', reason: null };
        }
        return { mode: 'unreachable', reason: 'unknown node mode' };
    }

    public async getRouteDiagnostic(alias: string): Promise<MeshRouteDiagnostic> {
        const target = this.lookupAliasGlobal(alias);

        if (!target) {
            const lastError = this.routeErrorMap.get(alias) || null;
            const lastProbeMs = this.routeLatencyMap.get(alias) ?? null;
            const lastProbeAt = this.routeProbeAtMap.get(alias) ?? null;
            return { alias, target: null, pilot: { connected: false, lastSeen: null }, lastError, lastProbeMs, lastProbeAt, state: 'not authorized' };
        }

        const node = DatabaseService.getInstance().getNode(target.nodeId);
        const routable = this.isNodeMeshConfigured(node);
        // Pilot-mode routes surface live tunnel state; proxy-mode routes
        // fall back to `routable` because the tunnel is opened on demand
        // and a quiescent state is normal.
        const pilotLive = node?.type === 'remote' && node.mode === 'pilot_agent'
            ? PilotTunnelManager.getInstance().hasActiveTunnel(target.nodeId)
            : routable;
        const lastSeen = node?.pilot_last_seen ?? null;
        const optedIn = DatabaseService.getInstance().isMeshStackEnabled(target.nodeId, target.stackName);

        // F-11: cached state was stale until someone manually hit POST .../test.
        // Probe synchronously here so the GET reflects current upstream state.
        // Skip when the probe would be wasted (no target, opt-out, tunnel down) —
        // those short-circuits keep a downed peer from holding the GET for
        // PROBE_TIMEOUT_MS. Probe failures are swallowed because we only use the
        // call for its side effects on routeLatencyMap / routeErrorMap /
        // routeProbeAtMap; the activity log already records probe.fail.
        if (optedIn && routable && pilotLive) {
            try {
                await this.testUpstream(alias, NodeRegistry.getInstance().getDefaultNodeId());
            } catch {
                // ignore — diagnostic must not error out on probe failure
            }
        }

        const lastError = this.routeErrorMap.get(alias) || null;
        const lastProbeMs = this.routeLatencyMap.get(alias) ?? null;
        const lastProbeAt = this.routeProbeAtMap.get(alias) ?? null;

        let state: MeshRouteDiagnostic['state'];
        if (!optedIn) state = 'not authorized';
        else if (!routable || !pilotLive) state = 'tunnel down';
        else if (lastError && Date.now() - lastError.ts < 60_000) state = 'unreachable';
        else if (lastProbeMs !== null && lastProbeMs > SLOW_PROBE_THRESHOLD_MS) state = 'degraded';
        else state = 'healthy';

        return {
            alias,
            target: {
                nodeId: target.nodeId,
                stack: target.stackName,
                service: target.serviceName,
                port: target.port,
                alias,
            },
            pilot: { connected: pilotLive, lastSeen },
            lastError,
            lastProbeMs,
            lastProbeAt,
            state,
        };
    }

    public async getNodeDiagnostic(nodeId: number): Promise<MeshNodeDiagnostic> {
        const ptm = PilotTunnelManager.getInstance();
        const bridge = ptm.getBridge(nodeId);
        const node = DatabaseService.getInstance().getNode(nodeId);
        const localNodeId = NodeRegistry.getInstance().getDefaultNodeId();
        const isLocal = nodeId === localNodeId;

        const aliasCacheRows = Array.from(this.aliasCache.values())
            .filter((a) => a.nodeId === nodeId)
            .map((a) => ({ host: a.host, targetNodeId: a.nodeId, port: a.port }));

        const now = Date.now();
        const activeStreams = Array.from(this.activeStreams.values()).map((s) => ({
            streamId: s.streamId, alias: s.alias,
            bytesIn: s.bytesIn, bytesOut: s.bytesOut,
            ageMs: now - s.openedAt,
        }));

        const listenerCount = isLocal ? this.forwarder.getListenerPorts().length : 0;
        return {
            nodeId,
            forwarder: {
                listening: isLocal && this.isLocalForwarderActive(),
                listenerCount,
            },
            pilot: {
                connected: !!bridge,
                bufferedAmount: bridge?.getBufferedAmount() ?? 0,
                lastSeen: node?.pilot_last_seen ?? null,
            },
            activeStreams,
            aliasCache: aliasCacheRows,
        };
    }

    public async getStatus(): Promise<MeshNodeStatus[]> {
        const db = DatabaseService.getInstance();
        const nodes = db.getNodes();
        const localNodeId = NodeRegistry.getInstance().getDefaultNodeId();
        const localListening = this.isLocalForwarderActive();
        const ptm = PilotTunnelManager.getInstance();
        const dialer = MeshProxyTunnelDialer.getInstance();
        // Precompute the (nodeId, stackName) pairs that currently have at least
        // one alias in the cache. Reading the cache (refreshed every 60 s and
        // on opt-in/opt-out) keeps the new `currentlyResolvable` field aligned
        // with what `/api/mesh/aliases` reports, without paying the cost of a
        // fresh Dockerode/cross-node inspect per status poll.
        const resolvableKeys = new Set<string>();
        for (const alias of this.aliasCache.values()) {
            resolvableKeys.add(`${alias.nodeId}:${alias.stackName}`);
        }
        return nodes.map((node) => {
            const reach = this.computeReachable(node, localNodeId);
            const meshEnabled = db.getNodeMeshEnabled(node.id);
            return {
                nodeId: node.id,
                nodeName: node.name,
                enabled: meshEnabled,
                localForwarderListening: node.id === localNodeId ? localListening : null,
                // `pilotConnected` stays at its original meaning: a pilot
                // tunnel is currently registered for this node. The
                // Routing tab now derives badge state from `reachableMode`
                // and reads `pilotConnected` only for the pilot-offline
                // sub-state.
                pilotConnected: node.type !== 'remote' || ptm.hasActiveTunnel(node.id),
                reachableMode: reach.mode,
                reachableReason: reach.reason,
                reverseCallbackStatus: this.computeReverseCallbackStatus(node, meshEnabled, dialer),
                optedInStacks: db.listMeshStacks(node.id).map((s) => ({
                    stackName: s.stack_name,
                    currentlyResolvable: resolvableKeys.has(`${node.id}:${s.stack_name}`),
                })),
                activeStreamCount: this.activeStreams.size,
            };
        });
    }

    private computeReverseCallbackStatus(
        node: { id: number; type: 'local' | 'remote'; mode: NodeMode },
        meshEnabled: boolean,
        dialer: MeshProxyTunnelDialer,
    ): MeshReverseCallbackStatus {
        if (node.type !== 'remote' || node.mode !== 'proxy' || !meshEnabled) {
            return 'not_applicable';
        }
        if (dialer.hasBridge(node.id)) return 'connected';
        if (dialer.isDialing(node.id)) return 'connecting';
        return 'unavailable';
    }

    /** True when the local Sencho's forwarder is started and bound to at least one alias port. */
    private isLocalForwarderActive(): boolean {
        return this.started && this.forwarder.getListenerPorts().length > 0;
    }
}

export type MeshErrorCode =
    | 'no_target'
    | 'port_collision'
    | 'denied'
    | 'agent_error'
    | 'push_failed';

export class MeshError extends Error {
    public readonly code: MeshErrorCode;
    constructor(code: MeshErrorCode, message: string) {
        super(message);
        this.code = code;
    }
}

/**
 * Common surface of an outbound mesh TCP stream as MeshService consumes
 * it. Both the central-side `PilotTunnelBridge.TcpStream` and the
 * pilot-side `ReverseTcpStreamHandle` (from `mesh/tcpStreamSwitchboard.ts`) implement
 * this shape structurally so MeshService.openCrossNode can splice bytes
 * against either without caring which side initiated the stream.
 */
export interface MeshTcpStreamLike {
    readonly streamId: number;
    write(chunk: Buffer): boolean;
    end(): void;
    destroy(): void;
    on(event: 'open', listener: () => void): this;
    on(event: 'data', listener: (chunk: Buffer) => void): this;
    on(event: 'error', listener: (err: Error) => void): this;
    on(event: 'close', listener: () => void): this;
    once(event: 'drain', listener: () => void): this;
}

/**
 * Pilot-side reverse dialer. Set by `PilotAgent` when the agent boots
 * (Phase B); leaves MeshService.openCrossNode able to route outbound
 * cross-node mesh traffic over the agent's outbound `tcp_open_reverse`
 * frame instead of central's `PilotTunnelManager.getBridge`.
 */
export interface ReverseMeshDialer {
    openMeshTcpStream(target: { nodeId: number; stack: string; service: string; port: number }): MeshTcpStreamLike | null;
}
