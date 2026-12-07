import { DatabaseService } from '../DatabaseService';
import type { NodeProxyJsonRead } from '../../helpers/nodeProxyJson';
import {
  RECOVERY_CONTRACT_VERSION,
  VOLUME_PROTECTION_CAPABILITY,
  VOLUME_PROTECTION_CAPABILITY_VERSION,
} from './types';
import type {
  BackupEngine,
  PointReadKind,
  RecoveryNodeDescriptor,
  RestoreMode,
  RestoreScope,
  StorageKind,
  VolumeProtectionStatus,
} from './types';

/**
 * Volume-protection capability, version 1.
 *
 * A node reports its own status in its recovery descriptor; the hub reads it
 * and resolves the skew. `available` needs a registered engine, which no build
 * has yet, so every node reports `unavailable` and nothing claims protection.
 * `update_required` is only a real contract mismatch (a node without the
 * descriptor route, or a different contract version), never "this build has no
 * engine".
 */

const registeredEngines: BackupEngine[] = [];
let localHealthProvider: (() => LocalVolumeProtectionHealth) | null = null;

/**
 * Whether this node can protect volumes right now, as the engine's cached health
 * snapshot reports it. Never awaited by a read path: the provider answers from
 * its cache and may schedule a background refresh.
 */
export type LocalVolumeProtectionHealth =
  | { state: 'available' }
  | {
      state: 'unavailable';
      reason:
        | 'engine_starting'
        | 'helper_unavailable'
        | 'repository_not_initialized'
        | 'repository_unavailable'
        | 'repository_key_unavailable';
    };

/** Called at startup by the change that ships an engine (which also adds the capability key). */
export function registerBackupEngine(
  engine: BackupEngine,
  health?: () => LocalVolumeProtectionHealth,
): void {
  if (health) localHealthProvider = health;
  if (registeredEngines.some((e) => e.engineId === engine.engineId)) return;
  registeredEngines.push(engine);
}

export function getRegisteredEngines(): readonly BackupEngine[] {
  return registeredEngines;
}

/** Test seam: forget registered engines and their health provider. */
export function resetBackupEnginesForTests(): void {
  registeredEngines.length = 0;
  localHealthProvider = null;
}

const KEY = { capability: VOLUME_PROTECTION_CAPABILITY, version: VOLUME_PROTECTION_CAPABILITY_VERSION } as const;

export function getLocalVolumeProtectionStatus(): VolumeProtectionStatus {
  const schema = DatabaseService.getInstance().getRecoverySchemaOutcome();
  if (schema.kind === 'newer') return { ...KEY, state: 'unavailable', reason: 'schema_newer_than_build' };
  if (schema.kind !== 'current') return { ...KEY, state: 'unavailable', reason: 'recovery_store_unavailable' };
  if (registeredEngines.length === 0) return { ...KEY, state: 'unavailable', reason: 'engine_not_installed' };
  // The engine is registered, so this build can protect volumes. Whether it can
  // do so right now is the cached health snapshot: the helper digest is pinned
  // and present, the repository is provisioned and opens with the stored key,
  // and boot finished. A read never waits on a container.
  const health = localHealthProvider?.();
  if (health && health.state === 'unavailable') {
    return { ...KEY, state: 'unavailable', reason: health.reason };
  }
  return { ...KEY, state: 'available', reason: 'engine_registered' };
}

export function buildLocalRecoveryNodeDescriptor(): RecoveryNodeDescriptor {
  return {
    contractVersion: RECOVERY_CONTRACT_VERSION,
    volumeProtection: getLocalVolumeProtectionStatus(),
    // What this build can execute, not what it is healthy enough to do right
    // now: a node whose recovery gate is closed still speaks these shapes, and
    // its own routes answer `503` with the reason.
    restoreModes: ['new_volume', 'staged_overwrite'],
    pointReads: ['list', 'download'],
    storageKinds: localStorageKinds(),
    restoreScopes: ['root', 'path'],
    retentionExecute: true,
    repositoryCheck: true,
    maintenanceApi: true,
  };
}

/**
 * The storage kinds the registered engines capture, in a stable order. With no
 * engine registered a node captures nothing, and it says what a node that
 * predates the field is read as, so the hub's answer does not change.
 */
function localStorageKinds(): StorageKind[] {
  const kinds = new Set<StorageKind>();
  for (const engine of getRegisteredEngines()) {
    for (const kind of engine.storageKinds) kinds.add(kind);
  }
  if (kinds.size === 0) return ['named_volume'];
  return STORAGE_KINDS.filter((kind) => kinds.has(kind));
}

