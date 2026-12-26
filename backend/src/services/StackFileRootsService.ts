/**
 * StackFileRootsService: discovers the safe, stack-scoped file "roots" the
 * Files & Volumes explorer can browse for a given stack. A root is either the
 * stack source directory, a declared bind-mount host directory, or a named
 * Docker volume. Discovery is the single server-side source of truth for which
 * paths a file operation may touch: the route always re-derives the allowed
 * roots and matches the client `rootId` against them, so a client can never
 * address a path the stack itself did not declare.
 *
 * Reuses the rendered effective model (`parseEffectiveModel`) and
 * `isDockerSocketMount` from the storage feature so it never re-implements mount
 * parsing. Bind browse-accessibility uses its own `probeBindRootAccess` (NOT the
 * portability-focused `probeHostPath`, which refuses to probe sources outside
 * the stack dir).
 */
import path from 'path';
import os from 'os';
import { promises as fsPromises } from 'fs';
import { createHash } from 'crypto';

import { NodeRegistry } from './NodeRegistry';
import { FileSystemService } from './FileSystemService';
import { ComposeService } from './ComposeService';
import DockerController from './DockerController';
import { isReservedSecretVolumeName, isSecretVolume, secretVolumeAccessMessage } from '../helpers/secretVolume';
import { parseEffectiveModel, type EffectiveModel } from './preflight/effectiveModel';
import { isDockerSocketMount } from './storage/types';
import { isPathWithinBase, isValidStackName } from '../utils/validation';
import { getErrorMessage } from '../utils/errors';
import { sanitizeForLog } from '../utils/safeLog';
import { isDebugEnabled } from '../utils/debug';
import { renderStackModel, type RenderResult } from './recovery/volumeSources';

export interface RootMount {
  service: string;
  containerPath: string;
  readOnly: boolean;
}

/** All declarations resolving to one canonical bind source, with its probe result. */
interface BindGroup {
  canonical: string;
  accessible: boolean;
  isDir: boolean;
  dockerSock: boolean;
  /**
   * Set when any raw declared source mapping to this canonical is a dangerous
   * host root. Tracked from the declared source (a POSIX container path that
   * stays literal across platforms), not the canonical, so that buildBindRoot's
   * combined dangerous check (canonical OR this) still blocks a bind like /etc
   * even where realpath rewrites the source (a non-existent POSIX path resolves
   * drive-prefixed on a Windows dev box).
   */
  dangerousSource: boolean;
  mounts: RootMount[];
  /**
   * Every source string the rendered model declares for this canonical
   * directory, exactly as Compose hands it to the Docker daemon. Two spellings of
   * one directory (a symlink, a trailing slash) are two entries.
   */
  declaredSources: Set<string>;
}

/**
 * A directory a stack's recovery points may cover: its own source directory, or
 * one bind source group. Unlike `StackFileRoot` it keeps every bind group,
 * including the ones the explorer suppresses, because recovery must report a
 * refused directory with its reason rather than leave it out.
 */
export interface FsRootDeclaration {
  /** `stack-source`, or the same `bind:<hash>` id the explorer mints. */
  rootId: string;
  role: 'stack_source' | 'bind';
  /** The directory as Sencho sees it, canonical when it could be resolved. */
  senchoPath: string;
  /** Declared source strings that resolve to this directory (bind role; a bind of the stack directory joins the stack source). */
  declaredSources: string[];
  mounts: RootMount[];
  label: string;
  accessible: boolean;
  isDirectory: boolean;
  dangerous: boolean;
  managedSourceOverlap: boolean;
  /** Every declaration is read-only. */
  readonly: boolean;
}

/** One service's use of a named volume, with the host path the volume is declared to mount. */
export interface DeclaredVolumeMount {
  /** Resolved Docker volume name. */
  name: string;
  /** The declared `o=bind` device, or null when the declaration names none (an external volume, for one). */
  bindDevice: string | null;
  readOnly: boolean;
}

