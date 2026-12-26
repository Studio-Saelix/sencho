import type Docker from 'dockerode';
import path from 'path';
import { FileSystemService } from '../FileSystemService';
import { ComposeService } from '../ComposeService';
import DockerController from '../DockerController';
import { parseEffectiveModel } from '../preflight/effectiveModel';
import SelfIdentityService from '../SelfIdentityService';
import { errorMessageForLog, sanitizeForLog } from '../../utils/safeLog';
import { RecoveryError } from './redaction';
import { deriveStorageKey, isDockerVolumeName, StorageIdentityStore } from './storageIdentity';
import { getRecoveryAuthorityId, recoveryDb } from './recoveryDb';
import { HELPER_LABEL_REPOSITORY, RecoveryHelperRunner } from './restic/helperRunner';
import { RECOVERY_RESERVED_PREFIX } from './reservedNames';
import { RECOVERY_HELPER_PROBE_PATH } from './restic/helperImage';
import type { HelperProfile } from './restic/helperRunner';
import { isReservedSecretVolumeName, isSecretVolumeRef } from '../../helpers/secretVolume';
import type { StorageDependent } from './types';

/**
 * Which volumes this node may protect, which stacks depend on one, and whether
 * anything is using it right now.
 *
 * Phase A protects named volumes only: a Docker-managed volume with the `local`
 * driver and no driver options. Everything else is refused with a reason rather
 * than quietly skipped, because "not listed" and "listed as refused" mean
 * different things to an operator.
 *
 * Dependents are resolved from two sources: containers that mount the volume
 * now, and every stack on this node whose rendered model names the volume. The
 * volume's own Compose project label is not a dependent: it names a project,
 * and a stack that reuses a deleted stack's name would otherwise inherit access
 * to points that stack left behind. A stack that cannot be rendered makes the
 * answer unknowable, and an unknowable answer never narrows an authorization
 * decision: the caller is held to a global check.
 */

export type IneligibleReason =
  | 'secret_volume'
  | 'volume_missing'
  | 'reserved_name'
  | 'repository_volume'
  | 'sencho_volume'
  | 'anonymous_volume'
  | 'non_local_driver'
  | 'driver_options';

export interface VolumeSource {
  volumeName: string;
  driver: string;
  eligible: boolean;
  ineligibleReason: IneligibleReason | null;
  /** Docker's `CreatedAt` for the volume, part of the generation token. */
  createdAt: string | null;
  labels: Record<string, string>;
}

/** Docker names an anonymous volume with the container's 64-hex id. */
const ANONYMOUS_VOLUME_NAME = /^[0-9a-f]{64}$/;

export interface EligibilityInput {
  name: string;
  driver: string | undefined;
  options: Record<string, string> | undefined;
  labels: Record<string, string> | undefined;
  isOwnVolume: (name: string) => boolean;
}

/**
 * Why this volume cannot hold recovery points, in the order the reasons matter.
 * A secret volume (reserved name or secret label) comes first. The repository
 * label comes next so the repository volume says what it is
 * (its name carries the reserved prefix too), and a volume whose name Sencho
 * reserves is refused whatever else is true of it, so a repository volume can
 * never be offered as a source even if its label were missing.
 */
export function classifyVolumeEligibility(input: EligibilityInput): IneligibleReason | null {
  // A secret volume comes first: no recovery point may ever hold its value,
  // whatever else is true of it.
  if (isSecretVolumeRef(input.name, input.labels)) return 'secret_volume';
  if (input.labels && input.labels[HELPER_LABEL_REPOSITORY]) return 'repository_volume';
  if (!isDockerVolumeName(input.name)) return 'reserved_name';
  if (input.name.startsWith(RECOVERY_RESERVED_PREFIX)) return 'reserved_name';
  if (input.isOwnVolume(input.name)) return 'sencho_volume';
  if (ANONYMOUS_VOLUME_NAME.test(input.name)) return 'anonymous_volume';
  if ((input.driver ?? 'local') !== 'local') return 'non_local_driver';
  if (input.options && Object.keys(input.options).length > 0) return 'driver_options';
  return null;
}

interface ListedVolume {
  Name: string;
  Driver?: string;
  Options?: Record<string, string> | null;
  Labels?: Record<string, string> | null;
  CreatedAt?: string;
}

