/**
 * What the policy gate is asked about when an operation restores a captured
 * image instead of deploying a declared one.
 *
 * The answer is always the captured image itself: its image ID, or a repo
 * digest proven to resolve to that ID on this node. Never a moving declared
 * tag, and never a held tag, which the scanner refuses as recovery state.
 *
 * On a multi-platform image store one image ID can cover several platform
 * variants, so the ID alone does not say what a service runs. The variant is
 * then the one Compose would start from the files being restored; when it
 * cannot be established the image is reported as unproven and the gate decides
 * it like any other scan that could not complete.
 */
import path from 'path';
import { isDeepStrictEqual } from 'util';
import { withCapturedProject } from '../helpers/capturedProject';
import { effectiveServicePlatform, nodePlatformFor } from './candidateImage';
import { DatabaseService, type StackUpdateRecoveryGenerationRow } from './DatabaseService';
import DockerController from './DockerController';
import { FileSystemService } from './FileSystemService';
import { imagePlatformLabel, platformCacheKey } from './gitops/platformNames';
import type { StackRecoveryServiceCapture } from './recoveryServicesJson';
import { parseImageRef } from './registry-api';
import { RollbackGenerationStore } from './RollbackGenerationStore';
import { resolveRollbackInventory } from './rollbackInventory';
import type { RollbackGenerationManifest } from '../types/rollbackGeneration';
import { getErrorMessage } from '../utils/errors';
import { validateImageRef } from '../utils/image-ref';
import { sanitizeForLog } from '../utils/safeLog';
import { isSenchoRollbackHoldRef } from '../utils/senchoRollbackHold';

/** One captured image as the policy gate judges it. */
export interface CapturedImageTarget {
  /** What the scanner reads: an image ID or a repo digest. */
  ref: string;
  /** The variant to read, set only when it is not the one the daemon reads by default. */
  platform: string | null;
  /**
   * The references this exact image ran under. Accepted findings are matched
   * against them, and messages show the first. A name that is not proven to
   * have meant this image is left out, so an acceptance never moves to another.
   */
  names: string[];
  /** Why the variant this service would run could not be established. */
  unproven?: string;
}

/** The platform Compose gives each service; null when the daemon picks. */
export type ServicePlatforms = Map<string, string | null>;

interface LocalImage {
  Id?: string;
  RepoDigests?: string[];
  Os?: string;
  Architecture?: string;
  Variant?: string;
  Descriptor?: { mediaType?: string };
}

interface LocalManifest {
  Kind?: string;
  Available?: boolean;
  ImageData?: { Platform?: { os?: string; architecture?: string; variant?: string } };
}

const INDEX_MEDIA_TYPES: ReadonlySet<string> = new Set([
  'application/vnd.oci.image.index.v1+json',
  'application/vnd.docker.distribution.manifest.list.v2+json',
]);

/** The image a reference resolves to on the node, or null when the node does not hold it. */
export async function inspectLocalImage(nodeId: number, ref: string): Promise<LocalImage | null> {
  try {
    return await DockerController.getInstance(nodeId).getDocker().getImage(ref).inspect();
  } catch (error) {
    const status = (error as { statusCode?: number }).statusCode;
    const message = getErrorMessage(error, '').toLowerCase();
    if (status === 404 || message.includes('no such image') || message.includes('not found')) return null;
    throw error;
  }
}

/**
 * The captured repo digest when it resolves locally to the captured image,
 * otherwise the image ID. The digest is only a better name for the same image,
 * so a failed lookup falls back to the ID, which is exact on its own.
 */
async function localScanRef(
  nodeId: number,
  imageId: string,
  repoDigest: string | null | undefined,
): Promise<string> {
  // An image known only by its held tag can report a digest under that name.
  if (!repoDigest || isSenchoRollbackHoldRef(repoDigest)) return imageId;
  const resolved = await inspectLocalImage(nodeId, repoDigest).catch(() => null);
  return resolved?.Id === imageId ? repoDigest : imageId;
}

/**
 * Whether one ID can stand for several platform variants. A classic store's ID
 * names one image config. A multi-platform store's names whatever was pulled:
 * an index, whose digest is then the ID itself.
 */