/** One stack's recovery roots, with how its model was read. */
export interface FsRootListing {
  /**
   * `rendered`: the model was read and every bind group is listed. `absent`: the
   * stack has no Compose file, so it declares nothing. `unrenderable`: Compose
   * could not produce the model, so the binds are unknown and only the stack
   * source root is listed; a caller must not read that as "declares nothing".
   */
  outcome: 'rendered' | 'absent' | 'unrenderable';
  roots: FsRootDeclaration[];
  /** The named volumes the services mount. Empty unless the model was rendered. */
  volumeMounts: DeclaredVolumeMount[];
}

export interface StackFileRoot {
  /** Opaque, server-minted id. The resolved path/name lives in metadata, never in the id. */
  id: string;
  kind: 'stack-source' | 'bind' | 'volume';
  label: string;
  /** Absolute host path (bind), resolved Docker volume name (volume), or stack dir (stack-source). */
  hostPathOrName: string;
  /** Every service/containerPath/readOnly declaration that maps to this resolved source. */
  mounts: RootMount[];
  /** Aggregate: true only when EVERY declaration is read-only. */
  readonly: boolean;
  /** Bind: a stat-able directory reachable by Sencho. Volume: the helper can inspect it. */
  accessible: boolean;
  browsable: boolean;
  writable: boolean;
  /** fs roots only (POSIX chmod is unsupported on helper-backed volume roots). */
  chmodable: boolean;
  dangerous: boolean;
  /** Bind overlaps Sencho's managed compose base / a stack dir, so it is suppressed. */
  managedSourceOverlap: boolean;
  warning: string | null;
  backend: 'fs' | 'helper';
}

export const STACK_SOURCE_ROOT_ID = 'stack-source';

/**
 * The stack-source root. `hostPathOrName` is informational (the gateway scopes
 * stack-source ops to the stack dir via FileSystemService, not this field), so
 * the route can build a synthetic one without resolving the compose base dir.
 */
export function stackSourceFileRoot(hostPathOrName = ''): StackFileRoot {
  return {
    id: STACK_SOURCE_ROOT_ID,
    kind: 'stack-source',
    label: 'Stack source',
    hostPathOrName,
    mounts: [],
    readonly: false,
    accessible: true,
    browsable: true,
    writable: true,
    chmodable: true,
    dangerous: false,
    managedSourceOverlap: false,
    warning: null,
    backend: 'fs',
  };
}

const ROOTS_CACHE_TTL_MS = 15_000;

// Upper bound on symlink hops when canonicalizing a managed path, guarding against
// a cycle of dangling symlinks that never surfaces as ELOOP from the OS.
const MAX_SYMLINK_HOPS = 40;

// Dangerous host directories: a bind equal to or under any of these grants
// node-level access and is never browsable. Two groups:
//   - kernel/OS state: /etc, /proc, /sys, /dev, /var/run, /run.
//   - the system locations holding the executables and libraries Sencho's own
//     runtime depends on: /usr (which contains /usr/local/bin/{node,docker,npm}
//     and /usr/local/lib), /bin, /sbin, /lib, /lib64 (the base-image binaries),
//     plus /boot and /root. A stack author with stack:edit must not be able to
//     declare one of these as a bind source, overwrite a binary, and have a
//     later deploy execute it.
// The docker socket is caught separately via isDockerSocketMount on the
// declared source.
const DANGEROUS_ROOTS = [
  '/etc', '/proc', '/sys', '/dev', '/var/run', '/run',
  '/usr', '/bin', '/sbin', '/lib', '/lib64', '/boot', '/root',
];

interface CacheEntry {
  roots: StackFileRoot[];
  expiresAt: number;
}

// Module-level cache: getInstance(nodeId) returns a fresh service each call (like
// FileSystemService), so the cache must outlive the instance. Keyed by node+stack.
const rootsCache = new Map<string, CacheEntry>();

/**
 * The recovery view of the same roots, cached on the same terms. An
 * `unrenderable` outcome is never cached: the next caller renders again rather
 * than reading a failure as a stack that declares nothing.
 */
const fsRootsCache = new Map<string, { listing: FsRootListing; expiresAt: number }>();

/**
 * Sencho's writable data directory (sencho.db, encryption.key, backups). Mirrors
 * the resolution DatabaseService / FileSystemService use, so a bind mount that
 * points at it is recognised as a managed-area overlap and never browsable.
 */
function resolveDataDir(): string {
  return path.resolve(process.env.DATA_DIR || path.join(process.cwd(), 'data'));
}