/** Every volume on the node with its verdict. Never omits a volume. */
export async function listVolumeSources(
  docker: Pick<Docker, 'listVolumes'>,
  isOwnVolume: (name: string) => boolean = (name) => SelfIdentityService.getInstance().isOwnVolume(name),
): Promise<VolumeSource[]> {
  const listed = await docker.listVolumes();
  const volumes = (listed?.Volumes ?? []) as ListedVolume[];
  return volumes.map((volume) => {
    const labels = volume.Labels ?? {};
    const reason = classifyVolumeEligibility({
      name: volume.Name,
      driver: volume.Driver,
      options: volume.Options ?? undefined,
      labels,
      isOwnVolume,
    });
    return {
      volumeName: volume.Name,
      driver: volume.Driver ?? 'local',
      eligible: reason === null,
      ineligibleReason: reason,
      createdAt: typeof volume.CreatedAt === 'string' && volume.CreatedAt !== '0001-01-01T00:00:00Z'
        ? volume.CreatedAt
        : null,
      labels,
    };
  });
}

/** The same list, for one volume: null when Docker has no such volume. */
export async function inspectVolumeSource(
  docker: Pick<Docker, 'getVolume'>,
  volumeName: string,
  isOwnVolume: (name: string) => boolean = (name) => SelfIdentityService.getInstance().isOwnVolume(name),
): Promise<VolumeSource | null> {
  try {
    const inspected = await docker.getVolume(volumeName).inspect() as ListedVolume;
    const labels = inspected.Labels ?? {};
    const reason = classifyVolumeEligibility({
      name: inspected.Name ?? volumeName,
      driver: inspected.Driver,
      options: inspected.Options ?? undefined,
      labels,
      isOwnVolume,
    });
    return {
      volumeName: inspected.Name ?? volumeName,
      driver: inspected.Driver ?? 'local',
      eligible: reason === null,
      ineligibleReason: reason,
      createdAt: typeof inspected.CreatedAt === 'string' && inspected.CreatedAt !== '0001-01-01T00:00:00Z'
        ? inspected.CreatedAt
        : null,
      labels,
    };
  } catch (err) {
    if ((err as { statusCode?: number }).statusCode === 404) return null;
    throw err;
  }
}

// --- Generation token -------------------------------------------------------

export interface ProbeReport {
  dev: number;
  ino: number;
  uid: number;
  gid: number;
  mode: number;
  /** Bytes available to a write, when the probe reported statfs. */
  free: number | null;
  /**
   * The root entries that are one of Sencho's restore work directories, when the
   * probe was asked to list them: at most 8, matched by name only (the prefix plus
   * an intent UUID; a file with that name is listed too). A prefixed entry of any
   * other shape is user data and is not listed. `null` means the probe was not
   * asked, or answered without the field, which is not the same as an empty volume.
   */
  workDirs: string[] | null;
}

/** Parse the probe's one JSON line. Anything else is not a report. */
export function parseProbeReport(line: string): ProbeReport | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith('{')) return null;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (!parsed || typeof parsed !== 'object') return null;
    const record = parsed as Record<string, unknown>;
    const nums = ['dev', 'ino', 'uid', 'gid', 'mode'] as const;
    for (const key of nums) {
      if (typeof record[key] !== 'number' || !Number.isSafeInteger(record[key])) return null;
    }
    const free = record.free;
    if (free !== undefined && (typeof free !== 'number' || !Number.isSafeInteger(free) || free < 0)) return null;
    const workDirs = record.work_dirs;
    if (workDirs !== undefined && (!Array.isArray(workDirs) || workDirs.some((name) => typeof name !== 'string'))) return null;
    return {
      dev: record.dev as number,
      ino: record.ino as number,
      uid: record.uid as number,
      gid: record.gid as number,
      mode: record.mode as number,
      free: typeof free === 'number' ? free : null,
      workDirs: Array.isArray(workDirs) ? (workDirs as string[]) : null,
    };
  } catch {
    // Anything that is not one JSON object of integers, with an optional list of
    // names, is not a probe report.
    return null;
  }
}

/**
 * Read the probe's report for one volume. It reads metadata and statfs only,
 * never a file, so it is safe on a live volume.
 */
