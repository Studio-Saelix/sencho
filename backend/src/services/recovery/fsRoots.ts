import path from 'path';
import { promises as fsPromises } from 'fs';
import type Docker from 'dockerode';
import DockerController from '../DockerController';
import { FileSystemService } from '../FileSystemService';
import SelfIdentityService from '../SelfIdentityService';
import {
  StackFileRootsService,
  isDangerousHostPath,
  type DeclaredVolumeMount,
  type FsRootDeclaration,
  type FsRootListing,
  type RootMount,
} from '../StackFileRootsService';
import { linkSpellings } from '../../helpers/linkSpellings';
import { resolveHostBindPath, type BindPathMapping } from '../../utils/composePathMapping';
import { errorMessageForLog, sanitizeForLog } from '../../utils/safeLog';
import { volumeBindDevice } from '../../utils/volumeBindDevice';
import { ProvenHostRoot, UnprovenHostPath } from './hostRoots';
import { recoveryDb } from './recoveryDb';
import { RecoveryError } from './redaction';
import { RECOVERY_HELPER_PROBE_PATH } from './restic/helperImage';
import { HELPER_SOURCE_MOUNT, type RecoveryHelperRunner } from './restic/helperRunner';
import { StorageIdentityStore } from './storageIdentity';
import { parseFsTargetPaths, type FsTargetPaths } from './fsTargets';
import { RECOVERY_WORK_DIR_PREFIX } from './restoreIntents';
import {
  confirmRecordedRows,
  everyProfileModel,
  mapLimited,
  RENDER_CONCURRENCY,
  type DependentResolution,
  type EveryProfileModels,
  type InUseObservation,
} from './volumeSources';
import type { PointExclusion, StorageDependent } from './types';

/**
 * Host directories as recovery storage: a stack's bind sources and its own
 * source directory.
 *
 * Nothing here takes a path from a caller. The only source of candidate roots is
 * `StackFileRootsService`, the same derivation the Files & Volumes explorer uses,
 * and a route names a root by the id that service minted.
 *
 * Two namespaces matter. `senchoPath` is the directory as Sencho sees it.
 * `hostPath` is the path the Docker daemon resolves when a helper binds it.
 * They differ when Sencho runs in a container whose mounts are not 1:1, which is
 * common for a Pilot agent, so the translation is never trusted on its own: a
 * helper binds `hostPath` and reports its device and inode, and only when they
 * equal Sencho's own `stat` of `senchoPath` is the root proven. Every helper run
 * that then reads or writes the root starts through the probe's guard, which
 * checks the same identity inside that container.
 */

export type FsRootRole = 'stack_source' | 'bind';

/** Why a directory a stack declares cannot hold points. Listed, never omitted. */
export type FsRootIneligibleReason =
  /** Sencho cannot reach the path (not bound into its container, or absent). */
  | 'host_path_unreachable'
  /** An OS directory, the host root, or the Docker socket. */
  | 'protected_host_path'
  /** Overlaps the compose base, the data directory, the application or the temporary credential files. */
  | 'sencho_managed_path'
  /** The bind names a single file. */
  | 'not_a_directory'
  /** No mount of Sencho's own container covers the path, so the daemon's path for it is unknown. */
  | 'path_mapping_unknown'
  /** Inside Docker's data root, which holds named volumes and the recovery repository. */
  | 'docker_data_path'
  /** Docker would not say where its data root is, so the directory cannot be shown to be outside it. */
  | 'docker_root_unknown'
  /** The stack directory resolves outside the compose base (a symlink out of it). */
  | 'outside_compose_base';

/** Declared source strings that differ from the host path and are probed, at most. */
export const MAX_DECLARED_ALIASES = 16;
/** Mount points below a root the probe reports at most (`maxReportedMounts` in the probe). */
export const MAX_NESTED_MOUNTS = 64;

/** What every derived root carries, whatever its verdict. */
interface FsRootCandidateBase {
  stackName: string;
  rootId: string;
  role: FsRootRole;
  label: string;
  /** The directory as Sencho sees it. */
  senchoPath: string;
  /** Declared source strings that differ from `hostPath`, each probed at capture. */
  aliases: string[];
  /** True when at least one declaration may write the directory. */
  writable: boolean;
  mounts: RootMount[];
}

/**
 * A derived root. Never built from client input. `status` decides what the rest
 * may hold: only an eligible root has a host path the proof can be asked to
 * confirm, and a root whose mapping could not be read has neither a host path
 * nor a refusal (it is retryable, not unsupported).
 */
export type FsRootCandidate = FsRootCandidateBase & (
  /** `hostPath` is the daemon's path, a translation the proof still has to confirm. */
  | { status: 'eligible'; hostPath: string; ineligibleReason: null }
  | { status: 'ineligible'; hostPath: string | null; ineligibleReason: FsRootIneligibleReason }
  /** Sencho's own mounts could not be read just now. */
  | { status: 'mapping_unreadable'; hostPath: null; ineligibleReason: null }
);

/** One stack's candidates, with how its model was read. */
export interface FsRootCandidates {
  outcome: FsRootListing['outcome'];
  candidates: FsRootCandidate[];
  /** The named volumes the stack's services mount. */
  volumeMounts: readonly DeclaredVolumeMount[];
}

export { fsTargetKey, isFsTargetKey, parseFsTargetPaths, type FsTargetPaths } from './fsTargets';

// --- Namespace translation ---------------------------------------------------

/**
 * Sencho's own bind mounts: `null` when Sencho is not in a container (both
 * namespaces are one), the list otherwise. Throws `identity_unknown` when Sencho
 * is containerized and its mounts cannot be read now.
 */
export type OwnMounts = ReadonlyArray<BindPathMapping> | null;

export async function readOwnMounts(): Promise<OwnMounts> {
  try {
    return await SelfIdentityService.getInstance().getBindMounts();
  } catch (err) {
    console.warn('[Recovery] Could not read Sencho\'s own mounts:', errorMessageForLog(err));
    throw new RecoveryError('identity_unknown', {
      reason: 'path_mapping_unproven',
      detail: 'Sencho could not read its own container mounts, so it cannot tell which host path holds this directory. Try again shortly.',
    });
  }
}

/** The daemon's path for a directory Sencho sees, or null when no own mount covers it. */
export function senchoToHostPath(senchoPath: string, mounts: OwnMounts): string | null {
  if (mounts === null) return normalizeAbsolute(senchoPath);
  const translated = resolveHostBindPath(senchoPath, mounts);
  return translated === null ? null : normalizeAbsolute(translated);
}

/** Sencho's path for a host path, the inverse of the translation, or null when no own mount covers it. */
export function hostToSenchoPath(hostPath: string, mounts: OwnMounts): string | null {
  if (mounts === null) return normalizeAbsolute(hostPath);
  const inverse = mounts.map((mount) => ({ source: mount.destination, destination: mount.source }));
  const translated = resolveHostBindPath(hostPath, inverse);
  return translated === null ? null : normalizeAbsolute(translated);
}