const NODE_UNAVAILABLE_REASONS: ReadonlySet<string> = new Set([
  'engine_not_installed',
  'schema_newer_than_build',
  'recovery_store_unavailable',
  'engine_starting',
  'helper_unavailable',
  'repository_not_initialized',
  'repository_unavailable',
  'repository_key_unavailable',
]);

/**
 * The state and reason a node may report about itself. `update_required` and
 * `unknown` are the hub's conclusions, so a node claiming them (or pairing a
 * state with a reason that contradicts it) is not a valid descriptor.
 */
function nodeReportedStatus(version: number, state: unknown, reason: unknown): VolumeProtectionStatus | null {
  if (state === 'available' && reason === 'engine_registered') {
    return { capability: VOLUME_PROTECTION_CAPABILITY, version, state, reason };
  }
  if (state === 'unavailable' && typeof reason === 'string' && NODE_UNAVAILABLE_REASONS.has(reason)) {
    return {
      capability: VOLUME_PROTECTION_CAPABILITY,
      version,
      state,
      reason: reason as Extract<VolumeProtectionStatus, { state: 'unavailable' }>['reason'],
    };
  }
  return null;
}

/** The restore shapes a descriptor may name, in the order the hub prefers them. */
const RESTORE_MODES: readonly RestoreMode[] = ['new_volume', 'staged_overwrite'];

/**
 * Parse an untrusted descriptor from another node; null when it is not one.
 *
 * `restoreModes` is read from a whitelist and a descriptor that omits it is read
 * as `['new_volume']`, which is what a node that never heard of the field can
 * do. A list that names anything else is refused rather than narrowed silently,
 * because a hub that guessed would send a destructive request to a node that
 * cannot carry it out. `pointReads` is read as `[]` when it is missing, and a
 * value that is not a list is refused the same way (see `parsePointReads`).
 */
export function parseRecoveryNodeDescriptor(data: unknown): RecoveryNodeDescriptor | null {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  const { contractVersion, volumeProtection, restoreModes, pointReads, storageKinds, restoreScopes, retentionExecute, repositoryCheck, maintenanceApi } = data as Record<string, unknown>;
  if (typeof contractVersion !== 'number' || !Number.isInteger(contractVersion) || contractVersion < 1) return null;
  if (!volumeProtection || typeof volumeProtection !== 'object') return null;
  const vp = volumeProtection as Record<string, unknown>;
  if (vp.capability !== VOLUME_PROTECTION_CAPABILITY) return null;
  if (typeof vp.version !== 'number' || !Number.isInteger(vp.version)) return null;
  const reported = nodeReportedStatus(vp.version, vp.state, vp.reason);
  if (!reported) return null;
  const modes = parseRestoreModes(restoreModes);
  if (modes === null) return null;
  const reads = parsePointReads(pointReads);
  if (reads === null) return null;
  const kinds = parseKnownList(storageKinds, STORAGE_KINDS, ['named_volume']);
  if (kinds === null) return null;
  const scopes = parseKnownList(restoreScopes, RESTORE_SCOPES, ['root']);
  if (scopes === null) return null;
  // A node that predates the field cannot execute a retention run. A value that
  // is not a boolean is not a descriptor this build reads, rather than a
  // permissive default.
  if (retentionExecute !== undefined && typeof retentionExecute !== 'boolean') return null;
  // Likewise an on-demand repository check. A missing field is an older node,
  // not a node that can answer the route.
  if (repositoryCheck !== undefined && typeof repositoryCheck !== 'boolean') return null;
  // The maintenance status and retention settings routes. Missing is an older
  // node; a value that is not a boolean is not a descriptor this build reads.
  if (maintenanceApi !== undefined && typeof maintenanceApi !== 'boolean') return null;
  return {
    contractVersion,
    volumeProtection: reported,
    restoreModes: modes,
    pointReads: reads,
    storageKinds: kinds,
    restoreScopes: scopes,
    retentionExecute: retentionExecute === true,
    repositoryCheck: repositoryCheck === true,
    maintenanceApi: maintenanceApi === true,
  };
}

const STORAGE_KINDS: readonly StorageKind[] = ['named_volume', 'bind_root'];
const RESTORE_SCOPES: readonly RestoreScope[] = ['root', 'path'];

/**
 * A list of names from an untrusted descriptor. A missing field reads as
 * `fallback`, what a node that predates it can do; a value that is not a list is
 * refused. A name this build does not know is dropped rather than refused, so a
 * newer node stays usable for everything this hub does understand: the hub only
 * ever narrows what it sends on these fields.
 */
function parseKnownList<T extends string>(value: unknown, known: readonly T[], fallback: T[]): T[] | null {
  if (value === undefined) return [...fallback];
  if (!Array.isArray(value)) return null;
  const items: T[] = [];
  for (const item of value) {
    const match = known.find((candidate) => candidate === item);
    if (match && !items.includes(match)) items.push(match);
  }
  return items;
}

