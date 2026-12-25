import { execFile } from 'child_process';
import { promisify } from 'util';
import * as fs from 'fs';
import path from 'path';
import DockerController, { type ImagePruneResult } from './DockerController';
import { DatabaseService } from './DatabaseService';
import { disableCapability, enableCapability } from './CapabilityRegistry';
import SelfIdentityService from './SelfIdentityService';
import { ImageOperationService } from './ImageOperationService';
import {
  SELF_UPDATE_RETRY_INITIAL_MS,
  TRANSIENT_SELF_UPDATE_UNAVAILABLE_CODES,
  nextSelfUpdateRetryDelay,
  type SelfUpdateUnavailableCode,
} from '../helpers/selfUpdateEligibility';
import { resolveDockerEndpointProvider, type DockerEndpointContainer } from './DockerEndpointProvider';
import { isDebugEnabled } from '../utils/debug';
import { hidesPulls, isGitProject, modelHasProvider, namesQuotableFile, OWN_PROJECT_FAILURE, OWN_PROJECT_UNREAD_REFUSAL, PROVIDER_REFUSAL } from '../helpers/gitComposeOutput';
import { NodeRegistry } from './NodeRegistry';
import { getErrorMessage } from '../utils/errors';
import { sanitizeForLog } from '../utils/safeLog';
import {
  POST_UPDATE_PRUNE_FILE,
  POST_UPDATE_PRUNE_PENDING_FILE,
} from '../helpers/postUpdatePrune';
import {
  ENDPOINT_PROVIDER_HELPER_MAX_LIFETIME_MS,
  ENDPOINT_PROVIDER_LAUNCH_TIMEOUT_MS,
  ENDPOINT_PROVIDER_STAGE_TIMEOUT_MS,
  HELPER_DATA_DIR,
  HELPER_SOCKET_PATH,
  PROVIDER_ACK_SECONDS,
  PROVIDER_READY_SECONDS,
  endpointProviderHelperName,
  type ProviderReplaceMode,
  type ProviderReplacePlan,
  type StageResult,
} from '../helpers/endpointProviderReplace';
import {
  buildTargetImageRef,
  crossesAbsoluteSymlink,
  isRepinBlocked,
  isSameOrChildPath,
  isShadowedByDeeperMount,
  isValidImageRef,
  mapHostPathToContainerPath,
  patchComposeServiceImage,
  resolveMountDestinations,
  resolveServiceImageFromContents,
  type ImagePinKind,
  type PathMount,
  type ResolvedComposeImage,
} from '../helpers/selfUpdateCompose';

export {
  ENDPOINT_PROVIDER_HELPER_MAX_LIFETIME_MS,
  ENDPOINT_PROVIDER_LAUNCH_TIMEOUT_MS,
  ENDPOINT_PROVIDER_STAGE_TIMEOUT_MS,
  PROVIDER_ACK_SECONDS,
  PROVIDER_READY_SECONDS,
};
export { POST_UPDATE_PRUNE_FILE, POST_UPDATE_PRUNE_PENDING_FILE };

const execFileAsync = promisify(execFile);

// Error file written by the helper container on a failed compose recreate.
// Must live under /app/data so both the helper (via host-path bind mount) and
// the NEW gateway process (which always mounts /app/data) can reach it.
const UPDATE_ERROR_FILE = '/app/data/.sencho-update-error';

// Rewritten compose file the main process stages under /app/data for the helper
// to copy onto the host compose file. Uses the same /app/data handoff as the
// error file because the main process cannot reliably write to the compose working dir.
const STAGED_PATCH_FILE = '/app/data/.sencho-compose-patch';

// How long a cached pin classification is served before a routine caller
// re-reads it. Only config files Sencho can read directly through its own bind
// mounts are re-read (no container). When a file needs the helper container, the
// cached classification is served until a complete fresh read replaces it (an
// update, a Compose reapply, an image channel switch, opening the image channel
// settings, the Fleet Recheck, or a restart), so routine monitoring never starts
// a container once a pin is fully read. Update DECISIONS always read fresh
// (fresh: true).
const PIN_CACHE_TTL_MS = 5 * 60 * 1000;

// A read that could not read every config file caches what it did read, marked
// partial, so routine callers keep a classification. Only then does a routine
// caller start the full read again, after a delay that doubles with each
// consecutive incomplete read from the first value up to the ceiling. A
// transient failure at startup recovers within minutes, and a file that can
// never be read settles at one helper read a day.
const PIN_INCOMPLETE_RETRY_BASE_MS = 5 * 60 * 1000;
const PIN_INCOMPLETE_RETRY_MAX_MS = 24 * 60 * 60 * 1000;

/** Largest compose file Sencho reads when classifying its own image pin. */
const COMPOSE_READ_MAX_BYTES = 10 * 1024 * 1024;

/** Ceiling for pulling the Sencho image before an endpoint replacement stages. */
export const SELF_UPDATE_PULL_TIMEOUT_MS = 5 * 60_000;

// Operator-facing block reasons. Deliberately generic: no host paths, compose
// contents, or registry/repository names (this text can reach the UI).
const UPDATE_BLOCKED_REASON =
  'This install pins the Sencho image to a digest or a value Fleet cannot resolve, so it cannot repin automatically. Change the image tag in your compose file, then update again.';
const UPDATE_READ_FAILED_REASON =
  'Could not read the Sencho compose file to determine how its image is pinned. Confirm the update helper can reach the compose directory, then try again.';

type HostMount = PathMount;

/** Outcome of reading one config file through Sencho's own bind mounts. */
type DirectRead =
  | { kind: 'read'; content: string }
  /** No usable mount exposes it: not mounted, a single-file mount, a path leaving the mount, or a file that is not plain or is oversized. */
  | { kind: 'uncovered' }
  /** A mount exposes it but this read failed (permissions, a file mid-rename). */
  | { kind: 'failed'; reason: string };

/** Result of reading every config file; `info` is null when none of the files it read sets the service image. */
interface ComposeRead {
  info: ResolvedComposeImage | null;
  /** True when a config file could not be read, so `info` classifies only the files that were. */
  partial: boolean;
}

/** Narrow projection of the Dockerode mount entry we actually consume. */
export type DockerMount = {
  Type: 'bind' | 'volume' | 'tmpfs' | 'npipe' | 'cluster' | 'image';
  Source: string;
  Destination: string;
};

/** Pin classification exposed to callers (status/meta), without file contents. */
export interface PinInfo {
  pinKind: ImagePinKind;
  composeImageRef: string;
  filePath: string;
}

/** Outcome of the pre-update check the route layer runs before responding. */
export type SelfUpdatePreflight = { ok: true } | { ok: false; reason: string };

/** A staged compose rewrite the helper copies onto the host before recreate. */
export interface ComposeCopy {
  stagedPath: string;
  targetPath: string;
}

/**
 * Find the host-side path Docker resolved for /app/data, regardless of whether
 * the operator declared a bind or a named volume. The helper container uses
 * this path to mount /app/data:rw so it can write UPDATE_ERROR_FILE when a
 * compose recreate fails before the gateway can persist the error itself.
 */
export function findDataDirHost(mounts: ReadonlyArray<DockerMount>): string | null {
  const match = mounts.find(m =>
    m.Destination === '/app/data' &&
    (m.Type === 'bind' || m.Type === 'volume') &&
    !!m.Source,
  );
  return match?.Source ?? null;
}

// POSIX single-quote escaping. serviceName and the compose config paths in
// fFlags come from Docker Compose labels on Sencho's own container, so a label
// carrying shell metacharacters must not be able to break out of the command
// sequence (the exit-code capture, error-file write, and prune guard).
export function shQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * Build the argv for a one-shot helper that reads a single compose config file
 * from the host. It is used only when Sencho cannot read the file directly (not
 * mounted, a single-file mount, a path that leaves the mount, a file that is not
 * plain or is oversized, or a failed direct read), so the helper mounts the
 * working dir read-only into a throwaway container and cats the file out. The
 * label names its purpose in `docker events`. Pure and exported for unit
 * testing. The path is a discrete argv element handed to execFile (no shell), so
 * a path with shell metacharacters stays inert.
 */
export function buildComposeReadArgs(workingDir: string, imageName: string, configFilePath: string): string[] {
  return [
    'run', '--rm',
    '--user', 'root',
    '--label', 'io.sencho.helper=compose-read',
    '--entrypoint', 'cat',
    '-v', `${workingDir}:${workingDir}:ro`,
    '-w', workingDir,
    imageName,
    configFilePath,
  ];
}

/**
 * Build the shell command the helper container runs to recreate Sencho. Kept as
 * a pure, exported function so the prune-on-update and repin-copy branches are
 * unit-testable.
 *
 * Label-derived inputs (serviceName, the fFlags config paths) and the repin copy
 * paths are shell-quoted so they cannot alter the command structure. When a
 * composeCopy is present the rewritten compose file is copied onto the host
 * BEFORE the recreate; a failed copy aborts before recreate so a half-applied
 * update never runs. The recreate writes the error file only on failure; the
 * optional prune request marker runs only on success, so the branches never
 * overlap. The helper never prunes: the new gateway process consumes the marker
 * so the verified prune can read rollback holds. `composeFailureText` replaces
 * what Compose writes when the recreate fails.
 */