export async function probeVolumeReport(input: {
  runner: RecoveryHelperRunner;
  operationId: string;
  volumeName: string;
  profile?: HelperProfile;
  /** Also list the restore work directories at the root (one directory listing). */
  listWorkDirs?: boolean;
}): Promise<ProbeReport> {
  const lines: string[] = [];
  const result = await input.runner.run({
    profile: input.profile ?? 'probe',
    operationId: input.operationId,
    cmd: input.listWorkDirs
      ? [RECOVERY_HELPER_PROBE_PATH, '/data', '--work-dirs']
      : [RECOVERY_HELPER_PROBE_PATH, '/data'],
    mounts: { source: input.volumeName },
    onStdoutLine: (line) => {
      if (lines.length === 0) lines.push(line);
    },
  });
  if (result.exitCode !== 0) {
    // Keep the probe's own reason as the cause so the node log names the real
    // failure (a refused directory listing, for instance) instead of only the
    // class. The cause never reaches an API answer: those carry `errorClass` and
    // the fixed `detail` sentence.
    const error = new RecoveryError(result.exitCode === null ? 'capability_unavailable' : 'identity_unknown');
    const cause = probeFailureCause(lines[0]);
    if (cause) error.cause = new Error(cause);
    throw error;
  }
  const report = parseProbeReport(lines[0] ?? '');
  if (!report) throw new RecoveryError('identity_unknown');
  return report;
}

/** The probe's `{"error": ...}` line, kept for the log only. */
function probeFailureCause(line: string | undefined): string | null {
  if (!line) return null;
  try {
    const parsed: unknown = JSON.parse(line);
    if (!parsed || typeof parsed !== 'object') return null;
    const reason = (parsed as Record<string, unknown>).error;
    return typeof reason === 'string' && reason.length > 0 ? reason : null;
  } catch {
    return null;
  }
}

/**
 * The adapter's generation token: the volume's creation time plus the root's
 * device and inode. CreatedAt alone has one-second resolution, so a `down -v`
 * and `up` inside the same second keeps it; a recreated volume gets a new inode.
 *
 * Nothing is written into the volume: the probe only reads metadata.
 */
export async function probeGenerationToken(input: {
  runner: RecoveryHelperRunner;
  operationId: string;
  volumeName: string;
  createdAt: string | null;
  profile?: HelperProfile;
}): Promise<string> {
  const report = await probeVolumeReport(input);
  return `${input.createdAt ?? 'unknown'}|${report.dev}:${report.ino}`;
}

/**
 * Whether Docker's creation time for a volume still matches the one a generation
 * token was minted from. A token the adapter did not make (no `|`) is not
 * evidence of a change, so it matches. Same-second recreation keeps the time and
 * is only caught by the inode the next capture's probe reads.
 */
export function generationTokenMatchesVolume(token: string, createdAt: string | null): boolean {
  const separator = token.lastIndexOf('|');
  if (separator < 0) return true;
  const recorded = token.slice(0, separator);
  const live = createdAt ?? 'unknown';
  if (recorded === live) return true;
  // Docker prints the time in the daemon's zone; the same instant in another
  // zone is the same volume.
  const recordedMs = Date.parse(recorded);
  const liveMs = Date.parse(live);
  return Number.isFinite(recordedMs) && Number.isFinite(liveMs) && recordedMs === liveMs;
}

// --- In-use observation ------------------------------------------------------

/** Container states that mean the storage is being written while a capture runs. */
const IN_USE_STATES: ReadonlySet<string> = new Set(['running', 'paused', 'restarting']);

interface ListedContainer {
  Id: string;
  State?: string;
  Labels?: Record<string, string>;
  Mounts?: Array<{ Type?: string; Name?: string }>;
}

export interface InUseObservation {
  inUse: boolean;
  /** Names of the containers that had the volume mounted and were live. */
  liveContainers: string[];
}

/**
 * Whether anything is using the volume right now. A container that mounts it and
 * is running, paused or restarting counts; a stopped one does not. This is the
 * only basis for the consistency label, and Sencho never stops a container to
 * make a capture quieter.
 */
export async function observeVolumeInUse(
  docker: Pick<Docker, 'listContainers'>,
  volumeName: string,
): Promise<InUseObservation> {
  const containers = await docker.listContainers({ all: true }) as ListedContainer[];
  const liveContainerIds: string[] = [];
  for (const container of containers) {
    const mounts = container.Mounts ?? [];
    const mountsVolume = mounts.some((m) => m.Type === 'volume' && m.Name === volumeName);
    if (!mountsVolume) continue;
    const state = String(container.State ?? '').toLowerCase();
    if (IN_USE_STATES.has(state)) liveContainerIds.push(container.Id);
  }
  return { inUse: liveContainerIds.length > 0, liveContainers: liveContainerIds };
}