/**
 * Sencho's own application/install root: the working directory the image runs
 * from (`/app`, holding the compiled `dist/`, the served `public/`, and
 * `node_modules`). A bind that overlaps it would let the file explorer read or
 * overwrite Sencho's program files, so it is treated as a managed area and never
 * browsable. Under the Docker defaults the compose base and data dir sit under
 * it: the compose base stays reachable through the per-stack stack-source root,
 * and the data dir has its own overlap suppression, so this check interferes
 * with neither.
 */
function resolveAppRoot(): string {
  return path.resolve(process.cwd());
}

/**
 * Canonicalize an absolute path, following symlinks but tolerating components
 * (including the final leaf) that do not exist yet. fs.realpath fails with ENOENT
 * for a dangling symlink, which would drop the symlink target from the managed
 * overlap set and let a bind to the target's existing parent slip through; a stack
 * editor could then create the missing leaf and have a later scan execute it. This
 * walks the chain manually: it follows a dangling symlink via readlink, and for a
 * missing leaf it resolves the longest existing ancestor and re-appends the absent
 * suffix, so the real target location is always represented. Non-ENOENT errors
 * (ELOOP, EACCES) propagate to the caller, which keeps the configured path as the
 * containment anchor. A symlink cycle that never surfaces as ELOOP is bounded by
 * an internal hop limit and falls back to the lexical path.
 */
