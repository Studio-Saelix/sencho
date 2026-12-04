/**
 * A per-stack mutex shared by the compose-file writers and the guarded
 * `docker compose down` path.
 *
 * A `down --volumes` guard renders the authored model and then Compose loads the
 * same authored files again. A Sencho compose save that lands between the two
 * can change which services are enabled or which volumes are declared, so the
 * command would act on a different project than the one the guard checked. The
 * down holds this lock from before the render until the child exits, and every
 * Sencho write to a stack's compose or env files takes it, so the guard and the
 * command read one unchanged authored model.
 *
 * The lock is in-process and only covers writes that go through this module.
 * An edit made directly on disk outside Sencho is outside what the process can
 * serialize, exactly as it is outside every Compose command Sencho runs.
 */

const tails = new Map<string, Promise<unknown>>();

function keyFor(nodeId: number | undefined, stackName: string): string {
  return `${nodeId ?? 'default'}:${stackName}`;
}

/**
 * Run `work` after every earlier holder for this stack has finished, and let
 * the next holder start when it settles. A rejected holder never blocks the
 * next one.
 */
export async function withStackComposeLock<T>(
  nodeId: number | undefined,
  stackName: string,
  work: () => Promise<T>,
): Promise<T> {
  const key = keyFor(nodeId, stackName);
  const previous = tails.get(key) ?? Promise.resolve();
  const run = previous.catch(() => undefined).then(work);
  tails.set(key, run);
  try {
    return await run;
  } finally {
    if (tails.get(key) === run) tails.delete(key);
  }
}
