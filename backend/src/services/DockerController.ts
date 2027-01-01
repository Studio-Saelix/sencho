import { isDataRestoreFenceError } from '../helpers/dataRestoreFenceError';
import Docker from 'dockerode';
import { trackSessionStream } from './SessionConnectionRegistry';
import { createHash } from 'crypto';
import { isIP } from 'node:net';
import { DockerEndpointProtectedError } from '../helpers/dockerEndpointError';
import { isSecretVolume, isSecretVolumeRef, SecretVolumeProtectedError, secretVolumeAccessMessage } from '../helpers/secretVolume';
import { parseComposeYaml } from '../helpers/composeInputParse';
import { gitComposeCommand, shownComposeFailure } from '../helpers/gitComposeOutput';
import WebSocket from 'ws';
import { execFile } from 'child_process';
import { promisify } from 'util';
import path from 'path';
import { realpathSync, statSync } from 'fs';
import fs from 'fs/promises';

import { NodeRegistry } from './NodeRegistry';
import { CacheService } from './CacheService';
import { FileSystemService } from './FileSystemService';
import SelfIdentityService from './SelfIdentityService';
import { DatabaseService } from './DatabaseService';
import { readComposeProjectIdentity, readSelectedComposeFile, normalizeComposeProjectName } from './composeIdentity';
import {
  fingerprintPrunePlan,
  normalizePruneImageReferences,
  normalizePruneTargets,
  projectPruneOwnershipLabels,
  pruneImageReferencesEqual,
  volumeCreationPrecedesPlan,
  volumeCreationSecond,
  PRUNEABLE_CONTAINER_STATES,
  PrunePlanStaleError,
  type PruneItemOutcome,
  type PrunePlan,
  type PrunePlanItem,
  type PruneScope,
  type PruneTarget,
} from './prunePlan';
import type { NetworkingNetworkBase } from './network/networkingTypes';
import { isValidStackName } from '../utils/validation';
import { claimStackDecryptOverlayPath, decryptOverlayOperationId, hasDecryptOverlayForm, isStackDecryptOverlayPath, matchStackDecryptOverlayPath } from './gitops/sops/overlay';
import { isDebugEnabled } from '../utils/debug';
import { getErrorMessage } from '../utils/errors';
import { errorMessageForLog, sanitizeForLog } from '../utils/safeLog';
import { describeSpawnError } from '../utils/spawnErrors';
import { authoredComposeFileArgs, authoredComposeEnvFileArgs } from '../utils/authoredComposeArgs';
import {
  assertComposeInputsWithinExpansionLimits,
  ComposeExpansionRefusal,
} from '../helpers/composeExpansionGuard';
import { isFullySyntheticHoldImage } from '../utils/senchoRollbackHold';
import { mapWithConcurrency } from '../utils/mapWithConcurrency';
import { enabledProxyApiFlags } from '../helpers/socketProxyIdentity';
import { isValidDockerNetworkName } from './network/dockerNetworkName';
import { RECOVERY_HELPER_IMAGE_LABEL } from '../helpers/recoveryHelperImage';
import { isSetAside } from '../helpers/setAsideContainer';
import { isPreStartHookContainer } from '../helpers/preStartHook';

export type {
  PruneItemOutcome,
  PrunePlan,
  PrunePlanItem,
  PruneScope,
  PruneTarget,
} from './prunePlan';
export { PrunePlanStaleError } from './prunePlan';

/**
 * Result of an image prune that verifies every removal against a reviewed
 * listing. `reclaimedBytes` is an estimate computed from the attributable
 * image size (`Size - SharedSize` per image); `reclaimedBytesEstimated` is
 * always true for a computed image figure because the actual freed storage is
 * unknown without an independent probe. `reclaimedBytesUnknown` is set when a
 * removed image had no reported attributable size, so callers must say
 * "unknown" instead of presenting that total as complete. `failures` is empty
 * only when every reviewed removal was verified or the image was already
 * absent.
 */
export interface ImagePruneResult {
  success: boolean;
  /**
   * Attributable bytes freed by this run. It is a lower-bound estimate when
   * `reclaimedBytesEstimated` is true: layers shared with retained images are
   * excluded, and layers shared only among removed images are not counted.
   */
  reclaimedBytes: number;
  reclaimedBytesUnknown: boolean;
  reclaimedBytesEstimated: boolean;
  failures: string[];
}

/** Shared shape of the non-plan prune results; image paths add the detail fields. */
export interface PruneResult {
  success: boolean;
  reclaimedBytes: number;
  reclaimedBytesUnknown?: boolean;
  reclaimedBytesEstimated?: boolean;
  failures?: string[];
}

/**
 * A managed-scope destructive operation could not read every stack's identity,
 * so it refuses instead of narrowing its evidence. The message names every stack
 * the operator has to fix. The all-scope prune does not raise this: it deletes
 * by the reviewed target's own eligibility, not by stack ownership.
 */
export class PruneOwnershipUnknownError extends Error {
  readonly code = 'PRUNE_OWNERSHIP_UNKNOWN' as const;
  readonly stacks: string[];

  constructor(stacks: string[]) {
    super(
      `Stack ownership cannot be established for: ${stacks.join(', ')}. `
      + 'A managed-scope prune needs every stack readable; fix or remove those stacks, '
      + 'or use the all scope.',
    );
    this.name = 'PruneOwnershipUnknownError';
    this.stacks = [...stacks];
  }
}
import {
  classifyManagedImageCandidate,
  managedImagePlanReason,
} from '../helpers/managedImageAttribution';

/** One image summary as the reviewed listing and the live re-reads expose it. */
interface PruneImageSummary {
  Id: string;
  RepoTags?: string[] | null;
  Labels?: Record<string, string> | null;
  Containers?: number;
  Size?: number;
  VirtualSize?: number;
  SharedSize?: number;
}

/** Parsed row from `docker compose ps --format json`. */
interface ComposePsContainer {
  ID?: string;
  Name?: string;
  Service?: string;
  State?: string;
  Status?: string;
  Publishers?: { URL?: string; TargetPort?: number; PublishedPort?: number; Protocol?: string }[];
}

const execFileAsync = promisify(execFile);
const COMPOSE_DIR = process.env.COMPOSE_DIR || '/app/compose';

/** Canonical compose file name variants, checked in priority order. */
const COMPOSE_FILE_NAMES = ['compose.yaml', 'compose.yml', 'docker-compose.yaml', 'docker-compose.yml'] as const;
/** Cached mapping from compose `name:` field to stack directory name. TTL-based to avoid re-parsing YAML on every poll. */
const PROJECT_NAME_CACHE_TTL_MS = 60_000;
/**
 * Every cached map is keyed by the exact stack list and compose base directory
 * it was built from, so a map for one list can never answer for another.
 */
const PROJECT_NAME_CACHE_NAMESPACE = 'project-name-map';

/** Compose's own project-name normalization, shared with recovery authorization. */
export { normalizeComposeProjectName } from './composeIdentity';

/** A stable cache key for one compose base directory and one set of stacks. */
function projectNameCacheKey(baseDir: string, stackNames: readonly string[], nodeId: number): string {
  const canonical = JSON.stringify([nodeId, path.resolve(baseDir), [...new Set(stackNames)].sort()]);
  const digest = createHash('sha256').update(canonical).digest('hex');
  return `${PROJECT_NAME_CACHE_NAMESPACE}:${digest}`;
}

/** What the project claim checks read from a listed container. */
interface ClaimContainer {
  State?: string;
  Id?: string;
  Names?: string[];
  Labels?: Record<string, string>;
  Mounts?: Array<{ Type?: string; Name?: string }>;
}

/** A stopped container a take down removes only once the operator confirms it by id. */
export interface TakeDownConfirmation {
  id: string;
  /** Null when it can come from a decrypted value. */
  name: string | null;
  service: string | null;
  /** The folder that started it, or the operation id of a decrypt folder. Empty when none is recorded. */
  folder: string;
  oneOff: boolean;
  /** Set for a hook that still runs: the take down ends it. */
  running?: true;
}

/** Why a container is not this stack's to act on. */
interface ForeignContainerRefusal {
  reason: string;
  remedy: string;
  decryptFolder?: 'unrecorded' | 'unverified';
}

/** A container nothing ties to the stack, with what a refusal says about it. */
interface ForeignContainer {
  container: ClaimContainer;
  refusal: ForeignContainerRefusal;
  onDisk: boolean;
  stopped: boolean;
  /** Whether an operator's answer lets a take down that keeps volumes remove it. */
  confirmable: boolean;
}

/** The Compose folder a container that is not this stack's records. */
interface ForeignFolder {
  dir: string;
  onDisk: boolean;
  /** Why the labels cannot tell which folder started the container. */
  unusable?: 'missing' | 'not-a-path' | 'disagree' | 'files-unclear';
}

/** Which stack a container belongs to, and which one only its project name points at. */
export interface ContainerOwnership {
  /** The stack the container is proven to be from, or null when it belongs to none. */
  owner: string | null;
  /** The stack whose Compose project name the container carries, its own or not. */
  claimed: string | null;
}

/** How many container ids a refusal repeats; the take down dialog lists them all. */
const MAX_REFUSAL_CONTAINER_IDS = 20;

/**
 * Node-wide ownership evidence used by every attribution path. An unknown stack
 * makes the claim set incomplete; a destructive caller refuses rather than
 * deleting against it.
 */
interface OwnershipIndex {
  /** Effective Compose project name to the one stack that proves it. */
  projectToStack: Map<string, string>;
  /** Absolute stack directory to stack, for path-label contradictions. */
  dirToStack: Map<string, string>;
  resolvedBase: string;
  unknownStacks: string[];
  ambiguousProjects: Set<string>;
}

/** One deployed Compose container, as `listProjectMembers` reports it. */
export interface ProjectMember {
  id: string;
  name: string;
  /** Its name is not the one Compose makes from the project, so it comes from `container_name`. */
  fixedName: boolean;
  /** Not created, exited or dead. */
  live: boolean;
  /** Normalized Compose project; can come from a decrypted value. */
  project: string;
  service: string;
  /** Compose's number of the replica. */
  number: string;
  /** Proven to have been started by the asked stack. */
  own: boolean;
  /** The container of a `pre_start` hook: no part of the version that runs, and never to be started again. */
  hook?: true;
}

/** The fields of the typed `docker df` sections that the Resources figures read. */interface DfVolumeEntry {
  Name?: string;
  Labels?: Record<string, string> | null;
  UsageData?: { RefCount?: number; Size?: number } | null;
}
/** A volume's measured size; the daemon reports -1 when it has not measured it. */
function measuredVolumeSize(usage: { Size?: number } | null | undefined): number {
  return typeof usage?.Size === 'number' && usage.Size > 0 ? usage.Size : 0;
}

interface DfContainerEntry {
  ImageID?: string;
  Labels?: Record<string, string> | null;
}

/**
 * `shared-size` makes the image listing report each image's SharedSize (the
 * bytes it shares with other images) instead of -1. dockerode's options type
 * predates the parameter, but it forwards unknown keys as query parameters.
 */
const LIST_IMAGES_WITH_SHARED_SIZE: Docker.ListImagesOptions & { 'shared-size': boolean } = {
  all: false,
  'shared-size': true,
};
/** How long a resolved container StartedAt stays fresh before re-inspecting. */
const STARTED_AT_CACHE_TTL_MS = 20_000;
/** Cap on concurrent inspect() calls when resolving StartedAt in bulk. */
const STARTED_AT_INSPECT_CONCURRENCY = 10;

/** Common web-UI private ports, checked in priority order when detecting the main app port. */
const WEB_UI_PORTS = [32400, 8989, 7878, 9696, 5055, 8080, 80, 443, 3000, 9000];
/** Ports that should never be treated as the main app port. */
const IGNORE_PORTS = [1900, 53, 22];

/**
 * Pick the published host port most likely to be a web UI, in priority order,
 * skipping UDP (not browser-openable) and deprioritizing system ports, falling
 * back to the first TCP port when nothing better matches. Returns the chosen
 * PublicPort, or undefined when no TCP port qualifies.
 */
export function selectMainWebPort(
  ports: { PrivatePort?: number; PublicPort?: number; Type?: string }[],
): number | undefined {
  const tcp = ports.filter(p => p.Type !== 'udp');
  let match = tcp.find(p => p.PrivatePort && WEB_UI_PORTS.includes(p.PrivatePort));
  if (!match) match = tcp.find(p => p.PublicPort && WEB_UI_PORTS.includes(p.PublicPort));
  if (!match) match = tcp.find(p =>
    (!p.PrivatePort || !IGNORE_PORTS.includes(p.PrivatePort)) &&
    (!p.PublicPort || !IGNORE_PORTS.includes(p.PublicPort)),
  );
  const chosen = match || tcp[0];
  return chosen?.PublicPort;
}

/**
 * Pull the exit code out of a Docker container Status string. listContainers
 * exposes the code only inside Status (e.g. "Exited (137) 2 minutes ago"); the
 * structured code would otherwise need a per-container inspect. Returns null when
 * no parenthesized code is present (e.g. "Up 3 hours", "Created").
 */
export function parseExitCode(status: string | undefined): number | null {
  if (!status) return null;
  const match = /\((\d+)\)/.exec(status);
  return match ? Number(match[1]) : null;
}

/**
 * Whether a container represents a genuine failure (a crash) rather than a clean
 * completion. A dead container always counts. An exited or restarting container
 * counts only when it left with a non-zero exit code (read from its Status
 * string), so a finished init job (exit 0) or a container cleanly cycling under a
 * restart policy does not mark its stack as degraded, while a crash loop (e.g.
 * "Restarting (1)") does. An exited or restarting container with an unreadable
 * code is treated as failed, erring toward surfacing a crash.
 */
export function isContainerFailed(state: string, status: string | undefined): boolean {
  if (state === 'dead') return true;
  if (state === 'exited' || state === 'restarting') {
    const code = parseExitCode(status);
    return code === null ? true : code !== 0;
  }
  return false;
}

export interface BulkStackInfo {
  status: 'running' | 'exited' | 'unknown' | 'partial';
  mainPort?: number;
  /**
   * Compose service label of the running container that supplied `mainPort`.
   * The port is direct runtime evidence, so this names its owner without
   * guessing from the saved model.
   */
  mainPortService?: string;
  /** Unix seconds of the oldest running container's last start (approximates stack uptime). */
  runningSince?: number;
  /** Running container count for the stack (set when the stack has containers). */
  running?: number;
  /** Total container count for the stack; paired with `running` for the sidebar tooltip. */
  total?: number;
  /**
   * Containers in Docker's `restarting` state (set with `running`/`total`).
   * A restart loop spends its downtime here rather than as `running`, so the
   * sidebar needs the count to offer Stop on a stack that never settles.
   */
  restarting?: number;
  /** True when this stack is the running Sencho instance (compose project matches stack name). */
  isSelf?: boolean;
  /** Unique runtime Docker network names from listContainers NetworkSettings. Omitted when none were observed. */
  networks?: string[];
}

export interface ClassifiedImage {
  Id: string;
  RepoTags: string[];
  Size: number;
  Containers: number;
  /** Deduped, localeCompare-sorted Sencho stacks that currently use this image. */
  usedByStacks: string[];
  /** First entry of usedByStacks, or null when unused / unmanaged-only. */
  managedBy: string | null;
  managedStatus: 'managed' | 'unmanaged' | 'unused';
  isSencho: boolean;
  /** True when a StackUpdateRecoveryService/ServiceUpdateRecoveryService hold protects this image from pruning. Additive: does not change managedStatus semantics. */
  rollbackProtected: boolean;
  rollbackProtectionKind?: 'stack' | 'service';
}

export interface PortInUseInfo {
  stack: string | null;
  container: string;
}

export interface ClassifiedVolume {
  Name: string;
  Driver: string;
  Mountpoint: string;
  Size: number;
  CreatedAt: string | null;
  managedBy: string | null;
  managedStatus: 'managed' | 'unmanaged';
  isSencho: boolean;
}

export interface ClassifiedNetwork {
  Id: string;
  Name: string;
  Driver: string;
  Scope: string;
  managedBy: string | null;
  managedStatus: 'managed' | 'unmanaged' | 'system';
  isSencho: boolean;
}

export interface TopologyContainer {
  id: string;
  name: string;
  ip: string;
  state: string;
  image: string;
  stack: string | null;
}

export interface TopologyNetwork {
  Id: string;
  Name: string;
  Driver: string;
  Scope: string;
  managedBy: string | null;
  managedStatus: 'managed' | 'unmanaged' | 'system';
  containers: TopologyContainer[];
}

/** A host-published port binding on a container. */
export interface DependencyPort {
  /** Host interface the port binds to ('' or '0.0.0.0'/'::' means all interfaces). */
  ip: string;
  publishedPort: number;
  privatePort: number | null;
  protocol: string;
}

/** A container as seen by the dependency map: compose identity plus its real
 *  runtime network/volume names and published ports. */
export interface DependencyContainer {
  id: string;
  name: string;
  /** com.docker.compose.service label, or null for non-compose containers. */
  service: string | null;
  /** Raw com.docker.compose.project label (may not map to a known stack). */
  composeProject: string | null;
  /** Resolved Sencho stack, or null when the container is not Sencho-managed. */
  stack: string | null;
  state: string;
  /**
   * Exit code from list Status when a parenthesized code is present
   * (e.g. "Exited (0) …", "Restarting (1) …"); null when none (e.g. "Up …", bare "Exited").
   * Required so Drift can fail closed on unknown codes.
   */
  exitCode: number | null;
  image: string;
  networks: { name: string; id: string; ip: string }[];
  /** Named-volume sources mounted by the container (bind mounts excluded). */
  volumes: string[];
  ports: DependencyPort[];
}

export interface DependencyNetwork {
  id: string;
  name: string;
  driver: string;
  scope: string;
  isSystem: boolean;
  ingress?: boolean;
  enableIPv6?: boolean;
  /** Raw com.docker.compose.project label (may not map to a known stack). */
  composeProject: string | null;
  /** Resolved Sencho stack this network belongs to, or null. */
  stack: string | null;
}

export interface DependencyVolume {
  name: string;
  driver: string;
  /** Present and true when the volume carries the secret volume label. */
  secret?: true;
  composeProject: string | null;
  /** Resolved Sencho stack this volume belongs to, or null. */
  stack: string | null;
}

/** One node-scoped snapshot of everything the dependency map needs. */
export interface DependencySnapshot {
  containers: DependencyContainer[];
  networks: DependencyNetwork[];
  volumes: DependencyVolume[];
}

export type NetworkDriver = 'bridge' | 'overlay' | 'macvlan' | 'host' | 'none';

export interface CreateNetworkOptions {
  Name: string;
  Driver?: NetworkDriver;
  IPAM?: {
    Config: Array<{
      Subnet?: string;
      Gateway?: string;
      IPRange?: string;
    }>;
  };
  Labels?: Record<string, string>;
  Internal?: boolean;
  Attachable?: boolean;
}

export interface LabelInventoryRow {
  id: string;
  name: string;
  state: string;
  stack: string | null;
  service: string | null;
  labels: Record<string, string>;
  imageId: string;
  inspectFailed: boolean;
}

/** A bind mount on a container, normalized from Docker inspect. */
export interface SocketInventoryMountRow {
  type: string;
  source: string | null;
  destination: string | null;
  readOnly: boolean;
  name: string | null;
}

/** A port binding on a container, normalized from Docker inspect or list. */
export interface SocketInventoryPortRow {
  privatePort: number | null;
  publicPort: number | null;
  /** The binding address, null when Docker did not provide a readable one. */
  ip: string | null;
  /** The reported transport, null when it was present but unreadable. */
  protocol: string | null;
}

export interface SocketInventoryNetworkRow {
  name: string;
  id: string | null;
  ipAddress: string | null;
}

/**
 * One container as the socket inventory needs it: the runtime metadata an
 * authorized discovery read may use, with no raw environment values. Proxy API
 * flags are interpreted from the full environment before any bound is applied,
 * so bounding retained data cannot invert a flag's meaning.
 */
export interface SocketInventoryContainerRow {
  id: string;
  name: string;
  state: string;
  /** Docker's human-readable status line (for example "Exited (0) 2 days ago"). */
  status: string;
  image: string;
  imageId: string;
  stack: string | null;
  service: string | null;
  composeProject: string | null;
  composeWorkingDir: string | null;
  labels: Record<string, string>;
  /** The labels to return, when some of `labels` are left out. */
  shownLabels?: Record<string, string>;
  inspectFailed: boolean;
  health: string | null;
  mounts: SocketInventoryMountRow[];
  ports: SocketInventoryPortRow[];
  exposedPorts: string[];
  networks: SocketInventoryNetworkRow[];
  /** Recognized proxy API group names enabled with the literal value `1`. */
  apiGroups: string[];
  /** null when the security fact was present but could not be read. */
  privileged: boolean | null;
  /** null when the security fact was present but could not be read. */
  readonlyRootfs: boolean | null;
  /** A metadata list exceeded a bound or could not be read completely; the row is incomplete. */
  metadataTruncated: boolean;
}

/** One bounded container listing for the socket inventory. */
export interface SocketInventoryListResult {
  rows: SocketInventoryContainerRow[];
  /** Containers Docker listed, before the inspection bound was applied. */
  listedContainers: number;
  truncated: boolean;
}

/**
 * How the Docker endpoint guard treats a stop. `batch-checked` skips the guard,
 * for a caller that has just checked the whole batch with
 * `assertNoDockerEndpointContainers` and must not pay for every check twice.
 */
export interface StopContainerOptions {
  endpointGuard?: 'batch-checked';
}

/**
 * How the Docker endpoint guard treats a restart: `batch-checked` as for a
 * stop, or `allow-provider-restart`, which runs the guard but lets a restart of
 * the Docker endpoint provider itself through. For Auto-Heal, which restarts an
 * unhealthy proxy on purpose: bouncing it is the fix. The owner of a namespace
 * the provider or Sencho runs in, a labeled container, and a mislabeled one are
 * still refused. One field rather than two flags, so the two intents cannot be
 * combined into a silent full bypass.
 */
export interface RestartContainerOptions {
  endpointGuard?: 'batch-checked' | 'allow-provider-restart';
}

class DockerController {
  private static readonly SYSTEM_NETWORKS = new Set(['bridge', 'host', 'none']);
  /**
   * Cache of container last-start times (unix seconds), keyed by `${nodeId}:${containerId}`.
   * Static because getInstance() hands out throwaway instances per request; the cache must
   * outlive them so status polls do not re-inspect every container every few seconds.
   */
  private static startedAtCache = new Map<string, { startedAtSeconds: number; cachedAtMs: number }>();
  private docker: Docker;
  private nodeId: number;

  private constructor(nodeId: number) {
    this.nodeId = nodeId;
    this.docker = NodeRegistry.getInstance().getDocker(nodeId);
  }

  public static getInstance(nodeId?: number): DockerController {
    const id = nodeId ?? NodeRegistry.getInstance().getDefaultNodeId();
    return new DockerController(id);
  }

  public getDocker(): Docker {
    return this.docker;
  }

  /**
   * The socket the active Docker client will dial: a unix path or the Windows
   * named pipe. Dockerode resolves an unset `DOCKER_HOST` lazily (Docker
   * Desktop's `~/.docker/run/docker.sock` can win over
   * `/var/run/docker.sock`), so discovery must ask the client instead of
   * assuming the conventional path. Returns null for tcp/ssh clients and when
   * the modem cannot be inspected.
   */
  public async getDockerSocketPath(): Promise<string | null> {
    const modem = (this.docker as unknown as {
      modem?: {
        socketPath?: string | (() => string | Promise<string>);
        getSocketPath?: () => Promise<string | undefined>;
      };
    }).modem;
    if (!modem) return null;
    try {
      if (typeof modem.getSocketPath === 'function') {
        const resolved = await modem.getSocketPath();
        return typeof resolved === 'string' && resolved.length > 0 ? resolved : null;
      }
      if (typeof modem.socketPath === 'string') return modem.socketPath || null;
      if (typeof modem.socketPath === 'function') {
        const resolved = await modem.socketPath();
        return typeof resolved === 'string' && resolved.length > 0 ? resolved : null;
      }
    } catch {
      return null;
    }
    return null;
  }

  /** Drop the cached client for this node so the next lookup opens a new connection. */
  public resetDockerConnection(): void {
    NodeRegistry.getInstance().resetDockerConnection(this.nodeId);
  }

  private validateApiData<T>(data: any): T {
    // If the daemon port points to a web server (like Sencho UI), Dockerode receives HTML
    if (typeof data === 'string') {
      throw new Error("Invalid response from Docker API. Did you provide a web port instead of the Docker daemon port?");
    }
    return data as T;
  }

  /**
   * Docker daemon disk usage, with an optional rollback-hold exclusion.
   * `excludeHeldImages` makes the figure mean "what a prune can actually
   * free": rollback-held images (sencho-rb/*:hold) are counted by the daemon
   * as unused but every Sencho prune path refuses to remove them, so figures
   * that claim prunability must subtract them. When held state cannot be
   * read, reclaimable image bytes and count are 0 so the figure cannot
   * exceed what prune will free (unique-byte subtraction can leave
   * shared-layer residue). The default keeps the raw daemon math for
   * callers whose claim is "unused Docker data" (the MonitorService
   * janitor alert), not "what a prune frees".
   */
  public async getDiskUsage(opts?: { excludeHeldImages: boolean }) {
    return this.computeDiskUsage(await this.docker.df(), opts);
  }

  private async computeDiskUsage(
    df: Awaited<ReturnType<Docker['df']>>,
    opts?: { excludeHeldImages: boolean },
  ) {
    const reclaimableContainers = (items: any[]) => {
      if (!items || !Array.isArray(items)) return { bytes: 0, count: 0 };
      // Count only the containers `docker container prune` will actually
      // remove: created, exited, and dead. A paused or restarting container
      // survives the prune, so counting it leaves a residue the banner can
      // never clear no matter which prune the operator runs.
      const prunableStates = new Set(['created', 'exited', 'dead']);
      const reclaimable = items.filter(i => prunableStates.has(String(i.State).toLowerCase()));
      // Size by the writable layer only. `docker system df` reports a stopped
      // container's reclaimable as its SizeRw; SizeRootFs additionally includes
      // the read-only image layers, which removing the container never frees,
      // so using it over-reports what a prune actually reclaims.
      const bytes = reclaimable.reduce((acc, item) => {
        const size = typeof item.SizeRw === 'number' && item.SizeRw > 0 ? item.SizeRw : 0;
        return acc + size;
      }, 0);
      return { bytes, count: reclaimable.length };
    };

    // Prefer the daemon's own ImageUsage.Reclaimable (Docker API v1.44+); it is
    // the exact number `docker system df` displays and accounts for shared
    // layers correctly. On older daemons, fall back to LayersSize minus the
    // unique-to-in-use bytes, the same arithmetic the CLI uses internally.
    // Summing per-image Size/VirtualSize would over-report by the multiplicity
    // of every shared layer (the old bug that inflated the banner).
    const reclaimableImages = (items: any[], layersSize: number, serverReclaimable: number | undefined) => {
      if (!items || !Array.isArray(items)) return { bytes: 0, count: 0 };
      const reclaimable = items.filter(i => (i?.Containers ?? 0) === 0);
      if (serverReclaimable !== undefined && serverReclaimable >= 0) {
        return { bytes: serverReclaimable, count: reclaimable.length };
      }
      let used = 0;
      for (const item of items) {
        if (!item || (item.Containers ?? 0) <= 0) continue;
        // Choose the best non-negative size: prefer VirtualSize, fall back to
        // Size. If neither is known the image is truly unaccountable; skipping
        // it leaks at most one image's worth of bytes into the reclaim total.
        let virt = -1;
        if (typeof item.VirtualSize === 'number' && item.VirtualSize >= 0) {
          virt = item.VirtualSize;
        } else if (typeof item.Size === 'number' && item.Size >= 0) {
          virt = item.Size;
        }
        if (virt < 0) continue;
        // SharedSize === -1 (or absent) means "unknown" on older daemons. Treat
        // it as 0 so the image's full size counts as in-use. Under-reporting
        // reclaimable is the safer direction; the previous skip-on-(-1) path
        // moved those bytes into the reclaimable total and re-inflated it.
        const shared = typeof item.SharedSize === 'number' && item.SharedSize >= 0
          ? item.SharedSize
          : 0;
        used += Math.max(0, virt - shared);
      }
      const bytes = Math.max(0, (layersSize || 0) - used);
      return { bytes, count: reclaimable.length };
    };

    const reclaimableVolumes = (items: any[]) => {
      if (!items || !Array.isArray(items)) return { bytes: 0, count: 0 };
      const reclaimable = items.filter(i => i.UsageData?.RefCount === 0);
      const bytes = reclaimable.reduce((acc, item) => acc + measuredVolumeSize(item.UsageData), 0);
      return { bytes, count: reclaimable.length };
    };

    const reclaimableBuildCache = (items: any[]) => {
      if (!items || !Array.isArray(items)) return { bytes: 0, count: 0 };
      const reclaimable = items.filter(i => i.InUse === false);
      const bytes = reclaimable.reduce((acc, item) => acc + (item.Size || 0), 0);
      return { bytes, count: reclaimable.length };
    };

    const imageUsage = (df as { ImageUsage?: { Reclaimable?: number } }).ImageUsage;
    let images = df.Images
      ? reclaimableImages(df.Images, df.LayersSize ?? 0, imageUsage?.Reclaimable)
      : { bytes: 0, count: 0 };

    if (opts?.excludeHeldImages === true && Array.isArray(df.Images) && df.Images.length > 0) {
      // Only images that counted as reclaimable (Containers === 0) are
      // adjusted, so bytes and count stay consistent subsets of the base
      // figures. Dynamic import avoids the static cycle (StackUpdateRecoveryService
      // imports this class; see getClassifiedResources below for the same pattern).
      const { readHeldImageLookup } = await import('./recoveryHeldImages');
      const held = readHeldImageLookup(this.nodeId);
      if (held.unknown) {
        images = { bytes: 0, count: 0 };
      } else {
        const sharedSizes = DockerController.mapSharedSizesFromDf(df);
        let heldBytes = 0;
        let heldCount = 0;
        for (const img of df.Images) {
          if (!img?.Id || (img.Containers ?? 0) !== 0 || !held.isHeld(img.Id)) continue;
          heldBytes += DockerController.imageUniqueBytes(img, sharedSizes);
          heldCount += 1;
        }
        images = {
          bytes: Math.max(0, images.bytes - heldBytes),
          count: Math.max(0, images.count - heldCount),
        };
      }
    }

    const containers = df.Containers ? reclaimableContainers(df.Containers) : { bytes: 0, count: 0 };
    const volumes = df.Volumes ? reclaimableVolumes(df.Volumes) : { bytes: 0, count: 0 };
    const buildCache = df.BuildCache ? reclaimableBuildCache(df.BuildCache) : { bytes: 0, count: 0 };

    return {
      reclaimableImages: images.bytes,
      reclaimableContainers: containers.bytes,
      reclaimableVolumes: volumes.bytes,
      reclaimableBuildCache: buildCache.bytes,
      reclaimableImageCount: images.count,
      reclaimableContainerCount: containers.count,
      reclaimableVolumeCount: volumes.count,
      reclaimableBuildCacheCount: buildCache.count,
    };
  }

  /** True when the image summary carries the durable recovery helper label. */
  private static isRecoveryHelperImage(img: { Labels?: Record<string, string> | null }): boolean {
    return Boolean(img.Labels?.[RECOVERY_HELPER_IMAGE_LABEL]);
  }

  /**
   * The distinct repository names an image is referenced by, across tags and
   * digests. Docker refuses a non-forced ID removal when more than one
   * repository references the image, so the plan cannot promise it.
   */
  private static imageRepositoryIdentities(img: {
    RepoTags?: string[] | null;
    RepoDigests?: string[] | null;
  }): Set<string> {
    const repositories = new Set<string>();
    const repositoryOf = (ref: string): string | null => {
      if (!ref || ref === '<none>:<none>') return null;
      const at = ref.indexOf('@');
      const withoutDigest = at === -1 ? ref : ref.slice(0, at);
      if (!withoutDigest) return null;
      const lastSlash = withoutDigest.lastIndexOf('/');
      const lastColon = withoutDigest.lastIndexOf(':');
      return lastColon > lastSlash ? withoutDigest.slice(0, lastColon) : withoutDigest;
    };
    for (const ref of [...(img.RepoTags ?? []), ...(img.RepoDigests ?? [])]) {
      const repository = repositoryOf(ref);
      if (repository) repositories.add(repository);
    }
    return repositories;
  }

  /** True when a non-forced full-ID removal must be refused for multiple repositories. */
  private static hasMultipleRepositoryIdentities(img: {
    RepoTags?: string[] | null;
    RepoDigests?: string[] | null;
  }): boolean {
    return DockerController.imageRepositoryIdentities(img).size > 1;
  }

  /**
   * Whether the image listing proves that no container uses this image.
   *
   * Docker Engine 28.2 and older report `Containers: -1` in the image list:
   * the count is unavailable there, not zero. Treating that sentinel as "in
   * use" made every image unprunable on those engines. An unavailable count
   * cannot prove a container either, so the removal stays unforced: the daemon
   * still refuses to delete an image a container references.
   */
  private static imageHasNoKnownContainerRef(img: { Containers?: number | null }): boolean {
    return typeof img.Containers !== 'number' || img.Containers <= 0;
  }

  /** True when an image is unused and has no meaningful tag (dangling / untagged). */
  private static isDanglingImage(img: { RepoTags?: string[] | null; Containers?: number }): boolean {
    if (!DockerController.imageHasNoKnownContainerRef(img)) return false;
    const tags = img.RepoTags ?? [];
    if (tags.length === 0) return true;
    return tags.every((t) => t === '<none>:<none>');
  }

  /** The held-image state read immediately before a review or removal. */
  private async readImageHoldState(): Promise<
    { unknown: true } | { unknown: false; isHeld: (imageId: string) => boolean }
  > {
    try {
      // Dynamic import keeps the static cycle out of the module graph (the
      // recovery services import this controller).
      const { readHeldImageLookup } = await import('./recoveryHeldImages');
      return readHeldImageLookup(this.nodeId);
    } catch (error) {
      console.error(
        '[DockerController] Could not read held images:',
        sanitizeForLog(getErrorMessage(error, String(error))),
      );
      return { unknown: true };
    }
  }

  /**
   * The bytes attributable to one removed image. `Size - SharedSize` excludes
   * layers another image still references, so it cannot over-count retained
   * layers. It is still only an estimate: a layer shared only among removed
   * images is freed once but subtracted from each, and a BuildKit cache can
   * retain the payload after the image metadata is gone. Without storage proof
   * the actual freed bytes are unknown. When the daemon does not report
   * SharedSize the attributable figure is unknown rather than the full Size.
   */
  private static attributableImageBytes(img: {
    Size?: number;
    VirtualSize?: number;
    SharedSize?: number;
  }): { bytes: number | null; estimated: boolean } {
    let size: number | null = null;
    if (typeof img.Size === 'number' && Number.isFinite(img.Size) && img.Size >= 0) size = img.Size;
    else if (typeof img.VirtualSize === 'number' && Number.isFinite(img.VirtualSize) && img.VirtualSize >= 0) {
      size = img.VirtualSize;
    }
    if (size === null) return { bytes: null, estimated: false };
    if (typeof img.SharedSize !== 'number' || !Number.isFinite(img.SharedSize) || img.SharedSize < 0) {
      return { bytes: null, estimated: false };
    }
    return { bytes: Math.max(0, size - img.SharedSize), estimated: true };
  }