async function realpathAllowingMissing(target: string, hops = 0): Promise<string> {
  const resolved = path.resolve(target);
  // Bound the recursion so a symlink cycle that does not surface as ELOOP cannot
  // spin forever; fall back to the lexical path and log so the degraded (less
  // resolved) result is traceable, matching the rest of this file's convention.
  if (hops > MAX_SYMLINK_HOPS) {
    console.warn('[StackFileRoots] managed-root canonicalize hop limit reached, using lexical path:', sanitizeForLog(resolved));
    return resolved;
  }
  try {
    return await fsPromises.realpath(resolved);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
  // A dangling symlink at this path: follow its target (resolving a relative
  // target against the link's own directory).
  try {
    const st = await fsPromises.lstat(resolved);
    if (st.isSymbolicLink()) {
      const link = await fsPromises.readlink(resolved);
      const next = path.isAbsolute(link) ? link : path.resolve(path.dirname(resolved), link);
      return await realpathAllowingMissing(next, hops + 1);
    }
  } catch (err) {
    // realpath ENOENT was ambiguous (dangling symlink vs. absent leaf); an lstat
    // ENOENT narrows it to "no entry here at all", so fall through to the parent
    // walk. Any other error (EACCES, ELOOP) is a real failure the caller handles.
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
  // The leaf does not exist (and is not a symlink). Canonicalize the parent and
  // re-append the leaf so a missing file under a real, possibly symlinked, dir
  // still resolves to its true location.
  const parent = path.dirname(resolved);
  if (parent === resolved) return resolved; // reached the filesystem root
  return path.join(await realpathAllowingMissing(parent, hops + 1), path.basename(resolved));
}

/**
 * Every directory Sencho manages at runtime. A bind overlapping any of these (in
 * either direction) must never become a browsable root. Besides the compose base,
 * the data dir, and the application root, this covers:
 *   - the OS temp root: Sencho writes short-lived files there that include
 *     resolved registry credentials (the docker config.json ComposeService and
 *     TrivyService hand to docker/trivy), upload spools, and compose/git/scan
 *     working dirs. A bind to it would let the file explorer read those secrets.
 *   - the configurable upload spool, Trivy binary, and Trivy cache, which env
 *     vars can relocate outside the data dir. The Trivy binary is included so it
 *     cannot be overwritten through a bind and then run by a pre-deploy scan.
 * The managed Trivy install and cache default under the data dir, so they are
 * already covered unless an env override moves them elsewhere.
 */
async function resolveManagedRoots(baseDir: string): Promise<string[]> {
  const configured = [path.resolve(baseDir), resolveDataDir(), resolveAppRoot(), path.resolve(os.tmpdir())];
  const add = (value: string | undefined): void => { if (value) configured.push(path.resolve(value)); };
  add(process.env.SENCHO_UPLOAD_DIR);
  add(process.env.TRIVY_BIN);
  add(process.env.TRIVY_CACHE_DIR);

  // Bind sources are canonicalized before the overlap check (probeBindRootAccess
  // realpaths the declared source), so a managed path that is itself a symlink
  // must be canonicalized too. Otherwise TRIVY_BIN=/opt/trivy -> /srv/tool/trivy
  // is only compared as /opt/trivy: a bind to /srv/tool slips past the overlap
  // check, letting a stack editor overwrite the real Trivy binary a later scan
  // executes (the same gap re-exposes a symlinked upload spool, Trivy cache, or
  // OS temp root holding transient registry credentials). Keep both the configured
  // path (catches a bind to its literal parent) and the canonical target (catches
  // a bind to the symlink target's parent). realpathAllowingMissing follows the
  // link even when its leaf does not exist yet, so a dangling managed symlink
  // cannot be created-then-executed through an allowed bind.
  const roots = new Set<string>(configured);
  for (const p of configured) {
    try {
      roots.add(await realpathAllowingMissing(p));
    } catch (err) {
      // The helper tolerates missing components, so a failure here is an
      // unexpected resolution error (e.g. EACCES on an intermediate dir, ELOOP).
      // The configured path stays in the set as the containment anchor, but the
      // symlink's resolved-target subtree is not anchored on this branch:
      // containment then falls back to the literal configured path plus the bind
      // accessibility probe, which realpaths the declared source under the same
      // user and degrades an unreachable bind to non-browsable. Log a trail for an
      // operator chasing a containment surprise.
      console.warn('[StackFileRoots] managed-root canonicalize failed (%s):',
        (err as NodeJS.ErrnoException).code ?? 'unknown', sanitizeForLog(p));
    }
  }
  return [...roots];
}

/** A bind source equal to or under one of the dangerous roots (POSIX semantics). */
export function isDangerousHostPath(p: string): boolean {
  const norm = p.replace(/\\/g, '/');
  if (norm === '/') return true;
  return DANGEROUS_ROOTS.some((d) => norm === d || norm.startsWith(`${d}/`));
}

/**
 * Browse-accessibility probe for a declared bind source. realpath + stat the
 * source as Sencho actually sees it: a path Sencho cannot reach (not mounted
 * into the container, or absent on the host) surfaces ENOENT and degrades to
 * non-accessible. Bind sources are declared by the stack's own compose file and
 * may legitimately live outside the compose base (a config directory mounted
 * into both the app and the Sencho container), so accessibility is decided by
 * whether the resolved path is stat-able, not by where it sits. Safety against
 * privileged or managed paths is the caller's job: buildBindRoot still blocks
 * dangerous host roots, docker-socket mounts, and overlaps with Sencho's managed
 * areas. Returns the canonical realpath the route uses as the containment root
 * for file operations on this bind.
 */
export async function probeBindRootAccess(
  absPath: string,
): Promise<{ canonical: string; accessible: boolean; isDir: boolean }> {
  const resolved = path.resolve(absPath);
  // A missing path (ENOENT) is the common, expected "not reachable" outcome and
  // is left silent; any other code (e.g. EACCES on a path that exists but Sencho
  // cannot read) is logged so an operator chasing "why can't I browse this bind"
  // has a trail, while the root still degrades gracefully to non-browsable.
  const logNonEnoent = (stage: string, err: unknown): void => {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT') {
      console.warn('[StackFileRoots] bind %s failed (%s):', stage, code ?? 'unknown', sanitizeForLog(resolved));
    }
  };
  let canonical: string;
  try {
    canonical = await fsPromises.realpath(resolved);
  } catch (err) {
    logNonEnoent('realpath', err);
    return { canonical: resolved, accessible: false, isDir: false };
  }
  try {
    const st = await fsPromises.stat(canonical);
    return { canonical, accessible: true, isDir: st.isDirectory() };
  } catch (err) {
    logNonEnoent('stat', err);
    return { canonical, accessible: false, isDir: false };
  }
}

function shortHash(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 16);
}

function debugCount(event: string, stackName: string): void {
  if (isDebugEnabled()) {
    console.debug('[StackFileRoots:debug] %s for %s', event, sanitizeForLog(stackName));
  }
}