function coversSeveralPlatforms(image: LocalImage): boolean {
  if (image.Descriptor?.mediaType) return INDEX_MEDIA_TYPES.has(image.Descriptor.mediaType);
  return (image.RepoDigests ?? []).some((digest) => digest.endsWith(`@${image.Id}`));
}

/** The variants of an index this node really holds, or null when the daemon cannot list them. */
async function heldVariants(nodeId: number, imageId: string): Promise<string[] | null> {
  try {
    // The client's `inspect()` drops query options, so the call is made directly.
    const { modem } = DockerController.getInstance(nodeId).getDocker();
    const detail = await new Promise<unknown>((resolve, reject) => {
      modem.dial({
        path: `/images/${imageId}/json?`,
        method: 'GET',
        options: { manifests: true },
        statusCodes: { 200: true, 404: 'no such image', 500: 'server error' },
      }, (error, data) => (error ? reject(error) : resolve(data)));
    });
    const manifests = (detail as { Manifests?: LocalManifest[] } | null)?.Manifests;
    if (!Array.isArray(manifests)) return null;
    const labels: string[] = [];
    for (const manifest of manifests) {
      if (manifest.Kind !== 'image' || manifest.Available !== true) continue;
      const platform = manifest.ImageData?.Platform;
      const label = imagePlatformLabel({
        Os: platform?.os, Architecture: platform?.architecture, Variant: platform?.variant,
      });
      if (!label) return null;
      labels.push(label);
    }
    return labels.sort();
  } catch {
    // An older daemon has no such list; the caller then proves the variant another way.
    return null;
  }
}

/** The reference a registry serves this multi-platform image under, or the ID when none is known. */
function registryRef(image: LocalImage, captured: CapturedImageIdentity, names: string[]): string {
  const { imageId, repoDigest, builtAs } = captured;
  // The ID is the index digest, so a name only says where to look for it. The
  // one the image ran as is where it came from; the node may also hold it under
  // a name that exists nowhere else.
  const parsed = names.length > 0 ? parseImageRef(names[0]) : null;
  if (parsed) return `${parsed.registry}/${parsed.repo}@${imageId}`;
  // No registry serves a name Compose made for a build, and it can hold a
  // project name that came from a decrypted value. Services built from the same
  // content share one image, so it can carry the name of any of them.
  const madeByCompose = (digest: string): boolean => {
    const [repository] = digest.split('@');
    return !repository.includes('/') && builtAs.some((service) => repository.endsWith(`-${service}`) || repository.endsWith(`_${service}`));
  };
  return [repoDigest, ...(image.RepoDigests ?? [])].find((digest) => digest
    && !isSenchoRollbackHoldRef(digest) && !madeByCompose(digest) && digest.endsWith(`@${imageId}`)) ?? imageId;
}

interface CapturedImageIdentity {
  serviceName: string;
  imageId: string;
  repoDigest: string | null | undefined;
  /** The reference the captured container was created from; absent on older captures. */
  imageRef: string | null | undefined;
  declaredImageRef: string | null;
  /** The service names Compose can have named the image after; none for a service that is not built. */
  builtAs: readonly string[];
}

/**
 * The references proven to have named this image.
 *
 * The one its container was created from is proof. The declared one is not on
 * its own: a compose file saved with a new tag can be captured while the
 * previous image still runs. It counts when it is that same reference, or when
 * a completed scan recorded this image under it.
 */
function provenNames(nodeId: number, image: CapturedImageIdentity): string[] {
  const names = new Set<string>();
  const usable = (ref: string | null | undefined): ref is string => validateImageRef(ref)
    && !ref.startsWith('sha256:') && !isSenchoRollbackHoldRef(ref);
  if (usable(image.imageRef)) names.add(image.imageRef);
  const declared = image.declaredImageRef;
  if (usable(declared) && !names.has(declared)) {
    const digests = new Set([image.imageId]);
    const repoSha = image.repoDigest?.split('@')[1];
    if (repoSha) digests.add(repoSha);
    const scanned = [...digests].some((imageDigest) => DatabaseService.getInstance()
      .getVulnerabilityScans(nodeId, { imageRef: declared, imageDigest, status: 'completed', limit: 1 }).total > 0);
    if (scanned) names.add(declared);
  }
  return [...names];
}

