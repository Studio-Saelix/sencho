import type Docker from 'dockerode';
import {
  fsGenerationChanged,
  locateStoredFsRoot,
  nestedMountExclusions,
  observeFsRootInUse,
  proveHostRoot,
  readFsRootEnvironment,
  readOwnMounts,
  resolveFsRootDependents,
  storedFsRootSenchoPath,
  type FsRootEnvironment,
} from './fsRoots';
import {
  describeStoredLocator,
  generationTokenMatchesVolume,
  resolveVolumeDependents,
  type DependentResolution,
  type InUseObservation,
} from './volumeSources';
import { existingDependents, type StorageAccessTarget } from './authorization';
import { RecoveryError } from './redaction';
import type { ResticHostRootDeps } from './restic/ResticEngine';
import type { RecoveryHelperRunner } from './restic/helperRunner';
import type { StorageIdentity, StorageKind } from './types';

/**
 * The one seam between the recovery engine and the kind of storage it protects.
 *
 * Routes, the operation runner and the overwrite pipeline ask these questions of
 * a stored identity and never branch on its kind themselves. The named-volume
 * adapter wraps the functions volumes always used, unchanged; the host-directory
 * adapter answers from `fsRoots.ts`.
 */
export interface StorageAdapterContext {
  nodeId: number;
  docker: Docker;
  knownStackNames: readonly string[];
  ownerNodeKey: string;
}

export interface StorageAdapter {
  readonly kind: StorageKind;
  /**
   * Every stack that depends on the stored storage now. `render` renders every
   * stack's model (a decision to change or read data); without it a listing or a
   * read of recorded work uses what is cached.
   */
  dependents(storage: StorageIdentity, options: { render: boolean }): Promise<DependentResolution>;
  /** Whether a listing can already see that the storage was recreated, without starting a helper. */
  liveGenerationChanged(storage: StorageIdentity): Promise<boolean>;
}

/**
 * Whether a resolution leaves the caller to the node-wide check: a model that
 * would not render makes the dependent set unknown, and a container that belongs
 * to no stack uses the storage (see `unownedContainer`).
 */
function requiresNodeWideCheck(resolution: DependentResolution): boolean {
  if (resolution.kind === 'unrenderable') return true;
  return resolution.unownedContainer === true;
}

/**
 * What an access to a stored storage is decided on, or null for the node-wide
 * check. Capture, restore, verify, overwrite, resolve, lock release, the point
 * history and the storage listing ask this, and so do the read and the
 * cancel of a directory's operation. Those two decide a volume's operation from
 * the stacks recorded as declaring it and the ones its overwrite stopped, without
 * Docker, and ask this only when no stack is recorded as declaring it: a
 * container, or the overwrite alone, is all that names one (`authorizeOperation`
 * in the recovery routes).
 *
 * A storage with points that no stack is found using now is detached, and that
 * is asked before the node-wide check: a container no stack owns, a directory
 * Sencho cannot place and a model that would not render do not name a stack that
 * uses it, except that a stack always uses its own source directory, rendered or
 * not. The current dependents decide, as they do for reading a point's contents,
 * so both give one answer. A stack found using it keeps the node-wide check when
 * the full set is unknown, and so does a storage that has never held a point.
 */
export function storageAccessTargetFor(input: {
  storageKey: string;
  resolution: DependentResolution;
  knownStackNames: readonly string[];
  hasHistoricalPoints: boolean;
}): StorageAccessTarget | null {
  const { storageKey, resolution, knownStackNames, hasHistoricalPoints } = input;
  const nodeWide = requiresNodeWideCheck(resolution);
  const detached = nodeWide && hasHistoricalPoints && resolution.current.length === 0;
  if (nodeWide && !detached) return null;
  return {
    storageKey,
    liveDependents: existingDependents(resolution.dependents, knownStackNames),
    hasHistoricalPoints,
    knownStackNames,
    detached,
  };
}

class NamedVolumeAdapter implements StorageAdapter {
  readonly kind = 'named_volume' as const;
  constructor(private readonly ctx: StorageAdapterContext) {}

  async dependents(storage: StorageIdentity, options: { render: boolean }): Promise<DependentResolution> {
    // The volume may be gone by now (that is when a point is needed), so the
    // stored locator is described, not required.
    const described = await describeStoredLocator({
      docker: this.ctx.docker,
      ownerNodeKey: this.ctx.ownerNodeKey,
      locator: storage.locator,
    });
    return resolveVolumeDependents({
      nodeId: this.ctx.nodeId,
      ownerNodeKey: this.ctx.ownerNodeKey,
      knownStackNames: this.ctx.knownStackNames,
      volumeName: storage.locator,
      volumeLabels: described.labels,
      render: options.render,
      docker: this.ctx.docker,
    });
  }