export class StackFileRootsService {
  private nodeId: number;

  private constructor(nodeId: number) {
    this.nodeId = nodeId;
  }

  static getInstance(nodeId?: number): StackFileRootsService {
    return new StackFileRootsService(nodeId ?? NodeRegistry.getInstance().getDefaultNodeId());
  }

  /** Drop the cached allowlist for a stack so a changed mount stops being addressable immediately. */
  static invalidate(nodeId: number, stackName: string): void {
    rootsCache.delete(`${nodeId}:${stackName}`);
    fsRootsCache.delete(`${nodeId}:${stackName}`);
  }

  /**
   * Drop every cached allowlist for a node. Called on stack lifecycle changes
   * (create / delete / import / from-git) so a stack deleted and recreated under
   * the same name cannot serve the old stack's roots from the TTL cache.
   */
  static invalidateNode(nodeId: number): void {
    const prefix = `${nodeId}:`;
    for (const key of rootsCache.keys()) {
      if (key.startsWith(prefix)) rootsCache.delete(key);
    }
    for (const key of fsRootsCache.keys()) {
      if (key.startsWith(prefix)) fsRootsCache.delete(key);
    }
  }

  invalidate(stackName: string): void {
    StackFileRootsService.invalidate(this.nodeId, stackName);
  }

  private cacheKey(stackName: string): string {
    return `${this.nodeId}:${stackName}`;
  }

  private stackSourceRoot(stackDir: string): StackFileRoot {
    return stackSourceFileRoot(stackDir);
  }

  /**
   * Render the merged effective model on the owning node. Returns null on any
   * render/parse failure (so discovery degrades to stack-source only); never
   * throws and never surfaces raw stderr.
   */
  private async renderModel(stackName: string): Promise<EffectiveModel | null> {
    try {
      const result = await ComposeService.getInstance(this.nodeId).renderConfig(stackName);
      if (result.rendered === null) return null;
      return parseEffectiveModel(JSON.parse(result.rendered), stackName);
    } catch (err) {
      console.warn('[StackFileRoots] Model render failed for %s:',
        sanitizeForLog(stackName), sanitizeForLog(getErrorMessage(err, 'unknown')));
      return null;
    }
  }

  async listRoots(stackName: string, opts: { fresh?: boolean } = {}): Promise<StackFileRoot[]> {
    if (!isValidStackName(stackName)) {
      throw Object.assign(new Error('Invalid stack name'), { code: 'INVALID_STACK_NAME' });
    }

    const key = this.cacheKey(stackName);
    if (!opts.fresh) {
      const cached = rootsCache.get(key);
      if (cached && cached.expiresAt > Date.now()) {
        debugCount('cache hit', stackName);
        return cached.roots;
      }
    }
    debugCount(opts.fresh ? 'fresh' : 'cache miss', stackName);

    const baseDir = FileSystemService.getInstance(this.nodeId).getBaseDir();
    const stackDir = path.join(baseDir, stackName);
    const roots: StackFileRoot[] = [this.stackSourceRoot(stackDir)];

    const model = await this.renderModel(stackName);
    if (!model) {
      // Render failure: only the stack-source root survives (never depends on a
      // render). Cache the stack-source-only result, never a stale allowlist.
      debugCount('render failure', stackName);
      rootsCache.set(key, { roots, expiresAt: Date.now() + ROOTS_CACHE_TTL_MS });
      return roots;
    }

    roots.push(...(await this.discoverVolumeRoots(model, baseDir, stackDir)));
    rootsCache.set(key, { roots, expiresAt: Date.now() + ROOTS_CACHE_TTL_MS });
    return roots;
  }