/** The consistency label a capture gets, from the checks before and after it. */
export function consistencyFromObservations(
  before: InUseObservation | null,
  after: InUseObservation | null,
): 'crash_consistent_live' | 'crash_consistent_stopped' | 'unknown' {
  if (!before || !after) return 'unknown';
  if (before.inUse || after.inUse) return 'crash_consistent_live';
  // Observed with nothing running at either check. Sencho stopped nothing; the
  // label says what was seen, not what the application guaranteed.
  return 'crash_consistent_stopped';
}

// --- Dependents --------------------------------------------------------------

export type DependentResolution =
  | {
      kind: 'resolved';
      dependents: StorageDependent[];
      /**
       * The dependents found now: the stacks whose own containers mount the
       * volume, and rendered models. The recorded rows are left out, so an empty
       * list means no stack depends on the volume today. Without a render, a
       * recorded declaration stands in for the models that were not read.
       */
      current: StorageDependent[];
      /** True when a container currently mounts the volume, whatever its state. */
      mountedByContainer: boolean;
      /**
       * The node-wide check applies. For a volume: a container that carries a
       * stack's project name without being that stack's own mounts it, or only
       * `unconfirmedRowsRemain` names a stack. For a host directory, see
       * `FsDependentResolution`.
       */
      unownedContainer?: boolean;
    }
  /** A stack's model could not be rendered, so the full set is unknown. */
  | {
      kind: 'unrenderable';
      stackName: string;
      /** What is known: recorded dependents, containers and the models that rendered. */
      dependents: StorageDependent[];
      /** The dependents found now, as in the resolved kind, from every model that rendered. */
      current: StorageDependent[];
      mountedByContainer: boolean;
      unownedContainer?: boolean;
    };

/** How many stack models to render at once. Rendering shells out to Compose. */
export const RENDER_CONCURRENCY = 4;

export async function mapLimited<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const index = next++;
      if (index >= items.length) return;
      results[index] = await fn(items[index]);
    }
  });
  await Promise.all(workers);
  return results;
}

/**
 * Whether the recorded rows are all that names a stack, and each of them was
 * written from a container. Such a row says what a container was taken for when
 * it was last seen, so with nothing found now to confirm it, it gives its stack
 * no access of its own. A recorded declaration carries no service name and still
 * counts. A row of a stack that no longer exists never counts. Before the rows are
 * held to be unconfirmed, `confirmRecordedRows` reads the models of their stacks.
 */
export function unconfirmedRowsRemain(
  recorded: readonly StorageDependent[],
  knownStackNames: readonly string[],
): boolean {
  const existing = recorded.filter((row) => knownStackNames.includes(row.stackName));
  return existing.length > 0 && existing.every((row) => row.serviceName !== null);
}

/**
 * Asks the models of the recorded stacks, with every profile on, when nothing
 * found now names a stack: Compose leaves out what only a disabled profile uses.
 *
 * A declaration there keeps the recorded rows valid, but the stack does not use
 * the storage now, so its rows are `current` only when a container that carries
 * its project name uses the storage as well (`claimed`). `unconfirmed` is true
 * when `unconfirmedRowsRemain` and no model names the storage.
 */
export async function confirmRecordedRows(input: {
  recorded: readonly StorageDependent[];
  knownStackNames: readonly string[];
  claimed: ReadonlySet<string>;
  /** `possible` when the model cannot be proven clear of the storage. */
  declares: (stackName: string) => Promise<'yes' | 'possible' | 'no'>;
}): Promise<{ current: StorageDependent[]; unconfirmed: boolean }> {
  const { recorded, claimed } = input;
  const unconfirmed = unconfirmedRowsRemain(recorded, input.knownStackNames);
  const stackNames = [...new Set(recorded.map((row) => row.stackName))]
    .filter((stackName) => input.knownStackNames.includes(stackName) && (unconfirmed || claimed.has(stackName)));
  const answers = new Map(await mapLimited(stackNames, RENDER_CONCURRENCY, async (stackName) => (
    [stackName, await input.declares(stackName)] as const
  )));
  return {
    current: recorded.filter((row) => claimed.has(row.stackName) && answers.get(row.stackName) === 'yes'),
    unconfirmed: unconfirmed && [...answers.values()].every((answer) => answer === 'no'),
  };
}