export function buildSelfUpdateComposeCmd(
  fFlags: string[],
  serviceName: string,
  stderrTmp: string,
  errorFile: string,
  pruneOnUpdate: boolean,
  composeCopy?: ComposeCopy,
  successMarkerFile?: string,
  successMarkerContent = '{"ok":true}',
  pruneMarkerFile = POST_UPDATE_PRUNE_FILE,
  prunePendingFile = POST_UPDATE_PRUNE_PENDING_FILE,
  composeFailureText?: string,
): string {
  // --no-deps: only Sencho is recreated, never a dependency Compose would
  // otherwise restart with it (such as the proxy carrying the Docker API).
  const recreate = ['docker compose', ...fFlags.map(shQuote), 'up -d --no-deps --force-recreate', shQuote(serviceName), `2>${stderrTmp}`].join(' ');
  const copyStep = composeCopy
    ? [`cp ${shQuote(composeCopy.stagedPath)} ${shQuote(composeCopy.targetPath)} 2>${stderrTmp} || { { echo "exit=1"; echo "Failed to write the updated compose file"; cat ${stderrTmp}; } > ${errorFile} 2>/dev/null; exit 1; }`]
    : [];
  return [
    'sleep 3',
    ...copyStep,
    // Publish "an update is in progress" before the recreate. The new process
    // may boot before the success request below is written, so it waits for
    // that request while this marker exists.
    ...(pruneOnUpdate
      ? [`printf %s ${shQuote('requested')} > ${shQuote(prunePendingFile)} 2>/dev/null || true`]
      : []),
    recreate,
    'ec=$?',
    ...(composeFailureText ? [`if [ $ec -ne 0 ]; then echo ${shQuote(composeFailureText)} > ${stderrTmp}; fi`] : []),
    `if [ $ec -ne 0 ]; then { echo "exit=$ec"; cat ${stderrTmp}; } > ${errorFile} 2>/dev/null; fi`,
    ...(pruneOnUpdate
      ? [`if [ $ec -ne 0 ]; then rm -f ${shQuote(prunePendingFile)} 2>/dev/null || true; fi`]
      : []),
    ...(pruneOnUpdate
      ? [`if [ $ec -eq 0 ]; then printf %s ${shQuote('requested')} > ${shQuote(pruneMarkerFile)} 2>/dev/null || true; fi`]
      : []),
    ...(successMarkerFile
      ? [`if [ $ec -eq 0 ]; then printf %s ${shQuote(successMarkerContent)} > ${shQuote(successMarkerFile)}; fi`]
      : []),
    `cat ${stderrTmp} >&2 2>/dev/null`,
    'exit $ec',
  ].join('; ');
}

interface ComposeContext {
  workingDir: string;
  configFiles: string;
  serviceName: string;
  imageName: string;
  dataDirHost: string | null;
  hostBindMounts: HostMount[];
  /** Destination of every mount of Sencho's own container (volumes and tmpfs too), to spot a mount that shadows a bind-mounted path. */
  mountDestinations: string[];
  /** Compose project label of Sencho's own container. */
  project: string | null;
  /** Image ID of the running container, so a helper runs exactly this build. */
  runningImageId: string | null;
}

/**
 * Whether Fleet Update and Reapply can also recreate the container that
 * carries this node's Docker API. `none` means Sencho does not reach Docker
 * through a container; `unavailable` names the provider when known and why it
 * cannot be replaced from here.
 */
export type EndpointProviderOption =
  | { state: 'none' }
  | { state: 'available'; service: string; containerName: string; project: string | null; providerOnly: boolean }
  | { state: 'unavailable'; service: string | null; reason: string };

/** A replacement Sencho can run: the option plus what the helper needs. */
interface ReplaceableProvider {
  provider: DockerEndpointContainer & { service: string; socketBindSource: string };
}

/**
 * Build the `docker run` argv for the Docker endpoint replacement helper. It
 * mounts the host socket the provider itself mounts (never a guessed path), so
 * the helper keeps its own connection while the provider is recreated, and runs
 * the image of the running Sencho by ID so the helper script is the one this
 * process shipped with. `replace` runs detached: an attached client would
 * stream through the provider being replaced and die with it.
 */
export function buildEndpointProviderHelperArgs(input: {
  mode: 'stage' | 'replace';
  operationId: string;
  socketSource: string;
  workingDir: string;
  dataDirHost: string;
  hostBindMounts: ReadonlyArray<HostMount>;
  imageId: string;
  composeWritable: boolean;
  /**
   * Keys Docker copies from the CLI environment into the helper, so `docker
   * compose` interpolates the authored project as Sencho would. The values stay
   * in this process's environment and never reach the command line.
   */
  envKeys: ReadonlyArray<string>;
  /** Application uid/gid that must read the helper's marker and outcome files. */
  handoffOwner: { uid: number; gid: number } | null;
}): string[] {
  const { mode, operationId, socketSource, workingDir, dataDirHost, hostBindMounts, imageId, composeWritable, envKeys, handoffOwner } = input;
  const ownerArgs = handoffOwner
    ? ['-e', `SENCHO_HANDOFF_UID=${handoffOwner.uid}`, '-e', `SENCHO_HANDOFF_GID=${handoffOwner.gid}`]
    : [];
  const mountArgs: string[] = [
    '-v', `${socketSource}:${HELPER_SOCKET_PATH}`,
    '-v', `${workingDir}:${workingDir}:${composeWritable ? 'rw' : 'ro'}`,
    '-v', `${dataDirHost}:${HELPER_DATA_DIR}:rw`,
  ];
  const alreadyMounted = new Set([socketSource, workingDir, dataDirHost]);
  for (const { source } of hostBindMounts) {
    if (alreadyMounted.has(source) || source.startsWith(workingDir + '/')) continue;
    alreadyMounted.add(source);
    mountArgs.push('-v', `${source}:${source}:ro`);
  }
  return [
    // The detached phase is created first and started separately: a create that
    // reported an error can still have made the container, but a created
    // container cannot mutate anything until it is started.
    mode === 'replace' ? 'create' : 'run',
    '--rm',
    ...(mode === 'replace' ? ['--name', endpointProviderHelperName(operationId)] : []),
    '--user', 'root',
    '--label', 'io.sencho.helper=endpoint-provider',
    // The operation id lets a lost `docker run` answer be classified against a
    // helper that really exists, so an ambiguous start never releases the claim
    // while a helper can still mutate the endpoint.
    '--label', `io.sencho.operation=${operationId}`,
    // The Sencho image's HEALTHCHECK probes a server the helper never starts;
    // over a run of minutes it would report the helper unhealthy and alert.
    '--no-healthcheck',
    ...envKeys.flatMap(key => ['-e', key]),
    '-e', `DOCKER_HOST=unix://${HELPER_SOCKET_PATH}`,
    ...ownerArgs,
    '--entrypoint', 'node',
    ...mountArgs,
    '-w', workingDir,
    imageId,
    '/app/dist/endpointProviderHelper.js', mode, operationId,
  ];
}

/**
 * This process's uid/gid, passed to the root helper so the marker and outcome
 * it writes are readable when Sencho runs as `SENCHO_USER`. Null on a platform
 * without process ids; the helper then leaves the files root-owned.
 */
function processHandoffOwner(): { uid: number; gid: number } | null {
  if (typeof process.getuid !== 'function' || typeof process.getgid !== 'function') return null;
  return { uid: process.getuid(), gid: process.getgid() };
}

/**
 * Build the `docker run` argv for the self-update helper container. Pure and
 * exported so the mount construction is unit-testable alongside the compose
 * command it carries.
 *
 * workingDir, dataDirHost, and the host bind-mount sources are operator-set
 * paths (compose labels / container mounts). They are placed as discrete argv
 * elements and handed to execFile, which spawns docker with no shell, so a path
 * carrying shell metacharacters stays inert data and never reaches a shell.
 *
 * workingDir is mounted read-only unless `repinWritable` is set, which happens
 * only for a semver repin that must copy the rewritten compose file onto the
 * host. Limiting :rw to that case keeps the helper's host write scope minimal.
 */
export function buildSelfUpdateRunArgs(
  ctx: Pick<ComposeContext, 'workingDir' | 'imageName' | 'dataDirHost' | 'hostBindMounts'> & {
    repinWritable?: boolean;
    /** Compose interpolation inputs copied from this process by key, never by value. */
    envKeys?: ReadonlyArray<string>;
  },
  composeCmd: string,
): string[] {
  const { workingDir, imageName, dataDirHost, hostBindMounts, repinWritable, envKeys = [] } = ctx;
  const mountArgs: string[] = [
    '-v', '/var/run/docker.sock:/var/run/docker.sock',
    '-v', `${workingDir}:${workingDir}:${repinWritable ? 'rw' : 'ro'}`,
  ];
  if (dataDirHost) {
    mountArgs.push('-v', `${dataDirHost}:/app/data:rw`);
  }
  const alreadyMounted = new Set([
    '/var/run/docker.sock', workingDir, ...(dataDirHost ? [dataDirHost] : []),
  ]);
  for (const { source } of hostBindMounts) {
    if (alreadyMounted.has(source) || source.startsWith(workingDir + '/')) continue;
    mountArgs.push('-v', `${source}:${source}:ro`);
  }
  return [
    'run', '--rm',
    '--user', 'root',
    '--entrypoint', 'sh',
    ...envKeys.flatMap(key => ['-e', key]),
    ...mountArgs,
    '-w', workingDir,
    imageName,
    '-c', composeCmd,
  ];
}

/**
 * Build the argv for a throwaway helper that runs `docker compose … config`
 * against the host compose project. Reuses the recreate helper's mount layout
 * (socket + working dir + host binds) without mounting /app/data, since
 * validation is read-only. The authoritative project name is passed when the
 * container carries one, so project-dependent inputs (`${COMPOSE_PROJECT_NAME}`
 * in an env_file or interpolation) render exactly as staging and replacement do.
 * Pure and exported for unit testing.
 */
export function buildComposeConfigValidateArgs(
  ctx: Pick<ComposeContext, 'workingDir' | 'imageName' | 'hostBindMounts'> & {
    configFiles: string;
    /** The same Compose interpolation inputs the staging and replacement helpers receive. */
    envKeys?: ReadonlyArray<string>;
    /** Compose project of Sencho's own container, when it advertises one. */
    project?: string | null;
    /** What the command adds to `config`, to write the model that Compose makes of these services. */
    model?: { allProfiles: boolean; services: ReadonlyArray<string> };
  },
): string[] {
  const { workingDir, imageName, hostBindMounts, configFiles, envKeys, project, model } = ctx;
  const fFlags = configFiles.split(',').flatMap(f => {
    const trimmed = f.trim();
    return trimmed ? ['-f', trimmed] : [];
  });
  const projectFlags = project ? ['-p', project] : [];
  const profileFlags = model?.allProfiles ? ['--profile', '*'] : [];
  const modelArgs = model ? ['--format', 'json', '--no-env-resolution', ...model.services] : [];
  const composeCmd = ['docker compose', ...[...projectFlags, ...fFlags, ...profileFlags].map(shQuote), 'config', ...modelArgs.map(shQuote)].join(' ');
  return buildSelfUpdateRunArgs(
    { workingDir, imageName, dataDirHost: null, hostBindMounts, envKeys },
    composeCmd,
  );
}