  /**
   * Resolve a client-supplied rootId to a server-derived root. Throws INVALID_ROOT
   * for an unknown/forged id. Writes pass `fresh: true` to bypass the cache, so a
   * removed mount can never be written through a stale allowlist.
   */
  async resolveRoot(stackName: string, rootId: string, opts: { fresh?: boolean } = {}): Promise<StackFileRoot> {
    if (!isValidStackName(stackName)) {
      throw Object.assign(new Error('Invalid stack name'), { code: 'INVALID_STACK_NAME' });
    }
    // The stack-source root never depends on a compose render, so resolve it
    // directly. This keeps plain stack-source file ops (the common case, and all
    // existing API clients that send no rootId) off the docker-compose render
    // path entirely.
    if (rootId === STACK_SOURCE_ROOT_ID) {
      const baseDir = FileSystemService.getInstance(this.nodeId).getBaseDir();
      return this.stackSourceRoot(path.join(baseDir, stackName));
    }
    const roots = await this.listRoots(stackName, opts);
    const root = roots.find((r) => r.id === rootId);
    if (!root) {
      throw Object.assign(new Error('Unknown file root'), { code: 'INVALID_ROOT' });
    }
    return root;
  }

  /**
   * Group a model's bind declarations by the canonical directory each resolves
   * to, probing each declared source once.
   */
  private async groupBinds(model: EffectiveModel, stackDir: string): Promise<Map<string, BindGroup>> {
    const probeByRaw = new Map<string, { canonical: string; accessible: boolean; isDir: boolean }>();
    const bindByCanonical = new Map<string, BindGroup>();
    for (const svc of model.services) {
      for (const m of svc.storageMounts ?? []) {
        if (m.type !== 'bind' || !m.source) continue;
        const mount: RootMount = { service: svc.name, containerPath: m.target, readOnly: m.readOnly };
        const rawAbs = path.isAbsolute(m.source) ? m.source : path.resolve(stackDir, m.source);
        let probe = probeByRaw.get(rawAbs);
        if (!probe) {
          probe = await probeBindRootAccess(rawAbs);
          probeByRaw.set(rawAbs, probe);
        }
        let group = bindByCanonical.get(probe.canonical);
        if (!group) {
          group = {
            canonical: probe.canonical,
            accessible: probe.accessible,
            isDir: probe.isDir,
            dockerSock: false,
            dangerousSource: false,
            mounts: [],
            declaredSources: new Set<string>(),
          };
          bindByCanonical.set(probe.canonical, group);
        }
        group.mounts.push(mount);
        group.declaredSources.add(rawAbs);
        if (isDangerousHostPath(rawAbs)) group.dangerousSource = true;
        if (isDockerSocketMount({ source: m.source, target: m.target })) group.dockerSock = true;
      }
    }
    return bindByCanonical;
  }

  private async discoverVolumeRoots(
    model: EffectiveModel,
    baseDir: string,
    stackDir: string,
  ): Promise<StackFileRoot[]> {
    const bindByCanonical = await this.groupBinds(model, stackDir);
    const volByName = new Map<string, { name: string; mounts: RootMount[] }>();

    for (const svc of model.services) {
      for (const m of svc.storageMounts ?? []) {
        const mount: RootMount = { service: svc.name, containerPath: m.target, readOnly: m.readOnly };
        if (m.type === 'named' && m.source) {
          const resolvedName = model.volumes[m.source]?.name ?? m.source;
          let group = volByName.get(resolvedName);
          if (!group) {
            group = { name: resolvedName, mounts: [] };
            volByName.set(resolvedName, group);
          }
          group.mounts.push(mount);
        }
        // binds are grouped above; anonymous / tmpfs mounts have no stable browse target and are skipped.
      }
    }

    const managedRoots = await resolveManagedRoots(baseDir);
    const roots: StackFileRoot[] = [];
    for (const group of bindByCanonical.values()) {
      const root = this.buildBindRoot(group, managedRoots, stackDir);
      if (root) roots.push(root);
    }
    for (const group of volByName.values()) {
      roots.push(await this.buildVolumeRoot(group));
    }
    return roots;
  }

  /**
   * The cached recovery roots of a stack, or null when none are cached. Never
   * renders, so a node-wide read can use what other requests already paid for.
   */
  peekFsRoots(stackName: string): FsRootListing | null {
    const cached = fsRootsCache.get(this.cacheKey(stackName));
    return cached && cached.expiresAt > Date.now() ? cached.listing : null;
  }