/** POSIX-normalized absolute path without a trailing slash, or null for anything else. */
export function normalizeAbsolute(value: string): string | null {
  if (typeof value !== 'string' || !value.startsWith('/') || value.includes('\0')) return null;
  // `normalize` already folds repeated slashes, so at most one trails.
  const normalized = path.posix.normalize(value);
  return normalized.length > 1 && normalized.endsWith('/') ? normalized.slice(0, -1) : normalized;
}

/**
 * The device each named volume on the node binds, or null for a volume that
 * binds none (see `volumeBindDevice`). `unreadable` when Docker would not list
 * the volumes: any of them could then be a directory on the host.
 */
export type VolumeBindSources = ReadonlyMap<string, string | null> | 'unreadable';

export async function readVolumeBindSources(docker: Pick<Docker, 'listVolumes'>): Promise<VolumeBindSources> {
  try {
    const { Volumes: volumes } = await docker.listVolumes();
    return new Map((volumes ?? []).map((volume) => [volume.Name, volumeBindDevice(volume.Driver, volume.Options)]));
  } catch (err) {
    console.warn('[Recovery] Could not list the volumes of this node:', errorMessageForLog(err));
    return 'unreadable';
  }
}

// --- Path relations ----------------------------------------------------------

export type PathRelation = 'equal' | 'inside' | 'ancestor' | 'unrelated';

/** How `candidate` sits relative to `root`, lexically, after normalization. */
export function relatePath(candidate: string, root: string): PathRelation {
  const a = normalizeAbsolute(candidate);
  const b = normalizeAbsolute(root);
  if (a === null || b === null) return 'unrelated';
  if (a === b) return 'equal';
  if (b === '/' || a.startsWith(`${b}/`)) return 'inside';
  if (a === '/' || b.startsWith(`${a}/`)) return 'ancestor';
  return 'unrelated';
}

/**
 * The dependency rule. A declaration or mount of a path equal to or inside the
 * root holds the root's data, whatever its mode; an ancestor holds it only when
 * it can write it. A read-only ancestor (a monitoring agent that binds `/`) is an
 * observer: it is shown, never fenced, and never part of the access check.
 */
export function dependsOnRoot(relation: PathRelation, writable: boolean): boolean {
  return relation === 'equal' || relation === 'inside' || (relation === 'ancestor' && writable);
}

/** Paths whose identity could not be read, logged once each (bounded). */
const warnedIdentityPaths = new Set<string>();

/**
 * A directory's device and inode as Sencho sees it; `absent` when nothing is
 * there or it is not a directory (it cannot be a directory under another
 * spelling); `unreadable` when the read failed any other way, so nothing can be
 * said about which directory it is.
 */
type DirectoryIdentity = string | 'absent' | 'unreadable';

async function identityOf(target: string): Promise<DirectoryIdentity> {
  try {
    const stat = await fsPromises.stat(target, { bigint: true });
    return stat.isDirectory() ? `${stat.dev}:${stat.ino}` : 'absent';
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return 'absent';
    if (!warnedIdentityPaths.has(target)) {
      // Matching runs on every check, so a path that stays unreadable is logged once.
      if (warnedIdentityPaths.size >= 256) warnedIdentityPaths.clear();
      warnedIdentityPaths.add(target);
      console.warn('[Recovery] Could not read the identity of %s:', sanitizeForLog(target), errorMessageForLog(err));
    }
    return 'unreadable';
  }
}

/** The identities of `target` and of each of its ancestors, nearest first. */
async function identityChain(target: string): Promise<DirectoryIdentity[]> {
  const chain: DirectoryIdentity[] = [];
  let current = normalizeAbsolute(target);
  while (current !== null) {
    chain.push(await identityOf(current));
    if (current === '/') break;
    current = path.posix.dirname(current);
  }
  return chain;
}

/** A path relation, or `unknown` when an identity it rests on could not be read. */
export type ProvenPathRelation = PathRelation | 'unknown';

/**
 * `relatePath`, plus identity: two spellings of one directory (a directory
 * Sencho reaches through two of its own mounts, say) are lexically unrelated, so
 * an unrelated pair is compared by device and inode as well, along both paths'
 * ancestors. A candidate that is the root, or has the root as an ancestor
 * under another spelling, is equal to it or inside it; a candidate that is an
 * ancestor of the root under another spelling contains it.
 *
 * A failed read is never evidence: when the root's identity, or one along
 * either chain that could have decided the answer, cannot be read, the
 * relationship is `unknown`. The fence, dependency and in-use callers treat it
 * as a possible dependency; `findDeclaredFsRoot`, which looks for an equal
 * declaration to admit an overwrite, does not find one and reports the
 * declaration as unplaced, so an overwrite no other declaration admits is
 * refused as unknown. A root that is not there has no second spelling to find.
 */
async function relateWithIdentity(candidate: string, root: string, rootIdentity: DirectoryIdentity): Promise<ProvenPathRelation> {
  const relation = relatePath(candidate, root);
  if (relation !== 'unrelated' || rootIdentity === 'absent') return relation;
  if (rootIdentity === 'unreadable') return 'unknown';
  const candidateChain = await identityChain(candidate);
  const at = candidateChain.indexOf(rootIdentity);
  if (at === 0) return 'equal';
  if (at > 0) return 'inside';
  // One of the candidate's directories could not be read: it could be the root.
  if (candidateChain.includes('unreadable')) return 'unknown';
  const candidateIdentity = candidateChain[0];
  if (candidateIdentity === undefined || candidateIdentity === 'absent') return 'unrelated';
  const rootAncestors = (await identityChain(root)).slice(1);
  if (rootAncestors.includes(candidateIdentity)) return 'ancestor';
  return rootAncestors.includes('unreadable') ? 'unknown' : 'unrelated';
}

/**
 * How a directory Sencho is about to read or write sits relative to a fenced
 * host directory, from every spelling either has: the Sencho path, the daemon's
 * path the Sencho path maps to through Sencho's own mounts (so a second bind
 * destination of one host tree is recognised), the declared aliases, and the
 * device and inode of each path's ancestors. `unknown` when the relationship
 * cannot be proven: the candidate is not an absolute path, Sencho's own mounts
 * are unreadable, or the identity of the fenced directory, of the candidate, or
 * of a parent of either that the comparison rests on cannot be read. The
 * caller refuses an overlap and an unknown alike.
 */
export async function relateToFencedDirectory(
  candidateSenchoPath: string,
  target: FsTargetPaths,
  ownMounts: OwnMounts | 'unreadable',
): Promise<'overlap' | 'unrelated' | 'unknown'> {
  // The candidate is an absolute directory in Sencho's namespace. Anything else
  // (a relative path would resolve against the working directory) cannot be
  // placed, and is refused like any relationship that cannot be proven.
  if (!path.isAbsolute(candidateSenchoPath)) return 'unknown';
  const resolved = path.resolve(candidateSenchoPath);
  if (!resolved.startsWith(path.sep)) return 'unknown';
  const candidate = await canonicalOrSelf(resolved);
  if (pathsOverlap(candidate, target.senchoPath)) return 'overlap';
  if (ownMounts === 'unreadable') return 'unknown';
  const hostView = senchoToHostPath(candidate, ownMounts);
  if (hostView !== null && [target.hostPath, ...target.aliases].some((spelling) => pathsOverlap(hostView, spelling))) {
    return 'overlap';
  }
  // A fenced directory that is not at its Sencho path any more has no second
  // spelling here to find; the host-side comparison above still holds. One
  // that is there and cannot be read could be anything, and so could a
  // candidate whose own directories cannot be read.
  const relation = await relateWithIdentity(candidate, target.senchoPath, await identityOf(target.senchoPath));
  if (relation === 'unknown') return 'unknown';
  return relation === 'unrelated' ? 'unrelated' : 'overlap';
}

