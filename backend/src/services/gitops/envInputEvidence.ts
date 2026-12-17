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
 */
export function envInputsDelivered(
  generationDigest: string | null | undefined,
  targetDigest: string | null | undefined,
): boolean {
  if (!generationDigest || generationDigest === NO_ENV_INPUTS) return true;
  return targetDigest === generationDigest;
}

/**
 * A file an earlier apply delivered that the last apply left in place because
 * it was edited on the node. `readByCompose` is whether the deployed compose
 * still reads it: the stack-root `.env`, or a file an `env_file` names.
 */
export interface KeptEnvFile {
  path: string;
  reason: 'modified' | 'not_regular' | 'invalid_path';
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
    if (e.reason !== 'modified' && e.reason !== 'not_regular' && e.reason !== 'invalid_path') continue;
    out.push({ path: e.path, reason: e.reason, readByCompose: e.readByCompose });
  }
  return out;
}

/** The operator-facing sentence for a kept file Compose still reads. Values never appear. */
export function keptEnvFileMessage(path: string): string {
  return `"${path}" was edited on this node after a rollout delivered it, so the rollout left it in place and Compose still reads it. Delete it on the node, or put it back in Git.`;
}
