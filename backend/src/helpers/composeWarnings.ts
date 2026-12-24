import { AsyncLocalStorage } from 'async_hooks';
import { DatabaseService } from '../services/DatabaseService';

/**
 * Compose names a variable it could not find in a warning. When the reference
 * is in an env or label file, that name is part of the file's text. Compose
 * runs for a Git stack that names such a file therefore ask Compose for errors
 * only. The wording of a warning plays no part: Compose does not write it.
 * Errors and progress are unchanged.
 */
const storage = new AsyncLocalStorage<true>();

/**
 * Run `fn` with Compose warnings left out of every command it starts. For a
 * project from Git that has no Git source of its own on this node, such as a
 * Blueprint rollout.
 */
export function runWithoutComposeWarnings<T>(fn: () => T): T {
  return storage.run(true, fn);
}

/** The arguments to spawn `docker` with for `args`, a command on a stack's project. */
export async function composeSpawnArgs(args: string[], stackName: string, nodeId: number): Promise<string[]> {
  if (args[0] !== 'compose') return args;
  if (storage.getStore() !== true) {
    const source = DatabaseService.getInstance().getGitSource(stackName);
    if (!source) return args;
    const { GitSourceService } = await import('../services/GitSourceService');
    if (!await GitSourceService.getInstance().namesServiceFiles(source.stack_name, nodeId)) return args;
  }
  return ['--log-level', 'error', ...args];
}