/** True when two host paths overlap (equal, or one inside the other). */
export function pathsOverlap(a: string, b: string): boolean {
  return relatePath(a, b) !== 'unrelated';
}

// --- Candidates ---------------------------------------------------------------

/** Docker's data root, or null when the daemon does not say. */
export async function dockerDataRoot(docker: Pick<Docker, 'info'>): Promise<string | null> {
  try {
    const info = await docker.info() as { DockerRootDir?: unknown };
    return typeof info?.DockerRootDir === 'string' ? normalizeAbsolute(info.DockerRootDir) : null;
  } catch (err) {
    console.warn('[Recovery] Could not read Docker\'s data root:', errorMessageForLog(err));
    return null;
  }
}

/** The eligibility a declaration has before translation. */
function declarationReason(root: FsRootDeclaration): FsRootIneligibleReason | null {
  if (!root.accessible) return 'host_path_unreachable';
  if (root.managedSourceOverlap) return 'sencho_managed_path';
  if (root.dangerous) return 'protected_host_path';
  if (!root.isDirectory) return 'not_a_directory';
  return null;
}

async function canonicalOrSelf(target: string): Promise<string> {
  try {
    return await fsPromises.realpath(target);
  } catch {
    // An unreachable path keeps its lexical form; the declaration's own
    // accessibility verdict already says it cannot be read.
    return path.resolve(target);
  }
}

/**
 * Turn one stack's declarations into candidates: the explorer's verdicts, the
 * stack source guards, the translation to the daemon's namespace and the
 * host-side guards. `ownMounts` and `dockerRoot` are read once per request by
 * the caller and passed in.
 */
export async function candidatesFromListing(input: {
  stackName: string;
  listing: FsRootListing;
  composeBaseDir: string;
  ownMounts: OwnMounts | 'unreadable';
  dockerRoot: string | null;
}): Promise<FsRootCandidate[]> {
  const composeBase = await canonicalOrSelf(input.composeBaseDir);
  const candidates: FsRootCandidate[] = [];
  for (const root of input.listing.roots) {
    let reason = declarationReason(root);
    if (root.role === 'stack_source' && reason === null) {
      // The stack source root is synthetic in the explorer, so its guards are
      // applied here: it must stay strictly inside the compose base once
      // symlinks are resolved.
      const inside = relatePath(root.senchoPath, composeBase) === 'inside';
      if (!inside) reason = 'outside_compose_base';
    }
    let hostPath: string | null = null;
    let mappingUnreadable = false;
    if (input.ownMounts === 'unreadable') {
      mappingUnreadable = true;
    } else {
      hostPath = senchoToHostPath(root.senchoPath, input.ownMounts);
      if (hostPath === null && reason === null) reason = 'path_mapping_unknown';
    }
    if (hostPath !== null && reason === null) {
      if (hostPath === '/' || isDangerousHostPath(hostPath)) reason = 'protected_host_path';
      // An unanswered question is not a "no": without Docker's data root, a
      // directory inside it cannot be told apart, so none is offered.
      else if (input.dockerRoot === null) reason = 'docker_root_unknown';
      else if (pathsOverlap(hostPath, input.dockerRoot)) reason = 'docker_data_path';
    }
    const aliases = root.declaredSources
      .map((declared) => normalizeAbsolute(declared))
      .filter((declared): declared is string => declared !== null && declared !== hostPath);
    const base: FsRootCandidateBase = {
      stackName: input.stackName,
      rootId: root.rootId,
      role: root.role,
      label: root.label,
      senchoPath: root.senchoPath,
      aliases: [...new Set(aliases)].sort(),
      writable: root.role === 'stack_source' ? true : !root.readonly,
      mounts: root.mounts,
    };
    if (reason !== null) candidates.push({ ...base, status: 'ineligible', hostPath, ineligibleReason: reason });
    else if (mappingUnreadable || hostPath === null) candidates.push({ ...base, status: 'mapping_unreadable', hostPath: null, ineligibleReason: null });
    else candidates.push({ ...base, status: 'eligible', hostPath, ineligibleReason: null });
  }
  return candidates;
}

/** Everything a request needs to derive candidates, read once. */
export interface FsRootEnvironment {
  composeBaseDir: string;
  ownMounts: OwnMounts | 'unreadable';
  dockerRoot: string | null;
}

export async function readFsRootEnvironment(nodeId: number, docker: Pick<Docker, 'info'>): Promise<FsRootEnvironment> {
  let ownMounts: OwnMounts | 'unreadable';
  try {
    ownMounts = await readOwnMounts();
  } catch {
    ownMounts = 'unreadable';
  }
  return {
    composeBaseDir: FileSystemService.getInstance(nodeId).getBaseDir(),
    ownMounts,
    dockerRoot: await dockerDataRoot(docker),
  };
}

/** One stack's candidates. `fresh` bypasses the roots cache, for a caller about to change data. */
export async function listStackFsRootCandidates(input: {
  nodeId: number;
  stackName: string;
  fresh: boolean;
  environment: FsRootEnvironment;
}): Promise<FsRootCandidates> {
  const listing = await StackFileRootsService.getInstance(input.nodeId).listFsRoots(input.stackName, { fresh: input.fresh });
  const candidates = await candidatesFromListing({
    stackName: input.stackName,
    listing,
    composeBaseDir: input.environment.composeBaseDir,
    ownMounts: input.environment.ownMounts,
    dockerRoot: input.environment.dockerRoot,
  });
  return { outcome: listing.outcome, candidates, volumeMounts: listing.volumeMounts };
}

// --- The identity proof -------------------------------------------------------

/** What the probe reports about a host directory, with exact identity strings. */
export interface FsProbeReport {
  dev: string;
  ino: string;
  /** `<seconds>.<nanoseconds>`, or null when the filesystem reports no birth time. */
  btime: string | null;
  free: number | null;
  /** Mount points strictly below the root, relative to it; null unless asked for. */
  mounts: string[] | null;
  mountsTruncated: boolean;
  /** Restore work directories at the root; null unless asked for. */
  workDirs: string[] | null;
}

const DECIMAL = /^[0-9]+$/;
const BIRTH_TIME = /^[0-9]+\.[0-9]{9}$/;

