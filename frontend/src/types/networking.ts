import type { DismissPolicy } from '@/types/findingDismissal';
import type { ProxyProvider } from '@/lib/proxyRoutes';

/** How an operator classifies what a service publishes. Mirrors the backend `ExposureIntent`. */
export const EXPOSURE_INTENTS = ['internal', 'same-node', 'lan', 'reverse-proxy', 'public', 'temporary', 'unknown'] as const;
export type ExposureIntent = (typeof EXPOSURE_INTENTS)[number];

/** Tunnel and private-overlay exposure. Mirrors the backend `tunnelDetection` types. */
export type TunnelProvider = 'cloudflared' | 'tailscale' | 'wireguard';
export type TunnelScope = 'public-edge' | 'private-overlay';
export type TunnelPath = 'shared-namespace' | 'shared-network' | 'host-network';
export type TunnelAttachment = 'networks' | 'host' | 'other';

export interface TunnelReach {
  service: string;
  path: TunnelPath;
  /** Network keys shared with the connector. Docker's default bridge appears as
   *  `docker default bridge`, which no stack network key can equal. Empty unless
   *  the path is `shared-network`. */
  networks: string[];
}

export interface TunnelConnector {
  service: string;
  provider: TunnelProvider;
  scope: TunnelScope;
  attachment: TunnelAttachment;
  signals: string[];
  localConfig: boolean;
  serveConfig: boolean;
  meshAttached: boolean;
  externalNetworks: string[];
  reaches: TunnelReach[];
}

/** The strongest tunnel path to one service. */
export interface ServiceTunnelExposure {
  connector: string;
  provider: TunnelProvider;
  scope: TunnelScope;
  path: TunnelPath;
}

/** Detected exposure. Mirrors the backend `exposureClassification` types. */
export type DetectedScope = 'public-edge' | 'private-overlay' | 'reverse-proxy' | 'host-published' | 'host-loopback';

export interface DetectedPortFacts {
  hostIp: string;
  /** For a fixed publication, a span of host ports that may cover several
   *  declared mappings and carries no container port; an auto-assigned one keeps
   *  0/0 and sets `dynamic`. */
  startPort: number;
  endPort: number;
  dynamic?: true;
  protocol: string;
  /** The namespace root the path belongs to, when the service only shares it. */
  via?: string;
}

export type DetectedPath =
  | { kind: 'tunnel'; scope: TunnelScope; provider: TunnelProvider; connector: string; path: TunnelPath; certain: boolean }
  | { kind: 'connector'; scope: 'private-overlay'; provider: 'tailscale' | 'wireguard' }
  | {
    kind: 'proxy-route';
    scope: 'reverse-proxy';
    provider: ProxyProvider;
    name: string | null;
    /** Hostnames (with a non-default port) from the route's validated origins. */
    hosts: string[];
    /** Validated wildcard patterns; shown, never linked. */
    wildcards: string[];
    unreadHosts: boolean;
  }
  | ({ kind: 'host-port'; scope: 'host-published'; bind: 'all-interfaces' | 'address' } & DetectedPortFacts)
  | ({ kind: 'host-port'; scope: 'host-loopback'; bind: 'loopback' } & DetectedPortFacts)
  | { kind: 'host-network'; scope: 'host-published'; via?: string };

export type UndeterminedReason =
  | 'foreign-namespace'
  | 'hidden-connector'
  | 'runtime-attachment'
  | 'runtime-ports-extra'
  | 'runtime-ports-missing';

export type ConflictReason = 'host-port' | 'loopback-port' | 'host-network' | 'tunnel' | 'reverse-proxy' | 'broad-bind' | 'shared-namespace';

export interface IntentConflict {
  level: 'conflict' | 'possible' | 'note';
  reason: ConflictReason;
  /** Indexes into the service's `paths`. */
  paths: number[];
}

interface DetectedCommon {
  /** The one-line answer the backend synthesized. */
  answer: string;
  externalNetworks: string[];
  /** True only when the runtime was read and the service has a running container. */
  runtimeChecked: boolean;
  /** Every intent value, evaluated (an empty array means nothing was found). */
  conflicts: Record<ExposureIntent, IntentConflict[]>;
  suggestedIntent: 'same-node' | null;
}

export type DetectedServiceExposure = DetectedCommon & (
  | { status: 'paths'; paths: DetectedPath[]; incomplete: UndeterminedReason[] }
  | { status: 'none-known'; paths: [] }
  | { status: 'undetermined'; paths: []; reasons: UndeterminedReason[] }
);

