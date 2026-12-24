/**
 * What the policy gate is asked about when an operation restores a captured
 * image instead of deploying a declared one.
 *
 * The answer is always the captured image itself: its image ID, or a repo
 * digest proven to resolve to that ID on this node. Never a moving declared
 * tag, and never a held tag, which the scanner refuses as recovery state.
 */
import DockerController from './DockerController';
import type { StackRecoveryServiceCapture } from './recoveryServicesJson';
import { getErrorMessage } from '../utils/errors';
import { isSenchoRollbackHoldRef } from '../utils/senchoRollbackHold';

/** The image a reference resolves to on the node, or null when the node does not hold it. */
export async function inspectLocalImage(nodeId: number, ref: string): Promise<{ Id?: string } | null> {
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
export async function capturedImageScanTarget(
  nodeId: number,
  imageId: string,
  repoDigest: string | null | undefined,
): Promise<string> {
  // An image known only by its held tag can report a digest under that name.
  if (!repoDigest || isSenchoRollbackHoldRef(repoDigest)) return imageId;
  const resolved = await inspectLocalImage(nodeId, repoDigest).catch(() => null);
  return resolved?.Id === imageId ? repoDigest : imageId;
}

export type HeldImageTargets =
  | { ok: true; refs: string[] }
  /** `mismatch`: the point is proven not to restore what it captured. `unreadable`: that could not be determined. */
  | { ok: false; reason: 'mismatch' | 'unreadable'; error: string };

/**
 * Prove that each held tag a rollback launches still names the image it was
 * captured from, then list every captured image for the policy gate.
 *
 * A held tag that is gone is not refused here: Compose cannot launch it, and
 * the restore reports it as a missing held image.
 */
export async function resolveHeldImageTargets(
  nodeId: number,
  services: StackRecoveryServiceCapture[],
): Promise<HeldImageTargets> {
  const refs = new Set<string>();
  for (const { serviceName, replicas } of services) {
    for (const { imageId, repoDigest, rollbackTag } of replicas) {
      if (rollbackTag?.trim()) {
        let held: { Id?: string } | null;
        try {
          held = await inspectLocalImage(nodeId, rollbackTag);
        } catch (error) {
          return {
            ok: false,
            reason: 'unreadable',
            error: `The held image for service "${serviceName}" could not be checked: ${getErrorMessage(error, 'unknown')}`,
          };
        }
        if (held && (!imageId || held.Id !== imageId)) {
          return {
            ok: false,
            reason: 'mismatch',
            error: `The held image for service "${serviceName}" no longer points at the image this rollback point captured.`,
          };
        }
      }
      if (imageId?.trim()) refs.add(await capturedImageScanTarget(nodeId, imageId, repoDigest));
    }
  }
  if (refs.size === 0 && services.some((s) => s.scale > 0)) {
    return {
      ok: false,
      reason: 'mismatch',
      error: 'Recovery generation has no held image references for running services',
    };
  }
  return { ok: true, refs: [...refs] };
}