/** What the operation layer passes to run a Docker endpoint replacement. */
export interface EndpointProviderRequest {
  operationId: string;
  /** The service the operator confirmed; a different provider at run time is refused. */
  service: string;
  /**
   * `provider` replaces only the endpoint container and leaves Sencho running;
   * `stack` also recreates Sencho. Image updates always recreate Sencho.
   */
  scope: 'provider' | 'stack';
  /** Sencho-side directory holding the handoff files; the helper sees it under /app/data. */
  handoffDir: string;
  planFile: string;
}

const STAGE_UNREADABLE = 'The staging helper returned no readable result.';

export function parseStageResult(stdout: string): StageResult {
  try {
    const parsed = JSON.parse(stdout.trim()) as Partial<StageResult> & { message?: unknown; providerImage?: unknown; previousImageId?: unknown; previousImageRef?: unknown };
    if (parsed.ok === true && typeof parsed.providerImage === 'string' && typeof parsed.previousImageId === 'string') {
      return {
        ok: true,
        providerImage: parsed.providerImage,
        previousImageId: parsed.previousImageId,
        previousImageRef: typeof parsed.previousImageRef === 'string' ? parsed.previousImageRef : null,
      };
    }
    if (parsed.ok === false && typeof parsed.message === 'string') return { ok: false, message: parsed.message };
  } catch {
    // Fall through: not the helper's JSON.
  }
  return { ok: false, message: STAGE_UNREADABLE };
}

class SelfUpdateService {
  private static instance: SelfUpdateService;
  private canSelfUpdate = false;
  private composeContext: ComposeContext | null = null;
  private lastUpdateError: string | null = null;
  private lastUpdateErrorCode: string | null = null;
  /** Stashed when the helper exits before any onceHelperExit listener is registered. */
  private pendingHelperExitError: string | undefined = undefined;
  private helperExitListeners: Array<(error: string | null) => void> = [];
  /** A complete read, or a partial one until a complete read replaces it. */
  private pinCache: {
    info: ResolvedComposeImage | null;
    /** When the read behind `info` started; a read that started earlier never replaces it. */
    at: number;
    /** When the files were last read by any read; a failing routine re-read also stamps it, so it is retried once per TTL. */
    checkedAt: number;
    /** True when at least one config file cannot be read directly, so only the helper can refresh it. */
    needsHelper: boolean;
    /** True when a config file could not be read at all: `info` comes from the files that were. Routine callers retry it on a backoff. */
    partial: boolean;
  } | null = null;
  /** A failing routine re-read has been logged, until one succeeds. */
  private routineReadWarned = false;
  /** The newest read that may start the helper, so routine callers can wait for it. */
  private pinInflight: Promise<ComposeRead | null> | null = null;
  /** The one read queued behind `pinInflight` for fresh callers that arrived while it ran. */
  private freshQueued: Promise<ComposeRead | null> | null = null;
  private lastFullReadAt = 0;
  /** Consecutive full reads that could not read every config file. */
  private incompleteReads = 0;
  /** When the read that last set `incompleteReads` started, so a read that finishes late does not rewind the count. */
  private incompleteReadsAt = 0;
  /** Bounded reason the last detection refused, null while available. */
  private unavailableCode: SelfUpdateUnavailableCode = 'detecting';
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private retryDelayMs = SELF_UPDATE_RETRY_INITIAL_MS;
  private stopped = false;

  public static getInstance(): SelfUpdateService {
    if (!SelfUpdateService.instance) {
      SelfUpdateService.instance = new SelfUpdateService();
    }
    return SelfUpdateService.instance;
  }

  /**
   * Boot-time detection. A transient failure (Docker not answering yet, an
   * unresolved identity, a failed Compose CLI probe) arms the retry timer, so a
   * node that was slow to start still gains self-management without a restart.
   */
  async initialize(): Promise<void> {
    if (!this.canSelfUpdate) this.applyDetection(await this.detect());
    // A previous process may have completed a self-update or provider
    // replacement with prune enabled. Consume its marker in the background:
    // startup and endpoint acknowledgement must not wait for a prune, and the
    // actionable marker is published only after the helper's verdict is
    // durable.
    void this.runRequestedImagePrune().catch((error) => {
      console.error('[SelfUpdate] Post-update image prune consumer failed:', getErrorMessage(error, 'unexpected error'));
    });
  }

  /**
   * How long the background consumer may wait for the actionable request. A
   * provider replacement writes its ack window into the pending marker; a
   * self-update marker is plain text and uses the short default. The cap keeps
   * a crashed helper from leaving a consumer alive indefinitely.
   */
  private pendingWaitMs(pendingFile: string): number {
    try {
      const parsed = JSON.parse(fs.readFileSync(pendingFile, 'utf8')) as { waitMs?: unknown };
      if (typeof parsed?.waitMs === 'number' && Number.isFinite(parsed.waitMs) && parsed.waitMs >= 0) {
        return Math.min(parsed.waitMs, 30 * 60_000);
      }
    } catch {
      // A plain or partially written marker uses the default.
    }
    return 30_000;
  }