const POINT_READS: readonly PointReadKind[] = ['list', 'download'];

/**
 * The point reads a descriptor names, or null when the field is not a list. A
 * missing field reads as `[]`: the node predates point reads. A name this build
 * does not know is dropped: unlike a restore mode, a read changes nothing, so a
 * hub that cannot use a newer node's read simply does not offer it.
 */
function parsePointReads(value: unknown): PointReadKind[] | null {
  if (value === undefined) return [];
  if (!Array.isArray(value)) return null;
  const reads: PointReadKind[] = [];
  for (const item of value) {
    const known = POINT_READS.find((read) => read === item);
    if (known && !reads.includes(known)) reads.push(known);
  }
  return reads;
}

/** The modes a descriptor names, or null when the list is not one this build reads. */
function parseRestoreModes(value: unknown): RestoreMode[] | null {
  if (value === undefined) return ['new_volume'];
  if (!Array.isArray(value)) return null;
  const modes: RestoreMode[] = [];
  for (const item of value) {
    if (typeof item !== 'string' || !RESTORE_MODES.includes(item as RestoreMode)) return null;
    if (!modes.includes(item as RestoreMode)) modes.push(item as RestoreMode);
  }
  return modes;
}

/**
 * The hub's view of a remote node's volume protection and restore shapes, from
 * its descriptor read. An old node answers 404 for the descriptor route: update
 * required. A node that cannot be reached is unknown; one that answers with a
 * refusal or an error is unknown too, but says so, so a revoked token does not
 * read as a network fault.
 *
 * `restoreModes` and `pointReads` are null whenever the status is not the node's
 * own answer: a hub that cannot read the descriptor must not assume what the
 * node can execute.
 */
export interface RemoteRecoveryRead {
  status: VolumeProtectionStatus;
  restoreModes: RestoreMode[] | null;
  pointReads: PointReadKind[] | null;
  storageKinds: StorageKind[] | null;
  restoreScopes: RestoreScope[] | null;
  /** Whether the node advertised guarded retention execution; null when the read did not say. */
  retentionExecute: boolean | null;
  /** Whether the node advertised an on-demand repository check; null when the read did not say. */
  repositoryCheck: boolean | null;
  /** Whether the node advertised the maintenance status and retention settings routes; null when the read did not say. */
  maintenanceApi: boolean | null;
}

export function resolveRemoteRecoveryRead(read: NodeProxyJsonRead): RemoteRecoveryRead {
  const unread = (status: VolumeProtectionStatus): RemoteRecoveryRead => ({
    status, restoreModes: null, pointReads: null, storageKinds: null, restoreScopes: null, retentionExecute: null,
    repositoryCheck: null, maintenanceApi: null,
  });
  switch (read.kind) {
    case 'route_missing':
      return unread({ ...KEY, state: 'update_required', reason: 'node_contract_older' });
    case 'no_target':
    case 'transport':
      return unread({ ...KEY, state: 'unknown', reason: 'node_unreachable' });
    case 'http':
      return unread(read.status === 401 || read.status === 403
        ? { ...KEY, state: 'unknown', reason: 'node_refused' }
        : { ...KEY, state: 'unknown', reason: 'node_error' });
    case 'ok':
      break;
  }
  const descriptor = parseRecoveryNodeDescriptor(read.data);
  if (!descriptor) {
    return unread({ ...KEY, state: 'unknown', reason: 'descriptor_invalid' });
  }
  if (descriptor.contractVersion !== RECOVERY_CONTRACT_VERSION) {
    return unread({
      ...KEY,
      state: 'update_required',
      reason: descriptor.contractVersion < RECOVERY_CONTRACT_VERSION ? 'node_contract_older' : 'hub_contract_older',
    });
  }
  const vp = descriptor.volumeProtection;
  if (vp.version !== VOLUME_PROTECTION_CAPABILITY_VERSION) {
    return unread({
      ...KEY,
      state: 'update_required',
      reason: vp.version < VOLUME_PROTECTION_CAPABILITY_VERSION ? 'node_contract_older' : 'hub_contract_older',
    });
  }
  return {
    status: vp,
    restoreModes: descriptor.restoreModes,
    pointReads: descriptor.pointReads,
    storageKinds: descriptor.storageKinds,
    restoreScopes: descriptor.restoreScopes,
    retentionExecute: descriptor.retentionExecute,
    repositoryCheck: descriptor.repositoryCheck,
    maintenanceApi: descriptor.maintenanceApi,
  };
}

/** The status alone, for callers that only describe the node. */
export function resolveRemoteVolumeProtection(read: NodeProxyJsonRead): VolumeProtectionStatus {
  return resolveRemoteRecoveryRead(read).status;
}
