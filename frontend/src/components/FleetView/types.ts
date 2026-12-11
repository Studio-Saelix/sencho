import type { LabelColor } from '../label-types';

export interface FleetNodeStats {
    active: number;
    managed: number;
    unmanaged: number;
    exited: number;
    total: number;
}

export interface FleetNodeSystemStats {
    /** Null when the node cannot measure host usage without leaking the outer machine. */
    cpu: { usage: string | null; cores: number };
    memory: {
        total: number;
        /** Null together with `free` and `usagePercent` when host usage is unknown. */
        used: number | null;
        free: number | null;
        usagePercent: string | null;
        arcReclaimable?: number;
        ballooned?: number;
        effectiveTotal?: number;
        effectiveUsed?: number;
        effectiveFree?: number;
        effectiveUsagePercent?: string;
        balloonSource?: string;
    };
    disk: { total: number; used: number; free: number; usagePercent: string } | null;
}

export interface FleetNode {
    id: number;
    name: string;
    type: 'local' | 'remote';
    mode?: string;
    status: 'online' | 'offline' | 'unknown';
    stats: FleetNodeStats | null;
    systemStats: FleetNodeSystemStats | null;
    stacks: string[] | null;
    cordoned: boolean;
    cordoned_at: number | null;
    cordoned_reason: string | null;
    latency_ms?: number;
    /** Unix seconds on the fleet-overview wire; convert with fleetSecondsToMs before formatting. */
    last_successful_contact?: number | null;
    /** Unix seconds on the fleet-overview wire; convert with fleetSecondsToMs before formatting. */
    pilot_last_seen?: number | null;
}

export type ImagePinKind = 'floating' | 'semver' | 'digest' | 'unknown';

/** Shown when the backend omits a node-specific block reason. */
export const PINNED_UPDATE_BLOCKED_FALLBACK =
    'This node cannot be updated automatically while its image is pinned this way.';

/** Bounded reason a node cannot recreate its own Compose configuration. Mirrors
 *  the backend enum; `node_unreachable` and `node_outdated` are hub-only. */
export type SelfUpdateUnavailableCode =
    | 'not_in_container'
    | 'container_unidentified'
    | 'docker_unreachable'
    | 'not_compose_managed'
    | 'compose_cli_unavailable'
    | 'image_unknown'
    | 'detecting';

export type ReapplyUnavailableReason =
    | SelfUpdateUnavailableCode
    | 'node_unreachable'
    | 'node_outdated';

export interface NodeUpdateStatus {
    nodeId: number;
    name: string;
    type: 'local' | 'remote';
    version: string | null;
    latestVersion: string | null;
    /** False when the control instance could not reach or poll the node; its
     *  version and update availability are then unknown. */
    online: boolean;
    updateAvailable: boolean;
    updateStatus: 'updating' | 'completed' | 'timeout' | 'failed' | null;
    error?: string | null;
    skipActive?: boolean;
    skippedVersion?: string | null;
    /** How this node's Sencho image is pinned. Present for the local node and,
     *  as the safe subset, for remotes that advertise it; null/absent otherwise. */
    imagePinKind?: ImagePinKind | null;
    /** The compose-declared image ref. Local node only (authenticated route). */
    composeImageRef?: string | null;
    /** The ref a semver pin will be rewritten to. Local node only. */
    targetImageRef?: string | null;
    /** True when the pin (digest/unknown) cannot be updated automatically. */
    updateBlocked?: boolean;
    /** Human-readable block reason. Local node only. */
    updateBlockedReason?: string | null;
    /** Coarse image channel from meta/update-status. Hardened digests still POST. */
    imageChannel?: 'community' | 'hardened' | 'unknown' | null;
    /** Active fleet self-management operation, when a tracker is present. */
    operationKind?: 'update' | 'reapply_configuration' | null;
    /** True when this Compose-managed node can reapply its on-disk configuration. */
    canReapplyCompose?: boolean;
    /** Why Reapply is unavailable on this node. Null exactly when canReapplyCompose
     *  is true; absent on a hub that predates the field. */
    reapplyUnavailableReason?: ReapplyUnavailableReason | null;
    /** True when the compose-declared image is any reference to the sencho-dev
     *  repository, including digest pins and dev-<sha>. Reflects what compose
     *  DECLARES, not necessarily what the container is currently running if
     *  compose was edited without a reapply. Local node only. */
    isDevImage?: boolean;
    /** True only when isDevImage is true, the pin is the exact floating :dev
     *  tag, and a newer build digest has been observed. Local node only. */
    devBuildUpdateAvailable?: boolean;
}

export type ViewMode = 'grid' | 'topology';
export type SortField = 'attention' | 'name' | 'cpu' | 'memory' | 'containers' | 'status';
export type SortDir = 'asc' | 'desc';
export type FilterStatus = 'all' | 'online' | 'offline';
export type FilterType = 'all' | 'local' | 'remote';
export type FilterNetworking = 'all' | 'exposed' | 'unknown' | 'drift';

export interface FleetPreferences {
    sortBy: SortField;
    sortDir: SortDir;
    filterStatus: FilterStatus;
    filterType: FilterType;
    filterCritical: boolean;
    /** Narrow to nodes that have an exposed / unknown-exposure / network-drift stack. */
    filterNetworking: FilterNetworking;
}

export interface FleetPaletteEntry {
    key: string;
    name: string;
    color: LabelColor;
}

/** One contract for the Fleet toolbar's node-management menu. */
export interface NodeManagementActions {
    /** Visible when the session has global node:manage. */
    canConnectExisting: boolean;
    /** Visible to admins while the experimental discovery flag is on. */
    canBootstrapServer: boolean;
    /** Visible to admins: the other half of onboarding a Pilot. */
    canOpenPilotCredentials: boolean;
    /** Locks the update item while a check is in flight. */
    checkingUpdates: boolean;
    onConnectExisting: () => void;
    onBootstrapServer: () => void;
    onOpenPilotCredentials: () => void;
    onCheckUpdates: () => void;
}
