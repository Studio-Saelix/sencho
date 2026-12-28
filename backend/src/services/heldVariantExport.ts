import fs from 'fs';
import os from 'os';
import path from 'path';
import type { Readable } from 'stream';
import { pipeline } from 'stream/promises';
import { isDeepStrictEqual } from 'util';
import { coversSeveralPlatforms, type LocalImage } from './candidateImage';
import DockerController from './DockerController';
import { platformLabelOf, readNodePlatform } from './gitops/effectiveArtifactContext';
import { imagePlatformLabel, platformCacheKey } from './gitops/platformNames';

/** An export of an image, and the layers Docker reports for the variant it starts. */
export interface HeldVariantExport {
  file: string;
  layers: string[];
}

/**
 * Whether a scan read the variant Docker starts. Docker picks one by the platform
 * in the index of the image, which can say more than the image itself. A list
 * that is missing or empty proves nothing.
 */
export function readsStartedVariant(exported: HeldVariantExport, readLayers: string[]): boolean {
  return exported.layers.length > 0 && isDeepStrictEqual(exported.layers, readLayers);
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
 * under, so an image that is no longer that one is not exported.
 */
export async function exportHeldVariant(
  nodeId: number, ref: string, digest: string, platform: string, tempPrefix: string, signal: AbortSignal,
): Promise<HeldVariantExport | null> {
  const nodePlatform = platformLabelOf(await readNodePlatform(nodeId));
  if (!nodePlatform || platformCacheKey(nodePlatform) === platform) return null;
  const docker = DockerController.getInstance(nodeId).getDocker();
  const image = await docker.getImage(ref).inspect() as LocalImage & { RootFS?: { Layers?: string[] } };
  // The ID of an image with several variants is the digest that names them all.
  if (!coversSeveralPlatforms(image) || image.Id !== digest || imagePlatformLabel(image) !== platform) return null;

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
    return { file, layers: image.RootFS?.Layers ?? [] };
  } catch (error) {
    await fs.promises.rm(directory, { recursive: true, force: true });
    throw error;
  }
}
