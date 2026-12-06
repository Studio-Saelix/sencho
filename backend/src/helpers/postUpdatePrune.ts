/**
 * Handoff files for a verified image prune after a process is replaced.
 *
 * The helper writes the pending file before the replacement and the requested
 * file after the replacement succeeds. The new Sencho process consumes them at
 * startup, where it can read rollback holds and run the verified primitive.
 */
export const POST_UPDATE_PRUNE_FILE = '/app/data/.sencho-prune-images';
export const POST_UPDATE_PRUNE_PENDING_FILE = '/app/data/.sencho-prune-pending';

/** The same two markers inside a helper's mounted data directory. */
export function postUpdatePruneFiles(dataDir = '/app/data'): {
  requested: string;
  pending: string;
} {
  return {
    requested: `${dataDir}/.sencho-prune-images`,
    pending: `${dataDir}/.sencho-prune-pending`,
  };
}
