/**
 * Delivery evidence for a Git-managed Blueprint rollout's environment files,
 * as the read model uses it. Kept free of filesystem and service imports so the
 * projection can read it without pulling in the delivery code.
 */

/** The generation-side value recorded when a generation declares no environment files. */
export const NO_ENV_INPUTS = 'none';

/**
 * Whether a target's acknowledged apply delivered what the generation declares.
 * A generation that declares nothing, or that no rollout has read yet, asks for
 * no evidence.
 *
 * Both digests are taken over the same records: path and sha256 of each file.
 * The generation side also folds in an `undeliverable:<kind>` record for each
 * problem, which no apply can echo, so a generation with a problem never
 * counts as delivered on any target.
 */
export function envInputsDelivered(
  generationDigest: string | null | undefined,
  targetDigest: string | null | undefined,
): boolean {
  if (!generationDigest || generationDigest === NO_ENV_INPUTS) return true;
  return targetDigest === generationDigest;
}

/** Why a delivered file was left in place instead of removed. */
export const KEPT_ENV_REASONS = ['modified', 'not_regular', 'invalid_path'] as const;
export type KeptEnvReason = (typeof KEPT_ENV_REASONS)[number];

/** Narrows a value read back from JSON to a known kept reason. */
export function isKeptEnvReason(value: unknown): value is KeptEnvReason {
  return typeof value === 'string' && (KEPT_ENV_REASONS as readonly string[]).includes(value);
}

/**
 * A file an earlier apply delivered that the last apply left in place: edited
 * on the node, no longer a regular file, or at a path that no longer resolves
 * inside the stack. `readByCompose` is whether the deployed compose still reads
 * it: the stack-root `.env`, or a file an `env_file` names.
 */
export interface KeptEnvFile {
  path: string;
  reason: KeptEnvReason;
  readByCompose: boolean;
}

export function parseKeptEnvFiles(raw: string | null | undefined): KeptEnvFile[] {
  if (!raw) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const out: KeptEnvFile[] = [];
  for (const entry of parsed) {
    const e = entry as Record<string, unknown> | null;
    if (!e || typeof e.path !== 'string' || typeof e.readByCompose !== 'boolean') continue;
    if (!isKeptEnvReason(e.reason)) continue;
    out.push({ path: e.path, reason: e.reason, readByCompose: e.readByCompose });
  }
  return out;
}

/** The operator-facing sentence for a kept file Compose still reads. Values never appear. */
export function keptEnvFileMessage(path: string, reason: KeptEnvReason): string {
  const why = {
    modified: 'was edited on this node after a rollout delivered it',
    not_regular: 'is no longer a regular file on this node',
    invalid_path: 'has a recorded path that is not a plain stack-relative path, or no longer resolves inside the stack directory on this node',
  }[reason];
  // Putting the change in Git clears only an edited regular file. A directory
  // or a link to nothing at its path stops the next rollout on this node, and
  // a link to a file is written through and stays a link, so still kept.
  const remedy = reason === 'modified' ? 'Delete it on the node, or put the change in Git' : 'Delete it on the node';
  return `"${path}" ${why}, so the rollout left it in place and Compose still reads it. ${remedy}; the rollout of the next commit you push to the source then clears this.`;
}