/**
 * Every stack that depends on a volume. A container counts for the stack it
 * belongs to (see `DockerController.containerOwnershipResolver`), never for one
 * whose project name it only shares.
 *
 * `render` is false for a listing read, which may not pay for a Compose render
 * per stack; the recorded dependents and the containers still describe the
 * volume, and only the stacks of rows nothing else confirms are rendered. A
 * mutating route passes `true`, because it is about to change the data and must
 * cover an `external` volume that a stopped stack still owns.
 */
export async function resolveVolumeDependents(input: {
  nodeId: number;
  ownerNodeKey: string;
  knownStackNames: readonly string[];
  volumeName: string;
  /** Inspected labels. Deliberately not evidence of a dependent (see below). */
  volumeLabels: Record<string, string>;
  render: boolean;
  /** Shares the models read to confirm recorded rows between the volumes of one request. */
  everyProfile?: EveryProfileModels;
  docker: Pick<Docker, 'listContainers'>;
}): Promise<DependentResolution> {
  const found = new Map<string, StorageDependent>();
  const current = new Map<string, StorageDependent>();
  const record = (stackName: string, serviceName: string | null, into: Map<string, StorageDependent>): void => {
    if (!stackName) return;
    into.set(`${stackName}\u0000${serviceName ?? ''}`, { stackName, serviceName });
  };
  const add = (stackName: string, serviceName: string | null): void => {
    record(stackName, serviceName, found);
    record(stackName, serviceName, current);
  };

  // Recorded dependents: the last observation's view, so a stack that dropped the
  // volume recently still appears once more.
  const storageKey = deriveStorageKey(getRecoveryAuthorityId(), input.ownerNodeKey, 'named_volume', input.volumeName);
  const recorded = StorageIdentityStore.getInstance().listDependents(storageKey);
  for (const dependent of recorded) {
    record(dependent.stackName, dependent.serviceName, found);
    if (!input.render && dependent.serviceName === null && input.knownStackNames.includes(dependent.stackName)) {
      record(dependent.stackName, null, current);
    }
  }

  // Containers that mount it now.
  const containers = await input.docker.listContainers({ all: true }) as ListedContainer[];
  const ownershipOf = await DockerController.getInstance(input.nodeId).containerOwnershipResolver(input.knownStackNames);
  let mountedByContainer = false;
  let unownedContainer = false;
  const claimedStacks = new Set<string>();
  for (const container of containers) {
    const mounts = container.Mounts ?? [];
    if (!mounts.some((m) => m.Type === 'volume' && m.Name === input.volumeName)) continue;
    mountedByContainer = true;
    const { owner, claimed } = await ownershipOf(container.Labels);
    if (owner) add(owner, container.Labels?.['com.docker.compose.service'] ?? null);
    // The default name of a volume comes from the project name, so this can be
    // the other project's volume even when a stack declares one of that name.
    else if (claimed) {
      unownedContainer = true;
      claimedStacks.add(claimed);
    }
  }

  // The volume's own Compose project label is deliberately not read here. It
  // names a project, and a stack that reuses a deleted stack's name would
  // otherwise become a dependent of a volume it never declared, widening access
  // to the recovery points that stack left behind.
  let unread: string | null = null;
  if (input.render) {
    const rendered = await mapLimited([...input.knownStackNames], RENDER_CONCURRENCY, async (stackName) => {
      const model = await renderStackModel(input.nodeId, stackName);
      return { stackName, model };
    });
    for (const entry of rendered) {
      // The other models are still read, so what is known does not depend on
      // the order of the stacks.
      if (entry.model === 'unrenderable') {
        unread ??= entry.stackName;
        continue;
      }
      if (declaresVolume(entry.model, input.volumeName)) add(entry.stackName, null);
    }
  }

  if (current.size === 0) {
    const models = input.everyProfile ?? new Map();
    const rows = await confirmRecordedRows({
      recorded,
      knownStackNames: input.knownStackNames,
      claimed: claimedStacks,
      declares: async (stackName) => {
        const model = await everyProfileModel(input.nodeId, stackName, models);
        return model !== 'unrenderable' && declaresVolume(model, input.volumeName) ? 'yes' : 'no';
      },
    });
    for (const row of rows.current) record(row.stackName, row.serviceName, current);
    if (rows.unconfirmed) unownedContainer = true;
  }
  const known = { dependents: [...found.values()], current: [...current.values()], mountedByContainer, unownedContainer };
  return unread === null ? { kind: 'resolved', ...known } : { kind: 'unrenderable', stackName: unread, ...known };
}

