import type { StackUpdateRecoveryGenerationRow } from '../DatabaseService';

/** A version, and the compose file that is all of it a node gets. */
export interface VersionFile {
  /** Null when there is none to name: `fromGit` then tells an Inline version from an unknown one. */
  generationId: string | null;
  artifactSetId: string | null;
  /** Whether its files are from Git. On the proven version also when files of a forgotten apply from Git can be left. */
  fromGit: boolean;
  composeSha256: string | null;
}

/**
 * The version a stack was last proven to run. It is kept on the last recovery
 * point of the stack, because the point says what ran before.
 *
 * Nothing here is what an operation meant to do. A version is proven when an up
 * of the whole stack was given its compose file and went through
 * (`DatabaseService.stackWentThrough`), whoever asked for the up, or when a
 * restore brought it back. It is named only while its file is still on disk and
 * no other one has been given to Compose since.
 */
export interface StackVersion extends VersionFile {
  /** Compose was given another file since, or something else than an up of Sencho replaced a container of an unfinished apply. */
  isReplaced: boolean;
  /** Whether the point holds what ran before `next`, or without one what runs. */
  isHeld: boolean;
  /**
   * What the last apply set out to bring, until an up of the whole stack goes
   * through. It says nothing about the files on disk. `containers` are the ones
   * the stack had before.
   */
  next?: VersionFile & { containers: string[] };
  /** The Blueprint markers this release can have left. Another one means that an earlier release has worked on the stack. */
  markers: string[];
}

/** The version recorded on this point, or null on a point of an earlier release. */
export function stackVersionOf(row: StackUpdateRecoveryGenerationRow | undefined): StackVersion | null {
  return row?.running_version ? JSON.parse(row.running_version) as StackVersion : null;
}

/** The record once Compose was given this compose file. */
export function givenToCompose(version: StackVersion, composeSha256: string | null): StackVersion {
  return composeSha256 !== null && composeSha256 === version.composeSha256 ? version : { ...version, isReplaced: true };
}

/** The record once an up of the whole stack that was given this compose file went through. */
export function wentThrough({ next, ...version }: StackVersion, composeSha256: string | null): StackVersion {
  if (composeSha256 !== null && next?.composeSha256 === composeSha256) {
    const { containers: _before, ...brought } = next;
    return { ...version, ...brought, isReplaced: false, isHeld: false };
  }
  if (composeSha256 !== null && version.composeSha256 === composeSha256) {
    return { ...version, isReplaced: false, isHeld: version.isHeld && !version.isReplaced };
  }
  // The file can be an edited one of the apply that is forgotten here.
  return { ...version, fromGit: version.fromGit || next?.fromGit === true, isReplaced: true, isHeld: false };
}