  async liveGenerationChanged(storage: StorageIdentity): Promise<boolean> {
    const described = await describeStoredLocator({
      docker: this.ctx.docker,
      ownerNodeKey: this.ctx.ownerNodeKey,
      locator: storage.locator,
    });
    return !generationTokenMatchesVolume(storage.generationToken, described.createdAt);
  }
}

class HostDirectoryAdapter implements StorageAdapter {
  readonly kind = 'bind_root' as const;
  private environment: Promise<FsRootEnvironment> | null = null;
  constructor(private readonly ctx: StorageAdapterContext) {}

  private env(): Promise<FsRootEnvironment> {
    if (!this.environment) this.environment = readFsRootEnvironment(this.ctx.nodeId, this.ctx.docker);
    return this.environment;
  }

  async dependents(storage: StorageIdentity, options: { render: boolean }): Promise<DependentResolution> {
    const environment = await this.env();
    const senchoPath = await storedFsRootSenchoPath(storage.locator, environment);
    // A root Sencho can no longer place in its own namespace cannot be matched
    // against any stack, so only the recorded dependents and the containers
    // speak for it, and the answer is unknown: the node-wide check applies.
    const resolution = await resolveFsRootDependents({
      nodeId: this.ctx.nodeId,
      storageKey: storage.storageKey,
      knownStackNames: this.ctx.knownStackNames,
      root: { senchoPath: senchoPath ?? storage.locator, hostPath: storage.locator, aliases: [] },
      render: options.render,
      onlyStacks: senchoPath === null ? [] : undefined,
      docker: this.ctx.docker,
      environment,
    });
    if (senchoPath === null) return { ...resolution, kind: 'unrenderable', stackName: '' };
    return resolution;
  }

  async liveGenerationChanged(storage: StorageIdentity): Promise<boolean> {
    const senchoPath = await storedFsRootSenchoPath(storage.locator, await this.env());
    if (senchoPath === null) return true;
    return fsGenerationChanged(storage.generationToken, senchoPath);
  }
}

/** The adapter for a stored identity's kind. */
export function storageAdapterFor(kind: StorageKind, ctx: StorageAdapterContext): StorageAdapter {
  return kind === 'bind_root' ? new HostDirectoryAdapter(ctx) : new NamedVolumeAdapter(ctx);
}

/**
 * The engine's host-directory dependencies. Each capture proves the stored root
 * again (the admission proved it with every declared alias), lists the mounts
 * below it, and re-reads the token after the bytes were read.
 */
export function hostRootEngineDeps(ctx: { docker: Docker; runner: () => RecoveryHelperRunner }): ResticHostRootDeps {
  return {
    prepareSource: async (storage, engineCtx) => {
      const location = await locateStoredFsRoot(storage.locator);
      const proven = await proveHostRoot({
        runner: ctx.runner(),
        operationId: engineCtx.operationId,
        senchoPath: location.senchoPath,
        hostPath: location.hostPath,
        followSenchoPath: true,
        signal: engineCtx.signal,
      });
      // The fresh proof says the two namespaces agree on what is at the path
      // now. The guard must pin the directory admission authorized, not whatever
      // was swapped in since, so the proof's identity has to be this storage's.
      if (proven.generationToken !== storage.generationToken) {
        throw new RecoveryError('identity_unknown', {
          detail: 'The directory at this path is not the one this point was admitted for. It was replaced or recreated, so nothing was read.',
        });
      }
      const exclusions = await nestedMountExclusions({
        runner: ctx.runner(),
        operationId: engineCtx.operationId,
        root: proven.root,
        signal: engineCtx.signal,
      });
      return { root: proven.root, exclusions };
    },
    readGenerationToken: async (storage, engineCtx) => {
      const location = await locateStoredFsRoot(storage.locator);
      const proven = await proveHostRoot({
        runner: ctx.runner(),
        operationId: engineCtx.operationId,
        senchoPath: location.senchoPath,
        hostPath: location.hostPath,
        followSenchoPath: true,
        signal: engineCtx.signal,
      });
      return proven.generationToken;
    },
    observeInUse: async (storage): Promise<InUseObservation> => {
      const location = await locateStoredFsRoot(storage.locator);
      return observeFsRootInUse({ docker: ctx.docker, root: location, ownMounts: await readOwnMounts() });
    },
  };
}