/**
 * Name one captured image for the gate. `servicePlatforms` answers for the
 * files the restore will start from; it is asked only when the node holds
 * several variants of this image, because one variant is its own proof.
 */
export async function describeCapturedImage(
  nodeId: number,
  image: CapturedImageIdentity,
  servicePlatforms: () => Promise<ServicePlatforms>,
): Promise<CapturedImageTarget> {
  const names = provenNames(nodeId, image);
  const target: CapturedImageTarget = {
    ref: await localScanRef(nodeId, image.imageId, image.repoDigest),
    platform: null,
    names,
  };
  try {
    const local = await inspectLocalImage(nodeId, image.imageId);
    if (!local || !coversSeveralPlatforms(local)) return target;
    const held = await heldVariants(nodeId, image.imageId);
    if (held && held.length <= 1) return target;

    const platforms = await servicePlatforms();
    const requested = platforms.get(image.serviceName);
    if (requested === undefined) throw new Error('the service is not in the project being restored');
    // With no platform named, the daemon starts the variant it also reads by default.
    if (!requested) return target;
    const effective = effectiveServicePlatform(requested, await nodePlatformFor(nodeId));
    if (!effective.ok) throw new Error(effective.reason);
    const { platform } = effective;
    const wanted = platform
      ? platformCacheKey([platform.os, platform.architecture, platform.variant].filter(Boolean).join('/'))
      : null;
    if (!wanted) throw new Error('this node did not report its platform');
    if (wanted === imagePlatformLabel(local)) return target;
    if (held && !held.includes(wanted)) throw new Error(`this node does not hold its ${wanted} variant`);
    return {
      ...target,
      ref: registryRef(local, image, names),
      platform: wanted,
    };
  } catch (error) {
    return {
      ...target,
      unproven: `The platform variant service "${image.serviceName}" would run could not be established: `
        + getErrorMessage(error, 'unknown'),
    };
  }
}

/** What each held tag names right now, so a later look can tell whether it moved. */
export type HeldImageState = Map<string, string>;

type HeldImageRefusal =
  /** `mismatch`: the point is proven not to restore what it captured. `unreadable`: that could not be determined. */
  { ok: false; reason: 'mismatch' | 'unreadable'; error: string };

export type HeldImageTargets = { ok: true; images: CapturedImageTarget[]; state: HeldImageState } | HeldImageRefusal;

const DEPLOY_AGAIN = 'Deploy the version you want again.';

/**
 * Prove that each held tag a rollback launches still names the image it was
 * captured from. `before` is an earlier answer: a tag whose image now starts
 * another variant is refused too, although its ID is unchanged.
 *
 * A held tag that is gone is not refused here: Compose cannot launch it, and
 * the restore reports it as a missing held image.
 */
export async function checkHeldImages(
  nodeId: number,
  services: StackRecoveryServiceCapture[],
  before?: HeldImageState,
): Promise<{ ok: true; state: HeldImageState } | HeldImageRefusal> {
  const state: HeldImageState = new Map();
  for (const { serviceName, replicas } of services) {
    for (const { imageId, rollbackTag } of replicas) {
      const key = `${rollbackTag}|${imageId}`;
      if (!rollbackTag?.trim() || state.has(key)) continue;
      let held: LocalImage | null;
      let variants: string[] | null = null;
      try {
        held = await inspectLocalImage(nodeId, rollbackTag);
        if (held?.Id && coversSeveralPlatforms(held)) variants = await heldVariants(nodeId, held.Id);
      } catch (error) {
        // The refusal is stored and notified, so Docker's own words stay in the log.
        console.error(
          '[Recovery] Could not read the held image of service "%s": %s',
          sanitizeForLog(serviceName), sanitizeForLog(getErrorMessage(error, 'unknown')),
        );
        return {
          ok: false,
          reason: 'unreadable',
          error: `The held image for service "${serviceName}" could not be checked.`,
        };
      }
      if (!held) continue;
      const seen = JSON.stringify([held.Id, imagePlatformLabel(held), variants]);
      const earlier = before?.get(key);
      if (!imageId || held.Id !== imageId || (earlier !== undefined && earlier !== seen)) {
        return {
          ok: false,
          reason: 'mismatch',
          error: `The held image for service "${serviceName}" is no longer the one this rollback point captured. ${DEPLOY_AGAIN}`,
        };
      }
      state.set(key, seen);
    }
  }
  return { ok: true, state };
}

