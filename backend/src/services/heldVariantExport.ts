import fs from 'fs';
import os from 'os';
import path from 'path';
import type { Readable } from 'stream';
import { pipeline } from 'stream/promises';
import { isDeepStrictEqual } from 'util';
import type Docker from 'dockerode';
import { coversSeveralPlatforms, type LocalImage } from './candidateImage';
import DockerController from './DockerController';
import { platformLabelOf, readNodePlatform } from './gitops/effectiveArtifactContext';
import { imagePlatformLabel, platformCacheKey } from './gitops/platformNames';

/** What a scan of a held variant reads, and the layers Docker reports for the variant it starts. */
export interface HeldVariant {
  /** The export of the variant; null when this engine cannot make one, and the scan reads the reference. */
  file: string | null;
  layers: string[];
}

/**
 * Whether a scan read the variant Docker starts. Docker picks one by the platform
 * in the index of the image, which can say more than the image itself. A list
 * that is missing or empty proves nothing.
 */
export function readsStartedVariant(held: HeldVariant, readLayers: string[]): boolean {
  return held.layers.length > 0 && isDeepStrictEqual(held.layers, readLayers);
}

/**
 * Whether the engine is too old to export one variant of an image: it ignores
 * the platform before API 1.48. This is read from the version and not from a
 * failed export, which can have any cause. A version that is not known does not
 * count as old.
 */
async function exportsWholeImagesOnly(docker: Docker): Promise<boolean> {
  const { ApiVersion } = await docker.version().catch(() => ({ ApiVersion: undefined }));
  const [, major, minor] = /^(\d+)\.(\d+)$/.exec(ApiVersion ?? '') ?? [];
  return major !== undefined && (Number(major) < 1 || (Number(major) === 1 && Number(minor) < 48));
}

/**
 * Whether the node can hold several variants of `image` that its own content
 * does not tell apart. Docker then starts one by the index, and a report cannot
 * say which one it is about. An engine that lists no variants leaves this open
 * for 32-bit ARM, the architecture that is published in several.
 */
async function variantIsUncertain(docker: Docker, image: LocalImage): Promise<boolean> {
  if (image.Variant) return false;
  const listed = (await docker.listImages({ manifests: true })).find((entry) => entry.Id === image.Id)?.Manifests;
  if (!listed) return image.Architecture === 'arm';
  return listed.filter((entry) => entry.Available && entry.Kind === 'image'
    && entry.Descriptor.platform?.architecture === image.Architecture).length > 1;
}

/**
 * Write the variant a node holds of `ref` to an archive when a scan cannot read
 * the image by that reference; null when it can. The caller removes the folder
 * of the archive.
 *
 * Trivy asks the daemon for the whole image. A multi-platform image store then
 * describes the variant of the node's own platform, and fails when the node
 * holds only another one. An export that names the variant works, and it is the
 * content the node starts. `digest` and `platform` are what the scan is recorded
 * under, so an image that is no longer that one is not exported. An older engine
 * has no such export; Trivy can still read the image there when it has its layers.
 */
export async function exportHeldVariant(
  nodeId: number, ref: string, digest: string, platform: string, tempPrefix: string, signal: AbortSignal,
): Promise<HeldVariant | null> {
  const nodePlatform = platformLabelOf(await readNodePlatform(nodeId));
  if (!nodePlatform || platformCacheKey(nodePlatform) === platform) return null;
  const docker = DockerController.getInstance(nodeId).getDocker();
  const image = await docker.getImage(ref).inspect() as LocalImage & { RootFS?: { Layers?: string[] } };
  // The ID of an image with several variants is the digest that names them all.
  if (!coversSeveralPlatforms(image) || image.Id !== digest || imagePlatformLabel(image) !== platform) return null;
  const layers = image.RootFS?.Layers ?? [];
  if (await exportsWholeImagesOnly(docker)) {
    if (await variantIsUncertain(docker, image)) {
      throw new Error(`The node can hold several variants of ${ref}, and which one Docker starts could not be confirmed`);
    }
    return { file: null, layers };
  }

  const directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), tempPrefix));
  try {
    // The client's `get()` takes no options, so the call is made directly.
    const content = await new Promise<Readable>((resolve, reject) => {
      docker.modem.dial({
        path: `/images/${digest}/get?`,
        method: 'GET',
        options: {
          platform: { os: image.Os, architecture: image.Architecture, ...(image.Variant ? { variant: image.Variant } : {}) },
        },
        isStream: true,
        abortSignal: signal,
        statusCodes: { 200: true, 400: 'bad parameter', 404: 'no such image', 500: 'server error' },
      }, (error, data) => (error ? reject(error) : resolve(data as Readable)));
    });
    const file = path.join(directory, 'image.tar');
    await pipeline(content, fs.createWriteStream(file, { mode: 0o600 }), { signal });
    return { file, layers };
  } catch (error) {
    await fs.promises.rm(directory, { recursive: true, force: true });
    throw error;
  }
}