/** Parse the probe's line for a host directory. Anything else is not a report. */
export function parseFsProbeReport(line: string): FsProbeReport | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith('{')) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    // Not one JSON object: not a report.
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  if (typeof record.dev_s !== 'string' || !DECIMAL.test(record.dev_s)) return null;
  if (typeof record.ino_s !== 'string' || !DECIMAL.test(record.ino_s)) return null;
  const btime = record.btime;
  if (btime !== undefined && (typeof btime !== 'string' || !BIRTH_TIME.test(btime))) return null;
  const free = record.free;
  const mounts = record.mounts;
  if (mounts !== undefined && (!Array.isArray(mounts) || mounts.some((m) => typeof m !== 'string'))) return null;
  const workDirs = record.work_dirs;
  if (workDirs !== undefined && (!Array.isArray(workDirs) || workDirs.some((m) => typeof m !== 'string'))) return null;
  return {
    dev: record.dev_s,
    ino: record.ino_s,
    btime: typeof btime === 'string' ? btime : null,
    free: typeof free === 'number' && Number.isSafeInteger(free) && free >= 0 ? free : null,
    mounts: Array.isArray(mounts) ? (mounts as string[]) : null,
    mountsTruncated: record.mounts_truncated === true,
    workDirs: Array.isArray(workDirs) ? (workDirs as string[]) : null,
  };
}

/** The probe's `{"error": ...}` line, for the log only. */
function probeErrorOf(line: string | undefined): string | null {
  if (!line) return null;
  try {
    const parsed: unknown = JSON.parse(line);
    const message = parsed && typeof parsed === 'object' ? (parsed as { error?: unknown }).error : undefined;
    return typeof message === 'string' ? message : null;
  } catch {
    return null;
  }
}

const MAPPING_UNPROVEN_DETAIL =
  'Sencho could not prove that the host path the Docker daemon uses is the directory this stack declares, so nothing was recorded.';

function mappingUnproven(cause?: string): RecoveryError {
  const error = new RecoveryError('identity_unknown', { reason: 'path_mapping_unproven', detail: MAPPING_UNPROVEN_DETAIL });
  if (cause) error.cause = new Error(cause);
  return error;
}

/** Run the probe against one host path and read its report. */
async function probeHostPath(input: {
  runner: RecoveryHelperRunner;
  operationId: string;
  source: UnprovenHostPath | ProvenHostRoot;
  /** `mounts` lists the mounts below the root (a recursive bind); `work_dirs` the restore work directories. */
  listing?: 'mounts' | 'work_dirs';
  signal?: AbortSignal;
}): Promise<FsProbeReport> {
  const lines: string[] = [];
  const flag = input.listing === 'mounts' ? ['--mounts'] : input.listing === 'work_dirs' ? ['--work-dirs'] : [];
  let result;
  try {
    result = await input.runner.run({
      profile: 'probe',
      operationId: input.operationId,
      cmd: [RECOVERY_HELPER_PROBE_PATH, HELPER_SOURCE_MOUNT, ...flag],
      mounts: { source: input.source, recursiveSource: input.listing === 'mounts' },
      signal: input.signal,
      onStdoutLine: (line) => {
        if (lines.length === 0) lines.push(line);
      },
    });
  } catch (err) {
    // A missing helper image or a socket proxy that refuses the call is the
    // node's capability; anything else (a bind source the daemon refuses, for
    // one) leaves the mapping unproven.
    if (err instanceof RecoveryError && err.errorClass === 'capability_unavailable') throw err;
    throw mappingUnproven(errorMessageForLog(err));
  }
  if (result.guardRefused) throw mappingUnproven('the guard refused the root');
  if (result.exitCode !== 0) throw mappingUnproven(probeErrorOf(lines[0]) ?? `probe exit ${String(result.exitCode)}`);
  const report = parseFsProbeReport(lines[0] ?? '');
  if (!report) throw mappingUnproven('the probe answered without a report');
  return report;
}

/** Sencho's own view of a directory: its device and inode as exact strings. */
export async function statSenchoView(
  senchoPath: string,
  options: { follow: boolean } = { follow: true },
): Promise<{ dev: string; ino: string; btime: string | null }> {
  let stat;
  try {
    // A freshly derived root was resolved when it was derived, so a symlink at
    // its last component now is a swap, not the directory: it is not followed.
    // A recorded spelling may itself be a symlink; its proof is pinned to the
    // stored token instead, which a swap cannot match.
    stat = options.follow
      ? await fsPromises.stat(senchoPath, { bigint: true })
      : await fsPromises.lstat(senchoPath, { bigint: true });
  } catch (err) {
    throw mappingUnproven(`stat failed: ${(err as NodeJS.ErrnoException).code ?? 'unknown'}`);
  }
  if (!stat.isDirectory()) throw mappingUnproven('not a directory');
  return { dev: stat.dev.toString(), ino: stat.ino.toString(), btime: birthTimeOf(stat.birthtimeNs) };
}

/**
 * The birth time Node read with statx, in the probe's `<seconds>.<nanoseconds>`
 * form, or null when the filesystem reported none (zero). Compared only with a
 * token that carries a birth time, which the probe wrote from the same kernel
 * call, so a filesystem without one never produces a false change.
 */
function birthTimeOf(nanoseconds: bigint): string | null {
  if (nanoseconds <= 0n) return null;
  const seconds = nanoseconds / 1_000_000_000n;
  const rest = nanoseconds % 1_000_000_000n;
  return `${seconds}.${rest.toString().padStart(9, '0')}`;
}

export interface ProvenFsRoot {
  root: ProvenHostRoot;
  report: FsProbeReport;
  generationToken: string;
}

/**
 * Prove that the daemon's `hostPath` is the directory Sencho sees at
 * `senchoPath`, and that every declared alias resolves to it too, then mint the
 * root a helper may bind. Runs at every capture and every overwrite admission;
 * the answer is never cached.
 */
export async function proveHostRoot(input: {
  runner: RecoveryHelperRunner;
  operationId: string;
  senchoPath: string;
  hostPath: string;
  aliases?: readonly string[];
  signal?: AbortSignal;
  /**
   * Test seam: how Sencho's own view is read. Production stats the path in this
   * process; the different-namespace fixture stats it inside the container that
   * plays Sencho.
   */
  statView?: (senchoPath: string) => Promise<{ dev: string; ino: string; btime?: string | null }>;
  /**
   * Follow a symlink at Sencho's path. False for a root derived just now (its
   * path is already resolved); true for a recorded spelling, whose caller then
   * compares the proven token with the stored one.
   */
  followSenchoPath?: boolean;
}): Promise<ProvenFsRoot> {
  const aliases = input.aliases ?? [];
  if (aliases.length > MAX_DECLARED_ALIASES) {
    throw new RecoveryError('identity_unknown', {
      reason: 'path_mapping_unproven',
      detail: `This directory is declared under more than ${MAX_DECLARED_ALIASES} different paths, which is more than Sencho proves. Declare it under fewer paths.`,
    });
  }
  const view = await (input.statView ?? ((target: string) => statSenchoView(target, { follow: input.followSenchoPath === true })))(input.senchoPath);
  const report = await probeHostPath({
    runner: input.runner,
    operationId: input.operationId,
    source: UnprovenHostPath.of(input.hostPath),
    signal: input.signal,
  });
  if (report.dev !== view.dev || report.ino !== view.ino) {
    console.warn(
      '[Recovery] The host path for %s is not the directory Sencho sees (daemon %s:%s, Sencho %s:%s)',
      sanitizeForLog(input.senchoPath), report.dev, report.ino, view.dev, view.ino,
    );
    throw mappingUnproven('identity mismatch');
  }
  // A declared path that differs from the host path is what the workload's
  // container actually binds. Data Sencho would call protected must be the data
  // the workload sees, so each one must resolve to the same directory.
  for (const alias of aliases) {
    const aliasReport = await probeHostPath({
      runner: input.runner,
      operationId: input.operationId,
      source: UnprovenHostPath.of(alias),
      signal: input.signal,
    });
    if (aliasReport.dev !== view.dev || aliasReport.ino !== view.ino) {
      console.warn('[Recovery] A declared path for %s resolves to a different directory on the host', sanitizeForLog(input.senchoPath));
      throw mappingUnproven('alias mismatch');
    }
  }
  return {
    root: ProvenHostRoot.mint(input.hostPath, view.dev, view.ino),
    report,
    generationToken: fsGenerationToken(report),
  };
}