  /**
   * Run the verified image prune a completed self-update requested. Kept
   * separate from the helper so the hold set is read in a process that can see
   * it. The marker is removed before the attempt: a request that cannot be
   * pruned is reported in the log, not retried on every later boot.
   */
  async runRequestedImagePrune(options: {
    markerFile?: string;
    pendingFile?: string;
    waitMs?: number;
    prune?: () => Promise<ImagePruneResult>;
  } = {}): Promise<void> {
    const markerFile = options.markerFile ?? POST_UPDATE_PRUNE_FILE;
    const pendingFile = options.pendingFile ?? POST_UPDATE_PRUNE_PENDING_FILE;
    let requested = false;
    let pending = false;
    try {
      requested = fs.existsSync(markerFile);
      pending = fs.existsSync(pendingFile);
    } catch (error) {
      console.warn('[SelfUpdate] Could not check for a post-update prune request:', getErrorMessage(error, 'read failed'));
      return;
    }
    if (!requested && !pending) return;

    // The helper writes the pending marker before the recreate and the
    // actionable request only after its verdict is durable. The new process
    // can boot in between, so wait in the background for that request while
    // stopping early if the helper removes the pending marker on failure.
    if (!requested) {
      const deadline = Date.now() + (options.waitMs ?? this.pendingWaitMs(pendingFile));
      while (!requested && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 250));
        try {
          requested = fs.existsSync(markerFile);
          if (!requested && !fs.existsSync(pendingFile)) break;
        } catch {
          break;
        }
      }
    }
    if (!requested) {
      // The recreate failed or never published a success request. Clear the
      // pending marker so a later boot does not wait for it again.
      try {
        if (fs.existsSync(pendingFile)) fs.unlinkSync(pendingFile);
      } catch (error) {
        console.warn('[SelfUpdate] Could not clear a stale post-update prune request:', getErrorMessage(error, 'remove failed'));
      }
      return;
    }

    // Remove the request before attempting the prune. A prune that cannot be
    // verified is reported in the log, not retried on every later boot.
    for (const file of [markerFile, pendingFile]) {
      try {
        fs.unlinkSync(file);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          console.warn('[SelfUpdate] Could not clear the post-update prune request:', getErrorMessage(error, 'remove failed'));
        }
      }
    }
    try {
      const result = await (options.prune ?? (() => DockerController.getInstance().pruneDanglingImages()))();
      if (!result.success) {
        console.warn('[SelfUpdate] Post-update image prune did not complete:', result.failures.join('; '));
      } else if (result.reclaimedBytesUnknown) {
        console.log('[SelfUpdate] Post-update image prune completed; reclaimed bytes unknown');
      } else {
        console.log(
          `[SelfUpdate] Post-update image prune ${result.reclaimedBytesEstimated ? 'estimated ' : ''}reclaimed ${result.reclaimedBytes} bytes`,
        );
      }
    } catch (error) {
      console.error('[SelfUpdate] Post-update image prune failed:', getErrorMessage(error, 'unexpected error'));
    }
  }

  /** Timer lifecycle: resume a retry armed by a transient boot failure. */
  start(): void {
    this.stopped = false;
    if (!this.canSelfUpdate && TRANSIENT_SELF_UPDATE_UNAVAILABLE_CODES.has(this.unavailableCode)) {
      this.scheduleRetry();
    }
  }

  stop(): void {
    this.stopped = true;
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
  }

  /**
   * Null while self-update is available, otherwise the bounded reason the last
   * detection refused. Never free text: this crosses the public /api/meta
   * boundary and the Fleet row.
   */
  getUnavailableCode(): SelfUpdateUnavailableCode | null {
    return this.canSelfUpdate ? null : this.unavailableCode;
  }

  /**
   * Resolve our own container and read the Compose labels off it. Resolution
   * goes through SelfIdentityService first (HOSTNAME, then the cgroup full
   * container id, then mountinfo), so a Compose `hostname:` override no longer
   * hides the container from self-update. Returns the reason it refused, or
   * null when the context is ready.
   */
  private async detect(): Promise<SelfUpdateUnavailableCode | null> {
    const identity = SelfIdentityService.getInstance();
    let resolvedId: string | null = null;
    try {
      const state = await identity.ensureResolved();
      if (state === 'unresolved') {
        console.log('[SelfUpdate] Could not identify own container yet - will retry');
        return 'container_unidentified';
      }
      if (state === 'resolved') resolvedId = identity.getIdentity().containerId;
    } catch (error) {
      console.log('[SelfUpdate] Self identity probe failed - will retry:', (error as Error).message);
      return 'container_unidentified';
    }

    // Not in a container (dev / bare metal): keep the legacy HOSTNAME behaviour
    // so an environment that never resolves an identity still refuses the same way.
    const hostname = process.env.HOSTNAME;
    const target = resolvedId ?? hostname;
    if (!target) {
      console.log('[SelfUpdate] HOSTNAME not set - self-update unavailable (not running in Docker?)');
      return 'not_in_container';
    }

    let info: Awaited<ReturnType<ReturnType<ReturnType<typeof DockerController.prototype.getDocker>['getContainer']>['inspect']>>;
    try {
      const docker = DockerController.getInstance().getDocker();
      info = await docker.getContainer(target).inspect();
    } catch (error) {
      const e = error as { statusCode?: number; message?: string };
      if (e?.statusCode === 404) {
        console.log('[SelfUpdate] Own container not found - self-update unavailable');
        return resolvedId ? 'container_unidentified' : 'not_in_container';
      }
      console.log('[SelfUpdate] Could not inspect own container - will retry:', e?.message || String(error));
      return 'docker_unreachable';
    }

    const labels = info.Config?.Labels ?? {};
    const workingDir = labels['com.docker.compose.project.working_dir'];
    const configFiles = labels['com.docker.compose.project.config_files'];
    const serviceName = labels['com.docker.compose.service'];

    if (!workingDir || !configFiles || !serviceName) {
      console.log('[SelfUpdate] Container lacks Docker Compose labels - self-update unavailable');
      return 'not_compose_managed';
    }

    // Verify docker compose CLI is available inside the container.
    // execFileAsync (not Sync) so the parallel boot-task block in
    // bootstrap/startup.ts can actually run TrivyService and DockerEventManager
    // concurrently instead of waiting on a 5s blocking spawn here.
    try {
      await execFileAsync('docker', ['compose', 'version'], { timeout: 5000 });
    } catch {
      console.log('[SelfUpdate] docker compose CLI not available in container - will retry');
      return 'compose_cli_unavailable';
    }

    // Read the container's own image name for the legacy (no target) pull and
    // as a fallback ref. It is captured once here and can go stale if the
    // compose file is edited later, so update decisions resolve the compose
    // image fresh instead of trusting this value.
    const imageName = info.Config?.Image;
    if (!imageName) {
      console.log('[SelfUpdate] Could not determine container image name');
      return 'image_unknown';
    }

    // Collect all host bind mounts so the helper container can forward them.
    // This lets docker compose resolve env_file, configs, secrets, and any
    // other host-path references that live outside the compose working dir.
    const rawMounts = (info.Mounts ?? []) as DockerMount[];
    const hostBindMounts: HostMount[] = rawMounts
      .filter(m => m.Type === 'bind' && m.Source && m.Destination)
      .map(m => ({ source: m.Source, destination: m.Destination }));

    const dataDirHost = findDataDirHost(rawMounts);
    if (!dataDirHost) {
      console.log('[SelfUpdate] /app/data mount not found - update error recovery and compose repin will be unavailable');
    }

    this.composeContext = {
      workingDir, configFiles, serviceName, imageName, dataDirHost, hostBindMounts,
      // A tmpfs mount is listed under HostConfig.Tmpfs, not under Mounts.
      mountDestinations: [...rawMounts.map(m => m.Destination), ...Object.keys(info.HostConfig?.Tmpfs ?? {})].filter(Boolean),
      project: labels['com.docker.compose.project'] || null,
      runningImageId: typeof info.Image === 'string' && info.Image ? info.Image : null,
    };
    console.log(`[SelfUpdate] Ready - service="${serviceName}" image="${imageName}" in ${workingDir}`);
    return null;
  }

  /** Record a detection outcome and decide whether to keep retrying. */
  private applyDetection(code: SelfUpdateUnavailableCode | null): void {
    // A new detection may describe a different Compose project: drop what the last one read.
    this.pinCache = null;
    this.routineReadWarned = false;
    this.lastFullReadAt = 0;
    this.incompleteReads = 0;
    this.incompleteReadsAt = 0;
    if (code === null) {
      this.canSelfUpdate = true;
      this.unavailableCode = 'detecting';
      enableCapability('self-update');
      this.retryDelayMs = SELF_UPDATE_RETRY_INITIAL_MS;
      if (this.retryTimer) {
        clearTimeout(this.retryTimer);
        this.retryTimer = null;
      }

      // Warm the pin-info cache in the background for diagnostics and the first
      // status/meta read. This is never a source of truth for an update
      // decision, which always resolves fresh.
      void this.resolveComposeImage(true)
        .then(resolved => {
          if (resolved) console.log(`[SelfUpdate] Compose image pin: ${resolved.imageRef} (${resolved.pinKind})`);
        })
        .catch(() => { /* diagnostic only */ });

      // Surface any error from a previous failed update attempt (persisted by
      // the helper container) so the new process can report it to the user.
      this.recoverPreviousError();
      return;
    }

    this.canSelfUpdate = false;
    this.composeContext = null;
    this.unavailableCode = code;
    disableCapability('self-update');
    if (TRANSIENT_SELF_UPDATE_UNAVAILABLE_CODES.has(code)) {
      this.scheduleRetry();
    } else {
      // A permanent reason is final for this process; a timer armed by an
      // earlier transient result must not fire a probe that cannot change it.
      this.retryDelayMs = SELF_UPDATE_RETRY_INITIAL_MS;
      if (this.retryTimer) {
        clearTimeout(this.retryTimer);
        this.retryTimer = null;
      }
    }
  }

  /**
   * Arm the next detection attempt. Only a transient result schedules one, and
   * never while an endpoint replacement holds the Docker endpoint: that probe
   * would read a half-moved connection and could cache the wrong context.
   */
  private scheduleRetry(): void {
    if (this.stopped || this.canSelfUpdate || this.retryTimer) return;
    if (ImageOperationService.getInstance().isEndpointProviderPending()) {
      // Hold at the current backoff step: the endpoint is mid-replacement, so a
      // probe now would read a half-moved connection. Check again afterwards.
      this.armRetry(this.retryDelayMs, false);
      return;
    }
    const delay = this.retryDelayMs;
    this.armRetry(delay, true);
  }

  private armRetry(delayMs: number, growBackoff: boolean): void {
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      void this.retryDetection();
    }, delayMs);
    this.retryTimer.unref?.();
    if (growBackoff) this.retryDelayMs = nextSelfUpdateRetryDelay(delayMs);
  }

  private async retryDetection(): Promise<void> {
    if (this.stopped || this.canSelfUpdate) return;
    if (ImageOperationService.getInstance().isEndpointProviderPending()) {
      // Still claimed: check again after the current backoff step instead of
      // probing a half-moved Docker endpoint.
      this.scheduleRetry();
      return;
    }
    try {
      this.applyDetection(await this.detect());
    } catch (error) {
      // A retry must never take the process down, and an unexpected throw is
      // itself evidence of a transient probe failure. Keep retrying rather than
      // stranding the node on whatever it read last.
      console.warn('[SelfUpdate] Detection retry failed:', (error as Error).message);
      this.canSelfUpdate = false;
      this.composeContext = null;
      this.unavailableCode = 'detecting';
      disableCapability('self-update');
      this.scheduleRetry();
    }
  }

  isAvailable(): boolean {
    return this.canSelfUpdate;
  }

  /** Returns the error message from the last failed update attempt, or null. */
  getLastError(): string | null {
    return this.lastUpdateError;
  }

  /** Bounded code for the last failure, for the public meta endpoint; null when there is none. */
  getLastErrorCode(): string | null {
    if (!this.getLastError()) return null;
    return this.lastUpdateErrorCode ?? 'update_failed';
  }

  /** Records a failure reported after the helper ran (the endpoint replacement outcome). */
  recordUpdateFailure(message: string, code: string): void {
    this.lastUpdateError = message;
    this.lastUpdateErrorCode = code;
  }

  /** Register a one-shot listener for the helper container's execFile callback. */
  onceHelperExit(listener: (error: string | null) => void): void {
    if (this.pendingHelperExitError !== undefined) {
      const error = this.pendingHelperExitError;
      this.pendingHelperExitError = undefined;
      queueMicrotask(() => {
        try {
          listener(error);
        } catch (listenerError) {
          console.error('[SelfUpdate] Helper exit listener failed:', listenerError);
        }
      });
      return;
    }
    this.helperExitListeners.push(listener);
  }

  /** Clears the stored update error (call after reading it). */
  clearLastError(): void {
    this.lastUpdateError = null;
    this.lastUpdateErrorCode = null;
  }

  /**
   * Classify how this instance's compose image is pinned. Frequent status/meta
   * callers are served from a cache and start a container only after a first read
   * was attempted and while the cached classification is missing or partial (a
   * config file could not be read), on a backoff of 5 minutes up to a day;
   * `cacheOnly` never reads. Pass `{ fresh: true }` for update decisions so a live
   * compose edit is always reflected. Concurrent fresh callers share one read.
   * A fresh read that could not read every config file returns null, never the
   * classification of the files it did read: a file it missed can override the
   * image, so an update decision must not act on it (the cache keeps that partial
   * classification for routine callers). Returns null when self-update is
   * unavailable, or no read has classified the pin yet.
   */
  async getPinInfo(opts?: { fresh?: boolean; cacheOnly?: boolean }): Promise<PinInfo | null> {
    const resolved = await this.resolveComposeImage(opts?.fresh ?? false, opts?.cacheOnly ?? false);
    if (!resolved) return null;
    return { pinKind: resolved.pinKind, composeImageRef: resolved.imageRef, filePath: resolved.filePath };
  }

  /** Fresh compose image resolution for guarded image-channel operations. */
  async getResolvedComposeImageForUpdate(): Promise<ResolvedComposeImage | null> {
    return this.resolveComposeImage(true);
  }

  getComposeServiceName(): string | null {
    return this.composeContext?.serviceName ?? null;
  }

  getComposeProject(): string | null {
    return this.composeContext?.project ?? null;
  }

  /**
   * Preflight the route layer runs before responding, so a blocked update fails
   * fast with a 409 instead of returning 202 and stalling the reconnect overlay.
   * A missing target version is the legacy pull-current path and makes no repin
   * decision, but the route chose the hardened or community path from a fresh read
   * of the files, so it is refused when that read missed a file. A digest/unknown
   * pin (or a compose file that cannot be read in full) is blocked.
   */
  async canSelfUpdateTarget(targetVersion?: string): Promise<SelfUpdatePreflight> {
    if (!this.canSelfUpdate) {
      return { ok: false, reason: 'Self-update is unavailable on this instance.' };
    }
    if (!targetVersion) {
      const read = await this.startCoalescedFullRead();
      return read?.partial ? { ok: false, reason: UPDATE_READ_FAILED_REASON } : { ok: true };
    }
    const info = await this.getPinInfo({ fresh: true });
    if (!info) return { ok: false, reason: UPDATE_READ_FAILED_REASON };
    if (isRepinBlocked(info.pinKind)) {
      return { ok: false, reason: UPDATE_BLOCKED_REASON };
    }
    return { ok: true };
  }

  /**
   * Resolve the compose-declared service image. A fresh read always reads the
   * current files (directly when a mount exposes them, otherwise through the
   * helper) and refreshes the cache; it returns null when any file could not be
   * read, and callers that arrive while a read runs share the one read queued
   * after it. A routine read serves the cache: once it is
   * older than the TTL it is re-read directly, and only when every file can be
   * read directly. A routine read starts the helper only while the cache is
   * missing or partial, after a first read was attempted and no more often than
   * `incompleteReadRetryMs` allows; with a partial classification in hand it
   * answers from it and reads in the background. Returns null when nothing is
   * classified.
   */
  private async resolveComposeImage(fresh: boolean, cacheOnly = false): Promise<ResolvedComposeImage | null> {
    if (!this.composeContext) return null;
    if (fresh) {
      const read = await this.startCoalescedFullRead();
      return read && !read.partial ? read.info : null;
    }
    const cache = this.pinCache;
    if (cache && !cache.partial) {
      const expired = Date.now() - cache.checkedAt >= PIN_CACHE_TTL_MS;
      if (cacheOnly || !expired || cache.needsHelper) return cache.info;
      const read = await this.readComposeImage(false);
      return read ? read.info : cache.info;
    }
    if (cacheOnly) return cache?.info ?? null;
    // A partial cache that classified something answers at once; the retry runs
    // in the background so a status request or monitor tick never waits on a
    // helper container. With nothing classified there is no answer to give yet,
    // so the caller waits for the read.
    const background = cache?.info != null;
    if (this.pinInflight) {
      if (background) return cache.info;
      await this.pinInflight;
      return this.pinCache?.info ?? null;
    }
    const sinceLastRead = Date.now() - this.lastFullReadAt;
    if (this.lastFullReadAt === 0 || sinceLastRead < this.incompleteReadRetryMs()) return cache?.info ?? null;
    const read = this.startFullRead();
    if (background) {
      read.catch(error => console.warn('[SelfUpdate] Background Compose image pin read failed:', sanitizeForLog((error as Error).message)));
      return cache.info;
    }
    await read;
    return this.pinCache?.info ?? null;
  }

  /** Delay before a routine caller starts the full read again after consecutive incomplete reads. */
  private incompleteReadRetryMs(): number {
    return Math.min(PIN_INCOMPLETE_RETRY_BASE_MS * 2 ** Math.max(0, this.incompleteReads - 1), PIN_INCOMPLETE_RETRY_MAX_MS);
  }

  /** A read that may start the helper, tracked so routine callers wait for it
   *  instead of starting their own. */
  private startFullRead(): Promise<ComposeRead | null> {
    const read = this.readComposeImage(true).finally(() => {
      if (this.pinInflight === read) this.pinInflight = null;
    });
    this.pinInflight = read;
    return read;
  }

  /**
   * A full read for a fresh caller. While one runs, every fresh caller that
   * arrives shares a single read queued behind it, which starts after they have
   * all joined and so sees any edit made before them; callers that arrive once that
   * read has begun queue the next one. Starting one helper per caller would pile
   * containers onto the Docker host.
   */
  private startCoalescedFullRead(): Promise<ComposeRead | null> {
    if (this.freshQueued) return this.freshQueued;
    const running = this.pinInflight;
    if (!running) return this.startFullRead();
    const queued = running.catch(() => undefined).then(() => {
      this.freshQueued = null;
      return this.startFullRead();
    });
    this.freshQueued = queued;
    return queued;
  }

  /**
   * Read every config file and classify the image. A routine read (no helper)
   * returns null, keeping the cache, when a file cannot be read directly, and
   * records the attempt in `checkedAt` so it is not repeated on every tick. A read
   * that got every file is cached. A read that missed a file caches what it did
   * read as partial, but only when nothing better is cached: it never replaces a
   * complete entry, and never replaces a partial entry that classified an image
   * with one that classified none. A complete read replaces a partial entry
   * whenever it started; no other read replaces an entry that a read started
   * later wrote. The result's `partial` is true when a file could not be read:
   * fresh callers treat that as no answer.
   */
  private async readComposeImage(allowHelper: boolean): Promise<ComposeRead | null> {
    const ctx = this.composeContext;
    if (!ctx) return { info: null, partial: false };
    const startedAt = Date.now();
    if (allowHelper) this.lastFullReadAt = startedAt;
    const files: { filePath: string; content: string }[] = [];
    const unread: string[] = [];
    let needsHelper = false;
    for (const raw of ctx.configFiles.split(',')) {
      const filePath = raw.trim();
      if (!filePath) continue;
      const direct = await this.readConfigFileDirect(filePath, ctx.hostBindMounts, ctx.mountDestinations);
      if (direct.kind === 'uncovered') needsHelper = true;
      let content = direct.kind === 'read' ? direct.content : null;
      if (content === null && allowHelper) content = await this.readConfigFileViaHelper(filePath, ctx);
      if (content !== null) {
        files.push({ filePath, content });
      } else if (allowHelper) {
        unread.push(filePath);
      } else {
        this.noteFailedRoutineRead(startedAt, filePath, direct.kind === 'failed' ? direct.reason : 'not readable directly');
        return null;
      }
    }
    const info = resolveServiceImageFromContents(files, ctx.serviceName);
    const partial = unread.length > 0;
    const cache = this.pinCache;
    const newest = startedAt >= this.incompleteReadsAt;
    if (newest) this.incompleteReadsAt = startedAt;
    if (partial) {
      if (newest) this.incompleteReads += 1;
      console.warn(`[SelfUpdate] Could not read Compose config file(s) ${sanitizeForLog(unread.join(', '))}; the files that were read set the cached pin only when no better one is cached. While the cached pin is partial, routine checks read the files again with a growing delay.`);
    } else if (newest || cache?.partial) {
      // A complete read ends the retries even when a partial read that started later finished first.
      this.incompleteReads = 0;
    }
    // A complete read replaces a partial entry whenever it started; otherwise a read replaces only an entry an earlier read wrote.
    const replaces = !cache
      || (cache.partial && !partial)
      || (cache.at <= startedAt && (!partial || (cache.partial && (info !== null || cache.info === null))));
    if (replaces) {
      this.pinCache = { info, at: startedAt, checkedAt: startedAt, needsHelper, partial };
      if (!partial) this.routineReadWarned = false;
    }
    return { info, partial };
  }

  /** A routine read could not read a file directly: keep the cache, retry after the TTL, log once. */
  private noteFailedRoutineRead(startedAt: number, filePath: string, reason: string): void {
    if (this.pinCache) this.pinCache.checkedAt = Math.max(this.pinCache.checkedAt, startedAt);
    if (this.routineReadWarned) return;
    this.routineReadWarned = true;
    console.warn(`[SelfUpdate] Could not re-read ${sanitizeForLog(filePath)} directly (${sanitizeForLog(reason)}); keeping the last known image pin until it can be read.`);
  }

  /** Read a config file through one of Sencho's own bind mounts. A single-file
   *  mount is uncovered: it keeps showing the old file after an editor replaces
   *  it, so only a mounted folder is trusted. So is a path another mount covers,
   *  directly, through a symlink, or by being mounted over the folder's own root;
   *  and so is a path that passes an absolute symlink (or one that leaves the
   *  mount) when the folder is mounted at a different path than on the host.
   *  Other mounts are located from the live mount list (the runtime resolves a
   *  symlink in a destination, `/apps/current/sencho` is mounted at
   *  `/apps/v2/sencho`, while Docker records it as written), with the recorded
   *  destinations resolved instead where that list cannot be read. */
  private async readConfigFileDirect(
    filePath: string,
    mounts: ReadonlyArray<HostMount>,
    mountDestinations: ReadonlyArray<string>,
  ): Promise<DirectRead> {
    const mapped = mapHostPathToContainerPath(filePath, mounts, mountDestinations);
    if (!mapped) return { kind: 'uncovered' };
    try {
      const [real, root, view] = await Promise.all([
        fs.promises.realpath(mapped.containerPath),
        fs.promises.realpath(mapped.mountDestination),
        resolveMountDestinations(mountDestinations),
      ]);
      if (!isSameOrChildPath(real, root)) return { kind: 'uncovered' };
      // A symlink inside the mount can lead into another mount's folder, which
      // holds a file the host path does not name; so can a nested mount whose
      // recorded destination runs through a symlink, and one mounted over the
      // mount's own root, on it or on a parent path, after it.
      if (isShadowedByDeeperMount(real, root, view.destinations) || view.hides(root)) return { kind: 'uncovered' };
      const sameTree = path.posix.normalize(filePath) === mapped.containerPath;
      if (!sameTree && await crossesAbsoluteSymlink(mapped.mountDestination, mapped.containerPath)) return { kind: 'uncovered' };
      if (!(await fs.promises.stat(root)).isDirectory()) return { kind: 'uncovered' };
      const content = await this.readPlainFile(real);
      return content === null ? { kind: 'uncovered' } : { kind: 'read', content };
    } catch (error) {
      if (isDebugEnabled()) console.debug('[SelfUpdate:debug] Direct compose read failed', filePath, (error as Error).message);
      return { kind: 'failed', reason: (error as NodeJS.ErrnoException).code ?? (error as Error).message };
    }
  }

  /**
   * Read a plain file within the size limit, or null when the open file is not a
   * regular file or is over the limit. The file is opened first and checked
   * through the open handle, so the file that passed the check is the file that is
   * read. The open itself throws when the path cannot be opened (a symlink swapped
   * in after the path was resolved fails it with ELOOP; a missing file or a
   * permission error fail it too), which the caller reports as a failed read. A
   * FIFO opens without waiting for a writer.
   */
  private async readPlainFile(file: string): Promise<string | null> {
    const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
    const handle = await fs.promises.open(file, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size > COMPOSE_READ_MAX_BYTES) return null;
      const content = await handle.readFile('utf8');
      return content.length > COMPOSE_READ_MAX_BYTES ? null : content;
    } finally {
      // A failed close of a read-only handle must not discard what was read.
      await handle.close().catch(error => {
        if (isDebugEnabled()) console.debug('[SelfUpdate:debug] Closing the compose file failed', (error as Error).message);
      });
    }
  }

  /** Read a config file from the host through a throwaway cat container. */
  private async readConfigFileViaHelper(filePath: string, ctx: ComposeContext): Promise<string | null> {
    try {
      const { stdout } = await execFileAsync('docker', buildComposeReadArgs(ctx.workingDir, ctx.imageName, filePath), {
        env: this.buildEnv(),
        timeout: 30_000,
        maxBuffer: COMPOSE_READ_MAX_BYTES,
      });
      return stdout;
    } catch (error) {
      if (isDebugEnabled()) console.debug('[SelfUpdate:debug] Could not read compose file', filePath, (error as Error).message);
      return null;
    }
  }

  private buildEnv(): NodeJS.ProcessEnv {
    return { ...process.env, PATH: process.env.PATH || '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin' };
  }

  /** Surfaces any error the helper container persisted before the previous
   *  gateway process died, then deletes the file. */
  private recoverPreviousError(): void {
    try {
      const content = fs.readFileSync(UPDATE_ERROR_FILE, 'utf8').trim();
      if (content) {
        this.lastUpdateError = content;
        console.error('[SelfUpdate] Recovered error from previous update attempt:', content);
      }
      fs.unlinkSync(UPDATE_ERROR_FILE);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        console.error('[SelfUpdate] Failed to recover previous update error:', (error as Error).message);
      }
    }
  }

  /**
   * Pull the target image, then (for a semver pin) rewrite the compose tag and
   * recreate. Pull happens BEFORE any compose mutation, so a failed pull leaves
   * the compose file untouched. `targetVersion` comes from the Fleet compare
   * target; when omitted this keeps the legacy behavior of pulling the running
   * image and recreating from the on-disk compose.
   */
  async triggerUpdate(options?: {
    targetVersion?: string;
    targetImageRef?: string;
    dockerConfigPath?: string;
    successMarkerFile?: string;
    successMarkerContent?: string;
    /** Also recreate the Docker endpoint provider, through the replacement helper. */
    endpointProvider?: EndpointProviderRequest;
  }): Promise<void> {
    if (!this.composeContext) return;
    const env = {
      ...this.buildEnv(),
      ...(options?.dockerConfigPath ? { DOCKER_CONFIG: options.dockerConfigPath } : {}),
    };
    this.clearLastError();
    this.pendingHelperExitError = undefined;

    try { fs.unlinkSync(UPDATE_ERROR_FILE); } catch { /* absent is the steady state */ }
    try { fs.unlinkSync(STAGED_PATCH_FILE); } catch { /* absent is the steady state */ }

    const { imageName, serviceName, dataDirHost } = this.composeContext;
    const targetVersion = options?.targetVersion;
    const targetImageRef = options?.targetImageRef;

    let pullRef = imageName;
    let repin: { resolved: ResolvedComposeImage; ref: string } | null = null;

    if (targetVersion || targetImageRef) {
      const resolved = await this.resolveComposeImage(true);
      const pinKind = resolved?.pinKind ?? 'unknown';
      // Defense in depth: the route preflight already rejected these, but the
      // compose file could change between preflight and this last-breath call.
      if (!resolved || (!targetImageRef && isRepinBlocked(pinKind))) {
        this.lastUpdateError = resolved ? UPDATE_BLOCKED_REASON : UPDATE_READ_FAILED_REASON;
        console.error('[SelfUpdate] Update blocked:', this.lastUpdateError);
        return;
      }
      pullRef = targetImageRef ?? (pinKind === 'semver'
        ? buildTargetImageRef(resolved.imageRef, targetVersion!)
        : resolved.imageRef);
      if (!isValidImageRef(pullRef)) {
        this.lastUpdateError = 'Aborting update: the computed image reference is invalid.';
        console.error('[SelfUpdate] Update blocked:', this.lastUpdateError, pullRef);
        return;
      }
      if (pinKind === 'semver' || targetImageRef) {
        if (!dataDirHost) {
          this.lastUpdateError =
            'Cannot rewrite the pinned compose image: the data directory needed for the update handoff is not mounted. Change the image tag manually and update again.';
          console.error('[SelfUpdate] Repin blocked:', this.lastUpdateError);
          return;
        }
        repin = { resolved, ref: pullRef };
      }
    }

    // Pull FIRST so the compose file is never mutated for an image we could not
    // fetch. A sync execFileSync would block the event loop and let the overlay
    // see a false "online" between the pull finishing and the restart.
    const debug = isDebugEnabled();
    const pullStart = Date.now();
    console.log(`[SelfUpdate] Pulling image: ${pullRef}...`);
    if (debug) console.debug('[SelfUpdate:debug] Pull context:', { targetVersion: targetVersion ?? null, repin: !!repin });
    try {
      await execFileAsync('docker', ['pull', pullRef], { env, timeout: SELF_UPDATE_PULL_TIMEOUT_MS });
      if (debug) console.debug('[SelfUpdate:debug] Pull completed in', Math.round((Date.now() - pullStart) / 1000) + 's');
    } catch (error) {
      const stderr = (error as { stderr?: Buffer | string })?.stderr?.toString().trim();
      this.lastUpdateError = await this.pullFailureText() ?? (stderr || (error as Error).message);
      console.error('[SelfUpdate] Pull failed:', this.lastUpdateError);
      return;
    }

    // Rewrite the pinned tag only after a confirmed pull (semver only). The
    // rewrite is staged under /app/data; the helper copies it onto the host
    // compose file just before recreate.
    let composeCopy: ComposeCopy | undefined;
    if (repin) {
      try {
        const patched = patchComposeServiceImage(repin.resolved.fileContent, serviceName, repin.ref);
        fs.writeFileSync(STAGED_PATCH_FILE, patched, 'utf8');
        composeCopy = { stagedPath: STAGED_PATCH_FILE, targetPath: repin.resolved.filePath };
        console.log(`[SelfUpdate] Repinning "${serviceName}" image to ${repin.ref}`);
      } catch (error) {
        this.lastUpdateError =
          `Pulled ${repin.ref} but could not rewrite the compose image tag (${(error as Error).message}). Change the tag manually and update again.`;
        console.error('[SelfUpdate] Repin failed:', this.lastUpdateError);
        return;
      }
    }

    if (options?.endpointProvider) {
      await this.runEndpointProviderReplacement(env, options.endpointProvider, 'update', composeCopy ?? null);
      return;
    }
    await this.spawnHelper(env, this.helperEnvKeys(env), composeCopy, options?.successMarkerFile, options?.successMarkerContent);
  }

  /**
   * Recreate the Sencho service from the exact current on-disk Compose project
   * without pulling or rewriting the image reference. Used by Fleet "Reapply
   * configuration". Validates the authored compose via a throwaway helper
   * before the last-breath recreate so invalid config fails before shutdown.
   */
  async triggerComposeReapply(options?: {
    successMarkerFile?: string;
    successMarkerContent?: string;
    /** Also recreate the Docker endpoint provider, through the replacement helper. */
    endpointProvider?: EndpointProviderRequest;
  }): Promise<void> {
    if (!this.composeContext) return;
    const env = this.buildEnv();
    this.clearLastError();
    this.pendingHelperExitError = undefined;

    try { fs.unlinkSync(UPDATE_ERROR_FILE); } catch { /* absent is the steady state */ }
    try { fs.unlinkSync(STAGED_PATCH_FILE); } catch { /* absent is the steady state */ }

    const { workingDir, configFiles, imageName, hostBindMounts } = this.composeContext;
    // The validation helper must interpolate the authored project with the same
    // process values the staging and replacement helpers receive. Otherwise a
    // required variable is refused before anything runs, and a defaulted one is
    // validated against a different effective configuration.
    const envKeys = this.helperEnvKeys(env);
    console.log('[SelfUpdate] Validating compose configuration before reapply...');
    try {
      await execFileAsync(
        'docker',
        buildComposeConfigValidateArgs({
          workingDir, imageName, hostBindMounts, configFiles, envKeys,
          project: this.composeContext.project,
        }),
        { env, timeout: 60_000, maxBuffer: 10 * 1024 * 1024 },
      );
    } catch (error) {
      const stderr = (error as { stderr?: Buffer | string })?.stderr?.toString().trim();
      const stdout = (error as { stdout?: Buffer | string })?.stdout?.toString().trim();
      const detail = await this.composeFailureText()
        ?? (stderr || stdout || (error as Error).message || 'Compose configuration validation failed.');
      if (options?.endpointProvider) {
        this.refuseEndpointProviderReplacement(`Nothing was stopped. ${detail}`);
      } else {
        this.lastUpdateError = detail;
        console.error('[SelfUpdate] Compose reapply validation failed:', this.lastUpdateError);
      }
      return;
    }

    // No Sencho pull and no compose rewrite: the authored image ref is authoritative.
    // Skip dangling-image prune (nothing was pulled).
    if (options?.endpointProvider) {
      await this.runEndpointProviderReplacement(env, options.endpointProvider, 'reapply', null);
      return;
    }
    await this.spawnHelper(env, envKeys, undefined, options?.successMarkerFile, options?.successMarkerContent, false);
  }

  /** Whether Update and Reapply can also recreate the container carrying this node's Docker API. */
  async getEndpointProviderOption(): Promise<EndpointProviderOption> {
    const result = await this.resolveReplaceableProvider();
    if ('state' in result) return result;
    return {
      state: 'available',
      service: result.provider.service,
      containerName: result.provider.containerName,
      project: result.provider.project,
      // This build can recreate the endpoint on its own; the flag lets the hub
      // withhold the option from nodes that cannot.
      providerOnly: true,
    };
  }

  /**
   * The endpoint provider, when it can be replaced from here. It must be a
   * service of Sencho's own Compose project (an unrelated proxy is not
   * Sencho's to recreate), mount the host Docker socket the helper will use,
   * and the data directory must be mounted for the helper's handoff files.
   */
  private async resolveReplaceableProvider(): Promise<ReplaceableProvider | Exclude<EndpointProviderOption, { state: 'available' }>> {
    let resolved;
    try {
      resolved = await resolveDockerEndpointProvider();
    } catch (error) {
      return { state: 'unavailable', service: null, reason: `Sencho could not identify the container carrying its Docker connection (${getErrorMessage(error, 'lookup failed')}).` };
    }
    if (resolved.state === 'none') return { state: 'none' };
    if (resolved.state === 'unresolved') return { state: 'unavailable', service: null, reason: resolved.reason };
    const provider = resolved.provider;
    const name = provider.service ?? provider.containerName;
    const unavailable = (reason: string) => ({ state: 'unavailable' as const, service: provider.service, reason });
    const ctx = this.composeContext;
    if (!this.canSelfUpdate || !ctx) return unavailable('Self-update is unavailable on this instance.');
    if (!provider.service || !provider.project || provider.project !== ctx.project || provider.workingDir !== ctx.workingDir) {
      return unavailable(`"${name}" carries Sencho's Docker connection but is not a service of Sencho's own Compose project, so Update and Reapply cannot recreate it. Recreate it from its own project on the host.`);
    }
    if (provider.service === ctx.serviceName) return unavailable('The Docker endpoint resolves to Sencho itself.');
    if (!provider.socketBindSource || !provider.socketBindSource.startsWith('/')) {
      return unavailable(`"${name}" does not bind-mount the host Docker socket, so the replacement helper has no direct Docker connection to use while it is recreated.`);
    }
    if (!ctx.dataDirHost) return unavailable('The Sencho data directory is not mounted, so the replacement helper cannot report its outcome.');
    if (!ctx.runningImageId) return unavailable('Sencho could not determine the image it is running.');
    return { provider: { ...provider, service: provider.service, socketBindSource: provider.socketBindSource } };
  }

  /** Records a pre-cutover refusal with a bounded code for /api/meta. */
  private refuseEndpointProviderReplacement(message: string): void {
    this.lastUpdateError = message;
    // A bounded code for /api/meta: Fleet cannot safely receive the free text,
    // but it must not reduce every pre-cutover refusal to "update_failed".
    this.lastUpdateErrorCode = 'endpoint_provider_refused';
    console.error('[SelfUpdate] Docker endpoint replacement refused:', message);
  }

  /**
   * Environment keys Docker copies from this process into the helper, so
   * Compose interpolation sees the same values Sencho would. The values stay in
   * the CLI's environment and never reach the command line. Runtime-only keys
   * are left out so the helper keeps its image defaults, and the project name
   * and files stay the ones in the plan.
   */
  private helperEnvKeys(env: NodeJS.ProcessEnv): string[] {
    const runtimeOnly = new Set([
      'HOME', 'PATH', 'HOSTNAME', 'PWD', 'SHLVL', '_', 'TERM',
      'DOCKER_HOST', 'DOCKER_CONFIG', 'SENCHO_HANDOFF_UID', 'SENCHO_HANDOFF_GID',
      'COMPOSE_FILE', 'COMPOSE_PROJECT_NAME',
    ]);
    return Object.entries(env)
      .filter(([key, value]) => !runtimeOnly.has(key)
        && /^[A-Za-z_][A-Za-z0-9_]*$/.test(key)
        && typeof value === 'string')
      .map(([key]) => key);
  }

  /**
   * Stage, then hand over to the detached replacement helper. Every refusal
   * lands in lastUpdateError before anything stops. After a successful spawn
   * the helper's outcome file is the only verdict (ImageOperationService
   * watches it). A `stack`-scope replacement recreates this process part way
   * through; a `provider`-scope one leaves it running to answer the helper.
   */
  private async runEndpointProviderReplacement(
    env: NodeJS.ProcessEnv,
    request: EndpointProviderRequest,
    mode: ProviderReplaceMode,
    composeCopy: ComposeCopy | null,
  ): Promise<void> {
    const ctx = this.composeContext;
    const replaceable = await this.resolveReplaceableProvider();
    if (!ctx || 'state' in replaceable) {
      this.refuseEndpointProviderReplacement('state' in replaceable && replaceable.state === 'unavailable'
        ? replaceable.reason
        : 'Sencho no longer reaches Docker through a container, so there is no Docker endpoint to recreate.');
      return;
    }
    const { provider } = replaceable;
    if (provider.service !== request.service) {
      this.refuseEndpointProviderReplacement(`The Docker endpoint changed from "${request.service}" to "${provider.service}" since the operation started. Run it again.`);
      return;
    }
    if (request.scope === 'provider' && mode === 'update') {
      this.refuseEndpointProviderReplacement('An image update recreates Sencho, so it cannot replace only the Docker endpoint. Use Reapply.');
      return;
    }
    const refusal = await this.providerRefusal(env, this.helperEnvKeys(env), ctx.project, [provider.service, ctx.serviceName]);
    if (refusal !== null) {
      this.refuseEndpointProviderReplacement(`Nothing was stopped. ${refusal}`);
      return;
    }
    const plan: ProviderReplacePlan = {
      schemaVersion: 1,
      operationId: request.operationId,
      mode,
      scope: request.scope,
      project: ctx.project!,
      workingDir: ctx.workingDir,
      configFiles: ctx.configFiles.split(',').map(file => file.trim()).filter(Boolean),
      providerService: provider.service,
      senchoService: ctx.serviceName,
      providerContainerId: provider.containerId,
      composeCopy,
      pruneOnUpdate: mode === 'update' && DatabaseService.getInstance().getGlobalSettings()['prune_on_update'] === '1',
      providerReadySeconds: PROVIDER_READY_SECONDS,
      ackSeconds: PROVIDER_ACK_SECONDS,
      composeFailureText: await this.composeFailureText(),
      pullFailureText: await this.pullFailureText(),
    };

    try {
      fs.mkdirSync(request.handoffDir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(request.planFile, JSON.stringify(plan), { mode: 0o600 });
    } catch (error) {
      this.refuseEndpointProviderReplacement(`Could not write the replacement plan to the data directory (${getErrorMessage(error, 'write failed')}).`);
      return;
    }

    const helperInput = {
      operationId: request.operationId,
      socketSource: provider.socketBindSource,
      workingDir: ctx.workingDir,
      dataDirHost: ctx.dataDirHost!,
      hostBindMounts: ctx.hostBindMounts,
      imageId: ctx.runningImageId!,
      composeWritable: composeCopy !== null,
      envKeys: this.helperEnvKeys(env),
      // The helper runs as root; the app may run as SENCHO_USER, so its
      // marker and outcome files must be handed back to this process's uid.
      handoffOwner: processHandoffOwner(),
    };

    console.log(`[SelfUpdate] Staging replacement of the Docker endpoint "${provider.service}"...`);
    let staged: StageResult;
    try {
      const { stdout } = await execFileAsync('docker', buildEndpointProviderHelperArgs({ ...helperInput, mode: 'stage', composeWritable: false }), {
        env, timeout: ENDPOINT_PROVIDER_STAGE_TIMEOUT_MS, maxBuffer: 10 * 1024 * 1024,
      });
      staged = parseStageResult(stdout);
    } catch (error) {
      const stdout = (error as { stdout?: Buffer | string })?.stdout?.toString() ?? '';
      const stderr = (error as { stderr?: Buffer | string })?.stderr?.toString().trim();
      const parsed = parseStageResult(stdout);
      staged = parsed.ok
        ? { ok: false, message: stderr || getErrorMessage(error, 'The staging helper failed.') }
        : (parsed.message === STAGE_UNREADABLE && stderr ? { ok: false, message: stderr } : parsed);
    }
    if (!staged.ok) {
      this.refuseEndpointProviderReplacement(`Nothing was stopped. ${staged.message}`);
      return;
    }
    console.log(`[SelfUpdate] Staged ${staged.providerImage} for "${provider.service}" (previous image ${staged.previousImageId}); spawning the replacement helper (last breath)`);

    const helperName = endpointProviderHelperName(request.operationId);
    let createError: unknown = null;
    try {
      await execFileAsync('docker', buildEndpointProviderHelperArgs({ ...helperInput, mode: 'replace' }), { env, timeout: 60_000 });
    } catch (error) {
      createError = error;
      // `docker create` does not start anything. If it made the container before
      // its answer was lost, that container is still inert. Only a reliable
      // "no such container" lets the claim go; otherwise the start below (or
      // the outcome watcher) decides.
      const state = await this.replacementHelperState(helperName, env);
      if (state === 'absent') {
        this.refuseReplacementHelperStart(createError);
        return;
      }
      console.warn(
        '[SelfUpdate] The replacement helper create was not confirmed; inspecting its container:',
        getErrorMessage(error, 'docker create failed'),
      );
    }
    try {
      await execFileAsync('docker', ['start', helperName], { env, timeout: 30_000 });
    } catch (error) {
      // A container that is still `created` never ran, so it cannot have
      // mutated the endpoint. Anything else may be running: the watcher decides.
      const state = await this.replacementHelperState(helperName, env);
      if (state === 'created') {
        // Only a confirmed removal makes "nothing was stopped" true. If the
        // removal fails, a start may still be in flight; keep the claim and let
        // the outcome watcher decide instead of releasing it under a helper.
        try {
          await execFileAsync('docker', ['rm', '-f', helperName], { env, timeout: 15_000 });
        } catch (removeError) {
          console.warn(
            '[SelfUpdate] The replacement helper could not be removed after a failed start; waiting for its outcome:',
            getErrorMessage(removeError, 'docker rm failed'),
          );
          return;
        }
        this.refuseReplacementHelperStart(error);
        return;
      }
      console.warn(
        '[SelfUpdate] The replacement helper start was not confirmed; waiting for its outcome:',
        getErrorMessage(error, 'docker start failed'),
      );
    }
  }

  /** Records a helper that provably never ran as a pre-cutover refusal. */
  private refuseReplacementHelperStart(error: unknown): void {
    const stderr = (error as { stderr?: Buffer | string })?.stderr?.toString().trim();
    this.refuseEndpointProviderReplacement(
      `Nothing was stopped. The replacement helper could not start: ${stderr || getErrorMessage(error, 'docker create failed')}`,
    );
  }

  /**
   * The helper container's state by its deterministic name, or `absent` when
   * Docker says it does not exist. `unknown` is never treated as a refusal.
   */
  private async replacementHelperState(name: string, env: NodeJS.ProcessEnv): Promise<string> {
    try {
      const { stdout } = await execFileAsync('docker', [
        'inspect', '--format', '{{.State.Status}}', name,
      ], { env, timeout: 15_000, maxBuffer: 1024 * 1024 });
      return stdout.trim() || 'unknown';
    } catch (error) {
      const stderr = (error as { stderr?: Buffer | string })?.stderr?.toString() ?? '';
      if (/no such (object|container)/i.test(stderr) || /not found/i.test(stderr)) return 'absent';
      console.warn('[SelfUpdate] Could not read the replacement helper state:', getErrorMessage(error, 'docker inspect failed'));
      return 'unknown';
    }
  }

  /** The stacks that Sencho's own project can be, by its folder, the stack folder around it, and its name. */
  private async ownStackNames(nodeId: number): Promise<Set<string>> {
    const { project, workingDir } = this.composeContext!;
    const { stackOfContainer } = await import('./shownRuntimeLabels');
    const stackName = stackOfContainer({ 'com.docker.compose.project.working_dir': workingDir }, nodeId);
    return new Set([path.basename(workingDir), ...(stackName ? [stackName] : []), ...(project ? [project] : [])]);
  }

  /** Whether Sencho's own project is from Git. True when it cannot be looked up. */
  private async isOwnProjectFromGit(): Promise<boolean> {
    try {
      const nodeId = NodeRegistry.getInstance().getLocalNodeId();
      if (nodeId === null) return true;
      for (const stackName of await this.ownStackNames(nodeId)) {
        if (await isGitProject(stackName, nodeId)) return true;
      }
      return false;
    } catch (error) {
      console.warn('[SelfUpdate] Could not look up the project that runs Sencho:', getErrorMessage(error, 'unknown'));
      return true;
    }
  }

  /**
   * Why a helper container must not run Compose on Sencho's own project, or null
   * when it can: Compose would run a program that a project from Git names. The
   * model is read in a container like the helper, with its files and variables,
   * first with every profile. `project` is the name the helper passes, if any.
   */
  private async providerRefusal(
    env: NodeJS.ProcessEnv,
    envKeys: ReadonlyArray<string>,
    project: string | null,
    services: ReadonlyArray<string>,
  ): Promise<string | null> {
    if (!await this.isOwnProjectFromGit()) return null;
    const { workingDir, configFiles, imageName, hostBindMounts } = this.composeContext!;
    for (const model of [{ allProfiles: true, services: [] }, { allProfiles: false, services }]) {
      try {
        const { stdout } = await execFileAsync(
          'docker',
          buildComposeConfigValidateArgs({ workingDir, imageName, hostBindMounts, configFiles, envKeys, project, model }),
          { env, timeout: 60_000, maxBuffer: 10 * 1024 * 1024 },
        );
        const hasProvider = modelHasProvider(stdout);
        if (hasProvider !== null) return hasProvider ? PROVIDER_REFUSAL : null;
      } catch {
        // The message can quote a file that the project names.
        console.warn('[SelfUpdate] Docker Compose did not write the model of the project that runs Sencho');
      }
    }
    return OWN_PROJECT_UNREAD_REFUSAL;
  }

  /**
   * What to say when Compose fails for Sencho's own project, or undefined when
   * its message can be shown: it can quote a file that the project names, and
   * for a project from Git Sencho does not repeat it. That project is on the
   * local node, which is not always the default one. When it cannot be looked
   * up, the message is left out.
   */
  private composeFailureText(): Promise<string | undefined> {
    return this.ownProjectFailureText(namesQuotableFile);
  }

  /**
   * The same for a failed image pull. Its message names only the image, which
   * can come from outside the repository when Sencho cannot read the project.
   * After a correction it can still be the image that Sencho runs from.
   */
  private pullFailureText(): Promise<string | undefined> {
    return this.ownProjectFailureText(hidesPulls);
  }

  /** The general message when `leavesOut` says so of Sencho's own project, or when that cannot be told. */
  private async ownProjectFailureText(leavesOut: (stackName: string, nodeId: number) => Promise<boolean>): Promise<string | undefined> {
    try {
      const nodeId = NodeRegistry.getInstance().getLocalNodeId();
      if (nodeId === null) return OWN_PROJECT_FAILURE;
      for (const stackName of await this.ownStackNames(nodeId)) {
        if (await leavesOut(stackName, nodeId)) return OWN_PROJECT_FAILURE;
      }
      return undefined;
    } catch (error) {
      console.warn('[SelfUpdate] Could not look up the project that runs Sencho:', getErrorMessage(error, 'unknown'));
      return OWN_PROJECT_FAILURE;
    }
  }

  /**
   * Spawn the "last breath" helper container that recreates Sencho (and, when a
   * repin is staged, copies the rewritten compose file onto the host first).
   * Runs attached (no -d): if the recreate fails before it kills us, execFile's
   * callback receives the helper's exit code and stderr directly.
   */
  private async spawnHelper(
    env: NodeJS.ProcessEnv,
    envKeys: ReadonlyArray<string>,
    composeCopy?: ComposeCopy,
    successMarkerFile?: string,
    successMarkerContent?: string,
    pruneOnUpdateOverride?: boolean,
  ): Promise<void> {
    if (!this.composeContext) return;
    const refusal = await this.providerRefusal(env, envKeys, null, [this.composeContext.serviceName]);
    if (refusal !== null) {
      this.lastUpdateError = refusal;
      console.error('[SelfUpdate] Update refused:', refusal);
      return;
    }
    const composeFailureText = await this.composeFailureText();
    const { workingDir, configFiles, serviceName, imageName, dataDirHost, hostBindMounts } = this.composeContext;

    console.log('[SelfUpdate] Spawning updater container... (last breath)');
    if (isDebugEnabled()) console.debug('[SelfUpdate:debug] Helper context:', { workingDir, serviceName, dataDirHost, repin: !!composeCopy, mountCount: hostBindMounts.length });
    const fFlags = configFiles.split(',').flatMap(f => ['-f', f.trim()]);

    // On failure, persist exit code + stderr to UPDATE_ERROR_FILE (host-mounted)
    // so the NEW gateway can read it after restart if we die mid-execution.
    // Opt-out (default ON): after a clean recreate, prune the dangling image
    // layers the pull orphaned. Read fresh so this node honors its own setting.
    const stderrTmp = '/tmp/_sencho_err';
    const pruneOnUpdate = pruneOnUpdateOverride ?? (
      DatabaseService.getInstance().getGlobalSettings()['prune_on_update'] === '1'
    );
    const composeCmd = buildSelfUpdateComposeCmd(
      fFlags,
      serviceName,
      stderrTmp,
      UPDATE_ERROR_FILE,
      pruneOnUpdate,
      composeCopy,
      successMarkerFile,
      successMarkerContent,
      undefined,
      undefined,
      composeFailureText,
    );
    const args = buildSelfUpdateRunArgs({ workingDir, imageName, dataDirHost, hostBindMounts, repinWritable: !!composeCopy, envKeys }, composeCmd);

    // Callback may never fire on success (we die mid-call during recreate);
    // that is fine because the restart itself is the success signal.
    // Surviving a clean helper exit means recreate did not take over this process.
    execFile('docker', args, { env }, (err, _stdout, stderr) => {
      if (err) {
        const stderrText = stderr?.toString().trim();
        this.lastUpdateError = stderrText || err.message || 'Helper container failed';
        console.error('[SelfUpdate] Helper container failed:', this.lastUpdateError);
      } else if (!this.lastUpdateError) {
        this.lastUpdateError = 'Helper container exited without restarting Sencho';
        console.error('[SelfUpdate] Helper container exited cleanly without restarting Sencho');
      }
      const listeners = this.helperExitListeners.splice(0);
      if (listeners.length === 0) {
        this.pendingHelperExitError = this.lastUpdateError!;
        return;
      }
      for (const listener of listeners) {
        try {
          listener(this.lastUpdateError);
        } catch (listenerError) {
          console.error('[SelfUpdate] Helper exit listener failed:', listenerError);
        }
      }
    });
    // No code after this point is guaranteed to run: the helper recreates this container.
  }
}

export default SelfUpdateService;