/**
 * The stack files a rollback to this point may replace or remove: those it
 * holds or manages, and, when it recorded no input it could not hold, those the
 * live project declares (`RollbackGenerationStore.restoreGeneration`). The
 * restore spares some of these; it changes no others.
 */
async function pathsRollbackMayChange(
  nodeId: number,
  stackName: string,
  manifest: RollbackGenerationManifest,
): Promise<string[]> {
  const held = manifest.entries.filter((entry) => entry.state === 'present').map((entry) => entry.relativePath);
  const removable = [...manifest.managedRelativePaths, ...manifest.entries.map((entry) => entry.relativePath)];
  if ((manifest.uncapturedInputs ?? []).length === 0) {
    const live = await resolveRollbackInventory(nodeId, stackName);
    removable.push(...live.entries.map((entry) => entry.relativePath), ...live.ownedUncapturedRelativePaths);
  }
  const leftAlone = new Set(manifest.uncapturedRelativePaths ?? []);
  return [...held, ...removable.filter((rel) => !leftAlone.has(rel))];
}

/** The platforms the captured project gives its services, read from a private copy of its files. */
async function capturedServicePlatforms(row: StackUpdateRecoveryGenerationRow): Promise<ServicePlatforms> {
  const { node_id: nodeId, stack_name: stackName, content_path: contentPath } = row;
  if (!contentPath) throw new Error('the rollback point holds no project files');
  const baseDir = path.resolve(FileSystemService.getInstance(nodeId).getBaseDir());
  const liveStackDir = path.resolve(baseDir, stackName);
  if (!liveStackDir.startsWith(baseDir + path.sep)) throw new Error('the stack folder is not valid');
  const manifest = await RollbackGenerationStore.readVerifiedGeneration(nodeId, stackName, contentPath);
  const { invocation, uncapturedRelativePaths } = manifest;
  const { ComposeService } = await import('./ComposeService');
  return withCapturedProject(
    liveStackDir,
    (dir) => RollbackGenerationStore.copyPresentFilesToDir(nodeId, stackName, contentPath, dir),
    uncapturedRelativePaths ?? [],
    () => pathsRollbackMayChange(nodeId, stackName, manifest),
    async (project) => {
      const read = () => ComposeService.getInstance(nodeId)
        .servicePlatforms(stackName, { project, invocation: invocation ?? null });
      const platforms = await read();
      while (await project.linkAddedInputs()) {
        if (!isDeepStrictEqual(await read(), platforms)) {
          throw new Error('a project file added since the rollback point was captured changes it');
        }
      }
      return platforms;
    },
  );
}

/**
 * Check a rollback point's held tags, then name every captured image, with the
 * variant its service would run, for the policy gate.
 */
export async function resolveHeldImageTargets(
  row: StackUpdateRecoveryGenerationRow,
  services: StackRecoveryServiceCapture[],
): Promise<HeldImageTargets> {
  const checked = await checkHeldImages(row.node_id, services);
  if (!checked.ok) return checked;
  let platforms: Promise<ServicePlatforms> | undefined;
  const servicePlatforms = () => (platforms ??= capturedServicePlatforms(row));
  const images = new Map<string, CapturedImageTarget>();
  const serviceNames = services.map(({ serviceName }) => serviceName);
  for (const { serviceName, declaredImageRef, hasBuild, replicas } of services) {
    const builtAs = hasBuild ? serviceNames : [];
    for (const { imageId, repoDigest, imageRef } of replicas) {
      if (!imageId?.trim()) continue;
      const image = await describeCapturedImage(
        row.node_id, { serviceName, imageId, repoDigest, imageRef, declaredImageRef, builtAs }, servicePlatforms,
      );
      images.set(JSON.stringify(image), image);
    }
  }
  if (images.size === 0 && services.some((s) => s.scale > 0)) {
    return {
      ok: false,
      reason: 'mismatch',
      error: 'Recovery generation has no held image references for running services',
    };
  }
  return { ok: true, images: [...images.values()], state: checked.state };
}
