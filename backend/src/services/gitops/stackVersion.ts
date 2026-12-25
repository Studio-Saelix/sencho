import type { StackUpdateRecoveryGenerationRow } from '../DatabaseService';

/**
 * Which version the files of a stack are, and whether it runs. It is kept on the
 * last recovery point of the stack, because the point says what ran before.
 *
 * Only what writes the files of a version sets it: a Blueprint apply, a restore,
 * and the capture of a new point, which carries it over. `state` then follows
 * the Compose runs of the stack, whoever starts them
 * (`DatabaseService.openComposeRun` and `closeComposeRun`).
 */
export interface StackVersion {
  generationId: string | null;
  artifactSetId: string | null;
  fromGit: boolean;
  /**
   * What the point holds: this version itself, what ran before it, or something
   * older still.
   */
  point: 'same' | 'previous' | 'older';
  /**
   * `written`: the files are there and nothing has been started since. `started`:
   * a run has begun and none has gone through. `runs`: one has. `unknown`:
   * nothing says which version the files are.
   */
  state: 'unknown' | 'written' | 'started' | 'runs';
  /** The version was applied or restored over itself, so it is the one that runs in any state. */
  isRepeated?: boolean;
  /** The containers of the stack when the files of the first version that has not gone through since were written. */
  containers?: string[];
  /** The generation the Blueprint marker named then. An apply writes its own only at its end. */
  marker: string | null;
}

/** The version recorded on this point, or null on a point of an earlier release. */
export function stackVersionOf(row: StackUpdateRecoveryGenerationRow | undefined): StackVersion | null {
  return row?.stack_version ? JSON.parse(row.stack_version) as StackVersion : null;
}