  /**
   * Re-read one reviewed image and remove it only if its live state still
   * matches the review. Shared by the batch primitive and the itemized plan so
   * neither path ever deletes by a mutable tag. A held or protected image is a
   * failed removal, not a success; an image that is already absent is not a
   * failure because there is nothing left to remove.
   */
  private async removeReviewedImage(
    planned: PruneImageSummary,
    options: {
      eligible: (img: PruneImageSummary) => boolean;
      verify?: (fresh: PruneImageSummary, reviewed: PruneImageSummary) => Promise<boolean> | boolean;
      isImageHeld?: (imageId: string) => boolean;
    },
  ): Promise<
    | { status: 'removed'; bytes: number | null; estimated: boolean }
    | { status: 'absent' }
    | { status: 'in-use' }
    | { status: 'failed'; error: string }
  > {
    const holds = await this.readImageHoldState();
    if (holds.unknown) {
      return { status: 'failed', error: 'Held image state is unreadable, so this image was not removed' };
    }
    const selfIdentity = SelfIdentityService.getInstance();
    const isProtected = (img: PruneImageSummary): boolean =>
      DockerController.isRecoveryHelperImage(img)
      || selfIdentity.isOwnImage(img.Id)
      || isFullySyntheticHoldImage(img.RepoTags ?? [])
      || holds.isHeld(img.Id)
      || options.isImageHeld?.(img.Id) === true;
    if (isProtected(planned)) {
      return { status: 'failed', error: `Image ${sanitizeForLog(planned.Id)} is protected or held` };
    }

    let fresh: PruneImageSummary | undefined;
    try {
      fresh = (await this.docker.listImages(LIST_IMAGES_WITH_SHARED_SIZE) as PruneImageSummary[])
        .find((img) => img.Id === planned.Id);
    } catch (error) {
      return {
        status: 'failed',
        error: `Could not re-read image ${sanitizeForLog(planned.Id)} before removal: `
          + sanitizeForLog(getErrorMessage(error, String(error))),
      };
    }
    if (!fresh) return { status: 'absent' };
    if (fresh.Id !== planned.Id) {
      return { status: 'failed', error: `Image identity changed before removal: ${sanitizeForLog(planned.Id)}` };
    }
    if (isProtected(fresh)) {
      return { status: 'failed', error: `Image ${sanitizeForLog(fresh.Id)} became protected or held before removal` };
    }
    if (!DockerController.imageHasNoKnownContainerRef(fresh)) {
      return { status: 'failed', error: `Image ${sanitizeForLog(fresh.Id)} gained a container before removal` };
    }
    if (!pruneImageReferencesEqual(planned.RepoTags, fresh.RepoTags)) {
      return { status: 'failed', error: `Image references changed before removal: ${sanitizeForLog(fresh.Id)}` };
    }
    // Tag clearing must never touch an image a container references. The
    // image summary cannot prove that on Engine 28.2 and older, where its
    // count is unavailable, so the authoritative container list decides.
    const containerImageIds = await this.liveContainerImageIds();
    if (containerImageIds === null) {
      return {
        status: 'failed',
        error: `Container image references are unreadable, so image ${sanitizeForLog(fresh.Id)} was not removed`,
      };
    }
    if (containerImageIds.has(fresh.Id)) {
      return { status: 'in-use' };
    }
    if (!options.eligible(fresh)) {
      return { status: 'failed', error: `Image ${sanitizeForLog(fresh.Id)} is no longer eligible for this prune` };
    }
    if (options.verify) {
      let verified = false;
      try {
        verified = await options.verify(fresh, planned);
      } catch (error) {
        return {
          status: 'failed',
          error: `Image ${sanitizeForLog(fresh.Id)} ownership could not be read before removal: `
            + sanitizeForLog(getErrorMessage(error, String(error))),
        };
      }
      if (!verified) {
        return {
          status: 'failed',
          error: `Image ${sanitizeForLog(fresh.Id)} ownership could not be verified before removal`,
        };
      }
    }

    // A non-forced full-ID delete is refused while the image carries two or
    // more references, even two tags in one repository. Clear every reviewed
    // tag but the last, so the final reference is still removed by full ID.
    // The delete stays unforced, so a container that references the image
    // still refuses it.
    const reviewedTags = normalizePruneImageReferences(fresh.RepoTags);
    const tagsToClear = reviewedTags.slice(0, -1);
    const cleared = await this.clearReviewedImageTags(fresh.Id, tagsToClear);
    if (cleared.status === 'failed') return cleared;

    if (tagsToClear.length > 0) {
      // A reference added after the review must not be removed with the image.
      let after: PruneImageSummary | undefined;
      try {
        after = (await this.docker.listImages(LIST_IMAGES_WITH_SHARED_SIZE) as PruneImageSummary[])
          .find((img) => img.Id === fresh.Id);
      } catch (error) {
        return {
          status: 'failed',
          error: `Could not confirm the references of image ${sanitizeForLog(fresh.Id)} after untagging: `
            + sanitizeForLog(getErrorMessage(error, String(error))),
        };
      }
      const reviewed = new Set(reviewedTags);
      const unexpected = normalizePruneImageReferences(after?.RepoTags)
        .filter((ref) => !reviewed.has(ref));
      if (unexpected.length > 0) {
        return {
          status: 'failed',
          error: `Image ${sanitizeForLog(fresh.Id)} gained a repository tag before removal: `
            + sanitizeForLog(unexpected.join(', ')),
        };
      }
    }

    try {
      // Not forced. The daemon refuses this when a registered container now
      // references the image. A container create in flight that has not
      // registered its container yet can still slip through the final window
      // after the list; Docker has no conditional delete that could close that
      // residual.
      await this.docker.getImage(fresh.Id).remove({ force: false, noprune: true });
      const attributable = DockerController.attributableImageBytes(fresh);
      return { status: 'removed', bytes: attributable.bytes, estimated: attributable.estimated };
    } catch (error) {
      if (DockerController.dockerIsNotFound(error)) {
        // The last reviewed tag was already the image's final reference.
        const attributable = DockerController.attributableImageBytes(fresh);
        return { status: 'removed', bytes: attributable.bytes, estimated: attributable.estimated };
      }
      // When the engine could not report a container count, a refusal that
      // names a container is the daemon proving the image is in use. Docker's
      // own prune skips that image; report it as skipped, not as a failure.
      const containersUnknown = typeof fresh.Containers !== 'number' || fresh.Containers < 0;
      if (containersUnknown && DockerController.dockerReportsImageInUse(error)) {
        return { status: 'in-use' };
      }
      return {
        status: 'failed',
        error: `Removal of image ${sanitizeForLog(fresh.Id)} was refused: `
          + sanitizeForLog(getErrorMessage(error, String(error))),
      };
    }
  }

  /**
   * The full image IDs referenced by any container, from the authoritative
   * container list. The image summary's `Containers` count is unavailable on
   * Engine 28.2 and older, so it cannot decide whether an image is unused
   * there. A null result means the list could not be read and the caller must
   * fail closed rather than treat every image as free.
   */
  private async liveContainerImageIds(): Promise<Set<string> | null> {
    try {
      const containers = await this.docker.listContainers({ all: true }) as Array<{ ImageID?: string }>;
      const ids = new Set<string>();
      for (const container of containers) {
        if (typeof container.ImageID === 'string' && container.ImageID.length > 0) {
          ids.add(container.ImageID);
        }
      }
      return ids;
    } catch (error) {
      console.error(
        '[DockerController] Could not read container image references:',
        sanitizeForLog(getErrorMessage(error, String(error))),
      );
      return null;
    }
  }

  /** True when a daemon conflict says a container references the image. */
  private static dockerReportsImageInUse(error: unknown): boolean {
    const statusCode = (error as { statusCode?: number }).statusCode;
    if (statusCode !== 409) return false;
    const message = error instanceof Error ? error.message : String(error);
    return /is being used by|is using its referenced image/i.test(message);
  }

  /**
   * Untag the reviewed references of one image before its unforced full-ID
   * delete. Each tag is inspected immediately before it is cleared: when the
   * tag now names a different image the removal stops instead of taking that
   * image's tag. A tag that disappeared meanwhile is skipped; the caller's
   * final re-list notices a tag added after the review.
   */
  private async clearReviewedImageTags(
    imageId: string,
    reviewedTags: readonly string[],
  ): Promise<{ status: 'cleared' } | { status: 'failed'; error: string }> {
    for (const ref of reviewedTags) {
      let currentId: string | undefined;
      try {
        const inspected = await this.docker.getImage(ref).inspect() as { Id?: string };
        currentId = inspected?.Id;
      } catch (error) {
        if (DockerController.dockerIsNotFound(error)) continue;
        return {
          status: 'failed',
          error: `Could not re-read tag ${sanitizeForLog(ref)} of image ${sanitizeForLog(imageId)}: `
            + sanitizeForLog(getErrorMessage(error, String(error))),
        };
      }
      if (currentId !== imageId) {
        return {
          status: 'failed',
          error: `Tag ${sanitizeForLog(ref)} now names a different image, so image `
            + `${sanitizeForLog(imageId)} was not removed`,
        };
      }
      try {
        await this.docker.getImage(ref).remove({ force: false, noprune: true });
      } catch (error) {
        if (DockerController.dockerIsNotFound(error)) continue;
        return {
          status: 'failed',
          error: `Untagging ${sanitizeForLog(ref)} of image ${sanitizeForLog(imageId)} was refused: `
            + sanitizeForLog(getErrorMessage(error, String(error))),
        };
      }
    }
    return { status: 'cleared' };
  }

  /**
   * The one verified image-prune primitive. It reviews a listing, excludes the
   * recovery helper, Sencho's own images and every fresh rollback hold, then
   * re-reads each candidate's live summary and the hold set immediately before
   * removal. A removal is only attempted when the same full image ID is still
   * present, has no containers, still carries the reviewed reference set, and
   * still passes the caller's eligibility and ownership check. The delete is by
   * full ID with `force: false`. Docker refuses that removal when a registered
   * container references the image or the image has two or more references.
   * Docker has no conditional delete: a single tag, a rollback hold, or a
   * container create that has resolved the image but not registered its
   * container yet can slip through the final window between the live list and
   * the DELETE. A create in flight is not visible to the daemon's reference
   * check and cannot be closed from outside the daemon. These are inherent
   * residuals and are documented, not claimed closed.
   *
   * An image that was not in the reviewed listing is never a candidate, so a
   * newly dangling image is left alone. Any rejected or unverified removal
   * makes the whole result a failure; an image that disappeared before its turn
   * counts as already absent. Reclaimed bytes are an estimate of the
   * attributable bytes of the images this run removed, excluding layers
   * another image still shares. Every computed image figure is marked
   * estimated; actual freed storage is unknown without an independent proof.
   * The figure is unknown when the daemon does not report a shared size.
   */
  private async pruneImagesVerified(options: {
    context: string;
    eligible: (img: PruneImageSummary) => boolean;
    /** Re-check ownership against live state; false refuses the removal. */
    verify?: (fresh: PruneImageSummary, reviewed: PruneImageSummary) => Promise<boolean> | boolean;
    /** Extra hold predicate supplied by a caller. It can only protect more images. */
    isImageHeld?: (imageId: string) => boolean;
  }): Promise<ImagePruneResult> {
    const failures: string[] = [];
    const initialHolds = await this.readImageHoldState();
    if (initialHolds.unknown) {
      return {
        success: false,
        reclaimedBytes: 0,
        reclaimedBytesUnknown: true,
        reclaimedBytesEstimated: false,
        failures: ['Held image state is unreadable, so no image was removed'],
      };
    }

    // The image summary's container count is unavailable on Engine 28.2 and
    // older. The container list is authoritative on every engine, so it
    // decides whether an image is free; an unreadable list removes nothing.
    const containerImageIds = await this.liveContainerImageIds();
    if (containerImageIds === null) {
      return {
        success: false,
        reclaimedBytes: 0,
        reclaimedBytesUnknown: true,
        reclaimedBytesEstimated: false,
        failures: ['Container image references are unreadable, so no image was removed'],
      };
    }

    const selfIdentity = SelfIdentityService.getInstance();
    const isProtected = (img: PruneImageSummary): boolean =>
      DockerController.isRecoveryHelperImage(img)
      || selfIdentity.isOwnImage(img.Id)
      || isFullySyntheticHoldImage(img.RepoTags ?? [])
      || initialHolds.isHeld(img.Id)
      || options.isImageHeld?.(img.Id) === true;

    // The reviewed listing is the only source of candidates. An image that
    // becomes dangling after this point is not on it and is left alone.
    const reviewed = (await this.docker.listImages(LIST_IMAGES_WITH_SHARED_SIZE) as PruneImageSummary[])
      .filter((img) => !containerImageIds.has(img.Id) && options.eligible(img) && !isProtected(img));

    let reclaimedBytes = 0;
    let reclaimedBytesUnknown = false;
    let reclaimedBytesEstimated = false;
    for (const planned of reviewed) {
      // Re-reads the hold set and the candidate's live summary immediately
      // before this removal; an unreadable set or a changed candidate fails.
      const removal = await this.removeReviewedImage(planned, options);
      if (removal.status === 'removed') {
        if (removal.bytes === null) reclaimedBytesUnknown = true;
        else reclaimedBytes += removal.bytes;
        if (removal.estimated) reclaimedBytesEstimated = true;
      } else if (removal.status === 'failed') {
        failures.push(removal.error);
      }
    }

    if (failures.length > 0) {
      console.warn(`[${options.context}] Verified image prune did not complete: ${failures.join('; ')}`);
    }
    return {
      success: failures.length === 0,
      reclaimedBytes,
      reclaimedBytesUnknown,
      reclaimedBytesEstimated,
      failures,
    };
  }

  // Sencho's own image, networks, and named volumes are always in use by the
  // running container, so Docker's server-side prune APIs (pruneContainers,
  // pruneNetworks) skip them by definition, and so does the volume prune, which
  // lists only unused volumes (pruneVolumesEnumerated). Images never use a
  // server-side prune: `pruneImagesVerified` excludes the recovery helper and
  // self image explicitly, because the helper is untagged and unused.
  public async pruneSystem(
    target: 'containers' | 'images' | 'networks' | 'volumes',
    labelFilter?: string,
    isImageHeld?: (imageId: string) => boolean,
  ): Promise<PruneResult> {
    let spaceReclaimed = 0;
    if (target === 'containers') {
      const filters: Record<string, string[]> = {};
      if (labelFilter) filters.label = [labelFilter];
      const r = await this.docker.pruneContainers({ filters });
      spaceReclaimed = r.SpaceReclaimed || 0;
    } else if (target === 'images') {
      // Never Docker's bulk image prune: it selects its own candidates at
      // request time and cannot see rollback holds. The verified enumeration
      // reviews unused images and re-reads holds before each removal.
      return this.pruneImagesVerified({
        context: 'pruneSystem(images)',
        eligible: (img) => DockerController.imageHasNoKnownContainerRef(img)
          && (!labelFilter || DockerController.matchesLabelFilter(img.Labels, labelFilter)),
        isImageHeld,
      });
    } else if (target === 'networks') {
      const filters: Record<string, string[]> = {};
      if (labelFilter) filters.label = [labelFilter];
      const r = await this.docker.pruneNetworks({ filters });
      spaceReclaimed = (r as { SpaceReclaimed?: number }).SpaceReclaimed || 0;
    } else if (target === 'volumes') {
      // Never Docker's bulk volume prune. The recovery repository could be
      // excluded there with one `label!` filter, but a secret volume needs a
      // second one, and the daemon ANDs several `label!` values (a volume is
      // kept only when it carries all of them). Choosing the bulk call from a
      // listing taken first is no answer either: a first secret delivery can
      // create its volume between that listing and the prune. Removing one
      // listed volume at a time checks each volume's own labels instead, and a
      // volume created after the listing is not on it.
      return this.pruneVolumesEnumerated(labelFilter);
    }

    return {
      success: true,
      reclaimedBytes: spaceReclaimed
    };
  }

  /** True when a volume's labels satisfy a Docker `label` filter (`key` or `key=value`). */
  private static matchesLabelFilter(labels: Record<string, string> | null | undefined, labelFilter: string): boolean {
    const eq = labelFilter.indexOf('=');
    const key = eq === -1 ? labelFilter : labelFilter.slice(0, eq);
    if (!labels || !Object.prototype.hasOwnProperty.call(labels, key)) return false;
    return eq === -1 || labels[key] === labelFilter.slice(eq + 1);
  }

  /**
   * True when the daemon's own volume prune would consider this volume: the
   * `local` driver with no driver options. The daemon leaves plugin volumes
   * and option-backed local volumes (an NFS mount, a bind) out of every prune,
   * so the enumerated prune must too. A volume whose driver is not reported is
   * kept.
   */
  private static isDaemonPrunableVolume(vol: { Driver?: string | null; Options?: Record<string, string> | null }): boolean {
    if (vol.Driver !== 'local') return false;
    return !vol.Options || Object.keys(vol.Options).length === 0;
  }

  /**
   * The volume prune: every unused volume the daemon prune would remove
   * (`all=true`, so named volumes too, and only plain local volumes), except
   * secret volumes and the recovery repository, removed one by one. A volume
   * that gains a container between the listing and its removal is refused by
   * Docker and kept.
   */
  private async pruneVolumesEnumerated(labelFilter?: string): Promise<{ success: boolean; reclaimedBytes: number }> {
    const usage = DockerController.mapVolumeUsageFromDf(await this.safeVolumeDfSnapshot());
    const listed = await this.docker.listVolumes({ filters: { dangling: ['true'] } });
    const volumes = (listed?.Volumes ?? []) as Array<{
      Name: string;
      Labels?: Record<string, string> | null;
      Driver?: string | null;
      Options?: Record<string, string> | null;
    }>;
    let reclaimedBytes = 0;
    for (const vol of volumes) {
      if (!DockerController.isDaemonPrunableVolume(vol)) continue;
      if (isSecretVolumeRef(vol.Name, vol.Labels)) continue;
      if (DockerController.isRecoveryRepositoryLabel(vol.Labels ?? undefined)) continue;
      if (labelFilter && !DockerController.matchesLabelFilter(vol.Labels, labelFilter)) continue;
      try {
        await this.docker.getVolume(vol.Name).remove({ force: false });
        reclaimedBytes += usage.get(vol.Name)?.size ?? 0;
      } catch (e) {
        console.warn(`[pruneSystem] Kept volume ${sanitizeForLog(vol.Name)}:`, sanitizeForLog(getErrorMessage(e, String(e))));
      }
    }
    return { success: true, reclaimedBytes };
  }

  // Prune ONLY dangling (untagged) images. Distinct from pruneSystem('images'),
  // which uses { dangling: { 'false': true } } to remove every unused image.
  // Used by the prune-on-update flow to reclaim the layers a pull/recreate
  // orphans, without touching tagged images for stopped stacks.
  public async pruneDanglingImages(isImageHeld?: (imageId: string) => boolean): Promise<ImagePruneResult> {
    // Always use the verified enumeration: the bulk prune API cannot consult
    // SelfIdentityService or recovery holds, and the recovery helper is
    // untagged and unreferenced, so Docker would remove the only program that
    // can read this node's points.
    return this.pruneImagesVerified({
      context: 'pruneDanglingImages',
      eligible: (img) => DockerController.isDanglingImage(img),
      isImageHeld,
    });
  }

  public async getImages() {
    const data = await this.docker.listImages({ all: false });
    return this.validateApiData<any[]>(data);
  }

  public async getVolumes() {
    const data = await this.docker.listVolumes();
    const validated = this.validateApiData<any>(data);
    return validated.Volumes || [];
  }

  public async getNetworks() {
    const data = await this.docker.listNetworks();
    return this.validateApiData<any[]>(data);
  }

  public async getClassifiedResources(knownStackNames: string[]): Promise<{
    images: ClassifiedImage[];
    volumes: ClassifiedVolume[];
    networks: ClassifiedNetwork[];
  }> {
    const debug = isDebugEnabled();
    const t0 = debug ? Date.now() : 0;
    const knownSet = new Set(knownStackNames);
    const baseDir = this.composeBaseDir();

    const [rawImages, rawVolumeData, rawNetworks, allContainers, projectToStack] = await Promise.all([
      this.docker.listImages({ all: false }),
      this.docker.listVolumes(),
      this.docker.listNetworks(),
      this.docker.listContainers({ all: true }),
      DockerController.resolveProjectNameMap(knownStackNames, baseDir, { nodeId: this.nodeId }),
    ]);

    const rawVolumes: any[] = (this.validateApiData<any>(rawVolumeData)).Volumes || [];

    // Build fallback lookup structures for container-to-stack resolution
    const absDirToStack = DockerController.buildAbsDirMap(knownStackNames, baseDir);
    const resolvedBase = path.resolve(baseDir);

    // Build imageId → set of Sencho stacks (multi-stack reverse index) and
    // imageId → container count. The count comes from the container list
    // because Engine 28.2 and older report `Containers: -1` in the image
    // summary, which cannot tell a used image from a free one.
    const imageToStacks = new Map<string, Set<string>>();
    const imageContainerCounts = new Map<string, number>();
    for (const c of allContainers as any[]) {
      if (!c.ImageID) continue;
      imageContainerCounts.set(c.ImageID, (imageContainerCounts.get(c.ImageID) ?? 0) + 1);
      const stack = DockerController.resolveContainerStack(
        c.Labels, projectToStack, knownSet, absDirToStack, resolvedBase,
      );
      if (!stack) continue;
      const set = imageToStacks.get(c.ImageID) ?? new Set<string>();
      set.add(stack);
      imageToStacks.set(c.ImageID, set);
    }

    const selfIdentity = SelfIdentityService.getInstance();

    // Dynamic (async) imports avoid a static cycle: StackUpdateRecoveryService
    // imports DockerController directly, and ServiceUpdateRecoveryService
    // reaches it transitively through ComposeService. It must be `await import`
    // rather than require(), which does not resolve under Vitest's loader.
    const { StackUpdateRecoveryService } = await import('./StackUpdateRecoveryService');
    const { ServiceUpdateRecoveryService } = await import('./ServiceUpdateRecoveryService');
    const stackHeld = StackUpdateRecoveryService.getInstance().getHeldImageIds(this.nodeId);
    const serviceHeld = ServiceUpdateRecoveryService.getInstance().getHeldImageIds(this.nodeId);
    // A null lookup means "held state unknown" (the DB read failed); treat it
    // as held so the badge never disagrees with the delete guard, which fails
    // the same way (recoveryHeldImages.ts's buildUnifiedHeldImagePredicate).
    const rollbackKind = (imageId: string): ClassifiedImage['rollbackProtectionKind'] => {
      if (stackHeld === null || stackHeld.has(imageId)) return 'stack';
      if (serviceHeld === null || serviceHeld.has(imageId)) return 'service';
      return undefined;
    };

    // Hide hold-only images from generic inventory. Dual-tagged images (registry
    // tag + hold) stay visible here with the badge below; generations still
    // surface in the Rollback tab.
    const images: ClassifiedImage[] = this.validateApiData<any[]>(rawImages)
      .map((img: any) => {
        const usedByStacks = [...(imageToStacks.get(img.Id) ?? [])].sort((a, b) => a.localeCompare(b));
        const managedBy = usedByStacks[0] ?? null;
        const containerCount = imageContainerCounts.get(img.Id) ?? 0;
        const managedStatus: ClassifiedImage['managedStatus'] =
          containerCount === 0 ? 'unused' :
          managedBy ? 'managed' : 'unmanaged';
        const rollbackProtectionKind = rollbackKind(img.Id);
        return {
          Id: img.Id,
          RepoTags: img.RepoTags ?? [],
          Size: img.Size ?? 0,
          Containers: containerCount,
          usedByStacks,
          managedBy,
          managedStatus,
          isSencho: selfIdentity.isOwnImage(img.Id),
          rollbackProtected: rollbackProtectionKind !== undefined,
          rollbackProtectionKind,
        };
      })
      .filter((img) => !isFullySyntheticHoldImage(img.RepoTags));

    const volumes: ClassifiedVolume[] = rawVolumes.map((vol: any) => {
      const stack = DockerController.resolveContainerStack(
        vol.Labels, projectToStack, knownSet, absDirToStack, resolvedBase,
      );
      const managedStatus: ClassifiedVolume['managedStatus'] = stack ? 'managed' : 'unmanaged';
      return {
        Name: vol.Name,
        Driver: vol.Driver,
        Mountpoint: vol.Mountpoint,
        Size: vol.UsageData?.Size ?? 0,
        CreatedAt: vol.CreatedAt ?? null,
        managedBy: stack,
        managedStatus,
        isSencho: selfIdentity.isOwnVolume(vol.Name),
      };
    });

    const networks: ClassifiedNetwork[] = this.validateApiData<any[]>(rawNetworks).map((net: any) => {
      if (DockerController.SYSTEM_NETWORKS.has(net.Name)) {
        return { Id: net.Id, Name: net.Name, Driver: net.Driver, Scope: net.Scope, managedBy: null, managedStatus: 'system' as const, isSencho: false };
      }
      const stack = DockerController.resolveContainerStack(
        net.Labels, projectToStack, knownSet, absDirToStack, resolvedBase,
      );
      const managedStatus: ClassifiedNetwork['managedStatus'] = stack ? 'managed' : 'unmanaged';
      return {
        Id: net.Id,
        Name: net.Name,
        Driver: net.Driver,
        Scope: net.Scope,
        managedBy: stack,
        managedStatus,
        isSencho: selfIdentity.isOwnNetwork(net.Id) || selfIdentity.isOwnNetwork(net.Name),
      };
    });

    if (debug) console.debug('[Resources:debug] Classification completed', {
      ms: Date.now() - t0, images: images.length, volumes: volumes.length, networks: networks.length,
    });

    return { images, volumes, networks };
  }