  /**
   * What is known of a stack's roots without a render: its source directory. The
   * binds are unknown, so the outcome is the one a model that will not render has.
   * A name `listFsRoots` refuses is refused here too, so both answer alike.
   */
  async sourceOnlyFsRoots(stackName: string): Promise<FsRootListing> {
    if (!isValidStackName(stackName)) {
      throw Object.assign(new Error('Invalid stack name'), { code: 'INVALID_STACK_NAME' });
    }
    return { outcome: 'unrenderable', roots: [await this.sourceDeclaration(stackName)], volumeMounts: [] };
  }

  private async sourceDeclaration(stackName: string): Promise<FsRootDeclaration> {
    const probed = await probeBindRootAccess(path.join(FileSystemService.getInstance(this.nodeId).getBaseDir(), stackName));
    return {
      rootId: STACK_SOURCE_ROOT_ID,
      role: 'stack_source',
      senchoPath: probed.canonical,
      declaredSources: [],
      mounts: [],
      label: 'Stack source',
      accessible: probed.accessible,
      isDirectory: probed.isDir,
      dangerous: false,
      managedSourceOverlap: false,
      readonly: false,
    };
  }

  /**
   * The directories a stack's recovery points may cover: the stack source and
   * every bind group, each with the explorer's own verdicts. Never a client
   * path: the caller matches a server-minted `rootId` against this list. The
   * named volumes the services mount come with them, for the dependency check.
   *
   * `fresh` bypasses the cache, for a caller about to change data.
   */
  async listFsRoots(stackName: string, opts: { fresh?: boolean } = {}): Promise<FsRootListing> {
    if (!isValidStackName(stackName)) {
      throw Object.assign(new Error('Invalid stack name'), { code: 'INVALID_STACK_NAME' });
    }
    const key = this.cacheKey(stackName);
    if (!opts.fresh) {
      const cached = fsRootsCache.get(key);
      if (cached && cached.expiresAt > Date.now()) return cached.listing;
    }
    const listing = await this.fsRootsOf(stackName, await renderStackModel(this.nodeId, stackName));
    if (listing.outcome !== 'unrenderable') fsRootsCache.set(key, { listing, expiresAt: Date.now() + ROOTS_CACHE_TTL_MS });
    return listing;
  }

  /** The same listing from a model the caller rendered. Neither reads nor fills the cache. */
  async fsRootsOf(stackName: string, model: RenderResult): Promise<FsRootListing> {
    if (model === 'unrenderable') return this.sourceOnlyFsRoots(stackName);
    const baseDir = FileSystemService.getInstance(this.nodeId).getBaseDir();
    const stackDir = path.join(baseDir, stackName);
    const source = await this.sourceDeclaration(stackName);
    if (model === null) return { outcome: 'absent', roots: [source], volumeMounts: [] };
    const managedRoots = await resolveManagedRoots(baseDir);
    const roots: FsRootDeclaration[] = [source];
    for (const group of (await this.groupBinds(model, stackDir)).values()) {
      // A bind of the stack directory itself is the stack source root, declared
      // a second time: its declarations are aliases of that root.
      if (group.canonical === stackDir || group.canonical === source.senchoPath) {
        source.declaredSources.push(...group.declaredSources);
        source.mounts.push(...group.mounts);
        continue;
      }
      const verdict = this.buildBindRoot(group, managedRoots, stackDir);
      roots.push({
        rootId: verdict?.id ?? `bind:${shortHash(group.canonical)}`,
        role: 'bind',
        senchoPath: group.canonical,
        declaredSources: [...group.declaredSources].sort(),
        mounts: group.mounts,
        label: verdict?.label ?? group.canonical,
        accessible: group.accessible,
        isDirectory: group.isDir,
        dangerous: verdict?.dangerous ?? true,
        managedSourceOverlap: verdict?.managedSourceOverlap ?? false,
        readonly: group.mounts.every((m) => m.readOnly),
      });
    }
    source.declaredSources.sort();
    const volumeMounts: DeclaredVolumeMount[] = [];
    for (const mount of model.services.flatMap((service) => service.storageMounts ?? [])) {
      if (mount.type !== 'named' || !mount.source) continue;
      const volume = model.volumes[mount.source];
      volumeMounts.push({ name: volume?.name ?? mount.source, bindDevice: volume?.bindDevice ?? null, readOnly: mount.readOnly });
    }
    return { outcome: 'rendered', roots, volumeMounts };
  }