export type NetworkingOwnership = 'system' | 'sencho-managed' | 'compose-managed' | 'unmanaged';
export type NetworkingFindingSeverity = 'critical' | 'high' | 'medium' | 'info';

export type NetworkingFindingKind =
  | 'external-network-missing'
  | 'network-missing'
  | 'network-undeclared'
  | 'declared-network-unused'
  | 'foreign-network-attachment'
  | 'alias-collision'
  | 'network-mode-host'
  | 'exposure-unclassified'
  | 'exposure-all-interfaces'
  | 'shared-network'
  | 'network-name-collision'
  | 'service-name-collision'
  | 'large-flat-network'
  | 'advanced-driver-caveat'
  | 'runtime-unavailable'
  | 'exposure-intent-mismatch'
  | 'tunnel-exposure'
  | 'port-conflict-node'
  | 'port-conflict-internal'
  | 'sensitive-service-broad-exposure'
  | 'exposure-port-vs-dossier'
  | 'reverse-proxy-undocumented'
  | 'new-network';

/** The finding kinds that count as "drift", shared by the Networks-table drift
 *  filter/count and the Overview drift metric so the two never diverge. (Topology
 *  drift is keyed off each container's own driftFlags, not this list.) */
export const NETWORK_DRIFT_FINDING_KINDS: readonly NetworkingFindingKind[] = [
  'network-undeclared',
  'network-missing',
  'declared-network-unused',
  'foreign-network-attachment',
  'external-network-missing',
];

export function isNetworkDriftFindingKind(kind: NetworkingFindingKind): boolean {
  return (NETWORK_DRIFT_FINDING_KINDS as readonly string[]).includes(kind);
}

export interface NetworkingNetworkBase {
  id: string;
  name: string;
  driver: string;
  scope: string;
  isSystem: boolean;
  ingress: boolean;
  enableIPv6?: boolean;
  composeProject: string | null;
  stack: string | null;
  connectedCount: number;
  isSencho: boolean;
  ownership: NetworkingOwnership;
  declaredByStacks: string[];
  declaredExternalByStacks: string[];
  isExternalDependency: boolean;
}

export interface NetworkingNetworkRow extends NetworkingNetworkBase {
  sharedStackCount: number;
  exposureSummary: {
    publishingStackCount: number;
    broadExposureCount: number;
    unclassifiedStackCount: number;
  } | null;
  findingIds: string[];
  serviceNames: string[];
}

export type NetworkingRecommendedAction =
  | { kind: 'open-stack'; label: string; stack: string }
  | { kind: 'open-stack-networking'; label: string; stack: string }
  | { kind: 'open-stack-doctor'; label: string; stack: string }
  | { kind: 'open-stack-editor'; label: string; stack: string }
  | { kind: 'open-stack-dossier'; label: string; stack: string }
  | { kind: 'open-stack-drift'; label: string; stack: string }
  | { kind: 'set-exposure-intent'; label: string; stack: string; service?: string }
  | { kind: 'create-network'; label: string; networkName: string; requiresAdmin: true }
  | { kind: 'copy-compose-snippet'; label: string; snippetKind: 'external-network'; networkName: string }
  | { kind: 'copy-docker-command'; label: string; commandKind: 'network-create'; networkName: string }
  | { kind: 'filter-topology'; label: string; networkName?: string; stack?: string }
  | { kind: 'inspect-network'; label: string; networkId: string }
  | { kind: 'open-docs'; label: string; docsPath: string }
  | { kind: 'refresh'; label: string };

export type NetworkingFindingSource = 'live' | 'doctor';

export interface DoctorFindingMetadata {
  ruleId: string;
  ranAt: string;
  title: string;
  message: string;
  service?: string;
  sourcePath?: string;
  remediation?: string;
  severity: NetworkingFindingSeverity;
  /** Set when an active Doctor acknowledgement covers this occurrence. */
  acknowledgement?: { id: number; reason?: string };
}

export interface NetworkingFinding {
  id: string;
  kind: NetworkingFindingKind;
  severity: NetworkingFindingSeverity;
  title: string;
  message: string;
  stack?: string;
  network?: string;
  service?: string;
  evidence: { label: string; value: string }[];
  recommendedActions: NetworkingRecommendedAction[];
  sources: NetworkingFindingSource[];
  doctorFindings: DoctorFindingMetadata[];
  /** Structured state a dismissal is judged against. `none` (or absent, from an older node) means it cannot be dismissed here. */
  fingerprint: string;
  count: number;
  dismissPolicy: DismissPolicy;
  /** A Doctor-only card whose every occurrence is acknowledged in Doctor. Listed as dismissed, left out of counts. */
  acknowledged?: boolean;
}