export type RenderResult = ReturnType<typeof parseEffectiveModel> | 'unrenderable' | null;

/**
 * One stack's effective model, or `unrenderable` when Compose could not produce
 * it and `null` when the stack has no readable Compose file at all (which is not
 * a claim about this volume).
 */
export async function renderStackModel(
  nodeId: number,
  stackName: string,
  opts: { allProfiles?: boolean } = {},
): Promise<RenderResult> {
  try {
    const result = await ComposeService.getInstance(nodeId).renderConfig(stackName, {
      allProfiles: opts.allProfiles,
    });
    if (result.rendered === null) {
      if (result.timedOut) return 'unrenderable';
      // "No such file" is not proof that the stack has no compose file: Compose
      // says the same thing for a missing env_file, include or extends target,
      // and dropping the stack there would narrow the dependent set. Confirm the
      // compose file itself is gone before answering absent.
      let hasComposeFile = false;
      try {
        const fs = FileSystemService.getInstance(nodeId);
        hasComposeFile = await fs.hasComposeFile(path.join(fs.getBaseDir(), stackName));
      } catch (err) {
        console.warn('[Recovery] Could not check the compose file of stack %s:', sanitizeForLog(stackName), errorMessageForLog(err));
        return 'unrenderable';
      }
      if (!hasComposeFile) return null;
      console.warn('[Recovery] Could not render stack %s:', sanitizeForLog(stackName));
      return 'unrenderable';
    }
    try {
      return parseEffectiveModel(JSON.parse(result.rendered), stackName);
    } catch (err) {
      console.warn('[Recovery] Could not parse the model of stack %s:', sanitizeForLog(stackName), errorMessageForLog(err));
      return 'unrenderable';
    }
  } catch (err) {
    console.warn('[Recovery] Could not render stack %s:', sanitizeForLog(stackName), errorMessageForLog(err));
    return 'unrenderable';
  }
}

/** One render per stack with every profile on, for the length of one request. */
export type EveryProfileModels = Map<string, Promise<RenderResult>>;

/** A stack's model with every profile on, read once per `models`. */
export function everyProfileModel(nodeId: number, stackName: string, models: EveryProfileModels): Promise<RenderResult> {
  let model = models.get(stackName);
  if (!model) {
    model = renderStackModel(nodeId, stackName, { allProfiles: true });
    models.set(stackName, model);
  }
  return model;
}

function declaresVolume(model: Exclude<RenderResult, 'unrenderable'>, volumeName: string): boolean {
  return model !== null && Object.values(model.volumes).some((volume) => volume.name === volumeName);
}

/** Set once every saved declaration has been compared with its stack's model. */
const DECLARATIONS_CHECKED_STATE_KEY = 'recovery_volume_declarations_checked';

/**
 * Compare the saved volume declarations with the stacks' Compose models, once.
 * Not every version wrote such a row from a model, so a row counts from here on
 * only when its stack declares the volume, in any profile. A stack that is not
 * there or does not render proves nothing: its rows stay, and the next start
 * checks again. Returns how many rows were removed.
 */
export async function checkRecordedVolumeDeclarations(nodeId: number): Promise<number> {
  const db = recoveryDb();
  if (db.prepare('SELECT 1 FROM system_state WHERE key = ?').get(DECLARATIONS_CHECKED_STATE_KEY)) return 0;
  const store = StorageIdentityStore.getInstance();
  const declarations = store.listVolumeDeclarations();
  const stackNames = [...new Set(declarations.map((row) => row.stackName))];
  const models = new Map(await mapLimited(stackNames, RENDER_CONCURRENCY, async (stackName) => (
    [stackName, await renderStackModel(nodeId, stackName, { allProfiles: true })] as const
  )));
  let removed = 0;
  let settled = true;
  for (const { storageKey, volumeName, stackName } of declarations) {
    const model = models.get(stackName);
    if (!model || model === 'unrenderable') {
      settled = false;
    } else if (!declaresVolume(model, volumeName)) {
      store.removeDeclaration(storageKey, stackName);
      removed += 1;
    }
  }
  if (settled) {
    db.prepare('INSERT OR REPLACE INTO system_state (key, value) VALUES (?, ?)')
      .run(DECLARATIONS_CHECKED_STATE_KEY, new Date().toISOString());
  }
  return removed;
}