  /**
   * One section of `docker system df`. The daemon computes only the section
   * asked for (API 1.42+; an older daemon ignores the filter and answers in
   * full). Volumes and containers return in milliseconds, but the image
   * section takes tens of seconds on a containerd image store, so a caller that
   * needs only volume usage or container sizes must not pay for it.
   */
  private dfSection<T>(type: 'volume' | 'container'): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      this.docker.modem.dial(
        { path: '/system/df?', method: 'GET', options: { type }, statusCodes: { 200: true, 500: 'server error' } },
        (err: Error | null, data: unknown) => {
          if (err) return reject(err);
          // A web server on the daemon port answers with HTML (a string or Buffer).
          if (data === null || typeof data !== 'object' || Buffer.isBuffer(data)) {
            return reject(new Error('Unexpected response to the Docker df request'));
          }
          resolve(this.validateApiData<T>(data));
        },
      );
    });
  }

  /** Volume usage (RefCount/Size) from the volume section only; null on failure, like safeDfSnapshot. */
  private async safeVolumeDfSnapshot(): Promise<{
    Volumes?: Array<{ Name?: string; UsageData?: { RefCount?: number; Size?: number } }>;
  } | null> {
    try {
      return await this.dfSection('volume');
    } catch (e) {
      console.warn('[DockerController] Volume usage unavailable:', sanitizeForLog(getErrorMessage(e, String(e))));
      return null;
    }
  }

  /**
   * Volume usage by name, or an error when it cannot be read. Prune planning,
   * managed prune and the managed estimate all need it, and an unreadable
   * state must surface instead of reading as "no volumes to prune".
   */
  private async volumeUsageOrThrow(): Promise<Map<string, { refCount: number; size: number }>> {
    const snapshot = await this.safeVolumeDfSnapshot();
    if (!snapshot) throw new Error('Volume usage is unavailable, so volumes cannot be evaluated');
    return DockerController.mapVolumeUsageFromDf(snapshot);
  }

  /**
   * Per-image SharedSize from a `shared-size` image listing, or null when any
   * image's SharedSize is missing or -1 (unknown), so the caller can fall back to df.
   */
  private static sharedSizesFromListing(
    images: Array<{ Id: string; SharedSize?: number }>,
  ): Map<string, number> | null {
    const sizes = new Map<string, number>();
    for (const img of images) {
      if (typeof img.SharedSize !== 'number' || img.SharedSize < 0) return null;
      sizes.set(img.Id, img.SharedSize);
    }
    return sizes;
  }

  /**
   * Returns the `docker df` snapshot, or null if the call fails. The
   * destructive prune path uses this for a `LayersSize` before/after delta;
   * the estimate path uses it for a SharedSize lookup. Null on failure lets
   * each caller decide how to degrade rather than throwing mid-prune.
   */
  private async safeDfSnapshot(): Promise<{
    LayersSize?: number;
    Images?: Array<{ Id?: string; Size?: number; VirtualSize?: number; SharedSize?: number; Containers?: number }>;
    Volumes?: Array<{ Name?: string; UsageData?: { RefCount?: number; Size?: number } }>;
  } | null> {
    try {
      return await this.docker.df();
    } catch (e) {
      console.warn('[DockerController] docker df unavailable:', sanitizeForLog(getErrorMessage(e, String(e))));
      return null;
    }
  }

  /**
   * Volume RefCount/Size come from `docker system df`, not `GET /volumes`.
   * listVolumes returns UsageData: null on real daemons, so treating a missing
   * RefCount as "in use" (?? 1) would make every volume look non-prunable.
   */
  private static mapVolumeUsageFromDf(
    df: { Volumes?: Array<{ Name?: string; UsageData?: { RefCount?: number; Size?: number } }> } | null,
  ): Map<string, { refCount: number; size: number }> {
    const m = new Map<string, { refCount: number; size: number }>();
    if (!df?.Volumes) return m;
    for (const vol of df.Volumes) {
      if (!vol?.Name) continue;
      const refCount = vol.UsageData?.RefCount;
      // Missing RefCount is unknown usage; omit so callers treat as non-prunable.
      if (typeof refCount !== 'number') continue;
      m.set(vol.Name, {
        refCount,
        size: measuredVolumeSize(vol.UsageData),
      });
    }
    return m;
  }

  /**
   * Extracts `Id -> SharedSize` from a df snapshot. Treats missing or
   * negative (Docker's "unknown" sentinel) SharedSize as 0 so the caller
   * counts the image's full Size as unique, an under-report rather than an
   * over-report.
   */
  private static mapSharedSizesFromDf(
    df: { Images?: Array<{ Id?: string; SharedSize?: number }> } | null,
  ): Map<string, number> {
    const m = new Map<string, number>();
    if (!df?.Images) return m;
    for (const img of df.Images) {
      if (!img?.Id) continue;
      const s = typeof img.SharedSize === 'number' && img.SharedSize >= 0 ? img.SharedSize : 0;
      m.set(img.Id, s);
    }
    return m;
  }

  /** Unique-ish reclaim estimate for one image: Size/VirtualSize minus SharedSize. */
  private static imageUniqueBytes(
    img: { Id: string; Size?: number; VirtualSize?: number },
    sharedSizes: Map<string, number>,
  ): number {
    let virt = -1;
    if (typeof img.VirtualSize === 'number' && img.VirtualSize >= 0) virt = img.VirtualSize;
    else if (typeof img.Size === 'number' && img.Size >= 0) virt = img.Size;
    if (virt < 0) return 0;
    return Math.max(0, virt - (sharedSizes.get(img.Id) ?? 0));
  }

  /**
   * The shared fail-closed rule for a teardown that removes volumes: the
   * deleted stack's own identity must be readable, its project must not be
   * claimed by another stack, and no other stack on the teardown roster may be
   * unreadable. The same answer decides the pre-flight refusal and the cleanup,
   * so a delete never stops containers and only then keeps them for a cause it
   * could have named before touching anything.
   *
   * The unreadable folder is returned by name, never as an absolute path, so a
   * public response can say which folder to fix.
   */
  private async volumeCleanupClaim(
    stackName: string,
    project: string,
    identity?: { project: string | null; unknown: boolean },
  ): Promise<
    | { safe: true }
    | {
        safe: false;
        reason: 'identity-unreadable' | 'ambiguous-project' | 'other-stack' | 'unreadable-stack' | 'roster-unreadable' | 'container-outside-stack' | 'volume-before-stack' | 'volume-list-unreadable';
        unreadableStack?: string;
        /** The container that claims the project, and what to do about it. */
        container?: { reason: string; remedy: string };
      }
  > {
    const baseDir = this.composeBaseDir();
    let roster: { stacks: string[]; unreadable: string[] };
    try {
      roster = await FileSystemService.getInstance(this.nodeId).listStacksForTeardown();
    } catch {
      // Without a complete roster the project claim cannot be checked.
      return { safe: false, reason: 'roster-unreadable' };
    }
    // A container carrying this project from a folder that is not this stack's
    // is another claim on the project and its volumes. No stack folder on the
    // roster may prove it, so read the containers before deciding the project
    // is unused.
    const absDirToStack = DockerController.buildAbsDirMap(roster.stacks, baseDir);
    const containers = await this.docker.listContainers({ all: true }) as ClaimContainer[];
    for (const container of containers) {
      const claimed = container.Labels?.['com.docker.compose.project'];
      if (!claimed || normalizeComposeProjectName(claimed) !== project) continue;
      const foreign = await this.foreignContainer(container, stackName, project, absDirToStack, containers);
      if (foreign) return { safe: false, reason: 'container-outside-stack', container: foreign.refusal };
    }
    const index = await DockerController.buildOwnershipIndex(roster.stacks, baseDir, this.nodeId);
    if (index.ambiguousProjects.has(project)) {
      return { safe: false, reason: 'ambiguous-project' };
    }
    const owner = index.projectToStack.get(project);
    if (owner !== undefined && owner !== stackName) {
      return { safe: false, reason: 'other-stack' };
    }
    const ownIdentity = identity ?? await readComposeProjectIdentity(stackName, this.nodeId, baseDir);
    if (ownIdentity.unknown) {
      return { safe: false, reason: 'identity-unreadable' };
    }
    // A volume created before this stack folder cannot have been created by
    // this folder's deployments. It is the leftover of a removed or renamed
    // stack that carried the same project, so deleting this folder's project
    // with volumes must keep it. A folder whose creation time cannot be read
    // leaves the volume unattributable and is handled by the rules above.
    const stackCreatedMs = await DockerController.stackDirectoryCreatedMs(baseDir, stackName);
    if (stackCreatedMs !== null) {
      let volumes: Array<{ Name?: string; CreatedAt?: string; Labels?: Record<string, string> | null }>;
      try {
        const listed = await this.docker.listVolumes();
        volumes = (this.validateApiData<{
          Volumes?: Array<{ Name?: string; CreatedAt?: string; Labels?: Record<string, string> | null }>;
        }>(listed)).Volumes ?? [];
      } catch {
        return { safe: false, reason: 'volume-list-unreadable' };
      }
      const olderVolume = volumes.find((vol) =>
        typeof vol.Name === 'string'
        && vol.Name !== ''
        && vol.Labels?.['com.docker.compose.project'] === project
        && DockerController.volumeCreatedBeforeDirectory(vol.CreatedAt, stackCreatedMs),
      );
      if (olderVolume) {
        return { safe: false, reason: 'volume-before-stack' };
      }
    }
    // The teardown roster keeps a folder it cannot read instead of dropping it,
    // because its authored text may still claim this project. Name the first
    // such folder so the operator can fix that one.
    const unknownStacks = new Set(index.unknownStacks);
    for (const folder of roster.unreadable) unknownStacks.add(folder);
    const unreadableStack = [...unknownStacks].find((name) => name !== stackName);
    if (unreadableStack) {
      return { safe: false, reason: 'unreadable-stack', unreadableStack };
    }
    return { safe: true };
  }

  /** What to do when two stacks resolve to the same Compose project name. */
  private static renameProjectRemedy(project: string): string {
    return `rename the Compose project "${DockerController.projectLabel(project)}" by giving one of the stacks a different project name`;
  }

  private static projectLabel(project: string): string {
    return normalizeComposeProjectName(project) || project;
  }

  /** What to do about containers left under this project name by another folder. */
  private static leftoverContainersRemedy(project: string, folder: string): string {
    return `remove the containers of project "${DockerController.projectLabel(project)}" that were started from ${folder}, or give this stack a different Compose project name`;
  }

  /** What to do about containers of this project started from a folder that is not a stack. */
  private static foreignFolderRemedy(project: string, dir: string): string {
    return `give this stack a different Compose project name, or remove the containers of project "${DockerController.projectLabel(project)}" started from ${dir}`;
  }

  /**
   * How a stack lets go of its own containers. Stopping alone is not enough:
   * the next deploy would start the same container again, still recording the
   * folder it came from. The take down removes only what is confirmed in it, so
   * it reaches one-off containers and services the file no longer declares,
   * which a Compose `down` leaves behind.
   */
  private static readonly TAKE_DOWN_ONCE = 'stop the stack, then take it down with volumes kept and confirm the containers it lists, '
    + 'or remove them on the host with `docker rm -f <container id>` (named volumes are kept; data inside the containers and in anonymous volumes is lost)';

  /**
   * The same for a rollback. Its project can be the stack's previous one, and a
   * take down acts on the project of the current files only.
   */
  private static readonly REMOVE_ON_HOST = 'remove them on the host with `docker rm -f <container id>` '
    + '(named volumes are kept; data inside the containers and in anonymous volumes is lost)';

  /**
   * What to do about a container whose folder is not on disk. The labels of a
   * moved stack and of another project outside Sencho's view are the same, so
   * the remedy asks whose it is first.
   */
  private static removedFolderRemedy(wayOut: string): string {
    return 'check that it does not belong to another project, whose folder Sencho may not see. '
      + `If it does, give this stack a different Compose project name. If it is this stack's own, ${wayOut}`;
  }

  /**
   * Why a container's decrypt folder was not accepted as this stack's
   * own, or null when it was not started from one. The remedy checks ownership
   * first: stopping the stack would also stop another installation's containers
   * under the same project.
   */
  private decryptFolderRefusal(
    labels: Record<string, string>,
    stackName: string,
    container: 'a container' | 'a running container' | 'a stopped container',
    clearOwn: string,
  ): { reason: string; remedy: string; decryptFolder: 'unrecorded' | 'unverified' } | null {
    const workingDir = labels['com.docker.compose.project.working_dir'] ?? '';
    const claim = claimStackDecryptOverlayPath(workingDir, this.nodeId, stackName);
    // A folder still on disk refuses the container in any state, take down
    // included, so only removing it helps there.
    const wayOut = container === 'a container'
      ? 'remove it'
      : clearOwn;
    const operationId = decryptOverlayOperationId(workingDir, this.nodeId, stackName);
    if (claim === 'unrecorded') {
      return {
        decryptFolder: claim,
        reason: `the Compose project has ${container} from a decrypt folder this installation has no record of creating (${operationId})`,
        remedy: `check that it does not belong to a second Sencho installation on this Docker host with a stack named "${stackName}", and if it is this stack's own, ${wayOut}`,
      };
    }
    if (claim === 'unverified') {
      return {
        decryptFolder: claim,
        reason: `the Compose project has ${container} from this stack's decrypt folder, which Sencho could not inspect (${operationId})`,
        remedy: 'repair the git-secrets area of the data folder (permissions, links or stray files)',
      };
    }
    return null;
  }

  /**
   * The container with the reason it is not this stack's to act on, or null
   * when it is this stack's. Its state does not matter: a stopped container is
   * as much its owner's as a running one, and an `up` or a `down` replaces or
   * removes both. `containers` is the listing it comes from.
   */
  private async foreignContainer(
    container: ClaimContainer,
    stackName: string,
    project: string,
    absDirToStack: Map<string, string>,
    containers: readonly ClaimContainer[],
    clearOwn = DockerController.TAKE_DOWN_ONCE,
  ): Promise<ForeignContainer | null> {
    const labels = container.Labels ?? {};
    const folder = await this.foreignWorkingDir(labels, stackName, absDirToStack);
    if (folder === null) return null;
    const hook = await this.hookOwner(container, stackName, absDirToStack, containers);
    if (hook?.owner === 'stack') return null;
    const stopped = DockerController.isStoppedContainer(container);
    const state = stopped ? 'stopped' : 'running';
    const subject = `the Compose project has a ${state} container (${DockerController.containerDisplayName(container)})`;
    let refusal: ForeignContainerRefusal | null = this.decryptFolderRefusal(
      labels, stackName, folder.onDisk ? 'a container' : `a ${state} container`, clearOwn,
    );
    if (!refusal && folder.onDisk) {
      refusal = {
        reason: `${subject} from another folder (${folder.dir})`,
        remedy: DockerController.foreignFolderRemedy(project, folder.dir),
      };
    }
    refusal ??= {
      reason: `${subject} ${DockerController.unplacedFolderReason(folder)}`,
      remedy: DockerController.removedFolderRemedy(clearOwn),
    };
    // Stop leaves alone a hook that nothing ties to the stack, so one that runs can be confirmed too.
    return { container, refusal, onDisk: folder.onDisk, stopped, confirmable: (stopped || hook?.owner === 'gone') && !folder.onDisk };
  }

  /**
   * Whose a `pre_start` hook container is. Compose records no folder on one, so
   * it is judged by the service container it was made for, whatever its state:
   * `stack` when that is this stack's own, `other` when it is not, and `gone`
   * when it no longer exists, so that nothing shows whose the hook is. Null for
   * any other container, one that records a folder included.
   */
  private async hookOwner(
    container: ClaimContainer,
    stackName: string,
    absDirToStack: Map<string, string>,
    containers: readonly ClaimContainer[],
  ): Promise<{ owner: 'stack' | 'other' | 'gone'; serviceId?: string } | null> {
    const labels = container.Labels ?? {};
    if (!container.Id || !isPreStartHookContainer(labels) || labels['com.docker.compose.project.working_dir']) return null;
    let serviceId: string | undefined;
    try {
      const { HostConfig } = await this.docker.getContainer(container.Id).inspect();
      // Compose adds the service container after the ones `volumes_from` names,
      // which can belong to any project.
      serviceId = HostConfig?.VolumesFrom?.at(-1)?.split(':')[0];
    } catch (error) {
      console.warn('[DockerController] Could not inspect hook container %s:', sanitizeForLog(container.Id.slice(0, 12)), sanitizeForLog(getErrorMessage(error, 'unknown')));
      return { owner: 'other' };
    }
    const service = containers.find(({ Id }) => Id !== undefined && Id === serviceId);
    if (!service) return { owner: 'gone' };
    const made = ['project', 'service'].every((key) => (
      service.Labels?.[`com.docker.compose.${key}`] === labels[`com.docker.compose.${key}`]
    ));
    const own = made && await this.foreignWorkingDir(service.Labels ?? {}, stackName, absDirToStack) === null;
    return { owner: own ? 'stack' : 'other', serviceId };
  }

  /** Every running `pre_start` hook on this node, by id, with whether it is this stack's own. */
  private async runningHooks(stackName: string): Promise<Map<string, boolean>> {
    const containers = await this.docker.listContainers({ all: true }) as ClaimContainer[];
    const running = containers.filter((container) => (
      isPreStartHookContainer(container.Labels) && !DockerController.isStoppedContainer(container)
    ));
    const hooks = new Map<string, boolean>();
    if (running.length === 0) return hooks;
    const absDirToStack = await this.teardownDirMap();
    for (const container of running) {
      const hook = await this.hookOwner(container, stackName, absDirToStack, containers);
      if (hook) hooks.set(String(container.Id), hook.owner === 'stack');
    }
    return hooks;
  }

  /**
   * Remove this stack's own `pre_start` hook containers of `project`, or of one
   * `service` in it, just before an `up`, and those made for a container in
   * `madeFor`, which the caller removes. Compose clears them only while a service
   * of the file still has a hook. Otherwise it replaces the service container and
   * leaves the hook, and nothing shows any more whose that is. Volumes are kept:
   * a hook shares those of its service.
   */
  public async removeOwnHooks(
    stackName: string,
    { project, service, madeFor = [] }: { project: string; service?: string; madeFor?: readonly string[] },
  ): Promise<void> {
    const containers = await this.docker.listContainers({ all: true }) as ClaimContainer[];
    const hooks = containers.filter((container) => isPreStartHookContainer(container.Labels));
    if (hooks.length === 0) return;
    const absDirToStack = await this.teardownDirMap();
    for (const container of hooks) {
      const labels = container.Labels ?? {};
      const hook = await this.hookOwner(container, stackName, absDirToStack, containers);
      if (hook?.owner !== 'stack') continue;
      const inScope = normalizeComposeProjectName(labels['com.docker.compose.project'] ?? '') === normalizeComposeProjectName(project)
        && (service === undefined || labels['com.docker.compose.service'] === service);
      if (!inScope && !madeFor.includes(hook.serviceId ?? '')) continue;
      const id = String(container.Id);
      try {
        await this.docker.getContainer(id).remove({ force: true, v: false });
      } catch (error) {
        const status = (error as { statusCode?: number }).statusCode;
        // Gone, or already being removed.
        if (status === 404 || status === 409) continue;
        // Docker's text can name the container, and so a project name from a decrypted value.
        throw new Error(
          `Docker could not remove the container of an earlier pre_start hook (${id.slice(0, 12)}${typeof status === 'number' ? `, status ${status}` : ''}). `
          + 'Check the Docker connection, then try again.',
        );
      }
    }
  }

  /** What a refusal says about a container whose folder is not on disk or not known. */
  private static unplacedFolderReason(folder: ForeignFolder): string {
    switch (folder.unusable) {
      case 'missing': return 'that records no Compose folder';
      case 'not-a-path': return `whose recorded Compose folder is not a path on this host (${folder.dir})`;
      case 'disagree': return 'whose Compose labels name the folders of more than one stack';
      case 'files-unclear': return 'whose labels do not tell which Compose files started it, as with Compose v1 (docker-compose)';
      default: return `from a folder Sencho cannot find (${path.basename(folder.dir)})`;
    }
  }

  /**
   * One refusal for all of a project's foreign containers. It leads with the
   * one that takes the most to clear (a folder still on disk, then a running
   * container), and lists every id, so what the operator checks is what the
   * action would reach.
   */
  private static foreignContainersRefusal(
    foreign: readonly ForeignContainer[],
  ): ForeignContainerRefusal & { containerIds?: string[] } {
    const lead = foreign.find((entry) => entry.onDisk && !entry.confirmable) ?? foreign.find((entry) => !entry.stopped) ?? foreign[0];
    const ids = foreign.map((entry) => String(entry.container.Id ?? '').slice(0, 12)).filter(Boolean);
    const shown = ids.slice(0, MAX_REFUSAL_CONTAINER_IDS);
    if (ids.length > shown.length) shown.push(`and ${ids.length - shown.length} more`);
    return { ...lead.refusal, ...(shown.length > 0 ? { containerIds: shown } : {}) };
  }

  /** What the take down dialog shows for a container it asks about. */
  private takeDownConfirmation(container: ClaimContainer, stackName: string): TakeDownConfirmation {
    const labels = container.Labels ?? {};
    const workingDir = labels['com.docker.compose.project.working_dir'] ?? '';
    // A container started from decrypted files can carry a decrypted name.
    const decrypted = hasDecryptOverlayForm(workingDir);
    return {
      id: String(container.Id ?? ''),
      name: decrypted ? null : DockerController.containerDisplayName(container),
      service: labels['com.docker.compose.service'] ?? null,
      folder: decrypted
        ? decryptOverlayOperationId(workingDir, this.nodeId, stackName) || path.basename(workingDir)
        : workingDir,
      oneOff: DockerController.isComposeOneOff(labels),
      ...(DockerController.isStoppedContainer(container) ? {} : { running: true as const }),
    };
  }

  /** The remedy that matches the cause of a refused volume cleanup claim, when one applies. */
  private static volumeCleanupClaimRemedy(claim: { reason: string; container?: { remedy: string } }, project: string): string | undefined {
    if (claim.container) return claim.container.remedy;
    switch (claim.reason) {
      case 'ambiguous-project':
      case 'other-stack': return DockerController.renameProjectRemedy(project);
      default: return undefined;
    }
  }

  /** Operator-readable reason for a refused volume cleanup claim. */
  private static volumeCleanupClaimReason(
    claim: { reason: 'identity-unreadable' | 'ambiguous-project' | 'other-stack' | 'unreadable-stack' | 'roster-unreadable' | 'container-outside-stack' | 'volume-before-stack' | 'volume-list-unreadable'; unreadableStack?: string },
  ): string {
    switch (claim.reason) {
      case 'identity-unreadable': return 'its Compose identity could not be read';
      case 'ambiguous-project': return 'the Compose project is claimed by more than one stack';
      case 'other-stack': return 'the Compose project belongs to another stack';
      case 'unreadable-stack': return `an unreadable stack (${claim.unreadableStack ?? 'unknown'}) may claim the Compose project`;
      case 'roster-unreadable': return 'the stack roster could not be read';
      case 'container-outside-stack': return 'a container of the Compose project was started from a folder that is not this stack\'s';
      case 'volume-before-stack': return 'a volume of the Compose project was created before this stack folder and may belong to another stack';
      case 'volume-list-unreadable': return 'the volumes on this node could not be listed';
    }
  }

  /**
   * The wall-clock creation time of a stack folder. `birthtime` is the first
   * choice; a filesystem that does not record it reports zero or a time equal
   * to the epoch, so the inode change time is used instead. Null when neither
   * can be read, so callers do not treat an unknown age as evidence.
   */
  private static async stackDirectoryCreatedMs(baseDir: string, stackName: string): Promise<number | null> {
    // Canonical inline barrier at the fs sink: CodeQL does not credit the
    // wrapped containment helper, and the stack name reaches this path from a
    // request. A path outside the compose root is not a stack folder.
    const baseResolved = path.resolve(baseDir);
    const resolved = path.resolve(baseResolved, stackName);
    if (!resolved.startsWith(baseResolved + path.sep)) return null;
    try {
      const stat = await fs.stat(resolved);
      if (Number.isFinite(stat.birthtimeMs) && stat.birthtimeMs > 0) return stat.birthtimeMs;
      if (Number.isFinite(stat.ctimeMs) && stat.ctimeMs > 0) return stat.ctimeMs;
      return null;
    } catch {
      return null;
    }
  }

  /**
   * Whether a volume's creation time is strictly before the folder that would
   * own it. A missing, zero or same-second timestamp proves nothing, matching
   * the prune plan's freshness rule: only a real earlier second is evidence.
   */
  private static volumeCreatedBeforeDirectory(createdAt: string | undefined, directoryCreatedMs: number): boolean {
    const createdSecond = volumeCreationSecond(createdAt);
    if (createdSecond === null) return false;
    return createdSecond < Math.floor(directoryCreatedMs / 1000);
  }

  /**
   * The volumes a delete of this stack may remove: those its model declares and
   * those its own containers mount, which covers a service that was taken out of
   * the file. The project label is not enough, because another project with the
   * same name that is down leaves volumes with the same label. Read before the
   * take down, while the containers are there.
   */
  public async stackVolumeNames(
    stackName: string,
    declared: ReadonlyArray<{ name: string; external: boolean }>,
  ): Promise<Set<string>> {
    const baseDir = this.composeBaseDir();
    const identity = await readComposeProjectIdentity(stackName, this.nodeId, baseDir);
    const project = identity.project ?? normalizeComposeProjectName(stackName);
    const roster = await FileSystemService.getInstance(this.nodeId).listStacksForTeardown();
    const absDirToStack = DockerController.buildAbsDirMap(roster.stacks, baseDir);
    const names = new Set(declared.map((volume) => volume.name));
    const containers = await this.docker.listContainers({ all: true }) as ClaimContainer[];
    for (const container of containers) {
      const claimed = container.Labels?.['com.docker.compose.project'];
      if (!claimed || normalizeComposeProjectName(claimed) !== project) continue;
      if (await this.foreignContainer(container, stackName, project, absDirToStack, containers)) continue;
      for (const mount of container.Mounts ?? []) {
        if (mount.Type === 'volume' && mount.Name) names.add(mount.Name);
      }
    }
    for (const volume of declared) {
      if (volume.external) names.delete(volume.name);
    }
    return names;
  }

  /**
   * Remove the unused volumes that belong to one stack being deleted. This is
   * the cleanup after `down --volumes`, which leaves the volumes of an inactive
   * profile or of a service that was taken out of the file. `own` is what
   * `stackVolumeNames` read before it; any other volume with the project's label
   * stays and is returned in `kept`.
   *
   * Unlike a node-wide managed prune, another stack whose Compose identity is
   * unreadable must not block it: only volumes labelled with this stack's
   * project are eligible, and the project must not be claimed by another
   * stack. The stack's own identity must be readable, because guessing would
   * risk another project's volumes.
   */
  public async pruneVolumesForDeletedStack(stackName: string, own: ReadonlySet<string>): Promise<{
    removed: number;
    remaining: string[];
    /** Volumes with the project's label that nothing shows are this stack's. */
    kept: string[];
    reason?: 'identity-unreadable' | 'ambiguous-project' | 'other-stack' | 'unreadable-stack' | 'roster-unreadable' | 'container-outside-stack' | 'volume-before-stack' | 'volume-list-unreadable' | 'daemon-refused';
    /** The folder name whose unreadable identity blocks the cleanup, when one can be named. */
    unreadableStack?: string;
    /** A fuller cause than `reason` alone, with what to do about it. */
    detail?: string;
  }> {
    const baseDir = this.composeBaseDir();
    const identity = await readComposeProjectIdentity(stackName, this.nodeId, baseDir);
    const project = identity.project ?? normalizeComposeProjectName(stackName);
    if (!project) {
      throw new Error(`Could not establish the Compose project of "${stackName}".`);
    }

    const listed = await this.docker.listVolumes();
    const volumes = (this.validateApiData<{ Volumes?: Array<{
      Name: string;
      Labels?: Record<string, string> | null;
    }> }>(listed)).Volumes ?? [];
    const labelled = volumes.filter((vol): vol is { Name: string; Labels?: Record<string, string> | null } =>
      Boolean(vol.Name) && vol.Labels?.['com.docker.compose.project'] === project);
    const forProject = labelled.filter((vol) => own.has(vol.Name));
    const kept = labelled.filter((vol) => !own.has(vol.Name)).map((vol) => vol.Name);

    // The teardown roster, not the ordinary stack list: the ordinary list
    // silently drops a folder it cannot read, which is exactly the folder whose
    // project and volumes this cleanup must not attribute to the stack being
    // deleted. A COMPOSE_FILE-only holder is on the roster too. The same rule
    // decides the delete's pre-flight refusal.
    const claim = await this.volumeCleanupClaim(stackName, project, identity);
    if (!claim.safe) {
      // Nothing needs removal when `down --volumes` already cleared every
      // volume for this project; only report a failure when some remain.
      if (forProject.length === 0) return { removed: 0, remaining: [], kept };
      return {
        removed: 0,
        remaining: forProject.map((vol) => vol.Name),
        kept,
        reason: claim.reason,
        ...(claim.unreadableStack ? { unreadableStack: claim.unreadableStack } : {}),
        ...(claim.container ? { detail: `${claim.container.reason}; ${claim.container.remedy}` } : {}),
      };
    }

    const usage = await this.volumeUsageOrThrow();
    const selfIdentity = SelfIdentityService.getInstance();
    const remaining: string[] = [];
    let removed = 0;
    for (const vol of forProject) {
      if (selfIdentity.isOwnVolume(vol.Name)) continue;
      if (isSecretVolumeRef(vol.Name, vol.Labels)) continue;
      if (DockerController.isRecoveryRepositoryLabel(vol.Labels)) continue;
      const volumeUsage = usage.get(vol.Name);
      // In use or missing usage is kept; that is not a cleanup failure.
      if (!volumeUsage || volumeUsage.refCount !== 0) continue;
      try {
        await this.docker.getVolume(vol.Name).remove({ force: false });
        removed += 1;
      } catch {
        remaining.push(vol.Name);
      }
    }
    return { removed, remaining, kept, ...(remaining.length > 0 ? { reason: 'daemon-refused' as const } : {}) };
  }

  /**
   * Whether a teardown model rendered without service env files names a project
   * that is safe to act on. A lost env file can also feed the project name or an
   * interpolation, so the rendered name must be this stack's unclaimed project,
   * and every container carrying that project must have been started from this
   * stack folder. The second half stops a default project name from stopping a
   * project that runs outside the stacks directory.
   */
  public async noEnvTeardownProjectIsSafe(
    stackName: string,
    project: string,
  ): Promise<{ safe: boolean; reason?: string }> {
    const baseDir = this.composeBaseDir();
    const allStackNames = await FileSystemService.getInstance(this.nodeId).getStacks();
    const index = await DockerController.buildOwnershipIndex(allStackNames, baseDir, this.nodeId);
    if (index.ambiguousProjects.has(project)) {
      return { safe: false, reason: 'the project is claimed by more than one stack' };
    }
    const owner = index.projectToStack.get(project);
    if (owner && owner !== stackName) {
      return { safe: false, reason: 'the project belongs to another stack' };
    }
    const stackDir = path.join(baseDir, stackName);
    const all = await this.docker.listContainers({ all: true }) as Array<{
      Labels?: Record<string, string>;
    }>;
    for (const container of all) {
      const labels = container.Labels ?? {};
      const inFolder = DockerController.containerHasStackDirEvidence(labels, stackDir);
      const claimed = labels['com.docker.compose.project'];
      if (inFolder) {
        if (claimed && normalizeComposeProjectName(claimed) !== project) {
          return { safe: false, reason: 'the containers started from this folder use a different project' };
        }
        continue;
      }
      // A container carrying the resolved project but started elsewhere is not
      // this stack's: a missing env file may have supplied that project name.
      if (claimed && normalizeComposeProjectName(claimed) === project) {
        return { safe: false, reason: 'the project has containers started outside this stack folder' };
      }
    }
    return { safe: true };
  }


  /**
   * Whether a teardown of this stack can act on its rendered Compose project
   * without touching another stack. A project claimed by more than one stack,
   * or by a different stack, is ambiguous: Compose would stop the project's
   * containers wherever they were started from. The strict roster is used so an
   * unreadable directory, which could hide a claim, refuses rather than
   * narrowing the evidence.
   *
   * A teardown that removes volumes also requires every volume to stay
   * attributable after the down. `requireVolumeAttribution` applies the same
   * fail-closed rule the cleanup uses, before anything is stopped, so an
   * unreadable peer cannot turn a completed teardown into a kept-file failure.
   *
   * `forDelete` is for a stack deletion. A Git deploy with encrypted inputs
   * starts containers from a decrypt overlay, not the stack folder, and the
   * live files may render another project than the one they run under, so the
   * delete counts that stack's own overlays as it counts the stack folder.
   *
   * The containers a rollback set aside run under another project and stay where
   * they are, so they refuse only what would lose track of them (`forDelete`) or
   * of a volume they share (`requireVolumeAttribution`).
   *
   * Any action is refused for a container it cannot tie to this stack, running
   * or stopped. `confirmed` holds the full ids an operator confirmed for a take
   * down that keeps volumes: a stopped container in it is accepted and returned
   * in `accepted`. A container that is not in it refuses the whole take down,
   * and `confirm` lists what is left to answer when nothing else stands in the
   * way. Nobody confirms for a schedule or a webhook, so they pass none.
   */
  public async teardownProjectClaim(
    stackName: string,
    project: string,
    options: { requireVolumeAttribution?: boolean; forDelete?: boolean; confirmed?: ReadonlySet<string> } = {},
  ): Promise<{
    safe: boolean;
    reason?: string;
    remedy?: string;
    containerIds?: string[];
    /** Set when confirming these containers is all a take down needs. */
    confirm?: TakeDownConfirmation[];
    /** Confirmed containers of the project that the take down removes itself. */
    accepted?: string[];
  }> {
    const renameRemedy = DockerController.renameProjectRemedy(project);
    let roster: { stacks: string[]; unreadable: string[] };
    try {
      roster = await FileSystemService.getInstance(this.nodeId).listStacksForTeardown();
    } catch {
      return { safe: false, reason: 'the stack directory could not be listed' };
    }
    const allStackNames = roster.stacks;
    const baseDirForProject = this.composeBaseDir();
    const index = await DockerController.buildOwnershipIndex(allStackNames, baseDirForProject, this.nodeId);
    if (index.ambiguousProjects.has(project)) {
      return { safe: false, reason: 'the Compose project is claimed by more than one stack', remedy: renameRemedy };
    }
    const owner = index.projectToStack.get(project);
    if (owner && owner !== stackName) {
      return { safe: false, reason: 'the Compose project belongs to another stack', remedy: renameRemedy };
    }
    // A container carrying this project but owned by another known stack is
    // the strongest evidence that the project is in use elsewhere. It covers
    // broken or unreadable Compose text, where parsing can miss a form. A path
    // that names no stack (a moved or renamed folder, a symlink, or a folder
    // Sencho cannot see) is judged by `foreignContainer` below.
    const absDirToStack = DockerController.buildAbsDirMap(allStackNames, baseDirForProject);
    const allContainers = await this.docker.listContainers({ all: true }) as ClaimContainer[];
    // A container started from this stack folder under a different project
    // stays behind when the project renders differently, for example after its
    // .env project name was removed. Deleting the folder would orphan that
    // container, and a later delete of a copy that claims its project would
    // stop it and remove its volume. Refuse while it is still bound here.
    const ownStackDir = path.join(baseDirForProject, stackName);
    const setAside: string[] = [];
    for (const container of allContainers) {
      const labels = container.Labels ?? {};
      const boundProject = labels['com.docker.compose.project'];
      if (!boundProject || normalizeComposeProjectName(boundProject) === project) continue;
      if (DockerController.containerHasStackDirEvidence(labels, ownStackDir)) {
        if (isSetAside({ name: DockerController.containerDisplayName(container), live: !DockerController.isStoppedContainer(container) })) {
          setAside.push(String(container.Id ?? '').slice(0, 12));
          continue;
        }
        return {
          safe: false,
          reason: `the stack folder still holds a container of Compose project "${boundProject}", which this delete would orphan`,
        };
      }
    }
    if (setAside.length > 0 && (options.forDelete || options.requireVolumeAttribution)) {
      return {
        safe: false,
        reason: 'a rollback kept stopped containers of the version it replaced',
        remedy: 'remove them on the host if nobody needs them',
        containerIds: setAside,
      };
    }
    if (options.forDelete) {
      const leftBehind = allContainers.flatMap((container) => {
        const boundProject = container.Labels?.['com.docker.compose.project'];
        const workingDir = container.Labels?.['com.docker.compose.project.working_dir'];
        if (!boundProject || !workingDir || normalizeComposeProjectName(boundProject) === project) return [];
        const match = matchStackDecryptOverlayPath(workingDir, this.nodeId, stackName);
        return match === 'other' ? [] : [{ id: String(container.Id ?? '').slice(0, 12), match }];
      });
      if (leftBehind.length > 0) {
        // Ids only: the project name, and the container names built from it,
        // may come from an encrypted value.
        const ids = leftBehind.map((container) => container.id).join(', ');
        const unverified = leftBehind.some((container) => container.match === 'unverified');
        const confirm = `check that they do not belong to a second Sencho installation on this Docker host with a stack named "${stackName}" before removing those containers, and any of their volumes you no longer need`;
        return {
          safe: false,
          reason: unverified
            ? `containers recorded under this stack's decrypt folder run under another Compose project, and Sencho could not inspect that folder (container ids: ${ids})`
            : `containers this stack started from encrypted Git inputs run under another Compose project, which this delete would leave behind (container ids: ${ids})`,
          remedy: unverified
            ? `repair the git-secrets area of the data folder (permissions, links or stray files), and ${confirm}`
            : confirm,
        };
      }
    }
    const canConfirm = !options.forDelete && !options.requireVolumeAttribution;
    const accepted: string[] = [];
    const unplaced: ForeignContainer[] = [];
    for (const container of allContainers) {
      const labels = container.Labels ?? {};
      const claimed = labels['com.docker.compose.project'];
      if (!claimed || normalizeComposeProjectName(claimed) !== project) continue;
      const directory = DockerController.stackForPathLabels(labels, absDirToStack);
      if (directory.stack !== null && directory.stack !== stackName) {
        // A one-off `run` container is a transient member of the project it
        // names, not a deployment of the folder it was started from: an
        // explicit project name records that folder only as where the command
        // ran. A stopped one is a leftover nothing is using, so a take down that
        // keeps volumes can be confirmed for it although that folder is there.
        // Any live or unconfirmed state refuses and names it.
        if (DockerController.isComposeOneOff(labels)) {
          const state = String(container.State ?? '').trim().toLowerCase();
          const displayName = DockerController.containerDisplayName(container);
          if (PRUNEABLE_CONTAINER_STATES.has(state)) {
            const id = String(container.Id ?? '');
            if (canConfirm && options.confirmed?.has(id)) accepted.push(id);
            else {
              unplaced.push({
                container,
                refusal: {
                  reason: `the Compose project has a stopped one-off container (${displayName}) started from another stack folder (${directory.stack})`,
                  remedy: `check that nobody needs it any more. If so, ${DockerController.TAKE_DOWN_ONCE}`,
                },
                confirmable: true,
                onDisk: true,
                stopped: true,
              });
            }
            continue;
          }
          const reason = DockerController.ACTIVE_ONE_OFF_STATES.has(state)
            ? `the Compose project has a ${state} one-off container (${displayName}) started from another stack folder (${directory.stack})`
            : `the Compose project has a one-off container (${displayName}) whose state could not be confirmed, started from another stack folder (${directory.stack})`;
          return {
            safe: false,
            reason,
            remedy: 'remove that one-off container',
          };
        }
        return {
          safe: false,
          reason: `the Compose project has containers in another stack folder (${directory.stack})`,
          remedy: DockerController.leftoverContainersRemedy(project, directory.stack),
        };
      }
      for (const folder of roster.unreadable) {
        if (DockerController.containerHasStackDirEvidence(labels, path.join(baseDirForProject, folder))) {
          return {
            safe: false,
            reason: `the stack folder "${folder}" cannot be read and may own this project's containers`,
          };
        }
      }
      const foreign = await this.foreignContainer(container, stackName, project, absDirToStack, allContainers);
      if (!foreign) continue;
      const id = String(container.Id ?? '');
      if (canConfirm && foreign.confirmable && options.confirmed?.has(id)) accepted.push(id);
      else unplaced.push(foreign);
    }
    if (unplaced.length > 0) {
      const confirmable = canConfirm && unplaced.every((entry) => entry.confirmable);
      return {
        safe: false,
        ...DockerController.foreignContainersRefusal(unplaced),
        ...(confirmable
          ? {
            // The confirmed ones stay in the list: one answer covers them all.
            confirm: allContainers
              .filter((container) => accepted.includes(String(container.Id ?? ''))
                || unplaced.some((entry) => entry.container === container))
              .map((container) => this.takeDownConfirmation(container, stackName)),
          }
          : {}),
      };
    }
    // An unreadable entry whose own name is the project may be the original.
    for (const folder of roster.unreadable) {
      if (normalizeComposeProjectName(folder) === project) {
        return {
          safe: false,
          reason: `the stack folder "${folder}" cannot be read and may claim the Compose project`,
        };
      }
    }
    // A stack whose Compose identity cannot be read contributes no claim to the
    // index. Its authored text may still declare this project (a broken file
    // with the same name: line, a folder name, or .env), so read it and refuse,
    // naming the stack. An unresolved interpolation is not evidence, so it does
    // not block every stack on the node.
    const blocker = await this.unreadableStackClaimingProject(index.unknownStacks, stackName, project);
    if (blocker) {
      return { safe: false, reason: `an unreadable stack (${blocker}) may claim the Compose project` };
    }
    if (options.requireVolumeAttribution) {
      const volumeClaim = await this.volumeCleanupClaim(stackName, project);
      if (!volumeClaim.safe) {
        return {
          safe: false,
          reason: volumeClaim.container?.reason ?? DockerController.volumeCleanupClaimReason(volumeClaim),
          remedy: DockerController.volumeCleanupClaimRemedy(volumeClaim, project),
        };
      }
    }
    return { safe: true, ...(accepted.length > 0 ? { accepted } : {}) };
  }

  /**
   * Whether an `up` for this stack can run under its rendered Compose project
   * without replacing another stack's container.
   *
   * A Compose project name is not unique to a folder: two folders can author
   * the same top-level `name:`, and a project started elsewhere can carry the
   * same name. `docker compose up --remove-orphans` matches containers by
   * project label, so it would stop and recreate a same-named foreign
   * container. A project claimed by another stack, or a container carrying the
   * project but started from another folder, refuses before Compose runs.
   * Unlike a teardown, a container this folder holds under a different project
   * is not a reason to refuse: an `up` does not stop it. `rollback` gives the
   * remedy that also reaches the project of the stack's previous version.
   */
  public async upProjectClaim(
    stackName: string,
    project: string,
    { rollback = false }: { rollback?: boolean } = {},
  ): Promise<{
    safe: boolean;
    reason?: string;
    remedy?: string;
    /** Set for a decrypt folder refusal, whose reason and remedy name no project or folder path. */
    decryptFolder?: 'unrecorded' | 'unverified';
    /** The project's containers that nothing ties to this stack. */
    containerIds?: string[];
  }> {
    let stackNames: string[];
    try {
      stackNames = await FileSystemService.getInstance(this.nodeId).getStacks();
    } catch {
      return { safe: false, reason: 'the stack folders could not be listed' };
    }
    const baseDir = this.composeBaseDir();
    const normalizedProject = normalizeComposeProjectName(project);
    if (!normalizedProject) {
      return { safe: false, reason: 'the Compose project name is empty' };
    }
    const renameRemedy = DockerController.renameProjectRemedy(normalizedProject);
    const index = await DockerController.buildOwnershipIndex(stackNames, baseDir, this.nodeId);
    if (index.ambiguousProjects.has(normalizedProject)) {
      return { safe: false, reason: 'the Compose project is claimed by more than one stack', remedy: renameRemedy };
    }
    const owner = index.projectToStack.get(normalizedProject);
    if (owner && owner !== stackName) {
      return { safe: false, reason: `the Compose project belongs to another stack (${owner})`, remedy: renameRemedy };
    }

    const absDirToStack = DockerController.buildAbsDirMap(stackNames, baseDir);
    let containers: ClaimContainer[];
    try {
      containers = await this.docker.listContainers({ all: true }) as ClaimContainer[];
    } catch {
      return { safe: false, reason: 'the containers on this node could not be listed' };
    }
    const unplaced: ForeignContainer[] = [];
    for (const container of containers) {
      const labels = container.Labels ?? {};
      const claimed = labels['com.docker.compose.project'];
      if (!claimed || normalizeComposeProjectName(claimed) !== normalizedProject) continue;
      const paths = DockerController.stackForPathLabels(labels, absDirToStack);
      if (paths.stack !== null && paths.stack !== stackName) {
        if (DockerController.isComposeOneOff(labels)) {
          return {
            safe: false,
            reason: `the Compose project has a one-off container (${DockerController.containerDisplayName(container)}) started from another stack folder (${paths.stack})`,
            remedy: 'remove that one-off container',
          };
        }
        return {
          safe: false,
          reason: `the Compose project has a container started from another stack folder (${paths.stack})`,
          remedy: DockerController.leftoverContainersRemedy(normalizedProject, paths.stack),
        };
      }
      const foreign = await this.foreignContainer(
        container, stackName, normalizedProject, absDirToStack, containers,
        rollback ? DockerController.REMOVE_ON_HOST : DockerController.TAKE_DOWN_ONCE,
      );
      if (foreign) unplaced.push(foreign);
    }
    if (unplaced.length > 0) return { safe: false, ...DockerController.foreignContainersRefusal(unplaced) };
    return { safe: true };
  }

  /**
   * The first unreadable stack whose text resolves to this project, or null.
   * A folder name, a top-level `name:`, and `COMPOSE_PROJECT_NAME` in its
   * `.env` are resolved with that stack's `.env` and the process environment.
   * An unresolved variable is not evidence of a claim.
   */
  private async unreadableStackClaimingProject(
    unknownStacks: readonly string[],
    exclude: string,
    project: string,
  ): Promise<string | null> {
    const baseDir = this.composeBaseDir();
    const names = ['compose.yaml', 'compose.yml', 'docker-compose.yaml', 'docker-compose.yml'];
    for (const stack of unknownStacks) {
      if (stack === exclude) continue;
      const dir = path.join(baseDir, stack);
      const folder = normalizeComposeProjectName(stack);
      if (folder && folder === project) return stack;

      const dotenv = new Map<string, string>();
      try {
        const env = await fs.readFile(path.join(dir, '.env'), 'utf8');
        for (const line of env.split('\n')) {
          const match = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*[=:]\s*(.*)$/.exec(line);
          if (!match) continue;
          let value = match[2].trim();
          if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
            value = value.slice(1, -1);
          } else {
            value = value.replace(/\s+#.*$/, '').trim();
          }
          dotenv.set(match[1], value);
        }
      } catch {
        // An unreadable `.env` hides variables but must not hide the compose
        // file's own `name:` line. Read the compose file with no env values.
      }

      const lookup = (name: string): string | undefined => dotenv.get(name) ?? process.env[name];
      /**
       * Compose's `${VAR}`, `${VAR:-default}`, `${VAR-default}`, `${VAR:?err}`
       * and `${VAR?err}` forms, including nested defaults. Innermost first, so
       * a default may itself interpolate. Unresolved means no evidence.
       */
      const expand = (raw: string): string | null => {
        let out = raw;
        let unresolved = false;
        for (let i = 0; i < 20; i += 1) {
          const start = out.lastIndexOf('${');
          if (start === -1) break;
          const end = out.indexOf('}', start);
          if (end === -1) { unresolved = true; break; }
          const expr = out.slice(start + 2, end);
          const match = /^([A-Za-z_][A-Za-z0-9_]*)(?:(:?[-?])([\s\S]*))?$/.exec(expr);
          if (!match) { unresolved = true; break; }
          const name = match[1];
          const op = match[2];
          const fallback = match[3] ?? '';
          const value = lookup(name);
          let replacement: string | null;
          if (op === undefined) replacement = value ?? null;
          else if (op === ':-') replacement = value !== undefined && value !== '' ? value : fallback;
          else if (op === '-') replacement = value !== undefined ? value : fallback;
          else if (op === ':?') replacement = value !== undefined && value !== '' ? value : null;
          else replacement = value !== undefined ? value : null;
          if (replacement === null) { unresolved = true; break; }
          out = out.slice(0, start) + replacement + out.slice(end + 1);
        }
        if (unresolved) return null;
        let bareUnresolved = false;
        out = out.replace(/\$([A-Za-z_][A-Za-z0-9_]*)/g, (_whole, name: string) => {
          const value = lookup(name);
          if (value === undefined) { bareUnresolved = true; return ''; }
          return value;
        });
        return bareUnresolved ? null : out;
      };

      for (const name of names) {
        let text: string;
        try {
          text = await fs.readFile(path.join(dir, name), 'utf8');
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (code === 'ENOENT' || code === 'ENOTDIR') continue;
          continue;
        }
        // YAML allows a quoted key and whitespace before the colon, and an
        // editor may save a UTF-8 byte order mark at the start of the file.
        const match = /^(?:\uFEFF)?["']?name["']?\s*:\s*["']?([^"'\s#]+)/m.exec(text);
        if (!match) continue;
        const declared = match[1];
        const expanded = declared.includes('$') ? expand(declared) : declared;
        if (expanded !== null && normalizeComposeProjectName(expanded) === project) return stack;
      }

      const fromEnv = dotenv.get('COMPOSE_PROJECT_NAME');
      if (fromEnv !== undefined) {
        const expanded = fromEnv.includes('$') ? expand(fromEnv) : fromEnv;
        if (expanded !== null && normalizeComposeProjectName(expanded) === project) return stack;
      }
    }
    return null;
  }


  public async pruneManagedOnly(
    target: 'images' | 'volumes' | 'networks',
    knownStackNames: string[],
    isImageHeld?: (imageId: string) => boolean,
  ): Promise<PruneResult> {
    const knownSet = new Set(knownStackNames);
    // A destructive prune reads ownership fresh over every stack on the node:
    // a cache entry or a narrower list can predate a save or a direct compose
    // edit, and must not make another stack eligible.
    const ownership = await this.destructiveOwnership();
    const selfIdentity = SelfIdentityService.getInstance();
    let reclaimedBytes = 0;

    if (target === 'volumes') {
      const rawVolumeData = await this.docker.listVolumes();
      const rawVolumes: any[] = (this.validateApiData<any>(rawVolumeData)).Volumes || [];
      // The first listing is only the reviewed name set. A name is not an
      // incarnation: after an earlier removal, that name can resolve to a new,
      // foreign volume. Every removal therefore re-reads its live volume, its
      // usage (after the previous removal) and ownership, and refuses on any
      // change or missing evidence instead of falling back to an earlier read.
      for (const listed of rawVolumes) {
        // The reviewed listing and the ownership read at the start are enough
        // to rule a name out; a name they never attributed to a known stack is
        // skipped without paying for the live reads below. This can only shrink
        // eligibility, never widen it.
        const reviewedCandidate = DockerController.resolveContainerStack(
          listed.Labels, ownership.projectToStack, knownSet, ownership.dirToStack, ownership.resolvedBase,
        );
        if (!reviewedCandidate) continue;
        if (selfIdentity.isOwnVolume(listed.Name)) continue;
        if (isSecretVolumeRef(listed.Name, listed.Labels)) continue;
        if (DockerController.isRecoveryRepositoryLabel(listed.Labels)) continue;
        const volumeUsage = await this.volumeUsageOrThrow();
        const usage = volumeUsage.get(listed.Name);
        // Missing from df: unknown usage; do not prune.
        if (!usage || usage.refCount !== 0) continue;
        const currentVolumeData = await this.docker.listVolumes();
        const vol = (this.validateApiData<any>(currentVolumeData)).Volumes
          ?.find((entry: any) => entry.Name === listed.Name);
        if (!vol) continue;
        // Docker has no volume ID and reports the creation time to the second,
        // so only a real timestamp that is strictly before this removal can
        // prove the volume existed before the call, and the reviewed timestamp
        // must still match. A volume created this second could be a replacement.
        const reviewedSeconds = volumeCreationSecond(listed.CreatedAt);
        const creationSeconds = volumeCreationSecond(vol.CreatedAt);
        if (reviewedSeconds === null || creationSeconds === null) continue;
        if (creationSeconds !== reviewedSeconds) continue;
        if (!(creationSeconds < Math.floor(Date.now() / 1000))) continue;
        if (vol.CreatedAt !== listed.CreatedAt) continue;
        if (selfIdentity.isOwnVolume(vol.Name)) continue;
        if (isSecretVolumeRef(vol.Name, vol.Labels)) continue;
        if (DockerController.isRecoveryRepositoryLabel(vol.Labels)) continue;
        const liveOwnership = await this.destructiveOwnership();
        const reviewedStack = DockerController.resolveContainerStack(
          listed.Labels, liveOwnership.projectToStack, knownSet, liveOwnership.dirToStack, liveOwnership.resolvedBase,
        );
        const stack = DockerController.resolveContainerStack(
          vol.Labels, liveOwnership.projectToStack, knownSet, liveOwnership.dirToStack, liveOwnership.resolvedBase,
        );
        if (!stack || !reviewedStack || stack !== reviewedStack) continue;
        try {
          await this.docker.getVolume(vol.Name).remove({ force: true });
          reclaimedBytes += usage.size ?? 0;
        } catch (e) {
          console.error(`[pruneManagedOnly] Failed to remove volume ${vol.Name}:`, e);
        }
      }
    } else if (target === 'networks') {
      const rawNetworks = await this.docker.listNetworks();
      for (const net of rawNetworks as any[]) {
        if (selfIdentity.isOwnNetwork(net.Id) || selfIdentity.isOwnNetwork(net.Name)) continue;
        const liveOwnership = await this.destructiveOwnership();
        const stack = DockerController.resolveContainerStack(
          net.Labels, liveOwnership.projectToStack, knownSet, liveOwnership.dirToStack, liveOwnership.resolvedBase,
        );
        if (!stack) continue;
        try {
          await this.docker.getNetwork(net.Id).remove({ force: true });
        } catch (e) {
          console.error(`[pruneManagedOnly] Failed to remove network ${net.Name}:`, e);
        }
      }
    } else if (target === 'images') {
      // A scoped image delete needs the image's own project label. A free image
      // whose repository merely matches a stack, or that a stack's container
      // used before, is not ownership evidence and is never deleted here. The
      // verified primitive re-reads each live summary and the hold set, and the
      // ownership check below re-reads node-wide identity before removal.
      const resolveStack = (
        labels: Record<string, string> | undefined,
        index: OwnershipIndex,
      ) => DockerController.resolveContainerStack(
        labels, index.projectToStack, knownSet, index.dirToStack, index.resolvedBase,
      );
      return this.pruneImagesVerified({
        context: 'pruneManagedOnly(images)',
        eligible: (img) => DockerController.imageHasNoKnownContainerRef(img)
          && resolveStack(img.Labels ?? undefined, ownership) !== null,
        verify: async (fresh, planned) => {
          const reviewedStack = resolveStack(planned.Labels ?? undefined, ownership);
          if (reviewedStack === null) return false;
          const liveOwnership = await this.destructiveOwnership();
          const liveStack = resolveStack(fresh.Labels ?? undefined, liveOwnership);
          return liveStack !== null && liveStack === reviewedStack;
        },
        isImageHeld,
      });
    }

    return { success: true, reclaimedBytes };
  }

  /**
   * Non-destructive sibling of `pruneManagedOnly` used by the dry-run path and
   * the `/api/system/prune/estimate` route. Walks the same filter rules but
   * does not call `.remove()`. Kept structurally parallel to the destructive
   * method so the two stay in lockstep when the enumeration logic changes.
   *
   * For images, the returned figure is a **conservative lower bound** on
   * bytes that will actually be freed. The formula subtracts each prunable
   * image's `SharedSize`, which double-counts layers shared between two
   * prunable images (the layer would only be freed once on prune). The
   * exact freed bytes can only be measured by the df-delta that
   * `pruneManagedOnly` reports after the destructive action.
   */
  public async estimateManagedReclaim(
    target: 'images' | 'volumes' | 'networks',
    knownStackNames: string[],
  ): Promise<{ reclaimableBytes: number }> {
    const knownSet = new Set(knownStackNames);
    const planCreatedAt = Date.now();
    const ownership = await this.destructiveOwnership();
    const { projectToStack, dirToStack: absDirToStack, resolvedBase } = ownership;
    const selfIdentity = SelfIdentityService.getInstance();
    let reclaimableBytes = 0;

    if (target === 'volumes') {
      const rawVolumeData = await this.docker.listVolumes();
      const rawVolumes: any[] = (this.validateApiData<any>(rawVolumeData)).Volumes || [];
      const volumeUsage = await this.volumeUsageOrThrow();
      const prunable = rawVolumes.filter((v: any) => {
        const usage = volumeUsage.get(v.Name);
        if (!usage || usage.refCount !== 0) return false;
        if (!volumeCreationPrecedesPlan(v.CreatedAt, planCreatedAt)) return false;
        return !!DockerController.resolveContainerStack(v.Labels, projectToStack, knownSet, absDirToStack, resolvedBase)
          && !selfIdentity.isOwnVolume(v.Name)
          && !isSecretVolumeRef(v.Name, v.Labels);
      });
      for (const vol of prunable) reclaimableBytes += volumeUsage.get(vol.Name)?.size ?? 0;
    } else if (target === 'networks') {
      // Networks have no on-disk size; the dry-run still reports 0 so the
      // shape matches the destructive path.
    } else if (target === 'images') {
      // The image summary's container count is unavailable on Engine 28.2 and
      // older, so the authoritative container list decides what is free.
      const containerImageIds = await this.liveContainerImageIds();
      if (containerImageIds === null) return { reclaimableBytes: 0 };
      const resolveStack = (labels: Record<string, string> | undefined) =>
        DockerController.resolveContainerStack(
          labels, projectToStack, knownSet, absDirToStack, resolvedBase,
        );
      const rawImages = await this.docker.listImages({ all: false }) as Array<{
        Id: string;
        RepoTags?: string[] | null;
        RepoDigests?: string[] | null;
        Labels?: Record<string, string>;
        Size?: number;
        Containers?: number;
      }>;
      // Dynamic import for the same cycle reason as getDiskUsage: a held image
      // can carry compose labels (docker tag preserves them), so the label
      // classifier would otherwise count it and over-report the estimate.
      const { buildUnifiedHeldImagePredicate } = await import('./recoveryHeldImages');
      const isImageHeld = buildUnifiedHeldImagePredicate(this.nodeId);
      const prunable = rawImages.filter((img) => {
        if (containerImageIds.has(img.Id) || !DockerController.imageHasNoKnownContainerRef(img)
          || selfIdentity.isOwnImage(img.Id) || isImageHeld(img.Id)) return false;
        // An image referenced by more than one repository, whether by tag or
        // digest, cannot be removed by the plan's non-forced full-ID delete.
        if (DockerController.hasMultipleRepositoryIdentities(img)) return false;
        // Only the image's own project label proves ownership. Repository-name
        // sharing and prior container use are not evidence for a dry run either.
        return resolveStack(img.Labels) !== null;
      });
      const sharedSizes = DockerController.mapSharedSizesFromDf(await this.safeDfSnapshot());
      for (const img of prunable) {
        reclaimableBytes += Math.max(0, (img.Size ?? 0) - (sharedSizes.get(img.Id) ?? 0));
      }
    }

    return { reclaimableBytes };
  }

  /**
   * Non-destructive estimate for the `all` (system) prune scope. Uses only
   * `docker system df` so the readout matches the daemon's own reclaimable
   * totals for each resource type, except the images figure, which excludes
   * rollback-held images so the estimate matches what the prune plan will
   * actually remove (the plan skips held images). `knownStackNames` is
   * retained for call-site symmetry with {@link estimateManagedReclaim} and
   * is unused by this method.
   */
  public async estimateSystemReclaim(
    target: 'containers' | 'images' | 'networks' | 'volumes',
    _knownStackNames: string[],
  ): Promise<{ reclaimableBytes: number }> {
    const df = await this.getDiskUsage(target === 'images' ? { excludeHeldImages: true } : undefined);
    if (target === 'images') return { reclaimableBytes: df.reclaimableImages };
    if (target === 'containers') return { reclaimableBytes: df.reclaimableContainers };
    if (target === 'volumes') return { reclaimableBytes: df.reclaimableVolumes };
    // Networks have no on-disk size.
    return { reclaimableBytes: 0 };
  }

  /**
   * Build an itemized prune plan using the same eligibility predicates that
   * `executePrunePlan` revalidates against live tags before mutation. Never
   * calls remove APIs.
   */
  public async buildPrunePlan(
    targets: PruneTarget[],
    scope: PruneScope,
    knownStackNames: string[],
    nodeId: number = this.nodeId,
    isImageHeld?: (imageId: string) => boolean,
  ): Promise<PrunePlan> {
    const ordered = normalizePruneTargets(targets);
    const knownSet = new Set(knownStackNames);
    const planCreatedAt = Date.now();
    // A managed-scope plan needs every stack readable because ownership decides
    // eligibility. The all scope deletes by the target's own state instead, so
    // one unreadable stack must not block the whole node.
    const { projectToStack, dirToStack: absDirToStack, resolvedBase } =
      await this.destructiveOwnership({ requireComplete: scope === 'managed' });
    const selfIdentity = SelfIdentityService.getInstance();

    // `size: true` makes the daemon compute every container's writable layer,
    // which only the containers target reports.
    const allContainers = await this.docker.listContainers({ all: true, size: ordered.includes('containers') }) as Array<{
      Id: string;
      Names?: string[];
      State?: string;
      Status?: string;
      Image?: string;
      ImageID?: string;
      Labels?: Record<string, string>;
      SizeRw?: number;
      NetworkSettings?: { Networks?: Record<string, unknown> };
    }>;

    const items: PrunePlanItem[] = [];

    const containerName = (c: { Id: string; Names?: string[] }) =>
      (c.Names?.[0] ?? c.Id).replace(/^\//, '');

    if (ordered.includes('containers')) {
      for (const c of allContainers) {
        if (selfIdentity.isOwnContainer(c.Id)) continue;
        const state = String(c.State ?? '').toLowerCase();
        if (!PRUNEABLE_CONTAINER_STATES.has(state)) continue;
        const stack = DockerController.resolveContainerStack(
          c.Labels, projectToStack, knownSet, absDirToStack, resolvedBase,
        );
        if (scope === 'managed' && !stack) continue;
        items.push({
          target: 'containers',
          id: c.Id,
          name: containerName(c),
          sizeBytes: typeof c.SizeRw === 'number' && c.SizeRw > 0 ? c.SizeRw : undefined,
          managed: Boolean(stack),
          reason: `Container is ${state} and no longer running`,
          stackName: stack ?? undefined,
        });
      }
    }

    if (ordered.includes('volumes')) {
      // Volume usage (RefCount/Size) must come from docker df; listVolumes
      // returns UsageData: null on real daemons.
      const volumeUsage = await this.volumeUsageOrThrow();
      const rawVolumeData = await this.docker.listVolumes();
      const rawVolumes = (this.validateApiData<{ Volumes?: Array<{
        Name: string;
        Driver?: string;
        Labels?: Record<string, string>;
        CreatedAt?: string;
      }> }>(rawVolumeData)).Volumes || [];
      for (const vol of rawVolumes) {
        if (selfIdentity.isOwnVolume(vol.Name)) continue;
        if (isSecretVolumeRef(vol.Name, vol.Labels)) continue;
        if (DockerController.isRecoveryRepositoryLabel(vol.Labels)) continue;
        const usage = volumeUsage.get(vol.Name);
        if (!usage || usage.refCount !== 0) continue;
        // Reject an incarnation Docker cannot prove up front: no timestamp, the
        // zero sentinel, or a creation time in the plan's own second (which
        // could be a replacement made after review began).
        if (!volumeCreationPrecedesPlan(vol.CreatedAt, planCreatedAt)) continue;
        const stack = DockerController.resolveContainerStack(
          vol.Labels, projectToStack, knownSet, absDirToStack, resolvedBase,
        );
        if (scope === 'managed' && !stack) continue;
        items.push({
          target: 'volumes',
          id: vol.Name,
          name: vol.Name,
          sizeBytes: usage.size > 0 ? usage.size : undefined,
          managed: Boolean(stack),
          reason: 'Volume is not referenced by any container',
          stackName: stack ?? undefined,
          volume: {
            driver: vol.Driver,
            createdAt: vol.CreatedAt,
            ownershipLabels: projectPruneOwnershipLabels(vol.Labels),
          },
        });
      }
    }

    if (ordered.includes('networks')) {
      const rawNetworks = await this.docker.listNetworks() as Array<{
        Id: string;
        Name: string;
        Driver?: string;
        Scope?: string;
        Labels?: Record<string, string>;
      }>;
      const networksInUse = new Set<string>();
      for (const c of allContainers) {
        const nets = c.NetworkSettings?.Networks;
        if (!nets) continue;
        for (const netName of Object.keys(nets)) {
          networksInUse.add(netName);
        }
      }
      const candidates = rawNetworks.filter((net) =>
        !DockerController.SYSTEM_NETWORKS.has(net.Name)
        && !selfIdentity.isOwnNetwork(net.Id)
        && !selfIdentity.isOwnNetwork(net.Name)
        && !networksInUse.has(net.Name)
        && !networksInUse.has(net.Id));
      // Belt-and-braces: re-check every candidate with an inspect, since the
      // list summary may not expose attachments. Inspects run concurrently; a daemon with many networks otherwise pays
      // one round trip per network before the preview can open.
      const idle = await mapWithConcurrency(candidates, 8, async (net) => {
        try {
          const inspected = await this.docker.getNetwork(net.Id).inspect() as {
            Containers?: Record<string, unknown>;
          };
          return inspected.Containers && Object.keys(inspected.Containers).length > 0 ? null : net;
        } catch (e) {
          console.warn(
            `[buildPrunePlan] Skipping network ${sanitizeForLog(net.Name)}: inspect failed:`,
            sanitizeForLog(e instanceof Error ? e.message : String(e)),
          );
          return null;
        }
      });
      for (const net of idle) {
        if (!net) continue;
        const stack = DockerController.resolveContainerStack(
          net.Labels, projectToStack, knownSet, absDirToStack, resolvedBase,
        );
        if (scope === 'managed' && !stack) continue;
        items.push({
          target: 'networks',
          id: net.Id,
          name: net.Name,
          managed: Boolean(stack),
          reason: 'Network has no attached containers',
          stackName: stack ?? undefined,
          network: {
            driver: net.Driver,
            scope: net.Scope,
            ownershipLabels: projectPruneOwnershipLabels(net.Labels),
          },
        });
      }
    }

    if (ordered.includes('images')) {
      const unmanagedImageIds = new Set<string>();
      const managedImageIds = new Set<string>();
      const imageToStack = new Map<string, string>();
      const imageToContainerIds = new Map<string, string[]>();
      const resolveStack = (labels: Record<string, string> | undefined) =>
        DockerController.resolveContainerStack(
          labels, projectToStack, knownSet, absDirToStack, resolvedBase,
        );
      for (const c of allContainers) {
        if (!c.ImageID) continue;
        const refs = imageToContainerIds.get(c.ImageID) ?? [];
        refs.push(c.Id);
        imageToContainerIds.set(c.ImageID, refs);
        const stack = resolveStack(c.Labels);
        if (stack) {
          managedImageIds.add(c.ImageID);
          if (!imageToStack.has(c.ImageID)) imageToStack.set(c.ImageID, stack);
        } else {
          unmanagedImageIds.add(c.ImageID);
        }
      }
      const plannedContainerIds = new Set(
        items.filter((i) => i.target === 'containers').map((i) => i.id),
      );
      const rawImages = await this.docker.listImages(LIST_IMAGES_WITH_SHARED_SIZE) as Array<{
        Id: string;
        RepoTags?: string[] | null;
        RepoDigests?: string[] | null;
        Labels?: Record<string, string>;
        Size?: number;
        SharedSize?: number;
        VirtualSize?: number;
        Containers?: number;
        Created?: number;
      }>;
      // The listing carries the same SharedSize as the image section of df,
      // which is far slower. Fall back to df only when the daemon leaves it unknown.
      let sharedSizes = DockerController.sharedSizesFromListing(rawImages);
      if (!sharedSizes) {
        console.warn('[DockerController] Image listing has no shared sizes; using the slower docker df');
        sharedSizes = DockerController.mapSharedSizesFromDf(await this.safeDfSnapshot());
      }
      // An image becomes free only when every container that references it is
      // also in this plan (not merely when any planned container uses it).
      const freeingImages = ordered.includes('containers');
      for (const img of rawImages) {
        if (selfIdentity.isOwnImage(img.Id)) continue;
        if (DockerController.isRecoveryHelperImage(img)) continue;
        if (isImageHeld?.(img.Id)) continue;
        if (isFullySyntheticHoldImage(img.RepoTags ?? [])) continue;
        // The plan removes an image by full ID with force off. Docker refuses
        // that when more than one repository references the image, including
        // through RepoDigests, so it is not reclaimable by the plan and must
        // be untagged outside it first.
        if (DockerController.hasMultipleRepositoryIdentities(img)) continue;
        const references = (img.RepoTags ?? []).filter((ref) => ref && ref !== '<none>:<none>');
        const refs = imageToContainerIds.get(img.Id) ?? [];
        const becomesFree = freeingImages
          && refs.length > 0
          && refs.every((id) => plannedContainerIds.has(id));
        if (refs.length > 0 && !becomesFree) continue;
        let planReason = becomesFree
          ? 'Image becomes unused after planned container removal'
          : 'Image is not used by any container';
        let stackName: string | undefined = imageToStack.get(img.Id);
        let managed = Boolean(stackName || managedImageIds.has(img.Id));
        if (scope === 'managed') {
          const classification = classifyManagedImageCandidate({
            imageId: img.Id,
            labels: img.Labels,
            becomesFree,
            unmanagedImageIds,
            resolveStack,
          });
          if (!classification.eligible) continue;
          managed = true;
          planReason = managedImagePlanReason(classification.reason);
          // Label ownership supplies the stack. A becomes-free image has no
          // image-level proof and must not name a stack.
          stackName = classification.stackName;
        } else {
          // All-scope: foreign compose projects stay eligible; keep stack when known.
          const labeled = resolveStack(img.Labels);
          if (labeled) {
            stackName = labeled;
            managed = true;
          }
        }
        const name = references[0] ?? '<none>:<none>';
        const unique = DockerController.imageUniqueBytes(img, sharedSizes);
        items.push({
          target: 'images',
          id: img.Id,
          name,
          sizeBytes: unique > 0 ? unique : undefined,
          managed,
          reason: planReason,
          stackName,
          image: {
            references,
            digest: img.RepoDigests?.find((digest) => Boolean(digest)),
            createdAt: typeof img.Created === 'number' ? img.Created : undefined,
          },
        });
      }
    }

    // Preserve target execution order in the item list for stable previews.
    const targetRank = new Map(ordered.map((t, i) => [t, i]));
    items.sort((a, b) => {
      const tr = (targetRank.get(a.target) ?? 99) - (targetRank.get(b.target) ?? 99);
      if (tr !== 0) return tr;
      return a.id.localeCompare(b.id);
    });

    const reclaimableBytes = items.reduce((acc, item) => acc + (item.sizeBytes ?? 0), 0);
    const fingerprint = fingerprintPrunePlan(nodeId, scope, ordered, items);

    return {
      scope,
      targets: ordered,
      items,
      reclaimableBytes,
      fingerprint,
      createdAt: planCreatedAt,
      nodeId,
    };
  }

  /**
   * Rebuild the plan with the same targets/scope. Returns the fresh plan when
   * the fingerprint still matches, otherwise null so the caller can report
   * staleness through its route-specific response contract.
   */
  public async assertPlanFresh(
    plan: PrunePlan,
    knownStackNames: string[],
    isImageHeld?: (imageId: string) => boolean,
  ): Promise<PrunePlan | null> {
    const rebuilt = await this.buildPrunePlan(plan.targets, plan.scope, knownStackNames, plan.nodeId, isImageHeld);
    if (rebuilt.fingerprint !== plan.fingerprint) return null;
    return rebuilt;
  }

  /**
   * Execute a previously previewed plan: revalidate fingerprint, then apply each
   * planned item serially with force:false. Images untag reviewed names, then
   * re-list to decide removed, remaining-tag failure, or dangling ID-remove.
   * Never mutates unplanned items.
   */
  public async executePrunePlan(
    plan: PrunePlan,
    knownStackNames: string[],
    isImageHeld?: (imageId: string) => boolean,
  ): Promise<{
    outcomes: PruneItemOutcome[];
    /** Bytes evidenced or estimated from this run's removals. */
    reclaimedBytes: number;
    /** Review-time sizes for removed items that were not daemon-evidenced. */
    plannedBytes: number;
    reclaimedBytesUnknown: boolean;
    reclaimedBytesEstimated: boolean;
    success: boolean;
    mutated: boolean;
  }> {
    const fresh = await this.assertPlanFresh(plan, knownStackNames, isImageHeld);
    if (!fresh) throw new PrunePlanStaleError();

    const knownSet = new Set(knownStackNames);
    const selfIdentity = SelfIdentityService.getInstance();

    const outcomes: PruneItemOutcome[] = [];
    let reclaimedBytes = 0;
    let plannedBytes = 0;
    let reclaimedBytesUnknown = false;
    let reclaimedBytesEstimated = false;
    let planMutated = false;
    /** Image IDs whose planned container removal failed or was skipped. */
    const blockedImageIds = new Set<string>();

    const recordRemovedBytes = (outcome: PruneItemOutcome, item: PrunePlanItem): void => {
      if (outcome.status !== 'removed') return;
      if (outcome.sizeBytesSource === 'evidenced') {
        // Never substitute the review's planned size for a missing daemon
        // measurement; that would turn an unknown into a planned total.
        if (outcome.sizeBytes === undefined) reclaimedBytesUnknown = true;
        else reclaimedBytes += outcome.sizeBytes;
        if (outcome.sizeBytesEstimated) reclaimedBytesEstimated = true;
      } else {
        // A plan size is an estimate from the review, not proof that the
        // daemon freed those bytes. Report it separately from reclaimed bytes.
        plannedBytes += outcome.sizeBytes ?? item.sizeBytes ?? 0;
      }
    };

    const imageIdBlocked = (imageId: string): boolean => {
      for (const id of blockedImageIds) {
        if (imageId === id || imageId.startsWith(id) || id.startsWith(imageId)) return true;
      }
      return false;
    };

    // Items are already sorted in dependency-safe target order by buildPrunePlan.
    for (const item of fresh.items) {
      const { target } = item;
      try {
        if (target === 'containers') {
          const outcome = await this.executePlannedContainer(
            item, fresh.scope, knownSet, selfIdentity,
          );
          if (outcome.status !== 'removed' && outcome.imageId) {
            blockedImageIds.add(outcome.imageId);
          }
          if (outcome.status === 'removed') {
            const removedOutcome: PruneItemOutcome = {
              id: outcome.id,
              target: 'containers',
              status: 'removed',
              sizeBytes: outcome.sizeBytes,
              sizeBytesSource: 'planned',
            };
            outcomes.push(removedOutcome);
            recordRemovedBytes(removedOutcome, item);
          } else if (outcome.status === 'skipped') {
            outcomes.push({
              id: outcome.id,
              target: 'containers',
              status: 'skipped',
              reason: outcome.reason,
            });
          } else {
            outcomes.push({
              id: outcome.id,
              target: 'containers',
              status: 'failed',
              error: outcome.error,
            });
          }
          continue;
        }

        if (target === 'volumes') {
          const outcome = await this.executePlannedVolume(
            item, fresh.scope, knownSet, selfIdentity, fresh.createdAt,
          );
          outcomes.push(outcome);
          recordRemovedBytes(outcome, item);
          continue;
        }

        if (target === 'networks') {
          outcomes.push(await this.executePlannedNetwork(
            item, fresh.scope, knownSet, selfIdentity,
          ));
          continue;
        }

        if (target === 'images') {
          // Re-read holds immediately before this removal; the predicate the
          // caller built when the plan was reviewed can be older than a
          // generation captured in between.
          const holds = await this.readImageHoldState();
          if (holds.unknown) {
            outcomes.push({
              id: item.id,
              target: 'images',
              status: 'failed',
              error: 'Held image state is unreadable, so this image was not removed',
            });
            continue;
          }
          if (holds.isHeld(item.id) || isImageHeld?.(item.id)) {
            // A planned removal that is now protected is an unverified
            // removal. Reporting success would hide the plan that did not run.
            outcomes.push({
              id: item.id,
              target: 'images',
              status: 'failed',
              error: 'Image is held for pending recovery, so the planned removal did not complete',
            });
            continue;
          }
          if (imageIdBlocked(item.id)) {
            const stillReferenced = await this.imageStillReferenced(item.id);
            if (stillReferenced) {
              outcomes.push({
                id: item.id,
                target: 'images',
                status: 'skipped',
                reason: 'Still referenced after container prune skipped or failed',
              });
              continue;
            }
          }
          const { outcome, mutated: imageMutated } = await this.executePlannedImage(
            item, selfIdentity, fresh.scope, knownSet,
          );
          outcomes.push(outcome);
          if (imageMutated) planMutated = true;
          recordRemovedBytes(outcome, item);
        }
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        console.error(`[executePrunePlan] Failed ${target} ${sanitizeForLog(item.id)}:`, sanitizeForLog(message));
        outcomes.push({ id: item.id, target, status: 'failed', error: message });
        if (target === 'containers') {
          const imageId = await this.lookupContainerImageId(item.id);
          if (imageId) blockedImageIds.add(imageId);
        }
      }
    }

    const success = outcomes.every((o) => o.status !== 'failed');
    const mutated = planMutated || outcomes.some((outcome) => outcome.status === 'removed');
    return {
      outcomes,
      reclaimedBytes,
      plannedBytes,
      reclaimedBytesUnknown,
      reclaimedBytesEstimated,
      success,
      mutated,
    };
  }

  private async lookupContainerImageId(containerId: string): Promise<string | null> {
    try {
      const inspected = await this.docker.getContainer(containerId).inspect() as { Image?: string };
      return inspected.Image ?? null;
    } catch {
      return null;
    }
  }

  private async imageStillReferenced(imageId: string): Promise<boolean> {
    try {
      const containers = await this.docker.listContainers({ all: true }) as Array<{ ImageID?: string }>;
      return containers.some((container) => container.ImageID === imageId
        || Boolean(container.ImageID?.startsWith(imageId))
        || imageId.startsWith(container.ImageID ?? ''));
    } catch {
      return true;
    }
  }

  private async executePlannedContainer(
    item: PrunePlanItem,
    scope: PruneScope,
    knownSet: Set<string>,
    selfIdentity: SelfIdentityService,
  ): Promise<
    | { id: string; target: 'containers'; status: 'removed'; sizeBytes?: number; imageId?: string }
    | { id: string; target: 'containers'; status: 'skipped'; reason: string; imageId?: string }
    | { id: string; target: 'containers'; status: 'failed'; error: string; imageId?: string }
  > {
    if (selfIdentity.isOwnContainer(item.id)) {
      return { id: item.id, target: 'containers', status: 'skipped', reason: 'Sencho self container' };
    }
    let inspected: {
      State?: { Status?: string };
      Config?: { Labels?: Record<string, string> };
      Image?: string;
    };
    try {
      inspected = await this.docker.getContainer(item.id).inspect();
    } catch {
      return { id: item.id, target: 'containers', status: 'skipped', reason: 'Container no longer exists' };
    }
    const imageId = inspected.Image;
    const state = String(inspected.State?.Status ?? '').toLowerCase();
    if (!PRUNEABLE_CONTAINER_STATES.has(state)) {
      return {
        id: item.id,
        target: 'containers',
        status: 'skipped',
        reason: `Container state is ${state || 'unknown'}`,
        imageId,
      };
    }
    const liveOwnership = await this.destructiveOwnership({ requireComplete: scope === 'managed' });
    const currentStack = DockerController.resolveContainerStack(
      inspected.Config?.Labels, liveOwnership.projectToStack, knownSet, liveOwnership.dirToStack, liveOwnership.resolvedBase,
    );
    if (currentStack !== (item.stackName ?? null)) {
      return {
        id: item.id,
        target: 'containers',
        status: 'skipped',
        reason: scope === 'managed' && !currentStack
          ? 'No longer a managed stack container'
          : 'Container ownership changed since the plan was built',
        imageId,
      };
    }
    await this.docker.getContainer(item.id).remove({ force: false });
    return { id: item.id, target: 'containers', status: 'removed', sizeBytes: item.sizeBytes, imageId };
  }

  private async executePlannedVolume(
    item: PrunePlanItem,
    scope: PruneScope,
    knownSet: Set<string>,
    selfIdentity: SelfIdentityService,
    planCreatedAt: number,
  ): Promise<PruneItemOutcome> {
    if (item.target !== 'volumes') {
      return { id: item.id, target: 'volumes', status: 'failed', error: 'Plan item is not a volume target' };
    }
    if (selfIdentity.isOwnVolume(item.id)) {
      return { id: item.id, target: 'volumes', status: 'skipped', reason: 'Sencho self volume' };
    }
    if (isSecretVolumeRef(item.id)) {
      return { id: item.id, target: 'volumes', status: 'skipped', reason: 'Volume holds a delivered secret' };
    }
    // Usage can take seconds. Read it first, then inspect the live volume and
    // re-resolve ownership immediately before the delete.
    const usageSnapshot = await this.safeVolumeDfSnapshot();
    if (!usageSnapshot) {
      return { id: item.id, target: 'volumes', status: 'skipped', reason: 'Volume usage unavailable' };
    }
    const usage = DockerController.mapVolumeUsageFromDf(usageSnapshot).get(item.id);
    if (!usage || usage.refCount !== 0) {
      return { id: item.id, target: 'volumes', status: 'skipped', reason: 'Volume is in use' };
    }
    const rawVolumeData = await this.docker.listVolumes();
    const rawVolumes = (this.validateApiData<{ Volumes?: Array<{
      Name: string;
      Labels?: Record<string, string>;
      CreatedAt?: string;
    }> }>(rawVolumeData)).Volumes || [];
    const vol = rawVolumes.find((v) => v.Name === item.id);
    if (!vol) {
      return { id: item.id, target: 'volumes', status: 'skipped', reason: 'Volume no longer exists' };
    }
    if (item.volume.createdAt === undefined || vol.CreatedAt === undefined) {
      return { id: item.id, target: 'volumes', status: 'skipped', reason: 'Volume creation time unavailable' };
    }
    const plannedSeconds = volumeCreationSecond(item.volume.createdAt);
    const liveSeconds = volumeCreationSecond(vol.CreatedAt);
    if (plannedSeconds === null || liveSeconds === null) {
      return { id: item.id, target: 'volumes', status: 'skipped', reason: 'Volume creation time unavailable' };
    }
    if (liveSeconds !== plannedSeconds) {
      return { id: item.id, target: 'volumes', status: 'skipped', reason: 'Volume was replaced since the plan was built' };
    }
    if (!volumeCreationPrecedesPlan(vol.CreatedAt, planCreatedAt)) {
      return { id: item.id, target: 'volumes', status: 'skipped', reason: 'Volume was created during the reviewed plan' };
    }
    if (isSecretVolumeRef(vol.Name, vol.Labels)) {
      return { id: item.id, target: 'volumes', status: 'skipped', reason: 'Volume holds a delivered secret' };
    }
    if (DockerController.isRecoveryRepositoryLabel(vol.Labels)) {
      return { id: item.id, target: 'volumes', status: 'skipped', reason: 'Volume holds recovery points' };
    }
    const liveOwnership = await this.destructiveOwnership({ requireComplete: scope === 'managed' });
    const currentStack = DockerController.resolveContainerStack(
      vol.Labels, liveOwnership.projectToStack, knownSet, liveOwnership.dirToStack, liveOwnership.resolvedBase,
    );
    if (currentStack !== (item.stackName ?? null)) {
      return {
        id: item.id,
        target: 'volumes',
        status: 'skipped',
        reason: scope === 'managed' && !currentStack
          ? 'No longer a managed volume'
          : 'Volume ownership changed since the plan was built',
      };
    }
    await this.docker.getVolume(item.id).remove({ force: false });
    return {
      id: item.id,
      target: 'volumes',
      status: 'removed',
      sizeBytes: item.sizeBytes ?? usage.size,
      sizeBytesSource: 'planned',
    };
  }

  private async executePlannedNetwork(
    item: PrunePlanItem,
    scope: PruneScope,
    knownSet: Set<string>,
    selfIdentity: SelfIdentityService,
  ): Promise<PruneItemOutcome> {
    if (selfIdentity.isOwnNetwork(item.id)) {
      return { id: item.id, target: 'networks', status: 'skipped', reason: 'Sencho self network' };
    }
    let inspected: {
      Name?: string;
      Labels?: Record<string, string>;
      Containers?: Record<string, unknown>;
    };
    try {
      inspected = await this.docker.getNetwork(item.id).inspect();
    } catch {
      return { id: item.id, target: 'networks', status: 'skipped', reason: 'Network no longer exists' };
    }
    if (DockerController.SYSTEM_NETWORKS.has(inspected.Name ?? '')) {
      return { id: item.id, target: 'networks', status: 'skipped', reason: 'System network' };
    }
    if (inspected.Containers && Object.keys(inspected.Containers).length > 0) {
      return { id: item.id, target: 'networks', status: 'skipped', reason: 'Network is in use' };
    }
    const liveOwnership = await this.destructiveOwnership({ requireComplete: scope === 'managed' });
    const currentStack = DockerController.resolveContainerStack(
      inspected.Labels, liveOwnership.projectToStack, knownSet, liveOwnership.dirToStack, liveOwnership.resolvedBase,
    );
    if (currentStack !== (item.stackName ?? null)) {
      return {
        id: item.id,
        target: 'networks',
        status: 'skipped',
        reason: scope === 'managed' && !currentStack
          ? 'No longer a managed network'
          : 'Network ownership changed since the plan was built',
      };
    }
    await this.docker.getNetwork(item.id).remove();
    return { id: item.id, target: 'networks', status: 'removed' };
  }

  private static dockerIsNotFound(error: unknown): boolean {
    const statusCode = (error as { statusCode?: number }).statusCode;
    if (statusCode === 404) return true;
    if (typeof statusCode === 'number') return false;
    const message = error instanceof Error ? error.message : String(error);
    return /no such image/i.test(message);
  }

  private static plannedImageResult(
    outcome: PruneItemOutcome,
    mutated = false,
  ): { outcome: PruneItemOutcome; mutated: boolean } {
    return { outcome, mutated };
  }

  private async listedImageById(id: string): Promise<PruneImageSummary | undefined> {
    const images = await this.docker.listImages(LIST_IMAGES_WITH_SHARED_SIZE) as PruneImageSummary[];
    return images.find((image) => image.Id === id);
  }

  private async executePlannedImage(
    item: PrunePlanItem,
    selfIdentity: SelfIdentityService,
    scope: PruneScope,
    knownSet: Set<string>,
  ): Promise<{ outcome: PruneItemOutcome; mutated: boolean }> {
    if (item.target !== 'images') {
      return DockerController.plannedImageResult({
        id: item.id, target: 'images', status: 'failed', error: 'Plan item is not an image target',
      });
    }
    if (selfIdentity.isOwnImage(item.id)) {
      return DockerController.plannedImageResult({
        id: item.id,
        target: 'images',
        status: 'failed',
        error: 'Sencho self image cannot be removed by a prune',
      });
    }
    let img: PruneImageSummary | undefined;
    try {
      img = await this.listedImageById(item.id);
    } catch (error) {
      return DockerController.plannedImageResult({
        id: item.id,
        target: 'images',
        status: 'failed',
        error: 'Could not re-read the planned image before removal: '
          + sanitizeForLog(getErrorMessage(error, String(error))),
      });
    }
    if (!img) {
      return DockerController.plannedImageResult({
        id: item.id, target: 'images', status: 'skipped', reason: 'Image no longer exists',
      });
    }
    // The reviewed object keeps the plan's reference set, so a retag since the
    // preview is detected by the common live re-read. Its labels and size come
    // from the daemon because they are used for the ownership and byte checks.
    const planned: PruneImageSummary = {
      Id: item.id,
      RepoTags: item.image.references,
      Labels: img.Labels,
      Size: img.Size,
      VirtualSize: img.VirtualSize,
      SharedSize: img.SharedSize,
      Containers: img.Containers,
    };
    const removal = await this.removeReviewedImage(planned, {
      eligible: (fresh) => fresh.Id === item.id,
      verify: scope === 'managed'
        ? async (fresh) => {
          const liveOwnership = await this.destructiveOwnership({ requireComplete: scope === 'managed' });
          const liveOwner = DockerController.resolveContainerStack(
            fresh.Labels ?? undefined,
            liveOwnership.projectToStack,
            knownSet,
            liveOwnership.dirToStack,
            liveOwnership.resolvedBase,
          );
          return liveOwner === (item.stackName ?? null);
        }
        : undefined,
    });
    if (removal.status === 'removed') {
      return DockerController.plannedImageResult({
        id: item.id,
        target: 'images',
        status: 'removed',
        ...(removal.bytes === null ? {} : { sizeBytes: removal.bytes }),
        sizeBytesSource: 'evidenced',
        sizeBytesEstimated: removal.estimated,
      }, true);
    }
    if (removal.status === 'absent') {
      return DockerController.plannedImageResult({
        id: item.id, target: 'images', status: 'skipped', reason: 'Image no longer exists',
      });
    }
    if (removal.status === 'in-use') {
      return DockerController.plannedImageResult({
        id: item.id, target: 'images', status: 'skipped', reason: 'Image has container references',
      });
    }
    return DockerController.plannedImageResult({
      id: item.id,
      target: 'images',
      status: 'failed',
      error: removal.error,
    });
  }

  /**
   * Reclaimable images: unused images, minus rollback-held ones (a prune
   * refuses them), counting the bytes no other image shares. This is a lower
   * bound: layers shared only among unused images are not counted, though a
   * prune of all of them frees those too. The prune plan uses the same
   * arithmetic, so the two figures agree. If the held state cannot be read
   * the figure is 0, as in getDiskUsage.
   */
  private async reclaimableImagesFromListing(
    images: Array<{ Id: string; Size?: number; SharedSize?: number; Containers?: number }>,
    containerImageIds: Set<string>,
  ): Promise<{ bytes: number; count: number }> {
    const { readHeldImageLookup } = await import('./recoveryHeldImages');
    const held = readHeldImageLookup(this.nodeId);
    if (held.unknown) {
      console.warn('[DockerController] Held image state unreadable; reporting no reclaimable images');
      return { bytes: 0, count: 0 };
    }
    const unused = images.filter((img) => !containerImageIds.has(img.Id) && !held.isHeld(img.Id));
    if (DockerController.sharedSizesFromListing(unused) !== null) {
      return {
        bytes: unused.reduce((acc, img) => acc + Math.max(0, (img.Size ?? 0) - (img.SharedSize ?? 0)), 0),
        count: unused.length,
      };
    }
    // The daemon did not report shared sizes: take the exact but slow figure.
    console.warn('[DockerController] Image listing has no shared sizes; using the slower docker df');
    const exact = await this.computeDiskUsage(await this.docker.df(), { excludeHeldImages: true });
    return { bytes: exact.reclaimableImages, count: exact.reclaimableImageCount };
  }

  public async getDiskUsageClassified(knownStackNames: string[]): Promise<{
    reclaimableImages: number;
    reclaimableContainers: number;
    reclaimableVolumes: number;
    reclaimableImageCount: number;
    reclaimableContainerCount: number;
    reclaimableVolumeCount: number;
    managedImageBytes: number;
    unmanagedImageBytes: number;
    managedVolumeBytes: number;
    unmanagedVolumeBytes: number;
  }> {
    // The usual path avoids the image section of `docker df`: it takes tens of
    // seconds on a containerd image store, and a `shared-size` image listing
    // carries the same per-image SharedSize. Only when the daemon leaves shared
    // sizes unknown does the reclaimable-images figure fall back to a full df.
    // Real daemons return UsageData: null from listVolumes, so volume bytes
    // come from the volume df section.
    const baseDir = this.composeBaseDir();
    const [rawImages, dfVolumes, dfContainers, projectToStack] = await Promise.all([
      this.docker.listImages(LIST_IMAGES_WITH_SHARED_SIZE),
      this.dfSection<{ Volumes?: DfVolumeEntry[] }>('volume'),
      this.dfSection<{ Containers?: DfContainerEntry[] }>('container'),
      DockerController.resolveProjectNameMap(knownStackNames, baseDir, { nodeId: this.nodeId }),
    ]);
    const images = this.validateApiData<Array<{
      Id: string;
      RepoTags?: string[] | null;
      Size?: number;
      SharedSize?: number;
      Containers?: number;
    }>>(rawImages);

    // Containers and volumes: the same arithmetic as getDiskUsage, on a df
    // object that carries only those two sections.
    const sections = await this.computeDiskUsage(
      { Containers: dfContainers.Containers, Volumes: dfVolumes.Volumes },
    );

    // The container section of `docker system df` reports the live container
    // list on every engine, unlike the image summary's container count.
    const containerImageIds = new Set<string>();
    for (const c of dfContainers.Containers ?? []) {
      if (c.ImageID) containerImageIds.add(c.ImageID);
    }

    const reclaimableImages = await this.reclaimableImagesFromListing(images, containerImageIds);

    const knownSet = new Set(knownStackNames);
    const absDirToStack = DockerController.buildAbsDirMap(knownStackNames, baseDir);
    const resolvedBase = path.resolve(baseDir);

    const managedImageIds = new Set<string>();
    for (const c of dfContainers.Containers ?? []) {
      if (!c.ImageID) continue;
      if (DockerController.resolveContainerStack(c.Labels ?? undefined, projectToStack, knownSet, absDirToStack, resolvedBase)) {
        managedImageIds.add(c.ImageID);
      }
    }

    // Same classification as getClassifiedResources: an image counts toward
    // the managed or external total only while a container uses it.
    let managedImageBytes = 0;
    let unmanagedImageBytes = 0;
    for (const img of images) {
      if (!containerImageIds.has(img.Id) || isFullySyntheticHoldImage(img.RepoTags ?? [])) continue;
      const size = img.Size ?? 0;
      if (managedImageIds.has(img.Id)) managedImageBytes += size;
      else unmanagedImageBytes += size;
    }

    let managedVolumeBytes = 0;
    let unmanagedVolumeBytes = 0;
    for (const vol of dfVolumes.Volumes ?? []) {
      const size = measuredVolumeSize(vol.UsageData);
      const managed = DockerController.resolveContainerStack(
        vol.Labels ?? undefined, projectToStack, knownSet, absDirToStack, resolvedBase,
      );
      if (managed) managedVolumeBytes += size;
      else unmanagedVolumeBytes += size;
    }

    return {
      reclaimableImages: reclaimableImages.bytes,
      reclaimableContainers: sections.reclaimableContainers,
      reclaimableVolumes: sections.reclaimableVolumes,
      reclaimableImageCount: reclaimableImages.count,
      reclaimableContainerCount: sections.reclaimableContainerCount,
      reclaimableVolumeCount: sections.reclaimableVolumeCount,
      managedImageBytes,
      unmanagedImageBytes,
      managedVolumeBytes,
      unmanagedVolumeBytes,
    };
  }

  public async removeImage(id: string) {
    const image = this.docker.getImage(id);
    await image.remove({ force: true });
  }

  public async inspectImage(id: string) {
    const image = this.docker.getImage(id);
    const [inspect, history] = await Promise.all([image.inspect(), image.history()]);
    return { inspect, history };
  }

  /**
   * Resolve any valid Docker image reference (full ID, short ID, digest, or
   * tag) to its canonical full sha256 ID. isValidDockerResourceId accepts
   * short IDs down to 12 hex chars, which a held-image-id set lookup (always
   * keyed on the full 64-char form) would miss without this resolve step.
   * Returns null when the image does not exist.
   */
  public async resolveImageId(id: string): Promise<string | null> {
    try {
      const info = await this.docker.getImage(id).inspect();
      return info.Id;
    } catch (error) {
      if ((error as { statusCode?: number })?.statusCode === 404) return null;
      throw error;
    }
  }

  /**
   * True for a volume carrying the recovery repository label. The label is the
   * durable proof: `SelfIdentityService` is populated at startup, and a downgraded
   * build skips that step, so a deletion guard that only asked the registry would
   * fail open exactly when the schema is newer than this build.
   */
  static isRecoveryRepositoryLabel(labels: Record<string, string> | null | undefined): boolean {
    return Boolean(labels && labels['dev.sencho.recovery.repository']);
  }

  public async removeVolume(name: string) {
    // Sencho's own volumes, including its recovery repository, are never removed
    // through this path. The routes refuse them first; this guard is what keeps a
    // future caller from doing it by accident. The label check runs whether or not
    // this process registered the volume, so a build that skipped its recovery
    // startup (a newer schema on disk) still refuses it.
    if (SelfIdentityService.getInstance().isOwnVolume(name)) {
      throw new Error('Cannot remove a volume that belongs to Sencho');
    }
    // A secret volume is removed only by the feature that delivered it, never
    // through the generic volume removal path.
    if (isSecretVolumeRef(name)) {
      throw new SecretVolumeProtectedError(secretVolumeAccessMessage(name));
    }
    const volume = this.docker.getVolume(name);
    const inspected = await volume.inspect() as { Labels?: Record<string, string> | null };
    if (isSecretVolumeRef(name, inspected.Labels)) {
      throw new SecretVolumeProtectedError(secretVolumeAccessMessage(name));
    }
    if (DockerController.isRecoveryRepositoryLabel(inspected.Labels)) {
      throw new Error('Cannot remove a volume that holds recovery points');
    }
    await volume.remove({ force: true });
  }

  public async removeNetwork(id: string) {
    const network = this.docker.getNetwork(id);
    await network.remove({ force: true });
  }

  public async inspectNetwork(id: string) {
    const network = this.docker.getNetwork(id);
    return await network.inspect();
  }

  public async createNetwork(options: CreateNetworkOptions) {
    if (!options.Name || !isValidDockerNetworkName(options.Name)) {
      throw new Error('Invalid network name. Use alphanumeric characters, hyphens, underscores, and dots.');
    }
    return await this.docker.createNetwork(options);
  }

  /**
   * Attach a container to a Docker network. Idempotent: if the container is
   * already attached the call resolves silently. Optionally pins the
   * container's IPv4 address inside the network so other services can use
   * static `extra_hosts` entries against it.
   */
  public async connectContainerToNetwork(
    networkName: string,
    containerId: string,
    opts: { ipv4Address?: string } = {},
  ): Promise<void> {
    const network = this.docker.getNetwork(networkName);
    const payload: { Container: string; EndpointConfig?: { IPAMConfig?: { IPv4Address: string } } } = {
      Container: containerId,
    };
    if (opts.ipv4Address) {
      payload.EndpointConfig = { IPAMConfig: { IPv4Address: opts.ipv4Address } };
    }
    try {
      await network.connect(payload);
    } catch (err) {
      if (DockerController.isAlreadyConnectedError(err)) return;
      throw err;
    }
  }

  /**
   * Detach a container from a Docker network. Idempotent: if the container
   * is not attached the call resolves silently.
   */
  public async disconnectContainerFromNetwork(
    networkName: string,
    containerId: string,
  ): Promise<void> {
    const network = this.docker.getNetwork(networkName);
    try {
      await network.disconnect({ Container: containerId, Force: true });
    } catch (err) {
      if (DockerController.isNotConnectedError(err)) return;
      throw err;
    }
  }

  private static isAlreadyConnectedError(err: unknown): boolean {
    const e = err as { statusCode?: number; message?: string };
    const msg = (e?.message || '').toLowerCase();
    // Docker daemon returns 403 for several distinct cases (already
    // attached, host-network containers, permission denied), so match the
    // message body too rather than treating any 403 as idempotent success.
    if (e?.statusCode === 403 && (msg.includes('already exists') || msg.includes('already attached'))) {
      return true;
    }
    return msg.includes('already exists') || msg.includes('already attached');
  }

  private static isNotConnectedError(err: unknown): boolean {
    const e = err as { statusCode?: number; message?: string };
    if (e?.statusCode === 404) return true;
    const msg = (e?.message || '').toLowerCase();
    return msg.includes('is not connected') || msg.includes('no such container');
  }

  public async getRunningContainers() {
    const containers = await this.docker.listContainers({ all: false });
    return this.validateApiData<any[]>(containers);
  }

  /**
   * Cheap liveness check against the daemon. `/containers/json` scales with the
   * host (seconds on a hub with hundreds of containers), so it cannot also be
   * the first-contact check inside a flat transport budget. `/_ping` answers
   * from the daemon's own state and stays fast while the listing is slow.
   */
  public async ping(): Promise<void> {
    await this.docker.ping();
  }

  public async getAllContainers() {
    const containers = await this.docker.listContainers({ all: true });
    return this.validateApiData<any[]>(containers);
  }

  /** Runtime labels + image ref from container inspect. Null (logged) when inspect fails. */
  public async inspectContainerLabelsAndImage(
    containerId: string,
  ): Promise<{ labels: Record<string, string>; imageId: string } | null> {
    try {
      const info = await this.docker.getContainer(containerId).inspect();
      return { labels: info.Config?.Labels ?? {}, imageId: info.Image ?? '' };
    } catch (err) {
      console.error('[DockerController] Container inspect failed for %s:', sanitizeForLog(containerId), err);
      return null;
    }
  }

  /** Image-level labels for label provenance. Null (logged) when the image cannot be inspected. */
  public async inspectImageLabels(imageId: string): Promise<{ labels: Record<string, string> } | null> {
    if (!imageId) return null;
    try {
      const info = await this.docker.getImage(imageId).inspect();
      return { labels: info.Config?.Labels ?? {} };
    } catch (err) {
      console.error('[DockerController] Image inspect failed for %s:', sanitizeForLog(imageId), err);
      return null;
    }
  }

  /**
   * Containers with runtime labels for the label-inventory API. Resolves stack
   * membership with the same multi-fallback strategy as bulk status. Captures the
   * image ref so label provenance can distinguish image-inherited labels.
   *
   * `/containers/json` already returns each container row's labels and image
   * ID, so those rows are built from the one listing. Inspecting every
   * container added a Docker round trip per container (hundreds on a large
   * hub) without changing a value; inspect remains only as a fallback when an
   * older API omits the label field or the image ID. Image-level labels are
   * still read per unique image by the caller.
   */
  public async listContainersForLabelInventory(): Promise<LabelInventoryRow[]> {
    const knownStacks = await FileSystemService.getInstance(this.nodeId).getStacks();
    const listed = await this.getAllContainers() as Array<{
      Id?: string;
      Names?: string[];
      State?: string;
      Labels?: Record<string, string> | null;
      ImageID?: string;
    }>;
    const baseDir = this.composeBaseDir();
    const projectToStack = await DockerController.resolveProjectNameMap(knownStacks, baseDir, { nodeId: this.nodeId });
    const absDirToStack = DockerController.buildAbsDirMap(knownStacks, baseDir);
    const resolvedBase = path.resolve(baseDir);
    const knownStackSet = new Set(knownStacks);

    const CONCURRENCY = 8;
    const results: LabelInventoryRow[] = new Array(listed.length);

    let index = 0;
    const worker = async () => {
      while (index < listed.length) {
        const i = index++;
        const c = listed[i];
        const id = c.Id ?? '';
        const name = (c.Names?.[0] ?? '').replace(/^\//, '');
        const state = c.State ?? 'unknown';
        const listedLabels = c.Labels ?? undefined;
        const stack = DockerController.resolveContainerStack(
          listedLabels,
          projectToStack,
          knownStackSet,
          absDirToStack,
          resolvedBase,
        );
        const service = listedLabels?.['com.docker.compose.service'] ?? null;
        if (!id) {
          results[i] = { id, name, state, stack, service, labels: {}, imageId: c.ImageID ?? '', inspectFailed: true };
          continue;
        }
        // The listing carries the same label map and image ID as an inspect.
        // Use it unless an older API omitted the label field or the image ID.
        // A present but null label map means "no labels", not "unavailable".
        if (c.Labels !== undefined && c.ImageID) {
          results[i] = {
            id,
            name,
            state,
            stack,
            service,
            labels: c.Labels ?? {},
            imageId: c.ImageID,
            inspectFailed: false,
          };
          continue;
        }
        let labels: Record<string, string>;
        let imageId: string;
        let inspectFailed = false;
        try {
          const info = await this.docker.getContainer(id).inspect();
          labels = info.Config?.Labels ?? {};
          imageId = info.Image ?? '';
        } catch (err) {
          console.error('[DockerController] Container inspect failed for %s:', sanitizeForLog(id), err);
          labels = c.Labels ?? {};
          imageId = c.ImageID ?? '';
          inspectFailed = true;
        }
        results[i] = { id, name, state, stack, service, labels, imageId, inspectFailed };
      }
    };
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, listed.length) }, worker));
    return results;
  }

  /**
   * Containers with the runtime metadata the Docker socket inventory needs:
   * state, Compose ownership, image identity, mounts, ports, networks, health,
   * and the raw environment (parsed for recognized proxy flags only; never
   * returned to a client). Stopped containers are included and carry their
   * state. A container inspect failure degrades that row to list-level data and
   * marks it `inspectFailed`, so an unreadable container is visible rather than
   * silently absent.
   */
  public async listContainersForSocketInventory(limit = 1000): Promise<SocketInventoryListResult> {
    const knownStacks = await FileSystemService.getInstance(this.nodeId).getStacks();
    const allListed: unknown[] = await this.getAllContainers();
    const boundedLimit = Number.isInteger(limit) && limit > 0 ? limit : 1000;
    const listed = allListed.slice(0, boundedLimit);
    const truncated = allListed.length > listed.length;
    const baseDir = this.composeBaseDir();
    const projectToStack = await DockerController.resolveProjectNameMap(knownStacks, baseDir, { nodeId: this.nodeId });
    const absDirToStack = DockerController.buildAbsDirMap(knownStacks, baseDir);
    const resolvedBase = path.resolve(baseDir);
    const knownStackSet = new Set(knownStacks);

    const rows = await mapWithConcurrency(listed, 8, async (raw): Promise<SocketInventoryContainerRow> => {
      const listedRow = asRecord(raw);
      const listedId = readUsableContainerString(listedRow?.Id);
      const id = listedId ?? '';
      const listedNames = listedRow?.Names;
      const listedName = readUsableContainerString(Array.isArray(listedNames) ? listedNames[0] : undefined);
      const name = (listedName ?? '').replace(/^\//, '');
      const listedLabels = normalizeDockerLabels(listedRow?.Labels);
      const listedStateValue = readUsableContainerString(listedRow?.State);
      const listedState = listedStateValue ?? 'unknown';
      const listedStatusValue = readUsableContainerString(listedRow?.Status);
      const listedStatus = listedStatusValue ?? '';
      const listedImageValue = readUsableContainerString(listedRow?.Image);
      const listedImage = listedImageValue ?? '';
      const listedImageIdValue = readUsableContainerString(listedRow?.ImageID);
      const listedImageId = listedImageIdValue ?? '';
      const listedPorts = normalizeDockerPorts(listedRow?.Ports);
      const listedNetworkSettings = asRecord(listedRow?.NetworkSettings);
      const listedNetworks = normalizeDockerNetworks(listedNetworkSettings?.Networks);
      // A parent that is present but not a map (including an explicit null)
      // makes its children unreadable; optional chaining alone would turn that
      // into a clean absence.
      const listedStructureIncomplete = listedRow === null
        || (listedRow.Id !== undefined && listedId === null)
        || (listedNames !== undefined && listedName === null)
        || (listedRow.NetworkSettings !== undefined && listedNetworkSettings === null);
      // A listing scalar an inspect result can replace only marks the row
      // incomplete while it remains the value actually reported.
      let listedStateIncomplete = listedRow?.State !== undefined && listedStateValue === null;
      let listedImageIncomplete = listedRow?.Image !== undefined && listedImageValue === null;
      let listedImageIdIncomplete = listedRow?.ImageID !== undefined && listedImageIdValue === null;
      // No inspect field replaces the listing status, so an unreadable status is
      // the value actually reported and must keep the row from reading complete.
      const listedStatusIncomplete = listedRow?.Status !== undefined && listedStatusValue === null;
      const rawListedLabels = Array.isArray(listedRow?.Labels)
        ? listedRow.Labels.length
        : Object.keys(asRecord(listedRow?.Labels) ?? {}).length;
      const rawListedPorts = Array.isArray(listedRow?.Ports) ? listedRow.Ports.length : 0;
      const rawListedNetworks = Object.keys(
        asRecord(asRecord(listedRow?.NetworkSettings)?.Networks) ?? {},
      ).length;

      let labels = listedLabels.labels;
      let state = listedState;
      const status = listedStatus;
      let image = listedImage;
      let imageId = listedImageId;
      let health: string | null = null;
      let mounts: SocketInventoryMountRow[] = [];
      let ports = listedPorts.ports;
      let exposedPorts: string[] = [];
      let networks = listedNetworks.networks;
      let apiGroups: string[] = [];
      // Unknown until a readable HostConfig says otherwise: an unreadable
      // security fact is never reported as a proven negative.
      let privileged: boolean | null = null;
      let readonlyRootfs: boolean | null = null;
      let metadataTruncated = rawListedLabels > 256 || rawListedPorts > 64 || rawListedNetworks > 32
        || listedLabels.incomplete || listedPorts.incomplete || listedNetworks.incomplete;
      let inspectFailed = id.length === 0;
      // Inspect fields that are present but unreadable are listed fallbacks, not
      // facts: the row still reads incomplete rather than complete with a
      // silently substituted value.
      let inspectFieldIncomplete = false;

      if (id) {
        try {
          const info = await this.docker.getContainer(id).inspect();
          // A present but unreadable parent (a scalar, an array, or an explicit
          // null) makes every child unreadable. asRecord alone would fold it
          // into an absent map and the children would read as cleanly empty.
          const configValue = info.Config;
          const config = asRecord(configValue);
          if (configValue !== undefined && config === null) inspectFieldIncomplete = true;
          const stateValue = info.State;
          const stateInfo = asRecord(stateValue);
          if (stateValue !== undefined && stateInfo === null) inspectFieldIncomplete = true;
          const networkSettingsValue = info.NetworkSettings;
          const networkSettings = asRecord(networkSettingsValue);
          if (networkSettingsValue !== undefined && networkSettings === null) inspectFieldIncomplete = true;
          const hostConfigValue = info.HostConfig;
          const hostConfig = asRecord(hostConfigValue);
          if (hostConfigValue !== undefined && hostConfig === null) inspectFieldIncomplete = true;

          const inspectedLabels = normalizeDockerLabels(config?.Labels);
          labels = { ...listedLabels.labels, ...inspectedLabels.labels };
          // A scalar that is present but empty or whitespace is unreadable
          // evidence, not a replacement: it must not erase a readable listing
          // value, and it must keep the row from reading complete. An explicit
          // null or a non-string is unreadable for the same reason.
          const inspectedState = readUsableContainerString(stateInfo?.Status);
          if (stateInfo?.Status !== undefined && inspectedState === null) {
            inspectFieldIncomplete = true;
          }
          state = inspectedState ?? state;
          if (inspectedState !== null) {
            listedStateIncomplete = false;
          }
          const inspectedImage = readUsableContainerString(config?.Image);
          if (config?.Image !== undefined && inspectedImage === null) {
            inspectFieldIncomplete = true;
          }
          image = inspectedImage ?? image;
          if (inspectedImage !== null) {
            listedImageIncomplete = false;
          }
          const inspectedImageId = readUsableContainerString(info.Image);
          if (info.Image !== undefined && inspectedImageId === null) {
            inspectFieldIncomplete = true;
          }
          imageId = inspectedImageId ?? imageId;
          if (inspectedImageId !== null) {
            listedImageIdIncomplete = false;
          }
          const healthValue = stateInfo?.Health;
          const healthInfo = asRecord(healthValue);
          // A present Health that is not a map (including an explicit null) is
          // unreadable, not proof that the container has no healthcheck.
          if (healthValue !== undefined && healthInfo === null) {
            inspectFieldIncomplete = true;
          }
          // A Health map without a readable Status cannot prove an absent
          // healthcheck either: `{}` is unreadable evidence, not no evidence.
          const rawHealth = healthInfo?.Status;
          const inspectedHealth = readUsableContainerString(rawHealth);
          if (healthInfo !== null && (rawHealth === undefined || inspectedHealth === null)) {
            inspectFieldIncomplete = true;
          }
          health = inspectedHealth;
          const inspectedMounts = normalizeDockerMounts(info.Mounts);
          mounts = inspectedMounts.mounts;
          const inspectedExposed = normalizeDockerExposedPorts(config?.ExposedPorts);
          exposedPorts = inspectedExposed.ports;
          // Inspect is more authoritative than the list, but it must not erase
          // valid listing evidence when a binding is malformed: the normalizer
          // restores the list-level published port and marks the row incomplete.
          const inspectedPorts = normalizeInspectPorts(networkSettings?.Ports, ports);
          ports = inspectedPorts.ports;
          const inspectedNetworks = normalizeDockerNetworks(networkSettings?.Networks);
          if (inspectedNetworks.networks.length > 0) {
            // Inspect is authoritative for which networks are attached, but an
            // unreadable field must not erase a readable listing value for the
            // same network. Backfill per name; the row is already incomplete.
            const listedByName = new Map(listedNetworks.networks.map(network => [network.name, network]));
            networks = inspectedNetworks.networks.map(network => {
              const listed = listedByName.get(network.name);
              return listed
                ? {
                  name: network.name,
                  id: network.id ?? listed.id,
                  ipAddress: network.ipAddress ?? listed.ipAddress,
                }
                : network;
            });
          }
          // Interpret the flags from the full environment, before any bound is
          // applied: truncating an entry first can turn `KEY=<spaces>1` into
          // `KEY=<spaces>` (lost) or `KEY=1<spaces>0` into `KEY=1` (false grant).
          const rawEnv = config?.Env;
          if (Array.isArray(rawEnv)) {
            apiGroups = enabledProxyApiFlags(rawEnv.filter((entry): entry is string => typeof entry === 'string'));
          }
          const rawMounts = Array.isArray(info.Mounts) ? info.Mounts.length : 0;
          const rawLabels = Array.isArray(config?.Labels)
            ? config.Labels.length
            : Object.keys(asRecord(config?.Labels) ?? {}).length;
          const rawNetworks = Object.keys(asRecord(networkSettings?.Networks) ?? {}).length;
          const rawExposed = Object.keys(asRecord(config?.ExposedPorts) ?? {}).length;
          const rawPorts = Object.keys(asRecord(networkSettings?.Ports) ?? {}).length;
          // A security fact that is present but not a boolean is unreadable; it
          // must never be reported as a proven negative.
          if (hostConfig !== null) {
            if (hostConfig.Privileged !== undefined) {
              if (typeof hostConfig.Privileged === 'boolean') {
                privileged = hostConfig.Privileged;
              } else {
                inspectFieldIncomplete = true;
              }
            }
            if (hostConfig.ReadonlyRootfs !== undefined) {
              if (typeof hostConfig.ReadonlyRootfs === 'boolean') {
                readonlyRootfs = hostConfig.ReadonlyRootfs;
              } else {
                inspectFieldIncomplete = true;
              }
            }
          }
          metadataTruncated = metadataTruncated || inspectedPorts.truncated || inspectedPorts.incomplete
            || inspectedMounts.incomplete || inspectedLabels.incomplete || inspectedExposed.incomplete
            || inspectedNetworks.incomplete || inspectFieldIncomplete
            || !Array.isArray(info.Mounts)
            || rawMounts > 64 || rawLabels > 256
            || rawNetworks > 32 || rawExposed > 64 || rawPorts > 64
            // An environment that cannot be read or contains a non-string
            // entry may hide a recognized flag, so the row is incomplete.
            || (rawEnv !== undefined && rawEnv !== null
              && (!Array.isArray(rawEnv) || rawEnv.some(entry => typeof entry !== 'string')));
        } catch (err) {
          inspectFailed = true;
          console.error(
            '[DockerController] Container inspect failed for socket inventory %s:',
            sanitizeForLog(id),
            errorMessageForLog(err),
          );
        }
      }

      // Listing fields that an inspect result did not replace are the values
      // actually reported, so their unreadability makes the row incomplete.
      metadataTruncated = metadataTruncated || listedStructureIncomplete
        || listedStateIncomplete || listedImageIncomplete || listedImageIdIncomplete
        || listedStatusIncomplete;

      const composeProject = labels['com.docker.compose.project'] ?? null;
      const service = labels['com.docker.compose.service'] ?? null;
      const composeWorkingDir = labels['com.docker.compose.project.working_dir'] ?? null;
      const stack = DockerController.resolveContainerStack(
        labels,
        projectToStack,
        knownStackSet,
        absDirToStack,
        resolvedBase,
      );

      return {
        id,
        name,
        state,
        status,
        image,
        imageId,
        stack,
        service,
        composeProject,
        composeWorkingDir,
        labels,
        inspectFailed,
        health,
        mounts,
        ports,
        exposedPorts,
        networks,
        apiGroups,
        privileged,
        readonlyRootfs,
        metadataTruncated,
      };
    });
    return { rows, listedContainers: allListed.length, truncated };
  }

  /** Resolve a container by its durable name (not ephemeral ID). */
  public async findContainerByName(name: string): Promise<{
    id: string;
    name: string;
    state: string;
    image: string;
    stackProject: string | null;
  } | null> {
    const normalized = name.replace(/^\//, '');
    const containers = await this.getAllContainers();
    for (const c of containers) {
      const containerName = c.Names?.[0]?.replace(/^\//, '');
      if (containerName === normalized) {
        return {
          id: c.Id,
          name: containerName,
          state: c.State ?? 'unknown',
          image: c.Image ?? '',
          stackProject: c.Labels?.['com.docker.compose.project'] ?? null,
        };
      }
    }
    return null;
  }

  /**
   * Builds topology data with 2 Docker API calls instead of N+1.
   * Fetches all networks + all containers in parallel, then maps
   * container-to-network relationships in memory using NetworkSettings.
   */
  public async getTopologyData(
    knownStackNames: string[],
    includeSystem: boolean,
  ): Promise<TopologyNetwork[]> {
    const debug = isDebugEnabled();
    const t0 = debug ? Date.now() : 0;
    const knownSet = new Set(knownStackNames);

    const baseDir = this.composeBaseDir();
    const [rawNetworks, rawContainers, projectToStack] = await Promise.all([
      this.docker.listNetworks(),
      this.docker.listContainers({ all: true }),
      DockerController.resolveProjectNameMap(knownStackNames, baseDir, { nodeId: this.nodeId }),
    ]);

    const absDirToStack = DockerController.buildAbsDirMap(knownStackNames, baseDir);
    const resolvedBase = path.resolve(baseDir);

    const networks = this.validateApiData<any[]>(rawNetworks);
    const containers = this.validateApiData<any[]>(rawContainers);

    // Build network map, optionally filtering system networks
    const networkMap = new Map<string, TopologyNetwork>();
    for (const net of networks) {
      const isSystem = DockerController.SYSTEM_NETWORKS.has(net.Name);
      if (isSystem && !includeSystem) continue;

      const stack = isSystem
        ? null
        : DockerController.resolveContainerStack(
            net.Labels,
            projectToStack,
            knownSet,
            absDirToStack,
            resolvedBase,
          );
      const managedStatus: TopologyNetwork['managedStatus'] = isSystem
        ? 'system'
        : stack ? 'managed' : 'unmanaged';

      networkMap.set(net.Id, {
        Id: net.Id,
        Name: net.Name,
        Driver: net.Driver ?? 'bridge',
        Scope: net.Scope ?? 'local',
        managedBy: stack,
        managedStatus,
        containers: [],
      });
    }

    // Map containers to their networks via NetworkSettings.
    // Stack resolution is deferred until a network match is found to avoid
    // wasted work for containers not attached to any tracked network.
    for (const c of containers) {
      const netSettings: Record<string, { NetworkID?: string; IPAddress?: string }> =
        c.NetworkSettings?.Networks ?? {};

      let containerStack: string | null | undefined;
      let stackResolved = false;

      for (const [, netInfo] of Object.entries(netSettings)) {
        const netId = netInfo.NetworkID;
        if (!netId) continue;
        const topology = networkMap.get(netId);
        if (!topology) continue;

        if (!stackResolved) {
          containerStack = DockerController.resolveContainerStack(
            c.Labels, projectToStack, knownSet, absDirToStack, resolvedBase,
          );
          stackResolved = true;
        }

        topology.containers.push({
          id: c.Id,
          name: (c.Names?.[0] ?? '').replace(/^\//, '') || (c.Id ?? '').substring(0, 12),
          ip: netInfo.IPAddress ?? '',
          state: c.State ?? 'unknown',
          image: c.Image ?? '',
          stack: containerStack ?? null,
        });
      }
    }

    const result = Array.from(networkMap.values());

    if (debug) {
      const totalContainers = result.reduce((sum, n) => sum + n.containers.length, 0);
      console.debug('[Resources:debug] Topology built', {
        ms: Date.now() - t0,
        networks: result.length,
        containers: totalContainers,
        systemFiltered: !includeSystem,
        stacksKnown: knownStackNames.length,
      });
    }

    return result;
  }

  /**
   * One-shot, node-scoped snapshot for the dependency map: every container's
   * compose service identity, real network/volume names, and protocol/IP-typed
   * published ports, plus the full network and volume inventory. Three Docker
   * list calls and no per-container inspect keep it cheap at fleet scale.
   */
  public async getDependencySnapshot(knownStackNames: string[]): Promise<DependencySnapshot> {
    const knownSet = new Set(knownStackNames);

    const baseDir = this.composeBaseDir();
    const [rawContainers, rawNetworks, rawVolumeData, projectToStack] = await Promise.all([
      this.docker.listContainers({ all: true }),
      this.docker.listNetworks(),
      this.docker.listVolumes(),
      DockerController.resolveProjectNameMap(knownStackNames, baseDir, { nodeId: this.nodeId }),
    ]);

    const absDirToStack = DockerController.buildAbsDirMap(knownStackNames, baseDir);
    const resolvedBase = path.resolve(baseDir);

    const containersRaw = this.validateApiData<any[]>(rawContainers);
    const networksRaw = this.validateApiData<any[]>(rawNetworks);
    const volumesRaw: any[] = (this.validateApiData<any>(rawVolumeData)).Volumes || [];

    const containers: DependencyContainer[] = containersRaw.map((c: any) => {
      const netSettings: Record<string, { NetworkID?: string; IPAddress?: string }> =
        c.NetworkSettings?.Networks ?? {};
      const networks = Object.entries(netSettings).map(([name, info]) => ({
        name,
        id: info.NetworkID ?? '',
        ip: info.IPAddress ?? '',
      }));

      const volumes: string[] = Array.isArray(c.Mounts)
        ? c.Mounts
            .filter((m: any) => m?.Type === 'volume' && typeof m.Name === 'string' && m.Name)
            .map((m: any) => m.Name as string)
        : [];

      const ports: DependencyPort[] = Array.isArray(c.Ports)
        ? c.Ports
            .filter((p: any) => typeof p.PublicPort === 'number' && p.PublicPort > 0)
            .map((p: any) => ({
              ip: typeof p.IP === 'string' ? p.IP : '',
              publishedPort: p.PublicPort as number,
              privatePort: typeof p.PrivatePort === 'number' ? p.PrivatePort : null,
              protocol: typeof p.Type === 'string' ? p.Type : 'tcp',
            }))
        : [];

      return {
        id: c.Id,
        name: (c.Names?.[0] ?? '').replace(/^\//, '') || (c.Id ?? '').substring(0, 12),
        service: c.Labels?.['com.docker.compose.service'] ?? null,
        composeProject: c.Labels?.['com.docker.compose.project'] ?? null,
        stack: DockerController.resolveContainerStack(c.Labels, projectToStack, knownSet, absDirToStack, resolvedBase),
        state: c.State ?? 'unknown',
        exitCode: parseExitCode(typeof c.Status === 'string' ? c.Status : undefined),
        image: c.Image ?? '',
        networks,
        volumes,
        ports,
      };
    });

    const networks: DependencyNetwork[] = networksRaw.map((net: any) => {
      const project = net.Labels?.['com.docker.compose.project'] ?? null;
      const ingress = net.Ingress === true;
      return {
        id: net.Id,
        name: net.Name,
        driver: net.Driver ?? 'bridge',
        scope: net.Scope ?? 'local',
        isSystem: DockerController.SYSTEM_NETWORKS.has(net.Name) || ingress,
        ingress,
        ...(typeof net.EnableIPv6 === 'boolean' ? { enableIPv6: net.EnableIPv6 } : {}),
        composeProject: project,
        stack: DockerController.resolveContainerStack(net.Labels, projectToStack, knownSet, absDirToStack, resolvedBase),
      };
    });

    const volumes: DependencyVolume[] = volumesRaw.map((vol: any) => {
      const project = vol.Labels?.['com.docker.compose.project'] ?? null;
      return {
        name: vol.Name,
        driver: vol.Driver ?? 'local',
        composeProject: project,
        stack: DockerController.resolveContainerStack(vol.Labels, projectToStack, knownSet, absDirToStack, resolvedBase),
        ...(isSecretVolume(vol.Labels) ? { secret: true as const } : {}),
      };
    });

    return { containers, networks, volumes };
  }

  /**
   * Classifies snapshot networks into base inventory rows (phase A). Uses only
   * the provided snapshot; no additional Docker API calls.
   */
  public static classifySnapshotNetworks(
    snapshot: DependencySnapshot,
    _knownStackNames: string[],
  ): NetworkingNetworkBase[] {
    const selfIdentity = SelfIdentityService.getInstance();
    const connectedByNetwork = new Map<string, number>();
    for (const c of snapshot.containers) {
      for (const attached of c.networks) {
        const key = attached.id || attached.name;
        connectedByNetwork.set(key, (connectedByNetwork.get(key) ?? 0) + 1);
        if (attached.name && attached.name !== key) {
          connectedByNetwork.set(attached.name, (connectedByNetwork.get(attached.name) ?? 0) + 1);
        }
      }
    }

    return snapshot.networks.map(net => ({
      id: net.id,
      name: net.name,
      driver: net.driver,
      scope: net.scope,
      isSystem: net.isSystem,
      ingress: net.ingress === true,
      enableIPv6: net.enableIPv6,
      composeProject: net.composeProject,
      stack: net.stack,
      connectedCount: connectedByNetwork.get(net.id) ?? connectedByNetwork.get(net.name) ?? 0,
      isSencho: selfIdentity.isOwnNetwork(net.id) || selfIdentity.isOwnNetwork(net.name),
      ownership: net.isSystem || net.ingress === true
        ? 'system'
        : net.stack
          ? 'sencho-managed'
          : net.composeProject
            ? 'compose-managed'
            : 'unmanaged',
      declaredByStacks: [],
      declaredExternalByStacks: [],
      isExternalDependency: false,
    }));
  }

  /** This node's authoritative Compose base directory. */
  private composeBaseDir(): string {
    return NodeRegistry.getInstance().getComposeDir(this.nodeId);
  }

  /**
   * The node-wide ownership evidence. A destructive caller reads it fresh.
   *
   * A managed-scope operation needs a complete roster: an unreadable stack
   * could claim the same project name as a resource it is about to delete, so
   * it refuses and names every stack whose identity could not be read. The
   * all-scope prune deletes by the target's own eligibility rather than by
   * stack ownership, so a stack it cannot read must not block the whole node;
   * that scope builds its evidence from the readable stacks and leaves an
   * unreadable stack unattributed.
   */
  private async destructiveOwnership(
    options: { requireComplete: boolean } = { requireComplete: true },
  ): Promise<OwnershipIndex> {
    const baseDir = this.composeBaseDir();
    const files = FileSystemService.getInstance(this.nodeId);
    // A strict roster has no silent omission: if a stack cannot be observed,
    // a managed-scope operation refuses rather than narrowing its evidence.
    const allStackNames = options.requireComplete
      ? await files.getStacksStrict()
      : await files.getStacks();
    const index = await DockerController.buildOwnershipIndex(allStackNames, baseDir, this.nodeId);
    if (options.requireComplete && index.unknownStacks.length > 0) {
      throw new PruneOwnershipUnknownError(index.unknownStacks);
    }
    return index;
  }

  /**
   * Builds a map from absolute stack directory paths to stack names. The real
   * path of each directory is included too, so a Compose file reached through a
   * symlink still matches the stack it really lives in.
   */
  private static buildAbsDirMap(stackNames: string[], baseDir: string): Map<string, string> {
    const map = new Map<string, string>();
    for (const stackDir of stackNames) {
      const stackPath = path.resolve(baseDir, stackDir);
      map.set(stackPath, stackDir);
      const real = DockerController.realPathOrNull(stackPath);
      if (real && real !== stackPath) map.set(real, stackDir);
    }
    return map;
  }

  /** A path's real location, or null when it cannot be resolved. */
  private static realPathOrNull(target: string): string | null {
    try {
      return realpathSync(target);
    } catch {
      return null;
    }
  }

  /**
   * A lifecycle path label as an absolute path. A relative one is read against
   * the project directory. Compose v1 wrote it against the folder it was run in,
   * which no label records, so the result can only speak against a stack, never
   * show that a container is its own (see `recordedConfigFiles`). Null means the
   * label cannot be resolved and therefore proves nothing.
   */
  private static resolvePathLabel(label: string, workingDir: string | undefined): string | null {
    if (path.isAbsolute(label)) return label;
    if (workingDir && path.isAbsolute(workingDir)) return path.resolve(workingDir, label);
    return null;
  }

  /**
   * The stack a lifecycle path label names, or null when the path is inside no
   * stack directory. The lexical location decides when it is inside a stack,
   * because a stack's own compose file may be a symlink to a shared file and
   * still belongs to that stack. A path outside every stack directory is
   * followed to its real location, so a symlink from outside the catalog into
   * a stack is attributed to the stack it really lives in.
   */
  private static stackForPath(rawPath: string, dirToStack: Map<string, string>): string | null {
    if (!path.isAbsolute(rawPath)) return null;
    const ownerOf = (candidate: string): string | null => {
      let owner: string | null = null;
      let ownerLength = -1;
      for (const [stackDir, stack] of dirToStack) {
        if (candidate !== stackDir && !candidate.startsWith(stackDir + path.sep)) continue;
        if (stackDir.length > ownerLength) {
          owner = stack;
          ownerLength = stackDir.length;
        }
      }
      return owner;
    };
    const lexical = path.resolve(rawPath);
    const lexicalOwner = ownerOf(lexical);
    if (lexicalOwner !== null) return lexicalOwner;
    const real = DockerController.realPathOrNull(lexical);
    return real && real !== lexical ? ownerOf(real) : null;
  }

  /**
   * Resolves which Sencho stack a Docker resource belongs to.
   *
   * The Compose project label is the only evidence that can establish ownership.
   * It is accepted only when exactly one stack on the node proves that effective
   * project name (a colliding claim is omitted from the index). Working-directory
   * and config-file labels, when present, must not name a different stack: a
   * path that names another stack is a contradiction, never absence. A path
   * outside every stack directory is not evidence either way, because Compose
   * legitimately runs a project with files the stack folder does not hold: a
   * Sencho mesh override, a digest-pin or decrypt overlay in a temporary
   * directory, or a stack first started from a host path. Those files do not
   * claim another stack, so the project label still decides. A resource without
   * a project label is not owned, so a path-only legacy resource is not
   * eligible.
   */
  /**
   * The stack a resource's lifecycle path labels name, without consulting the
   * project label. Contradiction means the labels disagree with each other or
   * with their own real location. This is the directory evidence Stack Detail
   * and its actions use when the project identity cannot be established.
   */
  private static stackForPathLabels(
    labels: Record<string, string>,
    absDirToStack: Map<string, string>,
  ): { stack: string | null; contradiction: boolean } {
    const workingDir = labels['com.docker.compose.project.working_dir'];
    const pathLabels = [...DockerController.recordedConfigFiles(labels).files];
    if (workingDir) pathLabels.unshift(workingDir);

    let pathStack: string | null = null;
    for (const label of pathLabels) {
      // A relative path with no absolute working_dir proves nothing, so it is
      // treated like any other unreadable path evidence and fails closed.
      const resolved = DockerController.resolvePathLabel(label, workingDir);
      if (resolved === null) return { stack: null, contradiction: true };
      const owner = DockerController.stackForPath(resolved, absDirToStack);
      // A path outside every known stack directory names no stack, so it cannot
      // contradict the project label: the Compose invocation legitimately used
      // a file the stack folder does not hold (mesh override, digest-pin or
      // decrypt overlay, or a host path the stack was first started from).
      if (!owner) continue;
      if (pathStack !== null && pathStack !== owner) return { stack: null, contradiction: true };
      pathStack = owner;
    }
    return { stack: pathStack, contradiction: false };
  }

  private static resolveContainerStack(
    containerLabels: Record<string, string> | undefined,
    projectToStack: Map<string, string>,
    knownStackSet: Set<string>,
    absDirToStack: Map<string, string>,
    _resolvedBase: string,
  ): string | null {
    if (!containerLabels) return null;

    const paths = DockerController.stackForPathLabels(containerLabels, absDirToStack);
    if (paths.contradiction) return null;

    const project = containerLabels['com.docker.compose.project'];
    if (!project) return null;
    const stack = projectToStack.get(project);
    if (!stack || !knownStackSet.has(stack)) return null;
    if (paths.stack !== null && paths.stack !== stack) return null;
    return stack;
  }

  /**
   * The stack a container belongs to by its project name alone, when its path
   * labels cannot say which folder started it. `resolveContainerStack` leaves
   * such a container out, which also keeps it out of prune. Stop and the stack
   * status still have to reach it: a take down asks about it only once it is
   * stopped. A container started from another stack's folder stays with that
   * stack.
   */
  private static stackForUnplacedContainer(
    labels: Record<string, string> | undefined,
    projectToStack: Map<string, string>,
    absDirToStack: Map<string, string>,
  ): string | null {
    const project = labels?.['com.docker.compose.project'];
    const stack = project ? projectToStack.get(project) : undefined;
    if (!labels || !stack || !DockerController.stackForPathLabels(labels, absDirToStack).contradiction) return null;
    const folderOwner = DockerController.stackForPath(
      labels['com.docker.compose.project.working_dir'] ?? '', absDirToStack,
    );
    return folderOwner === null || folderOwner === stack ? stack : null;
  }

  /**
   * Resolves the effective Compose project name of every stack on the node.
   * Claims come from the authored invocation Compose would run, never from a
   * reimplementation. A project claimed by more than one stack is ambiguous and
   * is omitted, as is a stack whose identity cannot be established.
   */
  private static async buildOwnershipIndex(
    stackNames: readonly string[],
    baseDir: string,
    nodeId: number,
  ): Promise<OwnershipIndex> {
    const claims = new Map<string, Set<string>>();
    const unknownStacks: string[] = [];
    const resolvedBase = path.resolve(baseDir);

    await mapWithConcurrency([...new Set(stackNames)], 8, async (stackDir) => {
      const identity = await readComposeProjectIdentity(stackDir, nodeId, baseDir);
      if (identity.unknown) {
        unknownStacks.push(stackDir);
        return;
      }
      const project = identity.project ?? normalizeComposeProjectName(stackDir);
      if (!project) {
        unknownStacks.push(stackDir);
        return;
      }
      const owners = claims.get(project) ?? new Set<string>();
      owners.add(stackDir);
      claims.set(project, owners);
    });

    const projectToStack = new Map<string, string>();
    const ambiguousProjects = new Set<string>();
    for (const [project, owners] of claims) {
      const [onlyOwner] = owners;
      if (owners.size === 1 && onlyOwner) projectToStack.set(project, onlyOwner);
      else ambiguousProjects.add(project);
    }

    return {
      projectToStack,
      dirToStack: DockerController.buildAbsDirMap([...stackNames], baseDir),
      resolvedBase,
      unknownStacks,
      ambiguousProjects,
    };
  }

  /**
   * Builds (or returns cached) mapping from Docker project name to Sencho stack
   * directory name. The cache is keyed by the exact stack list and base, and is
   * invalidated on stack writes. Only the destructive paths may rely on
   * ownership, and they bypass this cache.
   */
  static async resolveProjectNameMap(
    stackNames: string[],
    baseDir: string = COMPOSE_DIR,
    options: { fresh?: boolean; nodeId?: number } = {},
  ): Promise<Map<string, string>> {
    const requested = [...new Set(stackNames)];
    const nodeId = options.nodeId ?? NodeRegistry.getInstance().getDefaultNodeId();
    if (options.fresh) {
      return (await DockerController.buildOwnershipIndex(requested, baseDir, nodeId)).projectToStack;
    }

    const cache = CacheService.getInstance();
    const key = projectNameCacheKey(baseDir, requested, nodeId);
    // A bounded retry covers an invalidation that lands while this fetch runs.
    // The map is cheap to rebuild, and a destructive caller must never receive
    // the superseded value the fetch would otherwise return.
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const generation = cache.getGeneration(key);
      const value = await cache.getOrFetch(
        key,
        PROJECT_NAME_CACHE_TTL_MS,
        () => DockerController.buildProjectNameMap(requested, baseDir, nodeId),
      );
      if (cache.getGeneration(key) === generation) return value;
    }
    return DockerController.buildProjectNameMap(requested, baseDir, nodeId);
  }

  /** Reads the requested stack identities and maps only the project names they prove. */
  private static async buildProjectNameMap(
    stackNames: readonly string[],
    baseDir: string,
    nodeId: number,
  ): Promise<Map<string, string>> {
    return (await DockerController.buildOwnershipIndex(stackNames, baseDir, nodeId)).projectToStack;
  }

  public async getBulkStackStatuses(stackNames: string[]): Promise<Record<string, BulkStackInfo>> {
    const baseDir = this.composeBaseDir();
    // Run Docker API call and project name resolution in parallel
    const [allContainers, projectToStack] = await Promise.all([
      this.docker.listContainers({ all: true }),
      DockerController.resolveProjectNameMap(stackNames, baseDir, { nodeId: this.nodeId }),
    ]);

    const absDirToStack = DockerController.buildAbsDirMap(stackNames, baseDir);
    const knownStackSet = new Set(stackNames);
    const resolvedBase = path.resolve(baseDir);
    // A stack whose own Compose project is not established (colliding name,
    // empty name, unreadable Compose) has no project claim to resolve. Its
    // running containers still belong to it by directory evidence, and the
    // sidebar needs the real status to offer Stop, Restart and Take down.
    const stacksWithEstablishedProject = new Set(projectToStack.values());

    const result: Record<string, BulkStackInfo> = {};
    for (const name of stackNames) {
      result[name] = { status: 'unknown' };
    }

    // Per stack, collect running container ids plus the oldest Created as a
    // fallback. Uptime is resolved from StartedAt after the loop; Created is
    // only used if an inspect fails, since it never moves on restart.
    const runningByStack: Record<string, { ids: string[]; oldestCreated?: number }> = {};

    // Per stack, tally running, genuinely-failed (crashed), restart-looping,
    // and total containers so the status can distinguish a fully-up stack from
    // one that is partially degraded (some running, some crashed).
    const countsByStack: Record<string, { running: number; failed: number; restarting: number; total: number }> = {};
    const networksByStack: Record<string, Set<string>> = {};
    for (const name of stackNames) {
      countsByStack[name] = { running: 0, failed: 0, restarting: 0, total: 0 };
    }

    for (const container of allContainers as any[]) {
      let stackDir = DockerController.resolveContainerStack(
        container.Labels, projectToStack, knownStackSet, absDirToStack, resolvedBase,
      ) ?? DockerController.stackForUnplacedContainer(container.Labels, projectToStack, absDirToStack);
      if (!stackDir) {
        // Only a container whose project label maps to no single stack can be
        // attributed by its folder. A label naming another known stack stays
        // excluded, matching Stack Detail and what Stop/Restart can act on.
        const claimed = container.Labels?.['com.docker.compose.project'];
        const claimedStack = claimed ? projectToStack.get(claimed) ?? null : null;
        if (claimedStack === null) {
          for (const name of stackNames) {
            if (stacksWithEstablishedProject.has(name)) continue;
            if (DockerController.containerHasStackDirEvidence(
              container.Labels, path.join(baseDir, name),
            )) {
              stackDir = name;
              break;
            }
          }
        }
      }

      if (!stackDir || !result[stackDir]) continue;

      const counts = countsByStack[stackDir];
      counts.total += 1;

      const netSettings = (container as { NetworkSettings?: { Networks?: Record<string, unknown> } })
        .NetworkSettings?.Networks;
      if (netSettings && typeof netSettings === 'object') {
        const names = (networksByStack[stackDir] ??= new Set<string>());
        for (const netName of Object.keys(netSettings)) {
          if (netName) names.add(netName);
        }
      }

      if (container.State === 'running') {
        counts.running += 1;

        const acc = (runningByStack[stackDir] ??= { ids: [] });
        if (typeof container.Id === 'string') acc.ids.push(container.Id);
        const created = typeof container.Created === 'number' ? container.Created : undefined;
        if (created !== undefined && (acc.oldestCreated === undefined || created < acc.oldestCreated)) {
          acc.oldestCreated = created;
        }

        // Detect main web port (first running container with a matchable port wins)
        if (result[stackDir].mainPort === undefined && Array.isArray(container.Ports) && container.Ports.length > 0) {
          const mainPort = selectMainWebPort(
            container.Ports as { PrivatePort?: number; PublicPort?: number; Type?: string }[],
          );
          if (mainPort) {
            result[stackDir].mainPort = mainPort;
            const service = (container as { Labels?: Record<string, unknown> }).Labels?.['com.docker.compose.service'];
            if (typeof service === 'string' && service.length > 0) result[stackDir].mainPortService = service;
          }
        }
      } else {
        if (isContainerFailed(container.State, container.Status)) {
          counts.failed += 1;
        }
        // A restart loop is counted in every state, clean exit or not: the
        // sidebar offers Stop from this count, and Docker is already retrying.
        if (container.State === 'restarting') counts.restarting += 1;
      }
    }

    // Classify each stack from its tallies. "partial" requires at least one
    // running and at least one crashed container, so a stack with a cleanly
    // finished one-shot container (exit 0) stays "running". A stack with no
    // containers keeps its seeded "unknown".
    for (const name of stackNames) {
      const { running, failed, restarting, total } = countsByStack[name];
      if (total === 0) continue;
      if (running === 0) result[name].status = 'exited';
      else if (failed > 0) result[name].status = 'partial';
      else result[name].status = 'running';
      result[name].running = running;
      result[name].total = total;
      result[name].restarting = restarting;
      const netNames = networksByStack[name];
      if (netNames && netNames.size > 0) {
        result[name].networks = [...netNames].sort((a, b) => a.localeCompare(b));
      }
    }

    // Resolve real uptime: oldest StartedAt across each stack's running
    // containers, falling back to the oldest Created when inspect is unavailable.
    const allRunningIds = Object.values(runningByStack).flatMap(s => s.ids);
    const startedAts = await this.getRunningStartedAts(allRunningIds);
    for (const [stackDir, acc] of Object.entries(runningByStack)) {
      let oldest: number | undefined;
      for (const id of acc.ids) {
        const started = startedAts.get(id);
        if (started !== undefined && (oldest === undefined || started < oldest)) {
          oldest = started;
        }
      }
      result[stackDir].runningSince = oldest ?? acc.oldestCreated;
    }

    return result;
  }

  /**
   * Resolve each container's last start time (unix seconds) from State.StartedAt,
   * which Docker exposes only via inspect() (listContainers carries Created, which
   * does not move on restart). Results are cached briefly per node+container so
   * steady-state status polls avoid re-inspecting. A container whose inspect fails
   * (e.g. it vanished between listing and inspect) is omitted; callers fall back to
   * Created for those rather than failing the whole batch.
   */
  private async getRunningStartedAts(containerIds: string[]): Promise<Map<string, number>> {
    const now = Date.now();
    const cache = DockerController.startedAtCache;
    const out = new Map<string, number>();
    const misses: string[] = [];

    for (const id of containerIds) {
      const cached = cache.get(`${this.nodeId}:${id}`);
      if (cached && now - cached.cachedAtMs < STARTED_AT_CACHE_TTL_MS) {
        out.set(id, cached.startedAtSeconds);
      } else {
        misses.push(id);
      }
    }

    for (let i = 0; i < misses.length; i += STARTED_AT_INSPECT_CONCURRENCY) {
      const chunk = misses.slice(i, i + STARTED_AT_INSPECT_CONCURRENCY);
      await Promise.all(chunk.map(async (id) => {
        try {
          const info = await this.docker.getContainer(id).inspect();
          const startedAt = info.State?.StartedAt;
          const seconds = startedAt ? Math.floor(Date.parse(startedAt) / 1000) : NaN;
          // Skip the Docker zero-time (0001-01-01...) and unparseable values.
          if (Number.isFinite(seconds) && seconds > 0) {
            cache.set(`${this.nodeId}:${id}`, { startedAtSeconds: seconds, cachedAtMs: now });
            out.set(id, seconds);
          }
        } catch (err: unknown) {
          console.warn('[DockerController] StartedAt inspect failed for %s: %s', sanitizeForLog(id), sanitizeForLog((err as Error)?.message ?? String(err)));
        }
      }));
    }

    // Bound the cache: drop entries past their TTL so removed containers that
    // will never be queried again do not accumulate.
    for (const [key, entry] of cache) {
      if (now - entry.cachedAtMs >= STARTED_AT_CACHE_TTL_MS) cache.delete(key);
    }

    return out;
  }

  /**
   * Returns a map of host ports currently bound by running containers,
   * with ownership info (Sencho-managed stack name or external).
   */
  public async getPortsInUse(knownStackNames: string[]): Promise<Record<number, PortInUseInfo>> {
    const baseDir = this.composeBaseDir();
    const [allContainers, projectToStack] = await Promise.all([
      this.docker.listContainers({ all: false }),
      DockerController.resolveProjectNameMap(knownStackNames, baseDir, { nodeId: this.nodeId }),
    ]);

    const absDirToStack = DockerController.buildAbsDirMap(knownStackNames, baseDir);
    const knownStackSet = new Set(knownStackNames);
    const resolvedBase = path.resolve(baseDir);

    const result: Record<number, PortInUseInfo> = {};

    for (const container of allContainers as Array<{ Names?: string[]; Labels?: Record<string, string>; Ports?: Array<{ PublicPort?: number }> }>) {
      const stackDir = DockerController.resolveContainerStack(
        container.Labels, projectToStack, knownStackSet, absDirToStack, resolvedBase,
      );

      const containerName = (container.Names?.[0] || '').replace(/^\//, '');

      if (!Array.isArray(container.Ports)) continue;

      for (const port of container.Ports) {
        if (!port.PublicPort || port.PublicPort <= 0) continue;
        // First container to claim a port wins (avoids overwrites)
        if (result[port.PublicPort]) continue;
        result[port.PublicPort] = { stack: stackDir, container: containerName };
      }
    }

    return result;
  }

  /**
   * True when the stack directory is missing (ENOENT) or is not a directory.
   * Other stat failures return false so callers keep the existing compose-ps path.
   */
  private async isStackDirectoryAbsent(stackName: string): Promise<boolean> {
    // Canonical js/path-injection barrier at the fs.stat sink.
    const baseResolved = path.resolve(NodeRegistry.getInstance().getComposeDir(this.nodeId));
    const stackDir = path.resolve(baseResolved, stackName);
    if (!stackDir.startsWith(baseResolved + path.sep)) {
      return true;
    }
    try {
      const st = await fs.stat(stackDir);
      return !st.isDirectory();
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'ENOENT';
    }
  }

  /**
   * Containers visible to `docker compose ps` for this stack. Empty when Compose
   * does not manage any containers (including first deploy or mislabeled legacy).
   */
  private async fetchComposePsContainers(stackName: string, stackDir: string): Promise<ComposePsContainer[]> {
    const filePrefix = authoredComposeFileArgs(stackName, this.nodeId);
    const envFileArgs = await authoredComposeEnvFileArgs(stackName, this.nodeId);
    // `compose ps` composes the project too, so the same expansion bound
    // applies before the CLI reads the files, including a COMPOSE_FILE
    // selection from the environment or an env file.
    await assertComposeInputsWithinExpansionLimits({
      cwd: stackDir,
      invocation: [...filePrefix, ...envFileArgs],
    });
    const psArgs = ['compose', ...filePrefix, ...envFileArgs, 'ps', '--format', 'json', '-a'];
    // `compose ps` loads the project's files, so a data restore's directory
    // fence refuses it or waits for it, as for every Compose process.
    const { prepareComposeAdmission } = await import('../helpers/composeArgvFence');
    const rule = await gitComposeCommand(psArgs, stackDir, this.nodeId);
    const lease = (await prepareComposeAdmission({ cwd: stackDir, args: psArgs })).admit();
    let stdout: string;
    let stderr: string;
    try {
      ({ stdout, stderr } = await execFileAsync('docker', rule.spawnArgs, {
        cwd: stackDir,
        env: {
          ...process.env,
          PATH: process.env.PATH || '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin'
        }
      }));
    } catch (error) {
      if (rule.fileKeys.length === 0) throw error;
      const said = (error as { stderr?: string }).stderr?.trim() || getErrorMessage(error, 'docker compose ps failed');
      const command = { args: psArgs, cwd: stackDir, nodeId: this.nodeId };
      // eslint-disable-next-line preserve-caught-error -- a cause is logged with the error, and it holds the message that is left out
      throw new Error(await shownComposeFailure(command, rule, said));
    } finally {
      lease.release();
    }

    let containers: ComposePsContainer[] = [];
    if (stdout && stdout.trim() !== '') {
      try {
        const parsed = JSON.parse(stdout);
        containers = Array.isArray(parsed) ? parsed : [parsed];
      } catch (parseError) {
        try {
          const lines = stdout.trim().split('\n').filter(line => line.trim() !== '');
          containers = lines.map(line => JSON.parse(line) as ComposePsContainer);
        } catch {
          const detail = stderr || (parseError as Error).message || 'unparseable compose ps output';
          console.error('Docker Compose JSON Parse Error for %s:', sanitizeForLog(stackName), sanitizeForLog(detail));
          // Fail closed: garbage stdout is not a successful empty ps. Callers must not
          // treat this as "no containers" and run name-matched orphan removal.
          throw new Error(`docker compose ps returned unparseable JSON: ${detail}`);
        }
      }
    }
    return containers;
  }

  /**
   * Legacy orphan containers that Compose ps cannot see but would block a deploy
   * (wrong project labels). When Compose already manages the stack, returns [] so
   * deploy can rely on selective `compose up` recreation.
   * A thrown `compose ps` returns [] (fail closed): name-matched fallback must not
   * run, because those IDs may still be healthy Compose runtimes that deploy would
   * then destroy before `compose up` (which often fails for the same reason). A data
   * restore's fence refusing the `ps` is rethrown as itself.
   */
  public async getLegacyOrphanContainersByStack(stackName: string): Promise<Array<{ Id: string }>> {
    const stackDir = path.join(NodeRegistry.getInstance().getComposeDir(this.nodeId), stackName);
    if (await this.isStackDirectoryAbsent(stackName)) return [];
    const toIds = (list: Array<{ Id?: string }>) =>
      list.filter((c): c is { Id: string } => typeof c.Id === 'string' && c.Id.length > 0)
        .map((c) => ({ Id: c.Id }));

    let composeContainers: ComposePsContainer[];
    try {
      composeContainers = await this.fetchComposePsContainers(stackName, stackDir);
    } catch (error) {
      // A data restore's fence refused the `ps`: the deploy answers with the
      // fence, as the update's classification does, not as a Compose error
      // that reads as no orphans.
      if (isDataRestoreFenceError(error)) throw error;
      const execError = error as NodeJS.ErrnoException & { stderr?: string };
      const mapped = describeSpawnError(execError, { command: 'docker compose ps' });
      const detail = execError.stderr || mapped.message || getErrorMessage(error, 'docker compose ps failed');
      console.error('Docker Compose Error for %s:', sanitizeForLog(stackName), sanitizeForLog(detail));
      // Fail closed: do not run smartFallback (see method JSDoc).
      return [];
    }
    if (DockerController.hasDeployedContainer(composeContainers)) return [];
    // Empty successful ps: only then may smartFallback report leftovers (name + stack-dir evidence).
    try {
      return toIds(await this.ownLegacyOrphans(stackName, stackDir));
    } catch (fallbackError) {
      console.error(
        'Smart Fallback failed for %s:',
        sanitizeForLog(stackName),
        sanitizeForLog(getErrorMessage(fallbackError, 'smartFallback failed')),
      );
      return [];
    }
  }

  /**
   * Strict Result API for full-stack updates. Never converts Compose-ps + fallback
   * failure into empty success. Compose-managed containers are never orphan IDs.
   * A thrown `compose ps` is classification_failed (fail closed): name-matched
   * fallback must not run, because those IDs may still be healthy Compose runtimes.
   */
  public async classifyLegacyOrphansForUpdate(
    stackName: string,
  ): Promise<
    | { status: 'none' }
    | { status: 'orphans'; ids: string[] }
    | { status: 'classification_failed'; error: string }
  > {
    const stackDir = path.join(NodeRegistry.getInstance().getComposeDir(this.nodeId), stackName);
    if (await this.isStackDirectoryAbsent(stackName)) {
      return { status: 'classification_failed', error: 'Stack directory is gone' };
    }
    const toIds = (list: Array<{ Id?: string }>) =>
      list.filter((c): c is { Id: string } => typeof c.Id === 'string' && c.Id.length > 0)
        .map((c) => c.Id);

    const fallbackOrphans = async (): Promise<
      | { status: 'none' }
      | { status: 'orphans'; ids: string[] }
      | { status: 'classification_failed'; error: string }
    > => {
      try {
        const ids = toIds(await this.ownLegacyOrphans(stackName, stackDir));
        return ids.length === 0 ? { status: 'none' } : { status: 'orphans', ids };
      } catch (fallbackError) {
        return {
          status: 'classification_failed',
          error: getErrorMessage(fallbackError, 'Legacy orphan classification failed'),
        };
      }
    };

    try {
      const composeContainers = await this.fetchComposePsContainers(stackName, stackDir);
      // Compose already manages this stack: no legacy orphan cleanup (same as deploy).
      if (DockerController.hasDeployedContainer(composeContainers)) return { status: 'none' };
      // Empty successful ps: only then may smartFallback report leftovers (name + stack-dir evidence).
      return await fallbackOrphans();
    } catch (error) {
      // A data restore's fence refused the `ps`: the update answers with the
      // fence, not as a failed classification.
      if (isDataRestoreFenceError(error)) throw error;
      const execError = error as NodeJS.ErrnoException & { stderr?: string };
      const mapped = describeSpawnError(execError, { command: 'docker compose ps' });
      const detail = execError.stderr || mapped.message || getErrorMessage(error, 'docker compose ps failed');
      console.error('Docker Compose Error for %s:', sanitizeForLog(stackName), sanitizeForLog(detail));
      // Fail closed: do not run smartFallback (see method JSDoc).
      return { status: 'classification_failed', error: String(detail) };
    }
  }

  /**
   * Containers the node-wide ownership resolver attributes to this stack. The
   * same evidence decides stack status, ports, dependency map and prune, so
   * Stack Detail cannot disagree with them. Null means the evidence could not
   * be read and the caller keeps its previous listing path.
   */
  private async ownedContainersForStack(
    stackName: string,
  ): Promise<Array<{
    Id: string;
    Names?: string[];
    Service?: string;
    State?: string;
    Status?: string;
    Ports?: Array<{ PrivatePort?: number; PublicPort?: number; Type?: string }>;
  }> | null> {
    try {
      const files = FileSystemService.getInstance(this.nodeId);
      const stackNames = await files.getStacks();
      if (!stackNames.includes(stackName)) return [];
      const baseDir = this.composeBaseDir();
      const projectToStack = await DockerController.resolveProjectNameMap(stackNames, baseDir, { nodeId: this.nodeId });
      // The directory fallback is only for a stack whose own project name is
      // not established. A deployed stack with a known name must never reach a
      // container started under another project from its folder.
      const stackHasEstablishedProject = [...projectToStack.values()].includes(stackName);
      const knownSet = new Set(stackNames);
      const absDirToStack = DockerController.buildAbsDirMap(stackNames, baseDir);
      const resolvedBase = path.resolve(baseDir);
      const all = await this.docker.listContainers({ all: true }) as Array<{
        Id: string;
        Names?: string[];
        State?: string;
        Status?: string;
        Labels?: Record<string, string>;
        Ports?: Array<{ PrivatePort?: number; PublicPort?: number; Type?: string }>;
      }>;
      // A container belongs here when ownership resolves to this stack, or
      // when the project identity is merely unestablished (colliding claim,
      // empty project name, unreadable Compose identity) and the directory
      // labels name only this stack. A folder of another stack still excludes
      // it (see `stackForUnplacedContainer` for labels that disagree).
      const owns = (labels: Record<string, string> | undefined): boolean => {
        const ownership = DockerController.resolveContainerStack(
          labels, projectToStack, knownSet, absDirToStack, resolvedBase,
        ) ?? DockerController.stackForUnplacedContainer(labels, projectToStack, absDirToStack);
        if (ownership === stackName) return true;
        if (ownership !== null) return false;
        if (stackHasEstablishedProject) return false;
        const claimed = labels?.['com.docker.compose.project'];
        const claimedStack = claimed ? projectToStack.get(claimed) ?? null : null;
        if (claimedStack !== null) return false;
        const byDir = DockerController.stackForPathLabels(labels ?? {}, absDirToStack);
        return !byDir.contradiction && byDir.stack === stackName;
      };
      return all
        .filter((c) => owns(c.Labels))
        .map((c) => ({
          Id: c.Id,
          Names: c.Names ?? [],
          Service: c.Labels?.['com.docker.compose.service'] ?? '',
          State: c.State ?? 'unknown',
          Status: c.Status ?? '',
          Ports: (c.Ports ?? [])
            .filter((p) => typeof p.PublicPort === 'number' && p.PublicPort > 0)
            .map((p) => ({
              PrivatePort: p.PrivatePort ?? 0,
              PublicPort: p.PublicPort as number,
              Type: p.Type?.toLowerCase(),
            })),
        }));
    } catch (error) {
      console.error(
        'Could not resolve containers for %s:',
        sanitizeForLog(stackName),
        sanitizeForLog(getErrorMessage(error, 'ownership read failed')),
      );
      return null;
    }
  }

  /**
   * `withRunningHooks` is for a stop: this stack's own running `pre_start` hooks
   * are in the answer, and no other running hook is.
   */
  public async getContainersByStack(stackName: string, { withRunningHooks = false }: { withRunningHooks?: boolean } = {}) {
    // Resolve the compose dir and the authored prefix for THIS controller's node,
    // not the process default, so a non-default local node sees its own stack dir
    // and deploy spec.
    const stackDir = path.join(NodeRegistry.getInstance().getComposeDir(this.nodeId), stackName);
    if (await this.isStackDirectoryAbsent(stackName)) {
      return this.enrichContainers([]);
    }

    const hooks = async () => (withRunningHooks ? this.runningHooks(stackName) : new Map<string, boolean>());
    const withoutOtherHooks = async <T extends { Id?: string }>(list: T[]): Promise<T[]> => {
      const own = await hooks();
      return list.filter(({ Id }) => own.get(String(Id)) !== false);
    };

    try {
      const containers = await this.fetchComposePsContainers(stackName, stackDir);

      // If containers found via docker compose ps, return them
      if (containers.length > 0) {
        // Read the ownership evidence only after Compose answered: a refused
        // invocation must reach the caller before any Engine listing runs.
        const owned = await this.ownedContainersForStack(stackName);
        // Map to frontend's expected interface
        // Note: docker compose ps returns Name (singular), but frontend expects Names (array)
        // Dockerode returns Names with leading slash, so we add it for compatibility
        const ownedIds = owned === null ? null : owned.map((c) => c.Id);
        // Compose ps reports 12-character IDs while the Engine reports 64, so
        // match by prefix in either direction and return the full Engine ID.
        const ownedFullId = (id: string): string | null => {
          if (!owned) return null;
          const match = owned.find((c) => c.Id === id || c.Id.startsWith(id) || id.startsWith(c.Id));
          return match?.Id ?? null;
        };
        const matchesOwned = (id: string): boolean => ownedIds === null || ownedFullId(id) !== null;
        const mapped = containers
          // Compose ps answers by project label alone. A container whose paths
          // contradict that label is not this stack's container to any other
          // surface, so Stack Detail must not show it either.
          .filter((c) => matchesOwned(c.ID ?? ''))
          .map((c) => {
            let Ports: { PrivatePort: number, PublicPort: number, Type?: string }[] = [];
            if (c.Publishers && Array.isArray(c.Publishers)) {
              Ports = c.Publishers
                .filter(p => typeof p.PublishedPort === 'number' && p.PublishedPort > 0)
                .map(p => ({ PrivatePort: (p.TargetPort || 0) as number, PublicPort: p.PublishedPort as number, Type: p.Protocol?.toLowerCase() }));
            }
            return {
              Id: ownedFullId(c.ID ?? '') ?? c.ID ?? '',
              Names: ['/' + (c.Name || '')],  // Add leading slash to match Dockerode format
              Service: c.Service || '',
              State: c.State || 'unknown',
              Status: c.Status || '',
              Ports
            };
          });
        if (mapped.length > 0) {
          // Compose leaves hooks out of its listing.
          const own = await hooks();
          return await this.enrichContainers([...mapped, ...(owned ?? []).filter(({ Id }) => own.get(Id))]);
        }
        if (owned && owned.length > 0) return await this.enrichContainers(await withoutOtherHooks(owned));
        return await this.enrichContainers(mapped);
      }
    } catch (error) {
      // Sencho's refusal to hand the inputs to Compose is not "no containers":
      // the stack may be running, and an empty list would let a stop, restart,
      // or delete read as done. It reaches the caller, which says why, and no
      // name-matched fallback runs.
      if (error instanceof ComposeExpansionRefusal) {
        console.error('Docker Compose Error for %s:', sanitizeForLog(stackName), sanitizeForLog(error.message));
        throw error;
      }
      // If command fails (e.g., stack not deployed, invalid YAML, missing env_file,
      // or host under memory pressure causing posix_spawn to fail with ENOMEM,
      // which Linux libuv can surface as ENOENT).
      const execError = error as NodeJS.ErrnoException & { stderr?: string };
      const mapped = describeSpawnError(execError, { command: 'docker compose ps' });
      const detail = execError.stderr || mapped.message;
      console.error('Docker Compose Error for %s:', sanitizeForLog(stackName), sanitizeForLog(detail));
    }

    // Empty successful ps or compose error: use the same ownership evidence as
    // stack status when it could be read, so a running container Compose ps
    // missed still appears. The old soft fallback remains for an unreadable
    // ownership read.
    const owned = await this.ownedContainersForStack(stackName);
    if (owned !== null) return this.enrichContainers(await withoutOtherHooks(owned));
    return withoutOtherHooks(await this.listViaSoftSmartFallback(stackName, stackDir));
  }

  /**
   * Containers on this node that Compose started from this stack's directory,
   * read from the Engine API alone: no Compose invocation, so it still answers
   * for a stack whose inputs Sencho refuses to hand to Compose. Any state counts
   * (a stopped container is still bound to the stack). Evidence is the same
   * working-dir or config-file label `smartFallback` trusts, never a name, plus
   * a working folder that is this stack's own decrypt overlay, or one that
   * cannot be ruled out (`decrypt: 'unverified'`). Such a container is reported
   * by its short id: its name can carry a project name from an encrypted value,
   * and callers quote these names.
   * Throws when the engine cannot be listed: callers asking "is anything left
   * behind?" must treat that as unknown, not as none.
   */
  public async listContainersBoundToStackDir(stackName: string): Promise<Array<{ Id: string; Name: string; State: string; decrypt?: 'own' | 'unverified' }>> {
    if (!isValidStackName(stackName)) {
      throw new Error('Invalid stack path');
    }
    const stackDir = path.join(NodeRegistry.getInstance().getComposeDir(this.nodeId), stackName);
    const all = await this.docker.listContainers({
      all: true,
      filters: { label: ['com.docker.compose.project'] },
    });
    return all.flatMap((c) => {
      const workingDir = c.Labels?.['com.docker.compose.project.working_dir'];
      const match = workingDir ? matchStackDecryptOverlayPath(workingDir, this.nodeId, stackName) : 'other';
      if (match === 'other' && !DockerController.containerHasStackDirEvidence(c.Labels, stackDir)) return [];
      return [{
        Id: c.Id,
        Name: match === 'other' ? c.Names?.[0]?.replace(/^\//, '') ?? c.Id : c.Id.slice(0, 12),
        State: c.State ?? 'unknown',
        ...(match === 'other' ? {} : { decrypt: match }),
      }];
    });
  }

  /**
   * The deployed containers of every Compose project on this node (one-off
   * runs left out), each with whether it is proven to be this stack's own, by
   * the rule every claim check uses (see `foreignContainer`). A project name can
   * come from a decrypted value, so callers must not show, log or store it.
   */
  public async listProjectMembers(stackName: string): Promise<ProjectMember[]> {
    if (!isValidStackName(stackName)) {
      throw new Error('Invalid stack path');
    }
    const [all, absDirToStack] = await Promise.all([
      this.docker.listContainers({ all: true, filters: { label: ['com.docker.compose.project'] } }),
      this.teardownDirMap(),
    ]);
    const deployed = all.filter((c) => !DockerController.isComposeOneOff(c.Labels ?? {}));
    return Promise.all(deployed.map(async (c) => {
      const labels = c.Labels ?? {};
      const name = c.Names?.[0]?.replace(/^\//, '') ?? '';
      const parts = ['project', 'service', 'container-number'].map((key) => labels[`com.docker.compose.${key}`] ?? '');
      return {
        id: c.Id,
        name,
        // Compose joins the parts with `_` in its compatibility mode.
        fixedName: name !== parts.join('-') && name !== parts.join('_'),
        live: !PRUNEABLE_CONTAINER_STATES.has((c.State ?? '').toLowerCase()),
        project: normalizeComposeProjectName(labels['com.docker.compose.project'] ?? ''),
        service: labels['com.docker.compose.service'] ?? '',
        number: labels['com.docker.compose.container-number'] ?? '',
        own: await this.foreignWorkingDir(labels, stackName, absDirToStack) === null
          || (await this.hookOwner(c, stackName, absDirToStack, all))?.owner === 'stack',
        ...(isPreStartHookContainer(labels) ? { hook: true as const } : {}),
      };
    }));
  }

  /** The host paths that the containers on this node mount, stopped containers included. */
  public async listBindSources(): Promise<string[]> {
    const all = await this.docker.listContainers({ all: true });
    return all.flatMap((c) => (c.Mounts ?? []).filter((mount) => mount.Type === 'bind').map((mount) => mount.Source));
  }

  /** Docker then leaves a stopped container stopped when it or the host restarts. */
  public async disableContainerRestart(containerId: string): Promise<void> {
    await this.docker.getContainer(containerId).update({ RestartPolicy: { Name: 'no' } });
  }

  public async renameContainer(containerId: string, name: string): Promise<void> {
    await this.docker.getContainer(containerId).rename({ name });
  }

  /** UI listing path: smartFallback, or empty list if it throws. */
  private async listViaSoftSmartFallback(stackName: string, stackDir: string) {
    try {
      const found = await this.smartFallback(stackName, stackDir);
      // The labels are for the ownership check. A listing leaves them out, because
      // they can come from a file outside the repository of a stack from Git.
      return await this.enrichContainers(found.map((container) => ({ ...container, Labels: undefined })));
    } catch (fallbackError) {
      console.error(
        'Smart Fallback failed for %s:',
        sanitizeForLog(stackName),
        sanitizeForLog(getErrorMessage(fallbackError, 'smartFallback failed')),
      );
      return this.enrichContainers([]);
    }
  }

  /**
   * Inspect each container to attach healthcheck status, image tag, and image digest.
   * Each mapper catches its own errors, so Promise.all never rejects (allSettled adds ceremony with no behavior change).
   */
  private async enrichContainers<T extends { Id?: string }>(list: T[]): Promise<Array<T & { healthStatus: 'healthy' | 'unhealthy' | 'starting' | 'none'; Image?: string; ImageID?: string }>> {
    return Promise.all(list.map(async (c) => {
      const base = { ...c, healthStatus: 'none' as const };
      if (!c.Id) return base;
      try {
        const info = await this.docker.getContainer(c.Id).inspect();
        const health = info.State?.Health?.Status;
        const healthStatus: 'healthy' | 'unhealthy' | 'starting' | 'none' =
          health === 'healthy' || health === 'unhealthy' || health === 'starting' ? health : 'none';
        return { ...c, healthStatus, Image: info.Config?.Image, ImageID: info.Image };
      } catch {
        return base;
      }
    }));
  }

  /**
   * True when container labels bind this runtime to `stackDir` (working_dir or
   * config_files). Name match alone is not enough for orphan removal.
   */
  /**
   * The folder a container was started from when nothing ties it to this stack,
   * with whether it is on disk, or null when it is this stack's own.
   *
   * It is this stack's when a Compose file directly in the stack folder started
   * it (`--project-directory` may point elsewhere), when the file the stack's
   * `COMPOSE_FILE` selects first did (see `stackComposeFiles`), or when it was
   * started from a decrypt overlay this installation recorded for the stack
   * (see `isStackDecryptOverlayPath`). A Git deploy with encrypted inputs runs
   * Compose in such an overlay and removes it afterwards, so for one only the
   * record counts. A folder below the stack folder is not enough: another
   * project can live there. Nor is the stack folder as the project directory of
   * a Compose file from elsewhere.
   *
   * The files count only when the label tells which they are. When it does not,
   * nothing shows that the container is this stack's. One that records a folder
   * this stack is deployed from may still be, so an operator can confirm it.
   *
   * It is never this stack's when the folder is not recorded, is not a path on
   * this host (a project started on another system), or disagrees with the
   * config files about which stack it is. Such labels do not tell which folder
   * started the container, so it is reported as one Sencho cannot find.
   *
   * A folder on disk is a live project somewhere else, even when it holds no
   * Compose file any more. A folder that is not on disk may have been moved or
   * removed, or may be one Sencho cannot see, such as a host folder that is not
   * mounted in its container. The labels do not tell which.
   */
  private async foreignWorkingDir(
    labels: Record<string, string>,
    stackName: string,
    absDirToStack: Map<string, string>,
  ): Promise<ForeignFolder | null> {
    const workingDir = labels['com.docker.compose.project.working_dir'];
    if (!workingDir) return { dir: '', onDisk: false, unusable: 'missing' };
    if (!path.isAbsolute(workingDir)) return { dir: workingDir, onDisk: false, unusable: 'not-a-path' };
    if (isStackDecryptOverlayPath(workingDir, this.nodeId, stackName)) return null;
    const stackDir = path.join(this.composeBaseDir(), stackName);
    const lexical = path.resolve(workingDir);
    if (DockerController.stackForPathLabels(labels, absDirToStack).contradiction) {
      if (DockerController.pathIsWithin(lexical, stackDir)) return { dir: lexical, onDisk: false, unusable: 'disagree' };
    } else if (!hasDecryptOverlayForm(workingDir)) {
      const started = await this.startedFromStackFiles(labels, stackName, stackDir);
      if (started === 'own') return null;
      if (started === 'unclear') return { dir: lexical, onDisk: false, unusable: 'files-unclear' };
    }
    const [firstFile] = DockerController.composeConfigFiles(labels);
    const startedIn = firstFile && DockerController.sameFolder(lexical, stackDir) ? path.dirname(firstFile) : lexical;
    const dir = DockerController.realPathOrNull(startedIn) ?? startedIn;
    const onDisk = await fs.stat(dir).then(() => true, () => false);
    return { dir, onDisk };
  }

  /**
   * Answers which stack a container belongs to, for a caller that decides access
   * by it. The container is a stack's own by the same rule a deploy and a take
   * down follow (`foreignWorkingDir`), whatever its state. One that carries a
   * stack's project name without being that stack's own belongs to no stack.
   */
  public async containerOwnershipResolver(
    stackNames: readonly string[],
  ): Promise<(labels: Record<string, string> | undefined) => Promise<ContainerOwnership>> {
    const baseDir = this.composeBaseDir();
    const projectToStack = await DockerController.resolveProjectNameMap([...stackNames], baseDir, { nodeId: this.nodeId });
    let absDirToStack: Map<string, string> | null = null;
    return async (labels) => {
      const project = labels?.['com.docker.compose.project'];
      const claimed = project ? projectToStack.get(project) ?? null : null;
      if (!labels || claimed === null) return { owner: null, claimed: null };
      absDirToStack ??= DockerController.buildAbsDirMap([...stackNames], baseDir);
      const foreign = await this.foreignWorkingDir(labels, claimed, absDirToStack);
      return { owner: foreign === null ? claimed : null, claimed };
    };
  }

  /**
   * Whether the Compose files a container records are the ones this stack is
   * deployed from. `unclear` when the label does not tell which files they are
   * and the project directory is one this stack is deployed from.
   */
  private async startedFromStackFiles(
    labels: Record<string, string>,
    stackName: string,
    stackDir: string,
  ): Promise<'own' | 'other' | 'unclear'> {
    const workingDir = labels['com.docker.compose.project.working_dir'];
    const { files, certain } = DockerController.recordedConfigFiles(labels);
    const inStackFolder = certain
      ? files.some((file) => DockerController.sameFolder(path.dirname(file), stackDir))
      : DockerController.sameFolder(workingDir, stackDir);
    if (inStackFolder) return certain ? 'own' : 'unclear';
    const fromSelected = (await this.stackComposeFiles(stackName)).some((file) => {
      const written = DockerController.pathInStackAsWritten(file, stackDir);
      if (written !== null
        && (!certain || DockerController.pathInStackAsWritten(files[0], stackDir) === written)
        && DockerController.pathInStackAsWritten(workingDir, stackDir) === path.dirname(written)) return true;
      return DockerController.isInStackFolder(file, stackDir)
        && DockerController.sameFolder(workingDir, path.dirname(file))
        && (!certain
          || (DockerController.sameFolder(path.dirname(files[0]), path.dirname(file)) && path.basename(files[0]) === path.basename(file)));
    });
    if (!fromSelected) return 'other';
    return certain ? 'own' : 'unclear';
  }

  /**
   * The Compose files outside the stack folder's own level that this stack is
   * deployed from: the one its `COMPOSE_FILE` selects first now, and those
   * earlier deploys recorded, whose containers may still run. A file that a
   * link in the stack folder leads to outside it is the stack's only under the
   * path through that link, which Compose records as written: selecting the
   * file does not make a project that runs from its real folder this stack's.
   */
  private async stackComposeFiles(stackName: string): Promise<string[]> {
    const selected = await readSelectedComposeFile(stackName, this.nodeId, this.composeBaseDir());
    const recorded = DatabaseService.getInstance().getStackComposeFiles(this.nodeId, stackName);
    return selected === null ? recorded : [selected, ...recorded];
  }

  /**
   * Record the file this stack is about to be deployed from when `COMPOSE_FILE`
   * selects one outside the stack folder's own level. Called once the project
   * is known to be this stack's alone.
   */
  public async recordStackComposeFile(stackName: string): Promise<void> {
    const baseDir = this.composeBaseDir();
    const selected = await readSelectedComposeFile(stackName, this.nodeId, baseDir);
    const stackDir = path.join(baseDir, stackName);
    if (selected === null) return;
    if (DockerController.pathInStackAsWritten(selected, stackDir) === null && !DockerController.isInStackFolder(selected, stackDir)) return;
    if (DockerController.sameFolder(path.dirname(selected), stackDir)) return;
    DatabaseService.getInstance().recordStackComposeFile(this.nodeId, stackName, selected);
  }

  /** The Compose files a container records, in order, as absolute paths. Not proof of ownership, see `resolvePathLabel`. */
  private static composeConfigFiles(labels: Record<string, string>): string[] {
    const workingDir = labels['com.docker.compose.project.working_dir'];
    return DockerController.recordedConfigFiles(labels).files
      .map((file) => DockerController.resolvePathLabel(file, workingDir))
      .filter((file): file is string => file !== null);
  }

  /**
   * The Compose files a container records, in order and exactly as written, and
   * whether the label tells for certain which files they are. Every check here
   * reads the label through this. Compose joins the names with commas and
   * escapes nothing, so a comma, or a space at either end, can be in a name.
   *
   * Compose v2 and later write every name as a clean absolute path, or `-` for
   * standard input, so a name can only end at a comma before a slash. Compose v1
   * writes a name as it was given, relative to the folder it was run in, and
   * records neither that folder nor standard input. The same text then stands
   * for a stack's own file and for one from elsewhere, so a label with a
   * relative name, no name or `-` is not certain. Nor is one where a comma may
   * precede a relative name, unless the version label rules that out.
   */
  private static recordedConfigFiles(labels: Record<string, string>): { files: string[]; certain: boolean } {
    const label = labels['com.docker.compose.project.config_files'] ?? '';
    const absoluteOnly = Number.parseInt(labels['com.docker.compose.version'] ?? '', 10) >= 2;
    const certain = path.isAbsolute(label)
      && !/,-(,|$)/.test(label)
      && (absoluteOnly || !/,(?!\/)/.test(label));
    if (!certain) return { files: label.split(',').filter(Boolean), certain };
    const workingDir = labels['com.docker.compose.project.working_dir'];
    const files: string[] = [];
    let start = 0;
    for (let comma = label.indexOf(',/'); comma !== -1; comma = label.indexOf(',/', comma + 1)) {
      if (!DockerController.commaEndsConfigFile(label, start, comma, workingDir)) continue;
      files.push(label.slice(start, comma));
      start = comma + 1;
    }
    files.push(label.slice(start));
    return { files, certain };
  }

  /**
   * Whether a comma before a slash ends the file name that begins at `start`. It
   * can also end the name of a folder (`<stack>/a,/b/compose.yaml`), and ending
   * the file name there would turn another project's folder into a file of the
   * stack. So it does only when what is before it is a Compose file by its
   * extension or on disk, and neither the recorded project directory nor a
   * folder on disk has the comma in its name.
   */
  private static commaEndsConfigFile(label: string, start: number, comma: number, workingDir: string | undefined): boolean {
    if (workingDir && comma < start + workingDir.length && label.startsWith(workingDir + path.sep, start)) return false;
    if (DockerController.realPathOrNull(label.slice(start, comma + 1)) !== null) return false;
    const file = label.slice(start, comma);
    return /\.ya?ml$/i.test(file) || DockerController.isFileOnDisk(file);
  }

  private static isFileOnDisk(target: string): boolean {
    try {
      return statSync(target).isFile();
    } catch {
      return false;
    }
  }

  /**
   * A path relative to the stack folder, or null when it is not below it. Links
   * inside the stack folder are not followed; the stack folder itself may be
   * named by its path or by its real location.
   */
  private static pathInStackAsWritten(target: string, stackDir: string): string | null {
    for (const dir of [stackDir, DockerController.realPathOrNull(stackDir)]) {
      if (dir === null) continue;
      const relative = path.relative(dir, target);
      if (relative && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative)) return relative;
    }
    return null;
  }

  /** True when a file's folder is the stack folder or below it once links are followed. */
  private static isInStackFolder(file: string, stackDir: string): boolean {
    const folder = path.dirname(file);
    return DockerController.pathIsWithin(DockerController.realPathOrNull(folder) ?? folder, stackDir);
  }

  /** True when two paths name the same folder, following links. */
  private static sameFolder(a: string, b: string): boolean {
    return DockerController.pathIsWithin(a, b) && DockerController.pathIsWithin(b, a);
  }

  /** True when `candidate` is `dir` or below it, following a symlink. */
  private static pathIsWithin(candidate: string, dir: string): boolean {
    const keyOf = (value: string) =>
      process.platform === 'win32' ? value.toLowerCase() : value;
    const resolvedDir = path.resolve(dir);
    const dirs = [resolvedDir];
    const dirReal = DockerController.realPathOrNull(resolvedDir);
    if (dirReal !== null && dirReal !== resolvedDir) dirs.push(dirReal);
    const resolved = path.resolve(candidate);
    const candidates = [resolved];
    const real = DockerController.realPathOrNull(resolved);
    if (real !== null && real !== resolved) candidates.push(real);
    return candidates.some((cand) =>
      dirs.some((base) => {
        const key = keyOf(cand);
        const root = keyOf(base);
        return key === root || key.startsWith(root + path.sep);
      }),
    );
  }

  /**
   * A `docker compose run` container, which Compose treats apart from the
   * service replicas of a deployed stack: a plain `down` does not list it and
   * a `--remove-orphans` down removes it with the project. Its project label
   * still names the project it belongs to; the working folder records only
   * where the command ran.
   */
  private static isComposeOneOff(labels: Record<string, string> | undefined): boolean {
    return labels?.['com.docker.compose.oneoff'] === 'True';
  }

  /** Known live Docker container states outside `PRUNEABLE_CONTAINER_STATES`. */
  private static readonly ACTIVE_ONE_OFF_STATES = new Set(['running', 'paused', 'restarting', 'removing']);

  /** A state that is not known to be stopped counts as live. */
  private static isStoppedContainer(container: { State?: string }): boolean {
    return PRUNEABLE_CONTAINER_STATES.has(String(container.State ?? '').trim().toLowerCase());
  }

  /** Whether Compose lists a container of the project that is not one a rollback set aside. */
  private static hasDeployedContainer(containers: readonly ComposePsContainer[]): boolean {
    return containers.some((container) => (
      !isSetAside({ name: container.Name ?? '', live: !DockerController.isStoppedContainer(container) })
    ));
  }

  /** A container's name without Docker's leading slash, or its id when it has none. */
  private static containerDisplayName(container: { Id?: string; Names?: string[] }): string {
    const name = (container.Names ?? [])
      .map((entry) => entry.replace(/^\//, ''))
      .find((entry) => entry.length > 0);
    return name ?? container.Id ?? 'unknown';
  }

  private static containerHasStackDirEvidence(
    labels: Record<string, string> | undefined,
    stackDir: string,
  ): boolean {
    if (!labels) return false;
    const pathKey = (p: string) =>
      process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p);
    // COMPOSE_DIR may be a symlink while Compose records the resolved path in
    // the labels, so both the lexical and the real location are evidence.
    const stackKeys = new Set<string>([pathKey(stackDir)]);
    const stackReal = DockerController.realPathOrNull(stackDir);
    if (stackReal !== null) stackKeys.add(pathKey(stackReal));

    const underStack = (raw: string): boolean => {
      const keys = [pathKey(raw)];
      const real = DockerController.realPathOrNull(raw);
      if (real !== null && real !== raw) keys.push(pathKey(real));
      return keys.some((key) =>
        [...stackKeys].some((base) => key === base || key.startsWith(base + path.sep)),
      );
    };

    const workingDir = labels['com.docker.compose.project.working_dir'];
    if (workingDir && underStack(workingDir)) return true;

    const [firstFile] = DockerController.composeConfigFiles(labels);
    return firstFile ? underStack(firstFile) : false;
  }

  /** Every stack folder of this node, one that cannot be read included, by its path. */
  private async teardownDirMap(): Promise<Map<string, string>> {
    const roster = await FileSystemService.getInstance(this.nodeId).listStacksForTeardown();
    return DockerController.buildAbsDirMap([...roster.stacks, ...roster.unreadable], this.composeBaseDir());
  }

  /**
   * The `smartFallback` matches this stack can show are its own, by the rule its
   * project's containers are judged by. The others stay, and Compose reports the
   * name one of them holds.
   */
  private async ownLegacyOrphans(stackName: string, stackDir: string): Promise<Array<{ Id?: string }>> {
    const found = await this.smartFallback(stackName, stackDir);
    if (found.length === 0) return [];
    const absDirToStack = await this.teardownDirMap();
    const own: Array<{ Id?: string }> = [];
    for (const container of found) {
      const foreign = await this.foreignWorkingDir(container.Labels ?? {}, stackName, absDirToStack);
      if (foreign === null) own.push(container);
    }
    return own;
  }

  /**
   * Smart Fallback: Find legacy containers by parsing compose YAML definitions.
   * Handles containers with incorrect project labels that `docker compose ps`
   * ignores. Name match alone is insufficient: a container must also have
   * working_dir or config_files evidence for this stack directory. Errors
   * propagate to callers (classify fail-closes; UI listing soft-catches).
   */
  private async smartFallback(stackName: string, stackDir: string): Promise<any[]> {
    if (!isValidStackName(stackName)) {
      throw new Error('Invalid stack path');
    }
    // Canonical inline js/path-injection barrier at the fs.readFile sink below.
    // CodeQL credits neither wrapped isPathWithinBase nor a barrier separated
    // from the sink; resolve under the compose root and require containment.
    const baseResolved = path.resolve(NodeRegistry.getInstance().getComposeDir(this.nodeId));
    const resolvedStackDir = path.resolve(baseResolved, stackName);
    if (!resolvedStackDir.startsWith(baseResolved + path.sep)) {
      throw new Error('Invalid stack path');
    }
    // Prefer the validated path over the caller-provided stackDir.
    stackDir = resolvedStackDir;

    let yamlContent: string | null = null;
    for (const fileName of COMPOSE_FILE_NAMES) {
      try {
        const composePath = path.resolve(stackDir, fileName);
        if (!composePath.startsWith(stackDir + path.sep)) {
          continue;
        }
        yamlContent = await fs.readFile(composePath, 'utf-8');
        break;
      } catch {
        continue;
      }
    }
    if (!yamlContent) return [];

    // This scan runs before a stopped stack's update reaches Compose. Parse it
    // through the same finite-budget, fail-closed helper as rollback capture so
    // an alias-heavy file is neither refused here nor materialised without a
    // bound.
    const parsedYaml = parseComposeYaml(yamlContent);
    if (!parsedYaml || typeof parsedYaml !== 'object' || Array.isArray(parsedYaml)) return [];
    const services = (parsedYaml as Record<string, unknown>).services;
    if (!services || typeof services !== 'object' || Array.isArray(services)) return [];

    const expectedNames: string[] = [];
    const nameToService = new Map<string, string>();
    for (const [serviceName, serviceConfig] of Object.entries(services as Record<string, unknown>)) {
      const config = serviceConfig as { container_name?: string };
      nameToService.set(serviceName, serviceName);
      if (config.container_name) {
        expectedNames.push(config.container_name);
        nameToService.set(config.container_name, serviceName);
      } else {
        expectedNames.push(serviceName);
        expectedNames.push(`${stackName}-${serviceName}-1`);
        // Legacy project prefixes for orphan containers
        expectedNames.push(`compose-${serviceName}-1`);
        expectedNames.push(`compose_${serviceName}_1`);
      }
    }

    const allContainers = await this.docker.listContainers({ all: true });
    const fallbackContainers = allContainers.filter(container => {
      const nameMatch = container.Names.some(name =>
        expectedNames.includes(name.replace(/^\//, '')),
      );
      return nameMatch && DockerController.containerHasStackDirEvidence(container.Labels, stackDir);
    });

    return fallbackContainers.map(c => {
      const strippedName = c.Names?.[0]?.replace(/^\//, '') ?? '';
      const labelService = c.Labels?.['com.docker.compose.service'];
      const service = (typeof labelService === 'string' && labelService.length > 0
        ? labelService
        : nameToService.get(strippedName)) ?? '';
      let Ports: { PrivatePort: number, PublicPort: number, Type?: string }[] = [];
      if (c.Ports && Array.isArray(c.Ports)) {
        Ports = c.Ports
          .filter((p: any) => typeof p.PublicPort === 'number' && p.PublicPort > 0)
          .map((p: any) => ({ PrivatePort: (p.PrivatePort || 0) as number, PublicPort: p.PublicPort as number, Type: typeof p.Type === 'string' ? p.Type.toLowerCase() : undefined }));
      }
      return {
        Id: c.Id,
        Names: c.Names,
        Service: service,
        State: c.State,
        Status: c.Status,
        Labels: c.Labels,
        Ports
      };
    });
  }

  public async streamContainerLogs(containerId: string, req: any, res: any): Promise<void> {
    const container = this.docker.getContainer(containerId);

    // 1. Set SSE Headers
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders();
    trackSessionStream(req, res);
    // Tracking closes the response at once when its session has already
    // ended; do not open a log stream for it.
    if (res.destroyed) return;

    try {
      const logStream = await container.logs({
        follow: true,
        stdout: true,
        stderr: true,
        tail: 100 // Send the last 100 lines immediately for context
      });

      // 2. Process and forward the stream
      logStream.on('data', (chunk: Buffer) => {
        // Docker multiplexes stdout/stderr with an 8-byte header if TTY is false.
        let data = chunk;
        if (chunk.length > 8 && (chunk[0] === 1 || chunk[0] === 2)) {
          data = chunk.slice(8);
        }

        const text = data.toString('utf-8');
        const lines = text.split('\n');

        lines.forEach(line => {
          if (line.trim()) {
            res.write(`data: ${JSON.stringify(line)}\n\n`);
          }
        });
      });

      // 3. Cleanup on disconnect. A response closed while the log stream was
      // being opened (the client left, or its session signed out) has already
      // emitted 'close', so end the stream now instead of waiting for it.
      if (res.destroyed) {
        (logStream as any).destroy();
        return;
      }
      req.on('close', () => {
        (logStream as any).destroy();
      });

    } catch (error: any) {
      res.write(`data: ${JSON.stringify('[Sencho] Error fetching logs: ' + error.message)}\n\n`);
      res.end();
    }
  }

  /**
   * Run a start or restart unless a staged overwrite has fenced a volume or a
   * directory the container mounts. The fence is checked and the start registered in one
   * step, so a start cannot slip between the check and a fence being installed
   * (see `startUnderFence`). Docker is asked only when a fence is live.
   *
   * A start that Docker refuses fails with the error that can be shown.
   */
  private async startUnderFence<T>(containerId: string, start: () => Promise<T>): Promise<T> {
    const { startContainerUnderFence } = await import('./recovery/restoreFence');
    try {
      return await startContainerUnderFence(this.docker, containerId, start);
    } catch (error) {
      const { shownStartError } = await import('./shownRuntimeLabels');
      throw await shownStartError(this.nodeId, error, () => this.docker.getContainer(containerId).inspect());
    }
  }

  // State-safe: silently ignores 304 "already started" errors
  public async startContainer(containerId: string) {
    try {
      await this.startUnderFence(containerId, () => this.docker.getContainer(containerId).start());
    } catch (error: any) {
      if (error?.statusCode === 304) {
        // Container already running - not an error
        return;
      }
      throw error;
    }
  }

  /**
   * Refuses to stop, restart, or remove the container that carries this node's Docker
   * API (the socket proxy Sencho reaches Docker through, or Sencho itself on a
   * stop). The Docker endpoint guard is imported lazily: it reads container and
   * identity state through this class.
   */
  private async assertNotDockerEndpointContainer(
    containerId: string,
    action: 'stop' | 'restart',
    options?: RestartContainerOptions,
  ): Promise<void> {
    if (options?.endpointGuard === 'batch-checked') return;
    const { evaluateDockerEndpointContainer } = await import('../helpers/dockerEndpointGuard');
    const refusal = await evaluateDockerEndpointContainer(containerId, action, this.docker, {
      allowProvider: options?.endpointGuard === 'allow-provider-restart',
    });
    if (refusal) throw new DockerEndpointProtectedError(refusal);
  }

  /**
   * Checks every container before any of them is touched, so a batch that
   * contains the Docker endpoint container is refused whole rather than stopping
   * its siblings first and failing on the one that matters.
   */
  public async assertNoDockerEndpointContainers(
    containerIds: string[],
    action: 'stop' | 'restart',
  ): Promise<void> {
    for (const id of containerIds) {
      await this.assertNotDockerEndpointContainer(id, action);
    }
  }

  // State-safe: silently ignores 304 "already stopped" errors
  public async stopContainer(containerId: string, options?: StopContainerOptions) {
    await this.assertNotDockerEndpointContainer(containerId, 'stop', options);
    try {
      const container = this.docker.getContainer(containerId);
      await container.stop();
    } catch (error: any) {
      if (error?.statusCode === 304) {
        // Container already stopped - not an error
        return;
      }
      throw error;
    }
  }

  public async restartContainer(containerId: string, options?: RestartContainerOptions) {
    await this.assertNotDockerEndpointContainer(containerId, 'restart', options);
    await this.startUnderFence(containerId, () => this.docker.getContainer(containerId).restart());
  }

  public async getOrphanContainers(knownStackNames: string[]) {
    // 1. Fetch all containers (running and stopped)
    const allContainers = await this.docker.listContainers({ all: true });

    // 2. Filter and categorize orphans
    const orphans: Record<string, any[]> = {};
    const selfIdentity = SelfIdentityService.getInstance();

    allContainers.forEach((container) => {
      // Look for the docker compose project label
      const projectName = container.Labels?.['com.docker.compose.project'];

      // Sencho's own container is not a stack on this node, so when it carries
      // a compose-project label (compose-deployed installations) it would
      // otherwise surface here as a stray under that project name.
      if (selfIdentity.isOwnContainer(container.Id)) return;

      // If it has a project label, but the project is NOT in our known list...
      if (projectName && !knownStackNames.includes(projectName)) {
        if (!orphans[projectName]) {
          orphans[projectName] = [];
        }
        orphans[projectName].push({
          Id: container.Id,
          Names: container.Names,
          State: container.State,
          Status: container.Status,
          Image: container.Image
        });
      }
    });

    return orphans;
  }

  /**
   * Remove containers an operator confirmed for a take down. Forced only for a
   * `pre_start` hook, which can be confirmed while it runs: any other container
   * that was started again after the confirmation is refused by Docker. No
   * volume is removed with it.
   */
  public async removeConfirmedContainers(containerIds: readonly string[]): Promise<void> {
    for (const id of containerIds) {
      await this.assertNotDockerEndpointContainer(id, 'stop');
      try {
        const container = this.docker.getContainer(id);
        const force = isPreStartHookContainer((await container.inspect()).Config?.Labels);
        await container.remove({ force, v: false });
      } catch (error) {
        if ((error as { statusCode?: number }).statusCode === 404) continue;
        throw error;
      }
    }
  }

  public async removeContainers(containerIds: string[]) {
    if (isDebugEnabled()) console.debug('[Resources:debug] removeContainers', { count: containerIds.length });
    const results: Array<{ id: string; success: boolean; error?: string; refused?: true }> = [];
    for (const id of containerIds) {
      try {
        // Removal is a stop that cannot be undone: the Docker endpoint container is refused.
        await this.assertNotDockerEndpointContainer(id, 'stop');
        const container = this.docker.getContainer(id);
        await container.remove({ force: true });
        results.push({ id, success: true });
      } catch (error: any) {
        // Docker's own text can name the container, and so a project name from a decrypted value.
        console.error('Failed to remove container %s (status %s)', sanitizeForLog(id), sanitizeForLog(String(error.statusCode ?? 'unknown')));
        results.push({
          id,
          success: false,
          error: error.message,
          ...(error instanceof DockerEndpointProtectedError ? { refused: true as const } : {}),
        });
      }
    }
    return results;
  }

  public async streamStats(containerId: string, ws: WebSocket) {
    const container = this.docker.getContainer(containerId);
    const stats = await container.stats({ stream: true });

    stats.on('data', (chunk: Buffer) => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(chunk.toString());
      }
    });

    stats.on('error', (err: Error) => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ error: err.message }));
      }
    });

    stats.on('end', () => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ end: true }));
      }
    });

    // Destroy the Docker stats stream when the WebSocket closes to prevent
    // orphaned streams polling the daemon after client disconnect.
    ws.on('close', () => {
      try { (stats as any).destroy(); } catch (e) {
        // Stream already ended before client disconnected
        console.warn('[DockerController] Stats stream already ended on WS close:', (e as Error).message);
      }
    });
  }

  public async getContainerStatsStream(containerId: string): Promise<string> {
    const container = this.docker.getContainer(containerId);
    const stats = await container.stats({ stream: false });
    return typeof stats === 'string' ? stats : JSON.stringify(stats);
  }

  /** How a container runs now, or null when it is gone. `endedWell` is for one that exited without an error. */
  public async getContainerRun(containerId: string): Promise<{ restarts: number; running: boolean; endedWell: boolean; startedAt: number } | null> {
    try {
      const { RestartCount, State } = await this.docker.getContainer(containerId).inspect();
      return {
        restarts: RestartCount ?? 0,
        running: State.Running && !State.Restarting,
        endedWell: State.Status === 'exited' && State.ExitCode === 0,
        startedAt: Date.parse(State.StartedAt),
      };
    } catch (error) {
      if ((error as { statusCode?: number }).statusCode === 404) return null;
      throw error;
    }
  }

  /** Return the cumulative restart count for a container via inspect(). */
  public async getContainerRestartCount(containerId: string): Promise<number> {
    const container = this.docker.getContainer(containerId);
    const info = await container.inspect();
    return info.RestartCount ?? 0;
  }

  /**
   * Returns the first of /bin/bash, /bin/sh that runs in the container, or null
   * when neither exists (exit 126/127). Any other probe failure is thrown so the
   * caller reports the real cause instead of a misleading "no shell".
   */
  private async findContainerShell(container: Docker.Container): Promise<string | null> {
    let lastError: Error | undefined;
    for (const shell of ['/bin/bash', '/bin/sh']) {
      try {
        const probe = await container.exec({ Cmd: [shell, '-c', 'exit 0'], AttachStdout: true, AttachStderr: true });
        const output = await probe.start({});
        try {
          await new Promise<void>((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error(`${shell} probe timed out`)), 5000);
            const done = () => { clearTimeout(timer); resolve(); };
            output.once('end', done);
            output.once('close', done);
            output.once('error', (err: Error) => { clearTimeout(timer); reject(err); });
            output.resume();
          });
        } finally {
          output.destroy();
        }
        let result = await probe.inspect();
        // The exit code can lag the stream end by a moment.
        for (let i = 0; result.Running && i < 10; i++) {
          await new Promise((r) => setTimeout(r, 50));
          result = await probe.inspect();
        }
        if (result.ExitCode === 0) return shell;
        if (result.Running || (result.ExitCode !== 126 && result.ExitCode !== 127)) {
          lastError = new Error(`${shell} probe ended with exit ${result.Running ? 'unknown (still running)' : result.ExitCode}`);
        }
      } catch (err) {
        console.warn(`[Exec] Shell probe for ${shell} failed:`, err);
        lastError = err instanceof Error ? err : new Error(String(err));
      }
    }
    if (lastError) throw lastError;
    return null;
  }

  /**
   * Exec into a container with full session isolation.
   * All state (exec instance, stream) lives in this closure - no singleton traps.
   * The WebSocket message handler is registered here to handle input, resize, and cleanup.
   */
  public async execContainer(containerId: string, ws: WebSocket) {
    try {
      // Input validation
      if (!containerId || typeof containerId !== 'string') {
        console.warn('[Exec] Empty or invalid containerId');
        if (ws.readyState === WebSocket.OPEN) {
          ws.send('\r\n\x1b[31mError: No container ID provided\x1b[0m\r\n');
          ws.close();
        }
        return;
      }

      const container = this.docker.getContainer(containerId);

      // Verify the container is running before attempting exec
      const info = await container.inspect();
      if (!info.State?.Running) {
        console.warn('[Exec] Container not running:', containerId);
        if (ws.readyState === WebSocket.OPEN) {
          ws.send('\r\n\x1b[31mError: Container is not running\x1b[0m\r\n');
          ws.close();
        }
        return;
      }

      // Pick the first shell that actually runs. With Tty: true, Docker accepts
      // exec creation and start for a missing binary and only reports the
      // failure as stream output, so probe each shell non-interactively first.
      const shellType = await this.findContainerShell(container);
      if (!shellType) {
        console.warn('[Exec] No usable shell in container:', containerId);
        if (ws.readyState === WebSocket.OPEN) {
          ws.send('\r\n\x1b[31mFailed to start shell: this container has no usable /bin/bash or /bin/sh\x1b[0m\r\n');
          ws.close();
        }
        return;
      }
      const dockerExec = await container.exec({
        AttachStdin: true, AttachStdout: true, AttachStderr: true, Tty: true, Cmd: [shellType],
      });
      // Docker picks the hijacked stream's framing from the start request's
      // Tty, not the exec-create Tty. Omitting it here makes every chunk
      // arrive with an 8-byte multiplex header (01 00 00 00 <len>) before
      // its payload.
      const stream = await dockerExec.start({ hijack: true, stdin: true, Tty: true });

      if (isDebugEnabled()) console.debug('[Exec:diag] Creating exec', { containerId, shell: shellType });
      if (isDebugEnabled()) console.log('[Exec] Shell session started', { containerId, shell: shellType });

      // --- Downstream: container output → client ---
      stream.on('data', (chunk: Buffer) => {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(chunk.toString());
        }
      });

      stream.on('error', (err: Error) => {
        console.error('[Exec] Stream error:', err.message, { containerId });
      });

      stream.on('end', () => {
        if (isDebugEnabled()) console.log('[Exec] Shell session ended', { containerId, reason: 'stream-end' });
        if (ws.readyState === WebSocket.OPEN) {
          ws.close();
        }
      });

      // --- Upstream: client messages → container ---
      ws.on('message', (raw: WebSocket.Data) => {
        try {
          const msg = JSON.parse(raw.toString());

          switch (msg.type) {
            case 'input':
              if (msg.data) {
                stream.write(msg.data);
              }
              break;

            case 'resize':
              if (msg.rows && msg.cols) {
                if (isDebugEnabled()) console.debug('[Exec:diag] Terminal resize', { containerId, rows: msg.rows, cols: msg.cols });
                dockerExec.resize({ h: msg.rows, w: msg.cols }).catch((e: Error) => {
                  // Exec may have ended before resize completes
                  console.warn('[Exec] Resize failed (exec may have ended):', e.message);
                });
              }
              break;

            case 'ping':
              // Keep-alive, no-op
              break;
          }
        } catch (e) {
          // Non-JSON or malformed WebSocket message
          console.warn('[Exec] Ignoring malformed WS message:', (e as Error).message);
        }
      });

      // --- Cleanup: prevent zombie processes ---
      ws.on('close', () => {
        if (isDebugEnabled()) console.log('[Exec] Shell session ended', { containerId, reason: 'ws-close' });
        try {
          stream.destroy();
        } catch (e) {
          // Stream already destroyed before WS close
          console.warn('[Exec] Stream already destroyed on WS close:', (e as Error).message);
        }
      });

    } catch (error) {
      const err = error as Error;
      console.error('[Exec] Failed to start shell:', err.message, { containerId });
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(`\r\n\x1b[31mFailed to start shell: ${err.message}\x1b[0m\r\n`);
        ws.close();
      }
    }
  }
}