/**
 * The mount points below a proven root, as `nested_mount` exclusions. The
 * capture reads the root without following mounts, so each one is recorded and
 * the point is stored `partial`. A list the probe truncated or could not read
 * fails the capture: an unknown mount set cannot be described.
 */
export async function nestedMountExclusions(input: {
  runner: RecoveryHelperRunner;
  operationId: string;
  root: ProvenHostRoot;
  signal?: AbortSignal;
}): Promise<PointExclusion[]> {
  const report = await probeHostPath({ ...input, source: input.root, listing: 'mounts' });
  if (report.mounts === null || report.mountsTruncated) {
    throw new RecoveryError('identity_unknown', {
      detail: 'Sencho could not list every mount below this directory, so it cannot say what a point of it would leave out.',
    });
  }
  const exclusions: PointExclusion[] = [];
  for (const mount of report.mounts) {
    const normalized = path.posix.normalize(mount).replace(/^\/+/, '').replace(/\/+$/, '');
    if (normalized === '' || normalized === '.' || normalized.split('/').includes('..')) continue;
    exclusions.push({ path: normalized, reason: 'nested_mount' });
  }
  return exclusions;
}

/**
 * The free space and the restore work directories at a proven root, read
 * through the guard, for an overwrite preview and admission.
 */
export async function probeProvenRoot(input: {
  runner: RecoveryHelperRunner;
  operationId: string;
  root: ProvenHostRoot;
}): Promise<{ free: number | null; workDirs: string[] | null }> {
  const report = await probeHostPath({ ...input, source: input.root, listing: 'work_dirs' });
  return { free: report.free, workDirs: report.workDirs };
}

/**
 * Every stack's current declaration of a directory, from a fresh render of each
 * stack. An overwrite may only write a directory some stack declares now, as a
 * bind it may write; `unrenderable` names a stack whose model would not render,
 * which makes the answer unknown. `unplaced` says that some declaration could
 * not be compared with the directory because an identity it rests on could not
 * be read: it may be this directory under another spelling, so a missing
 * declaration is then unknown rather than absent.
 */
export async function findDeclaredFsRoot(input: {
  nodeId: number;
  knownStackNames: readonly string[];
  environment: FsRootEnvironment;
  senchoPath: string;
}): Promise<{ candidates: FsRootCandidate[]; unrenderable: string | null; unplaced: boolean }> {
  const candidates: FsRootCandidate[] = [];
  let unplaced = false;
  const rootIdentity = await identityOf(input.senchoPath);
  const listings = await mapLimited([...input.knownStackNames], RENDER_CONCURRENCY, (stackName) => listStackFsRootCandidates({
    nodeId: input.nodeId,
    stackName,
    fresh: true,
    environment: input.environment,
  }));
  for (let index = 0; index < listings.length; index += 1) {
    const listed = listings[index];
    if (listed.outcome === 'unrenderable') return { candidates, unrenderable: input.knownStackNames[index], unplaced };
    for (const candidate of listed.candidates) {
      const relation = await relateWithIdentity(candidate.senchoPath, input.senchoPath, rootIdentity);
      if (relation === 'equal') candidates.push(candidate);
      else if (relation === 'unknown') unplaced = true;
    }
  }
  return { candidates, unrenderable: null, unplaced };
}

// --- Generation -------------------------------------------------------------

/**
 * The generation token of a host directory. With a real birth time it is
 * `fs|<ino>|<btime>`: the device is left out because btrfs, ZFS and NFS hand
 * out a new anonymous device number at every mount, and a token must survive a
 * reboot. Without one it is `fs|<dev>:<ino>`, and the residual risk (a directory
 * recreated on the same inode) is documented.
 */
export function fsGenerationToken(report: Pick<FsProbeReport, 'dev' | 'ino' | 'btime'>): string {
  return report.btime ? `fs|${report.ino}|${report.btime}` : `fs|${report.dev}:${report.ino}`;
}

/**
 * Whether a stored token no longer describes the directory, from Sencho's own
 * `stat` alone (a listing starts no helper). The inode is compared, with the
 * birth time when the token carries one and the device when it carries that
 * instead. A directory that cannot be read is a change: its old points must stop
 * reading Protected.
 */
export async function fsGenerationChanged(token: string, senchoPath: string): Promise<boolean> {
  const parsed = /^fs\|(?:([0-9]+)\|([0-9]+\.[0-9]{9})|([0-9]+):([0-9]+))$/.exec(token);
  if (!parsed) return true;
  let view: { dev: string; ino: string; btime: string | null };
  try {
    view = await statSenchoView(senchoPath);
  } catch {
    return true;
  }
  // A directory removed and made again often gets its inode back (ext4 does);
  // its birth time is what tells them apart.
  if (parsed[1] !== undefined) return parsed[1] !== view.ino || (view.btime !== null && view.btime !== parsed[2]);
  return parsed[3] !== view.dev || parsed[4] !== view.ino;
}

// --- Dependents -------------------------------------------------------------

/** The paths one root is known by, for matching. */
export interface FsRootLocation {
  senchoPath: string;
  hostPath: string;
  aliases: readonly string[];
}

interface ListedContainer {
  Id: string;
  Names?: string[];
  State?: string;
  Labels?: Record<string, string>;
  Mounts?: ContainerMount[];
}

/** One mount of a container, as Docker lists it. */
export interface ContainerMount {
  Type?: string;
  Name?: string;
  Source?: string;
  Destination?: string;
  RW?: boolean;
}

/**
 * How one container's mounts reach a root. `depends: false` alone does not mean
 * the container is clear of it: read `unproven` as well.
 */
export interface ContainerRootMatch {
  depends: boolean;
  /** A read-only ancestor: it can see the data but not change it. */
  observes: boolean;
  /**
   * The container cannot be shown to stay clear of the root: a mount's
   * relationship to it could not be proven, because an identity it rests on or
   * the volume behind it could not be read, and nothing is proven to depend on
   * it; or a volume reaches it (`throughVolume`). Every caller treats it as a
   * possible dependent: a start is refused, an overwrite is refused, the
   * dependency set and the in-use observation count it.
   */
  unproven: boolean;
  /** A named volume with `o=bind` depends on the root, whatever the container binds directly. */
  throughVolume: boolean;
  /** A named volume could not be compared with the root: Docker does not list it, or its device cannot be placed. */
  unknownVolume: boolean;
}