  private buildBindRoot(
    group: BindGroup,
    managedRoots: string[],
    stackDir: string,
  ): StackFileRoot | null {
    const { canonical } = group;

    // A bind equal to the stack dir is already served (with protected-file
    // enforcement) by the stack-source root; do not expose a second, unprotected
    // editable root for it.
    if (canonical === stackDir) return null;

    const inStack = isPathWithinBase(canonical, stackDir); // strictly within (equal handled above)
    // A bind that overlaps a Sencho-managed area (the compose base, a sibling
    // stack, the data dir holding sencho.db / encryption.key, the application
    // root holding Sencho's program files, or the OS temp root and configurable
    // tool paths holding transient registry credentials and the Trivy binary)
    // must never become a browsable/editable root. Compare in both directions so
    // a mount equal to, inside, or an ancestor of a managed dir is caught.
    const overlapsManaged = (dir: string): boolean => isPathWithinBase(canonical, dir) || isPathWithinBase(dir, canonical);
    const overlap = !inStack && managedRoots.some(overlapsManaged);
    const dangerous = isDangerousHostPath(canonical) || group.dangerousSource || group.dockerSock;
    const readonly = group.mounts.every((m) => m.readOnly);
    const isFile = group.accessible && !group.isDir;

    let warning: string | null = null;
    if (overlap) {
      warning = "This mount overlaps a Sencho-managed area (stack storage, data, application, or temporary credential files) and cannot be browsed.";
    } else if (dangerous) {
      warning = 'This mount targets a protected host path and cannot be browsed.';
    } else if (!group.accessible) {
      warning = 'Sencho cannot access this host path. Bind it into the Sencho container to browse it.';
    } else if (isFile) {
      warning = 'This bind mount targets a single file, not a directory.';
    }

    const browsable = group.accessible && group.isDir && !dangerous && !overlap;
    const writable = browsable && !readonly;
    const label = group.mounts[0]?.containerPath || path.basename(canonical) || canonical;

    return {
      id: `bind:${shortHash(canonical)}`,
      kind: 'bind',
      label,
      hostPathOrName: canonical,
      mounts: group.mounts,
      readonly,
      accessible: group.accessible,
      browsable,
      writable,
      chmodable: browsable,
      dangerous,
      managedSourceOverlap: overlap,
      warning,
      backend: 'fs',
    };
  }

  private async buildVolumeRoot(group: { name: string; mounts: RootMount[] }): Promise<StackFileRoot> {
    let accessible = false;
    let secret = isReservedSecretVolumeName(group.name);
    let warning: string | null = null;
    try {
      const info = await DockerController.getInstance(this.nodeId).getDocker().getVolume(group.name).inspect();
      accessible = true;
      if (isSecretVolume(info.Labels)) secret = true;
    } catch (err) {
      // Distinguish a genuine 404 (volume absent) from a transient Docker failure
      // (daemon unreachable, proxy hop down) so the warning is honest and a
      // non-404 leaves a server-side trail rather than silently reading as "gone".
      const e = err as { statusCode?: number; message?: string };
      const notFound = e.statusCode === 404 || /no such volume/i.test(e.message ?? '');
      if (!notFound) {
        console.warn('[StackFileRoots] volume inspect failed for %s:',
          sanitizeForLog(group.name), sanitizeForLog(getErrorMessage(err, 'unknown')));
      }
      warning = notFound
        ? 'Sencho could not resolve this named volume on the owning node.'
        : 'Sencho could not reach Docker to resolve this named volume; it may be temporarily unavailable.';
    }
    const readonly = group.mounts.every((m) => m.readOnly);
    // A secret volume is listed so the stack's mounts stay truthful, but no
    // file route can open it: not browsable, not writable.
    if (secret) warning = secretVolumeAccessMessage(group.name);
    const browsable = accessible && !secret;
    return {
      id: `volume:${shortHash(group.name)}`,
      kind: 'volume',
      label: group.name,
      hostPathOrName: group.name,
      mounts: group.mounts,
      readonly,
      accessible,
      browsable,
      writable: browsable && !readonly,
      chmodable: false,
      dangerous: false,
      managedSourceOverlap: false,
      warning,
      backend: 'helper',
    };
  }
}