export const globalDockerNetwork = { rxSec: 0, txSec: 0 };
let lastNetSum = { rx: 0, tx: 0, timestamp: Date.now() };
let isUpdatingNetwork = false;

export const updateGlobalDockerNetwork = async () => {
  if (isUpdatingNetwork) return; // Prevent overlapping calls
  isUpdatingNetwork = true;
  try {
    const nodeId = NodeRegistry.getInstance().getDefaultNodeId();
    const dockerController = DockerController.getInstance(nodeId);
    const containers = await dockerController.getRunningContainers();

    const statsResults = await Promise.allSettled(
      containers.map(c => dockerController.getContainerStatsStream(c.Id))
    );

    let currentRxSum = 0;
    let currentTxSum = 0;

    for (const result of statsResults) {
      if (result.status === 'fulfilled') {
        try {
          const stats = typeof result.value === 'string' ? JSON.parse(result.value) : result.value;
          if (stats.networks) {
            for (const [_, net] of Object.entries(stats.networks) as any) {
              currentRxSum += net.rx_bytes || 0;
              currentTxSum += net.tx_bytes || 0;
            }
          }
        } catch (e) {
          // ignore parsing errors
        }
      }
    }

    const now = Date.now();
    const timeDiffSeconds = (now - lastNetSum.timestamp) / 1000;

    if (timeDiffSeconds > 0) {
      const rxDelta = currentRxSum >= lastNetSum.rx ? currentRxSum - lastNetSum.rx : 0;
      const txDelta = currentTxSum >= lastNetSum.tx ? currentTxSum - lastNetSum.tx : 0;

      globalDockerNetwork.rxSec = rxDelta / timeDiffSeconds;
      globalDockerNetwork.txSec = txDelta / timeDiffSeconds;
    }

    lastNetSum = { rx: currentRxSum, tx: currentTxSum, timestamp: now };
  } catch {
    // Silently skip when Docker is unreachable (e.g. no local engine).
    // Network stats will remain at their last known values.
  } finally {
    isUpdatingNetwork = false;
  }
};