/**
 * The host path a mount reads: a bind's source, or the directory a named volume
 * mounts. Null when it reads none, undefined for a volume that cannot be placed:
 * one Docker did not list, or whose device is relative or has a `..` segment,
 * which the daemon resolves through links Sencho does not follow.
 */
function mountHostPath(mount: ContainerMount, volumeBinds: VolumeBindSources): string | null | undefined {
  if (mount.Type === 'bind') return mount.Source ?? null;
  if (mount.Type !== 'volume') return null;
  const device = volumeBinds === 'unreadable' ? undefined : volumeBinds.get(mount.Name ?? '');
  if (typeof device !== 'string') return device;
  return device.startsWith('/') && !device.split('/').includes('..') ? device : undefined;
}

/** Whether a mount reads a host path, or a volume that could be one. */
export function readsHostPath(mount: ContainerMount, volumeBinds: VolumeBindSources): boolean {
  return mountHostPath(mount, volumeBinds) !== null;
}

/**
 * Match one container's mounts against a root. A bind source, and the directory
 * a named volume mounts, is a host path: it is compared with the host path and
 * the declared aliases. It is also mapped into Sencho's namespace when Sencho
 * can reach it, and every path its links lead through is compared there, as for
 * file work: a link into the root is still recognised while a restore has moved
 * what it names aside.
 */
export async function matchContainerToRoot(
  container: Pick<ListedContainer, 'Mounts'>,
  root: FsRootLocation,
  ownMounts: OwnMounts,
  volumeBinds: VolumeBindSources,
): Promise<ContainerRootMatch> {
  let depends = false;
  let throughVolume = false;
  let unknownVolume = false;
  let observes = false;
  let unproven = false;
  let rootIdentity: DirectoryIdentity | undefined;
  for (const mount of container.Mounts ?? []) {
    const source = mountHostPath(mount, volumeBinds);
    if (source === null) continue;
    if (source === undefined) {
      unknownVolume = true;
      continue;
    }
    const writable = mount.RW !== false;
    const relations: ProvenPathRelation[] = [root.hostPath, ...root.aliases].map((spelling) => relatePath(source, spelling));
    const senchoView = hostToSenchoPath(source, ownMounts);
    if (senchoView !== null) {
      if (rootIdentity === undefined) rootIdentity = await identityOf(root.senchoPath);
      for (const spelling of await linkSpellings(senchoView)) {
        // A chain too long to follow is not a path, so it cannot be placed.
        relations.push(path.isAbsolute(spelling) ? await relateWithIdentity(spelling, root.senchoPath, rootIdentity) : 'unknown');
      }
    }
    for (const relation of relations) {
      if (relation === 'unknown') unproven = true;
      else if (dependsOnRoot(relation, writable)) {
        if (mount.Type === 'volume') throughVolume = true;
        else depends = true;
      } else if (relation === 'ancestor') observes = true;
    }
  }
  const unplaced = unproven || unknownVolume;
  return {
    depends,
    observes: observes && !depends && !unplaced && !throughVolume,
    unproven: throughVolume || (unplaced && !depends),
    throughVolume,
    unknownVolume,
  };
}

/** The dependent resolution of a host directory, with what only it can say. */
export type FsDependentResolution = DependentResolution & {
  /** Containers that can read the root through a read-only ancestor, for the overwrite preview. */
  observers: string[];
  /**
   * The caller is held to the node-wide check: a container that belongs to no
   * known stack depends on the root, a container or a stack uses a named volume
   * that cannot be compared with it, or only `unconfirmedRowsRemain` names a stack.
   */
  unownedContainer: boolean;
  /** Docker did not list the volumes, so any of them could reach the root. */
  volumesUnlisted: boolean;
  /**
   * Stacks that declare a named volume that cannot be compared with the root.
   * They are no dependents, so none is recorded for the storage; an overwrite
   * closes them with the dependents, because a deploy could reach the root.
   */
  uncomparedStacks: string[];
};

/** Each stack's candidates by name; null when reading them failed. */
export type FsRootsByStack = ReadonlyMap<string, FsRootCandidates | null>;

/**
 * The declared roots of several stacks, at most four at a time: the bound the
 * volume resolution renders under, because a read may shell out to Compose.
 * `cached_only` never renders: a stack with nothing cached is answered with its
 * source directory alone, as one whose model does not render is. `every_profile`
 * renders with every profile on, once per stack for each `everyProfile` given.
 */
export async function listFsRootsByStack(input: {
  nodeId: number;
  stackNames: readonly string[];
  read: 'fresh' | 'cached_or_render' | 'cached_only' | 'every_profile';
  everyProfile?: EveryProfileModels;
  environment: FsRootEnvironment;
}): Promise<FsRootsByStack> {
  const { nodeId, read, environment } = input;
  const service = StackFileRootsService.getInstance(nodeId);
  const everyProfile = input.everyProfile ?? new Map();
  const entries = await mapLimited(input.stackNames, RENDER_CONCURRENCY, async (stackName): Promise<[string, FsRootCandidates | null]> => {
    try {
      if (read === 'fresh' || read === 'cached_or_render') {
        return [stackName, await listStackFsRootCandidates({ nodeId, stackName, fresh: read === 'fresh', environment })];
      }
      const listing = read === 'every_profile'
        ? await service.fsRootsOf(stackName, await everyProfileModel(nodeId, stackName, everyProfile))
        : service.peekFsRoots(stackName) ?? await service.sourceOnlyFsRoots(stackName);
      return [stackName, { outcome: listing.outcome, candidates: await candidatesFromListing({ stackName, listing, ...environment }), volumeMounts: listing.volumeMounts }];
    } catch (err) {
      console.warn('[Recovery] Could not list the roots of stack %s:', sanitizeForLog(stackName), errorMessageForLog(err));
      return [stackName, null];
    }
  });
  return new Map(entries);
}

const IN_USE_STATES: ReadonlySet<string> = new Set(['running', 'paused', 'restarting']);

/**
 * Every stack and container that depends on a root, by the rule in
 * `dependsOnRoot`. Sources: the recorded dependents of the storage, the
 * containers that reach it now, by a bind or through a named volume, and every
 * known stack's declared roots and named volumes (fresh with `render`, from the
 * 15-second roots cache without). Sencho's own container
 * is never a dependent: it mounts the compose base, which is an ancestor of every
 * stack source.
 *
 * `onlyStacks` limits the declared-roots pass to the named stacks (a listing
 * for one stack); the recorded rows and the containers are still read.
 * `listings` hands in roots the caller already read (`listFsRootsByStack`), for a
 * request that asks about several directories, and `everyProfile` shares the
 * models read to confirm recorded rows. An empty `onlyStacks` means the root
 * cannot be matched against any stack, so no model confirms a row either.
 *
 * A stack whose binds are not known makes the answer unknown, but its own source
 * directory is known without a render and still counts as its use of the root.
 */