export interface NodeNetworkingOverview {
  runtimeAvailable: boolean;
  networkCount: number | null;
  stackCount: number;
  connectedContainerCount: number | null;
  systemNetworkCount: number | null;
  senchoManagedNetworkCount: number | null;
  composeManagedNetworkCount: number | null;
  unmanagedNetworkCount: number | null;
  externalDependencyNetworkCount: number | null;
  exposedStackCount: number;
  unknownExposureStackCount: number;
  missingExternalCount: number;
  networkCollisionCount: number;
  findingCount: number;
  /** Served from the backend memo after a recompute failure; data may lag recent changes. */
  degradedCache?: boolean;
  renderFailedStacks: string[];
}

/** Mirrors the backend `NetworkFactPort`: a host publication from the effective
 *  Compose model. `startPort`/`endPort` are 0 when Docker assigns the host port
 *  at start, which is what `dynamic` marks. */
export interface NetworkFactPort {
  /** '' / '0.0.0.0' / '::' / '[::]' means all interfaces. */
  hostIp: string;
  /** First host port, or 0 when `dynamic`. */
  startPort: number;
  /** Last host port, or 0 when `dynamic`. */
  endPort: number;
  protocol: string;
  /** Docker assigns the host port at start, so no number is known. Older nodes never send it. */
  dynamic?: true;
  /** Bound on every interface (broad exposure). */
  allInterfaces: boolean;
  /** Bound only to loopback (127.0.0.1 / ::1). */
  loopbackOnly: boolean;
}

export interface NetworkingTopologyContainer {
  id: string;
  name: string;
  ip: string;
  state: string;
  image: string;
  stack: string | null;
  service: string | null;
  composeAliases: string[];
  publishedPorts: NetworkFactPort[];
  exposureIntent: ExposureIntent | null;
  findingIds: string[];
  driftFlags: string[];
  hostMode: boolean;
}

/** Client-computed detail model for the topology container drawer: aggregates a
 *  container's attachments across every network it belongs to (layoutGraph already
 *  dedupes containers cross-network; this preserves that full attachment list
 *  instead of collapsing it to a single `ip` string). */
export interface NetworkingTopologyContainerDetail {
  id: string;
  name: string;
  stack: string | null;
  service: string | null;
  image: string;
  state: string;
  attachments: { network: string; ip: string }[];
  composeAliases: string[];
  publishedPorts: NetworkFactPort[];
  exposureIntent: NetworkingTopologyContainer['exposureIntent'];
  findingIds: string[];
  driftFlags: string[];
}

export interface NetworkingTopologyNetwork {
  id: string;
  name: string;
  driver: string;
  scope: string;
  stack: string | null;
  isSystem: boolean;
  ingress: boolean;
  enableIPv6?: boolean;
  ownership: NetworkingOwnership;
  declaredByStacks: string[];
  declaredExternalByStacks: string[];
  isExternalDependency: boolean;
  runtimeState?: 'present' | 'missing';
  findingIds: string[];
  containers: NetworkingTopologyContainer[];
}

export interface NetworkingTopology {
  networks: NetworkingTopologyNetwork[];
  includeSystem: boolean;
}

export interface NetworkingActivity {
  id: number;
  category: string;
  message: string;
  timestamp: string | number;
  stack_name?: string | null;
}

export interface NetworkingEnvelope {
  /** Wire value from the responding node; older remotes send 1 or 2, so the
   *  frontend treats it as an open number and adapts, never a fixed literal. */
  schemaVersion: number;
  runtimeAvailable: boolean;
  generatedAt: string;
}

export interface NetworkingOverviewEnvelope extends NetworkingEnvelope {
  overview: NodeNetworkingOverview;
  networks: NetworkingNetworkRow[];
  findings: NetworkingFinding[];
  recentActivity: NetworkingActivity[];
}

export interface NetworkingTopologyEnvelope extends NetworkingEnvelope {
  networks: NetworkingTopologyNetwork[];
}

export interface SanitizedNetworkInspectContainer {
  name: string;
  service: string | null;
  stack: string | null;
  ipv4: string | null;
}

export interface SanitizedNetworkInspect {
  id: string;
  name: string;
  driver: string;
  scope: string;
  internal: boolean;
  attachable: boolean;
  ingress: boolean;
  enableIPv6: boolean;
  stack: string | null;
  composeProject: string | null;
  connectedCount: number;
  labelKeys: string[];
  subnets: string[];
  gateways: string[];
  connectedContainers: SanitizedNetworkInspectContainer[];
}
