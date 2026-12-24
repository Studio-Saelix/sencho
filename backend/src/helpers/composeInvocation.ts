/**
 * Compose global flags that take a separate value. They are skipped so their
 * value is not mistaken for the subcommand, which ends the global prefix.
 */
export const GLOBAL_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-f', '--file', '--env-file', '--project-directory',
  '-p', '--project-name', '-c', '--context',
  '--profile', '--ansi', '--progress', '--log-level', '--parallel',
]);

/** Where the subcommand of a Compose invocation is, after its global flags; -1 when it has none. */
export function composeActionIndex(invocation: readonly string[]): number {
  for (let i = invocation[0] === 'compose' ? 1 : 0; i < invocation.length; i += 1) {
    if (!invocation[i].startsWith('-')) return i;
    if (GLOBAL_VALUE_FLAGS.has(invocation[i])) i += 1;
  }
  return -1;
}