export async function resolveFsRootDependents(input: {
  nodeId: number;
  storageKey: string | null;
  knownStackNames: readonly string[];
  root: FsRootLocation;
  render: boolean;
  onlyStacks?: readonly string[];
  listings?: FsRootsByStack;
  everyProfile?: EveryProfileModels;
  docker: Pick<Docker, 'listContainers' | 'listVolumes'>;
  environment: FsRootEnvironment;
}): Promise<FsDependentResolution> {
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
  const recorded = input.storageKey ? StorageIdentityStore.getInstance().listDependents(input.storageKey) : [];
  for (const dependent of recorded) record(dependent.stackName, dependent.serviceName, found);
  // A stack that may reach the root is found now as well, without being a current dependent.
  let possibleDependent = false;
  const recordPossible = (stackName: string, serviceName: string | null): void => {
    record(stackName, serviceName, found);
    possibleDependent = true;
  };

  const ownMounts = input.environment.ownMounts === 'unreadable' ? null : input.environment.ownMounts;
  const self = SelfIdentityService.getInstance();
  const containers = await input.docker.listContainers({ all: true }) as ListedContainer[];
  // After the containers, so a volume one of them mounts is in the list.
  const volumeBinds = await readVolumeBindSources(input.docker);
  const volumesUnlisted = volumeBinds === 'unreadable';
  const ownershipOf = await DockerController.getInstance(input.nodeId).containerOwnershipResolver(input.knownStackNames);
  let mountedByContainer = false;
  let unownedContainer = false;
  const claimedStacks = new Set<string>();
  const observers: string[] = [];
  for (const container of containers) {
    if (self.isOwnContainer(container.Id)) continue;
    const match = await matchContainerToRoot(container, input.root, ownMounts, volumeBinds);
    if (match.observes) {
      observers.push((container.Names?.[0] ?? container.Id).replace(/^\//, ''));
      continue;
    }
    // A mount that cannot be proven clear of the root counts as one that binds it
    // for every access check: its stack joins the dependents, or an unowned
    // container holds the caller to the node-wide check. It is never a current
    // dependent, because that would make a detached root read as attached and
    // relax who may read its points. A volume that cannot be compared says
    // nothing about its stack, so the stack is not recorded for it.
    if (!match.depends && !match.unproven) continue;
    mountedByContainer = true;
    const { owner: stack, claimed } = await ownershipOf(container.Labels);
    if (match.depends && claimed) claimedStacks.add(claimed);
    const service = container.Labels?.['com.docker.compose.service'] ?? null;
    if (match.depends && stack) add(stack, service);
    else if (match.unknownVolume || !stack) unownedContainer = true;
    else recordPossible(stack, service);
  }

  const stacks = (input.onlyStacks ?? input.knownStackNames).filter((name) => input.knownStackNames.includes(name));
  const rootIdentity = await identityOf(input.root.senchoPath);
  const listings = input.listings ?? await listFsRootsByStack({
    nodeId: input.nodeId,
    stackNames: stacks,
    read: input.render ? 'fresh' : 'cached_or_render',
    environment: input.environment,
  });
  const uncomparedStacks = new Set<string>();
  const reachOf = async (listed: FsRootCandidates): Promise<{ uses: boolean; possible: boolean; uncompared: boolean }> => {
    const reach = { uses: false, possible: false, uncompared: false };
    for (const candidate of listed.candidates) {
      const relation = await relateWithIdentity(candidate.senchoPath, input.root.senchoPath, rootIdentity);
      // A declaration that cannot be proven clear of the root joins the access
      // check as a possible dependent, but is not a current one (see above).
      if (relation === 'unknown') {
        reach.possible = true;
      } else if (dependsOnRoot(relation, candidate.writable)) {
        reach.uses = true;
        break;
      }
    }
    // A volume the stack mounts can be the directory too, with or without a
    // container: by the options it declares, and by those of the volume that
    // exists under that name, which is the one a deploy would reuse.
    for (const mount of listed.volumeMounts) {
      const existing = volumesUnlisted || volumeBinds.has(mount.name) ? [volumeBinds] : [];
      for (const binds of [new Map([[mount.name, mount.bindDevice]]), ...existing]) {
        const mounts = [{ Type: 'volume', Name: mount.name, RW: !mount.readOnly }];
        const match = await matchContainerToRoot({ Mounts: mounts }, input.root, ownMounts, binds);
        if (match.unknownVolume) reach.uncompared = true;
        else if (match.unproven) reach.possible = true;
      }
    }
    return reach;
  };
  let unread: string | null = null;
  for (const stackName of stacks) {
    const listed = listings.get(stackName);
    // Nothing cached, a failed read, or a model that would not render: the
    // set is unknown. The other stacks are still read, so what is known does
    // not depend on the order of the stacks. An unrenderable listing still
    // holds the stack's source directory, which is matched below.
    if (!listed || listed.outcome === 'unrenderable') unread ??= stackName;
    if (!listed) continue;
    const reach = await reachOf(listed);
    if (reach.possible) recordPossible(stackName, null);
    if (reach.uses) add(stackName, null);
    if (reach.uncompared) {
      unownedContainer = true;
      uncomparedStacks.add(stackName);
    }
  }

  if (current.size === 0 && !possibleDependent) {
    const rows = await confirmRecordedRows({
      recorded,
      knownStackNames: input.knownStackNames,
      claimed: claimedStacks,
      declares: async (stackName) => {
        if (input.onlyStacks?.length === 0) return 'no';
        const listed = (await listFsRootsByStack({
          nodeId: input.nodeId,
          stackNames: [stackName],
          read: 'every_profile',
          everyProfile: input.everyProfile,
          environment: input.environment,
        })).get(stackName);
        // A volume that cannot be compared asks for nothing more here: the stack
        // is on record, so its access is needed and an overwrite closes it.
        const reach = listed ? await reachOf(listed) : null;
        if (reach?.uses) return 'yes';
        return reach?.possible ? 'possible' : 'no';
      },
    });
    for (const row of rows.current) record(row.stackName, row.serviceName, current);
    if (rows.unconfirmed) unownedContainer = true;
  }
  const known = {
    dependents: [...found.values()],
    current: [...current.values()],
    mountedByContainer,
    observers: observers.sort(),
    unownedContainer,
    volumesUnlisted,
    uncomparedStacks: [...uncomparedStacks],
  };
  return unread === null ? { kind: 'resolved', ...known } : { kind: 'unrenderable', stackName: unread, ...known };
}

/**
 * Whether anything is using the root right now, by the same rule: a live
 * container that depends on it, or that cannot be proven clear of it. This is the only basis for the consistency
 * label. Sencho's own editor writes to a stack source are not observed here,
 * and the operator page says so.
 */
export async function observeFsRootInUse(input: {
  docker: Pick<Docker, 'listContainers' | 'listVolumes'>;
  root: FsRootLocation;
  ownMounts: OwnMounts;
}): Promise<InUseObservation> {
  const self = SelfIdentityService.getInstance();
  const containers = await input.docker.listContainers({ all: true }) as ListedContainer[];
  const volumeBinds = await readVolumeBindSources(input.docker);
  const live: string[] = [];
  for (const container of containers) {
    if (self.isOwnContainer(container.Id)) continue;
    const state = String(container.State ?? '').toLowerCase();
    if (!IN_USE_STATES.has(state)) continue;
    // A live container that cannot be proven clear of the root may be writing it.
    const match = await matchContainerToRoot(container, input.root, input.ownMounts, volumeBinds);
    if (match.depends || match.unproven) live.push(container.Id);
  }
  return { inUse: live.length > 0, liveContainers: live };
}

// --- Stored roots ---------------------------------------------------------------

/**
 * Where a stored host-directory identity lives in both namespaces. The stored
 * locator is the host path; Sencho's path is its inverse translation. Throws
 * `identity_unknown` when Sencho's mounts cannot be read or no longer cover it.
 */
export async function locateStoredFsRoot(locator: string): Promise<FsRootLocation> {
  const hostPath = normalizeAbsolute(locator);
  if (hostPath === null) throw new RecoveryError('identity_unknown');
  const senchoPath = hostToSenchoPath(hostPath, await readOwnMounts());
  if (senchoPath === null) throw mappingUnproven('no own mount covers the stored host path');
  return { senchoPath, hostPath, aliases: [] };
}

/** Sencho's path for a stored root without throwing, for a listing. */
export async function storedFsRootSenchoPath(locator: string, environment: FsRootEnvironment): Promise<string | null> {
  if (environment.ownMounts === 'unreadable') return null;
  return hostToSenchoPath(locator, environment.ownMounts);
}

// --- Overlap ----------------------------------------------------------------

/**
 * Refuse a capture or an overwrite of a host directory while work holds an
 * overlapping one. Parent and child directories have different storage keys,
 * so the storage lock alone would let a parent capture read a child mid-swap.
 * Runs inside the admission transaction, so it cannot race another admission.
 */
export function assertNoOverlappingFsWork(hostPath: string, ownStorageKey: string): void {
  const db = recoveryDb();
  const locked = db.prepare(`
    SELECT i.locator AS locator, i.storage_key AS storage_key
    FROM recovery_locks l
    JOIN recovery_storage_identities i ON i.storage_key = l.resource_key AND i.state = 'current'
    WHERE l.scope = 'storage' AND i.kind = 'bind_root'
  `).all() as Array<{ locator: string; storage_key: string }>;
  for (const row of locked) {
    if (row.storage_key === ownStorageKey) continue;
    if (pathsOverlap(row.locator, hostPath)) throw overlapRefusal();
  }
  const intents = db.prepare(`
    SELECT target_paths_json AS paths FROM recovery_restore_intents
    WHERE target_mode = 'staged_overwrite'
      AND target_volume LIKE 'fs:%'
      AND (phase NOT IN ('committed','rolled_back','completion_unknown') OR fence_state IN ('held','release_failed'))
  `).all() as Array<{ paths: string | null }>;
  for (const row of intents) {
    // An unsettled directory overwrite whose paths cannot be read could be
    // anywhere, as the fence also reads it, so it overlaps every directory.
    const paths = parseFsTargetPaths(row.paths);
    if (!paths || pathsOverlap(paths.hostPath, hostPath)) throw overlapRefusal();
  }
}

/**
 * Work directories that overwrites of directories strictly inside `parent` may
 * have left behind, as paths relative to the parent. An overwrite settled with
 * `release_fence` keeps its work directory, which can hold the originals it had
 * already moved out. An overwrite of the parent would move that directory into
 * its own work directory and delete it at cleanup, and the parent's pre-restore
 * point leaves work directories out at any depth, so each one found refuses the
 * parent overwrite. A path Sencho cannot stat counts as present; one whose
 * parent is not a directory any more (`ENOTDIR`) cannot exist.
 *
 * The child is placed inside the parent by Sencho's own path first, then by
 * its recorded host path or any declared spelling, so a child recorded under
 * another spelling of the same tree is still found. A restore whose recorded
 * paths cannot be read cannot be placed and is skipped with a log line: refusing
 * every directory overwrite for it would never clear, and the restore's own
 * pre-restore point still holds what it replaced.
 */
export async function nestedLeftoverWorkDirs(parent: { senchoPath: string; hostPath: string }): Promise<string[]> {
  const rows = recoveryDb().prepare(`
    SELECT id, target_paths_json AS paths FROM recovery_restore_intents
    WHERE target_mode = 'staged_overwrite' AND target_volume LIKE 'fs:%'
  `).all() as Array<{ id: string; paths: string | null }>;
  const found: string[] = [];
  for (const row of rows) {
    const paths = parseFsTargetPaths(row.paths);
    if (!paths) {
      if (!warnedUnplaceableIntents.has(row.id)) {
        warnedUnplaceableIntents.add(row.id);
        console.warn('[Recovery] The paths of restore %s cannot be read; its work directory is not looked for', sanitizeForLog(row.id));
      }
      continue;
    }
    const childDir = childPathInside(paths, parent);
    if (childDir === null) continue;
    const relative = path.posix.join(childDir, `${RECOVERY_WORK_DIR_PREFIX}${row.id}`);
    try {
      await fsPromises.lstat(path.join(parent.senchoPath, relative));
      found.push(relative);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') continue;
      console.warn('[Recovery] Could not look for the work directory %s:', sanitizeForLog(relative), errorMessageForLog(err));
      found.push(relative);
    }
  }
  return found;
}

/** Restores whose recorded paths could not be read, each logged once. */
const warnedUnplaceableIntents = new Set<string>();

/** Where a recorded target lies strictly inside `parent`, relative to it, or null. */
function childPathInside(child: FsTargetPaths, parent: { senchoPath: string; hostPath: string }): string | null {
  if (relatePath(child.senchoPath, parent.senchoPath) === 'inside') {
    return path.posix.relative(parent.senchoPath, child.senchoPath);
  }
  for (const spelling of [child.hostPath, ...child.aliases]) {
    if (relatePath(spelling, parent.hostPath) === 'inside') return path.posix.relative(parent.hostPath, spelling);
  }
  return null;
}

function overlapRefusal(): RecoveryError {
  return new RecoveryError('lock_held', {
    detail: 'Another recovery operation holds a directory that contains this one or is inside it. Wait for it to finish, then try again.',
  });
}

/** A short description of an ineligible root, for an API answer. */
export function describeFsIneligible(reason: FsRootIneligibleReason | null): string | null {
  switch (reason) {
    case null:
      return null;
    case 'host_path_unreachable':
      return 'Sencho cannot reach this directory. Bind it into the Sencho container to protect it.';
    case 'protected_host_path':
      return 'This directory is a protected host path and cannot be protected.';
    case 'sencho_managed_path':
      return 'This directory overlaps an area Sencho manages and cannot be protected.';
    case 'not_a_directory':
      return 'This bind mount targets a single file, not a directory.';
    case 'path_mapping_unknown':
      return 'No mount of the Sencho container covers this directory, so Sencho cannot tell which host path holds it.';
    case 'docker_data_path':
      return 'This directory is inside Docker\'s data root, which holds named volumes and the recovery repository.';
    case 'docker_root_unknown':
      return 'Docker did not say where its data root is, so Sencho cannot show this directory is outside it. Check that the Docker endpoint answers system info, then try again.';
    case 'outside_compose_base':
      return 'This stack directory resolves outside the compose directory, so it is not protected as a stack source.';
  }
}