// Poll network stats every 5s (reduced from 3s to lower Docker daemon pressure)
setInterval(updateGlobalDockerNetwork, 5000);

// ── Socket inventory metadata normalization ────────────────────────────
// Docker metadata is untrusted input: a daemon, an old API version, or a
// proxy can return a field as a different type, null, or absent. These
// helpers narrow every value once, so the inventory never throws on a
// malformed field and never keeps an unbounded value.

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function readContainerString(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

/**
 * A scalar that must carry usable evidence. Docker reports a readable image,
 * image ID, state, status, name, or health status as a non-empty string, so an
 * empty or whitespace-only value is unreadable metadata rather than a fact: it
 * must not replace a readable fallback, and it must keep the row incomplete.
 * The shared reader stays permissive for fields where an empty string is
 * legitimate (a wildcard bind address, an empty label value).
 */
function readUsableContainerString(value: unknown): string | null {
  const text = readContainerString(value);
  return text !== null && text.trim().length > 0 ? text : null;
}

/**
 * A host address Docker reports for a binding or network: the empty string (a
 * wildcard binding, or a network with no address) or a literal IP. Any other
 * string is malformed metadata, not an address, and must never be presented as
 * one: null tells the reader it could not be read.
 */
function readBindingAddress(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  if (value === '') return '';
  return isIP(value) === 0 ? null : value;
}

const MIN_TCP_PORT = 1;
const MAX_TCP_PORT = 65535;

/** An INTEGER TCP/UDP port number in 1..65535. */
function readPortNumber(value: unknown): number | null {
  return typeof value === 'number'
    && Number.isInteger(value)
    && value >= MIN_TCP_PORT
    && value <= MAX_TCP_PORT
    ? value
    : null;
}

/** A port string is valid only when the whole value is a decimal port. */
function parsePortString(value: string): number | null {
  const trimmed = value.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  return readPortNumber(Number.parseInt(trimmed, 10));
}

/** Docker port protocols. Anything else is unreadable metadata, not a protocol. */
const KNOWN_PORT_PROTOCOLS = new Set(['tcp', 'udp', 'sctp']);

/**
 * A port protocol as reported, canonicalized to lower case. `recognized` is
 * false for a non-empty protocol Docker does not publish, so callers can keep
 * the reported value (never invent `tcp`) while marking the row incomplete.
 * null means the value itself is unreadable (missing, non-string, or empty).
 */
function readPortProtocol(value: unknown): { protocol: string; recognized: boolean } | null {
  if (typeof value !== 'string' || value.length === 0) return null;
  const protocol = value.toLowerCase();
  return { protocol, recognized: KNOWN_PORT_PROTOCOLS.has(protocol) };
}

/**
 * A complete `private/protocol` exposed-port key. The private port must be in
 * range and the protocol must be one Docker can publish; a key that does not
 * parse is unreadable evidence, not a port fact.
 */
function normalizeExposedPortSpec(spec: string): string | null {
  const slash = spec.lastIndexOf('/');
  const rawPrivatePort = slash > 0 ? spec.slice(0, slash) : spec;
  const privatePort = parsePortString(rawPrivatePort);
  if (privatePort === null) return null;
  if (slash <= 0) return `${privatePort}/tcp`;
  const protocol = readPortProtocol(spec.slice(slash + 1));
  if (protocol === null || !protocol.recognized) return null;
  return `${privatePort}/${protocol.protocol}`;
}

interface NormalizedLabels {
  labels: Record<string, string>;
  /** A label collection or entry could not be read, or the list exceeded its bound. */
  incomplete: boolean;
}

function normalizeDockerLabels(value: unknown): NormalizedLabels {
  // A null-prototype dictionary keeps every own string key, including
  // `__proto__`: a plain `{}` routes that assignment through the inherited
  // setter and silently drops a readable label.
  const out: Record<string, string> = Object.create(null) as Record<string, string>;
  let count = 0;
  let incomplete = false;
  const put = (key: unknown, raw: unknown) => {
    if (typeof key !== 'string' || key.length === 0) {
      if (key !== undefined && key !== null) incomplete = true;
      return;
    }
    if (count >= 256) return;
    // Docker labels are strings. A non-string value (an object coerced to
    // "[object Object]", a number, or an explicit null) is malformed metadata:
    // never invent a label text from it, and never let the row read complete.
    if (typeof raw !== 'string') {
      incomplete = true;
      return;
    }
    count += 1;
    out[key] = raw;
  };
  if (Array.isArray(value)) {
    for (const entry of value) {
      if (typeof entry !== 'string') {
        incomplete = true;
        continue;
      }
      const eq = entry.indexOf('=');
      if (eq <= 0) put(entry, '');
      else put(entry.slice(0, eq), entry.slice(eq + 1));
    }
    return { labels: out, incomplete };
  }
  const record = asRecord(value);
  if (record) {
    for (const [key, raw] of Object.entries(record)) put(key, raw);
  } else if (value !== undefined && value !== null) {
    incomplete = true;
  }
  return { labels: out, incomplete };
}

interface NormalizedMounts {
  mounts: SocketInventoryMountRow[];
  /**
   * An entry, mount field, or read/write flag could not be read, a mount type
   * had to be canonicalized, or the list exceeded its bound.
   */
  incomplete: boolean;
}

/**
 * Docker's documented mount types. Any other value is not a type we can trust:
 * it may be a host bind (so the mount must stay visible) and it is malformed
 * metadata (so the row cannot read complete).
 */
const KNOWN_MOUNT_TYPES = new Set(['bind', 'volume', 'tmpfs', 'npipe', 'cluster']);

function normalizeDockerMounts(value: unknown): NormalizedMounts {
  if (!Array.isArray(value)) {
    return { mounts: [], incomplete: value !== undefined && value !== null };
  }
  const mounts: SocketInventoryMountRow[] = [];
  let incomplete = value.length > 64;
  for (const entry of value.slice(0, 64)) {
    const mount = asRecord(entry);
    // A missing entry could be the socket bind: keep the row incomplete rather
    // than letting malformed metadata read as a clean absence.
    if (!mount) {
      incomplete = true;
      continue;
    }
    const rawType = readContainerString(mount.Type);
    // A case/whitespace variant is read as its canonical type but still marks
    // the row incomplete. Anything else is an unreadable type: `unknown` is a
    // possible bind, so a consumer is never dropped just because the daemon
    // spelled the type differently.
    const canonicalType = rawType === null ? null : rawType.trim().toLowerCase();
    const knownType = canonicalType !== null && KNOWN_MOUNT_TYPES.has(canonicalType)
      ? canonicalType
      : null;
    if (knownType === null) incomplete = true;
    if (rawType !== null && rawType !== knownType) incomplete = true;
    const type = knownType ?? 'unknown';
    const source = readContainerString(mount.Source);
    const destination = readContainerString(mount.Destination);
    if (source === null || destination === null) incomplete = true;
    // An empty destination is unreadable for every type. An empty source is
    // valid only for tmpfs; for a bind it could be the socket, and Docker
    // always supplies one for volume, npipe, and cluster mounts.
    if (destination === '') incomplete = true;
    if (source === '' && type !== 'tmpfs') incomplete = true;
    // A read/write flag that is not a boolean (including an explicit null) is
    // unreadable; the safe reading is still writable, but the row must not look
    // complete.
    if (mount.RW !== undefined && typeof mount.RW !== 'boolean') {
      incomplete = true;
    }
    mounts.push({
      type,
      source,
      destination,
      // A missing read/write flag is treated as writable: the safe reading is
      // the one that does not clear a risk.
      readOnly: mount.RW === false,
      name: readContainerString(mount.Name),
    });
  }
  return { mounts, incomplete };
}

interface NormalizedPorts {
  ports: SocketInventoryPortRow[];
  /** A listing entry could not be read, or the list exceeded its bound. */
  incomplete: boolean;
}

function normalizeDockerPorts(value: unknown): NormalizedPorts {
  if (!Array.isArray(value)) {
    return { ports: [], incomplete: value !== undefined && value !== null };
  }
  const ports: SocketInventoryPortRow[] = [];
  let incomplete = value.length > 64;
  for (const entry of value.slice(0, 64)) {
    const port = asRecord(entry);
    if (!port) {
      incomplete = true;
      continue;
    }
    const privatePort = readPortNumber(port.PrivatePort);
    // A listing entry with no readable private port is not a usable binding.
    if (privatePort === null) incomplete = true;
    // 0 is Docker's "not published"; any other value must be a complete,
    // in-range integer, never a numeric prefix of a malformed string.
    let publicPort: number | null = null;
    if (port.PublicPort !== undefined && port.PublicPort !== null && port.PublicPort !== 0) {
      publicPort = readPortNumber(port.PublicPort);
      if (publicPort === null) incomplete = true;
    }
    const rawIp = readBindingAddress(port.IP);
    // A published binding always carries its host address. Missing, non-string,
    // or unparseable metadata must not become the empty string, which the
    // response would report as a proven wildcard binding.
    if (publicPort !== null && rawIp === null) incomplete = true;
    if (port.IP !== undefined && rawIp === null) incomplete = true;
    // An absent Type is Docker's default transport. A present-but-unreadable
    // protocol is null, never a clean `tcp` default; an unknown non-empty
    // protocol is kept as reported rather than rewritten to `tcp`. Both mark
    // the row incomplete.
    const protocol = port.Type === undefined
      ? { protocol: 'tcp', recognized: true }
      : readPortProtocol(port.Type);
    if (port.Type !== undefined && (protocol === null || !protocol.recognized)) {
      incomplete = true;
    }
    ports.push({
      privatePort,
      publicPort,
      ip: rawIp,
      protocol: protocol?.protocol ?? null,
    });
  }
  return { ports, incomplete };
}

interface InspectedPorts {
  ports: SocketInventoryPortRow[];
  /** A per-port binding list or the overall port list exceeded its bound. */
  truncated: boolean;
  /** A binding could not be read, or listing evidence had to be restored. */
  incomplete: boolean;
}

function normalizeInspectPorts(
  value: unknown,
  fallback: SocketInventoryPortRow[],
): InspectedPorts {
  const bindings = asRecord(value);
  if (!bindings) {
    return {
      ports: fallback.map(port => ({ ...port })),
      truncated: false,
      // An absent section is not a loss; a non-null value that is not a map is.
      incomplete: value !== undefined && value !== null,
    };
  }
  const entries = Object.entries(bindings);
  const ports: SocketInventoryPortRow[] = [];
  let truncated = false;
  let incomplete = false;
  for (const [spec, rawBindings] of entries) {
    if (ports.length >= 64) {
      truncated = true;
      break;
    }
    const slash = spec.lastIndexOf('/');
    const rawPrivatePort = slash > 0 ? spec.slice(0, slash) : spec;
    const privatePort = parsePortString(rawPrivatePort);
    if (privatePort === null) incomplete = true;
    const rawProtocol = slash > 0 ? spec.slice(slash + 1) : 'tcp';
    // A spec without a protocol is Docker's default transport. An empty
    // protocol is unreadable, and an unknown non-empty protocol is not a Docker
    // transport. Keep the binding (and its exposure) and the reported value, but
    // never rewrite it to `tcp` or let the row read complete.
    const protocol = slash > 0 ? readPortProtocol(rawProtocol) : { protocol: 'tcp', recognized: true };
    if (slash > 0 && (protocol === null || !protocol.recognized)) incomplete = true;
    const protocolName = protocol?.protocol ?? null;
    const targets = Array.isArray(rawBindings) ? rawBindings : [];
    if (rawBindings !== undefined && rawBindings !== null && !Array.isArray(rawBindings)) {
      incomplete = true;
    }
    if (targets.length === 0) {
      ports.push({
        privatePort,
        publicPort: null,
        ip: null,
        protocol: protocolName,
      });
      continue;
    }
    if (targets.length > 8) truncated = true;
    for (const binding of targets.slice(0, 8)) {
      if (ports.length >= 64) {
        truncated = true;
        break;
      }
      const host = asRecord(binding);
      if (!host) {
        incomplete = true;
        ports.push({
          privatePort,
          publicPort: null,
          ip: null,
          protocol: protocolName,
        });
        continue;
      }
      // Docker reports the host port as a string; an empty one means exposed only.
      const rawPublic = host.HostPort;
      let publicPort: number | null = null;
      if (typeof rawPublic === 'number') {
        if (rawPublic !== 0) {
          publicPort = readPortNumber(rawPublic);
          if (publicPort === null) incomplete = true;
        }
      } else if (typeof rawPublic === 'string') {
        const trimmed = rawPublic.trim();
        if (trimmed !== '') {
          // The whole value must be a port: `2375junk`, `2375.9`, and `1e4`
          // are malformed metadata, not the number their prefix spells.
          publicPort = parsePortString(trimmed);
          if (publicPort === null) incomplete = true;
        }
      } else {
        // A binding without a readable HostPort is not "exposed only": Docker
        // writes an empty string for that case, so this is unreadable metadata.
        incomplete = true;
      }
      const rawIp = readBindingAddress(host.HostIp);
      // A published binding needs a readable address. Missing, non-string, or
      // unparseable metadata must never become the empty string, which would
      // read as a proven wildcard binding.
      if (publicPort !== null && rawIp === null) incomplete = true;
      if (host.HostIp !== undefined && rawIp === null) incomplete = true;
      ports.push({
        privatePort,
        publicPort,
        ip: rawIp,
        protocol: protocolName,
      });
    }
  }

  // Inspect is more authoritative than the list, but it must not silently erase
  // valid published-port evidence when its own binding is malformed, missing, or
  // differs. Restore every distinct list binding inspect does not already carry,
  // fill an unreadable inspect address from the list rather than dropping it,
  // and flag the row incomplete; a readable inspect binding still wins in place.
  // A spec whose inspect binding has no readable public port cannot mark a
  // listing binding on a different public port as a stale duplicate, so every
  // distinct listing public port for that spec is kept.
  const specKey = (port: { privatePort: number | null; protocol: string | null }) =>
    `${port.privatePort}/${port.protocol ?? '*'}`;
  // Inspect can only supersede a listing binding when it identifies it. A
  // missing public port or an unreadable protocol leaves the binding it would
  // replace unknown, so readable listing evidence is kept beside it instead of
  // being dropped as a stale duplicate.
  const unreadableBindingSpecs = new Set(
    ports
      .filter(port => port.publicPort === null || port.protocol === null)
      .map(specKey),
  );
  const hasUnreadableBinding = (port: { privatePort: number | null; protocol: string | null }) =>
    unreadableBindingSpecs.has(specKey(port))
    || (port.protocol !== null && unreadableBindingSpecs.has(`${port.privatePort}/*`));
  let restored = false;
  // A matching or in-place repair at the cap needs no additional slot, so
  // capacity is enforced only when a binding is appended. An exact-cap inspect
  // list must still get its unreadable address, protocol, or public port
  // repaired from the listing.
  const appendPort = (port: SocketInventoryPortRow): boolean => {
    if (ports.length >= 64) {
      truncated = true;
      return false;
    }
    ports.push(port);
    return true;
  };
  for (const candidate of fallback) {
    // A listing entry whose private port is unreadable already marks the row
    // incomplete; it carries no spec to restore.
    if (candidate.privatePort === null) continue;
    // An unreadable protocol on either side cannot identify a distinct spec:
    // match it against the same private port so a readable inspect binding is
    // not duplicated when it already carries the evidence.
    const sameSpec = (port: SocketInventoryPortRow) =>
      port.privatePort === candidate.privatePort
      && (candidate.protocol === null || port.protocol === null || port.protocol === candidate.protocol);
    const sameSpecPorts = ports.filter(sameSpec);
    if (sameSpecPorts.length === 0) {
      if (appendPort({ ...candidate })) restored = true;
      continue;
    }
    // The spec is present. An exposed-only list entry adds nothing to it.
    if (candidate.publicPort === null) continue;
    const exactPort = sameSpecPorts.find(port =>
      port.publicPort === candidate.publicPort && port.ip === candidate.ip);
    if (exactPort) {
      // An unreadable inspect protocol does not erase the readable listing one.
      if (exactPort.protocol === null && candidate.protocol !== null) {
        exactPort.protocol = candidate.protocol;
        restored = true;
      }
      continue;
    }
    if (candidate.ip !== null) {
      // Inspect has this public port but could not read its address. The
      // listing's readable address is still evidence, so keep it in place of
      // the unreadable value. A second list binding on the same public port
      // (for example the wildcard next to a loopback) then falls through and is
      // kept as its own binding.
      const unreadableSamePort = sameSpecPorts.find(port =>
        port.publicPort === candidate.publicPort && port.ip === null);
      if (unreadableSamePort) {
        unreadableSamePort.ip = candidate.ip;
        if (unreadableSamePort.protocol === null && candidate.protocol !== null) {
          unreadableSamePort.protocol = candidate.protocol;
        }
        restored = true;
        continue;
      }
    } else if (sameSpecPorts.some(port => port.publicPort === candidate.publicPort)) {
      // An unreadable list address adds no address evidence to a binding that
      // inspect already read on the same public port.
      continue;
    }
    const nullMatch = sameSpecPorts.find(port => port.publicPort === null);
    if (nullMatch) {
      // Inspect could not establish a valid binding for this spec, so the whole
      // listing binding is the evidence to keep. A readable inspect address is
      // kept only when the listing address itself is unreadable.
      nullMatch.publicPort = candidate.publicPort;
      nullMatch.ip = candidate.ip ?? nullMatch.ip;
      if (nullMatch.protocol === null && candidate.protocol !== null) {
        nullMatch.protocol = candidate.protocol;
      }
      restored = true;
      continue;
    }
    // Inspect carries the spec on the same public port with another address.
    // That is additional binding evidence (for example the wildcard next to a
    // loopback), so keep it and report the row incomplete. A different valid
    // public port is inspect's authoritative replacement for the spec, so the
    // stale listing entry is not duplicated.
    if (sameSpecPorts.some(port => port.publicPort === candidate.publicPort)) {
      if (appendPort({ ...candidate })) restored = true;
    } else if (hasUnreadableBinding(candidate)) {
      // Inspect had no readable published binding for this spec (or could not
      // identify its protocol), so this distinct listing public port is
      // evidence rather than a stale duplicate.
      if (appendPort({ ...candidate })) restored = true;
    }
  }
  return { ports, truncated, incomplete: incomplete || restored };
}

interface NormalizedExposedPorts {
  ports: string[];
  /** A non-null exposed-port map could not be read. */
  incomplete: boolean;
}

function normalizeDockerExposedPorts(value: unknown): NormalizedExposedPorts {
  const record = asRecord(value);
  if (!record) {
    return {
      ports: [],
      incomplete: value !== undefined && value !== null,
    };
  }
  const keys = Object.keys(record);
  const ports: string[] = [];
  let incomplete = keys.length > 64;
  for (const key of keys.slice(0, 64)) {
    const spec = normalizeExposedPortSpec(key);
    if (spec === null) {
      // A key that is not a complete port specification is unreadable, not a
      // port fact: drop it and keep the row from reading complete.
      incomplete = true;
      continue;
    }
    ports.push(spec);
  }
  return { ports, incomplete };
}

interface NormalizedNetworks {
  networks: SocketInventoryNetworkRow[];
  /** A network map or entry could not be read, or the list exceeded its bound. */
  incomplete: boolean;
}

function normalizeDockerNetworks(value: unknown): NormalizedNetworks {
  const record = asRecord(value);
  if (!record) {
    return {
      networks: [],
      incomplete: value !== undefined && value !== null,
    };
  }
  const networks: SocketInventoryNetworkRow[] = [];
  let incomplete = false;
  for (const [name, raw] of Object.entries(record)) {
    if (networks.length >= 32) {
      incomplete = true;
      break;
    }
    const network = asRecord(raw);
    if (!network) incomplete = true;
    const id = readContainerString(network?.NetworkID);
    const ipAddress = readBindingAddress(network?.IPAddress);
    // A present field of the wrong type or an unparseable address is unreadable,
    // not a null value.
    if (network && network.NetworkID !== undefined && id === null) incomplete = true;
    if (network && network.IPAddress !== undefined && ipAddress === null) incomplete = true;
    networks.push({ name, id, ipAddress });
  }
  return { networks, incomplete };
}

export default DockerController;