/** Known stack names on a node, for the dependent resolution. */
export async function knownStacksFor(nodeId: number): Promise<string[]> {
  try {
    // `getStacks` swallows a listing failure as an empty list, which would make
    // a node whose compose directory cannot be read look like a node with no
    // stacks and let the dependent set narrow instead of failing closed. The
    // strict read propagates that failure to the catch below.
    return await FileSystemService.getInstance(nodeId).getStacksStrict();
  } catch (err) {
    // A node whose compose directory cannot be listed has an unknown dependent
    // set, which the caller treats as fail closed.
    console.warn('[Recovery] Could not list stacks:', errorMessageForLog(err));
    throw new RecoveryError('identity_unknown');
  }
}

/** What a volume's name means before anyone has observed it. */
export interface VolumeLocatorDescription {
  storageKey: string;
  createdAt: string | null;
  labels: Record<string, string>;
  eligible: boolean;
  ineligibleReason: IneligibleReason | null;
}

/**
 * Describe a volume by name without recording an observation: its storage key,
 * when Docker made it, and its labels. Used for the authorization check (which
 * needs the key before any row exists) and to fetch the creation time the
 * generation token includes. A volume Docker does not have is `invalid_request`:
 * a capture has nothing to read. Work on a point that already exists uses
 * `describeStoredLocator` instead.
 */
export async function describeVolumeLocator(input: {
  docker: Pick<Docker, 'getVolume'>;
  ownerNodeKey: string;
  volumeName: string;
}): Promise<VolumeLocatorDescription> {
  if (!isDockerVolumeName(input.volumeName)) throw new RecoveryError('invalid_request');
  const source = await inspectVolumeSource(input.docker, input.volumeName);
  if (!source) throw new RecoveryError('invalid_request');
  return {
    storageKey: deriveStorageKey(getRecoveryAuthorityId(), input.ownerNodeKey, 'named_volume', source.volumeName),
    createdAt: source.createdAt,
    labels: source.labels,
    eligible: source.eligible,
    ineligibleReason: source.ineligibleReason,
  };
}

/**
 * Describe the volume behind a stored storage identity. Listing, verifying and
 * restoring a point, and releasing a lock, act on what was recorded, not on the
 * live volume, and the volume is routinely gone by then (`docker compose down
 * -v`, a prune, a rebuilt host): that is the case recovery exists for. A missing
 * volume is therefore described as absent, with no labels, and the recorded
 * dependents carry the authorization decision.
 */
export async function describeStoredLocator(input: {
  docker: Pick<Docker, 'getVolume'>;
  ownerNodeKey: string;
  locator: string;
}): Promise<VolumeLocatorDescription> {
  const source = await inspectVolumeSource(input.docker, input.locator);
  if (!source) {
    return {
      storageKey: deriveStorageKey(getRecoveryAuthorityId(), input.ownerNodeKey, 'named_volume', input.locator),
      createdAt: null,
      labels: {},
      eligible: false,
      // A reserved secret name stays refused even while the volume is absent,
      // so a restore can never create it.
      ineligibleReason: isReservedSecretVolumeName(input.locator) ? 'secret_volume' : 'volume_missing',
    };
  }
  return {
    storageKey: deriveStorageKey(getRecoveryAuthorityId(), input.ownerNodeKey, 'named_volume', source.volumeName),
    createdAt: source.createdAt,
    labels: source.labels,
    eligible: source.eligible,
    ineligibleReason: source.ineligibleReason,
  };
}

/** A volume's eligibility, one line, for an API response. */
export function describeIneligible(reason: IneligibleReason | null): string | null {
  switch (reason) {
    case null:
      return null;
    case 'secret_volume':
      return 'This volume holds a secret Sencho delivered to this node, so it is never captured or restored.';
    case 'volume_missing':
      return 'This volume does not exist on this node yet.';
    case 'reserved_name':
      return 'Sencho reserves this name for its own recovery infrastructure.';
    case 'repository_volume':
      return 'This volume holds a recovery repository.';
    case 'sencho_volume':
      return 'This volume belongs to Sencho itself.';
    case 'anonymous_volume':
      return 'This is an anonymous volume with no stable identity.';
    case 'non_local_driver':
      return 'Only volumes using the local driver can be protected.';
    case 'driver_options':
      return 'This volume has driver options (a bind, NFS or tmpfs mount), which this release does not capture.';
  }
}
