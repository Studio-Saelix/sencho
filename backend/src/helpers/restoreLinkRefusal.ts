/**
 * The refusal a restore answers with when a link would carry one of its writes
 * out of the folder it restores. It is thrown before the first write, so it
 * always means that no file was restored. A mounted file can have been kept by
 * then, see `linkRefusalAfterKeep`.
 *
 * It lives in its own module so the file service, the recovery store and the
 * routes can all name it without importing each other.
 */
export const RESTORE_LINK_REFUSED_CODE = 'restore_link_refused';

/**
 * Where the link leads: into another stack's folder, into a folder whose compose
 * files cannot be read (so it may be a stack), out of the compose folder, out of
 * the stack's own folder (a recovery generation holds only files that live
 * there), to a name that does not exist, or nowhere that can be worked out.
 */
export type RestoreLinkDestination =
  | 'other_stack'
  | 'unreadable'
  | 'outside_compose'
  | 'outside_stack'
  | 'missing'
  | 'unresolved';

const DESTINATION_TEXT: Record<RestoreLinkDestination, string> = {
  other_stack: 'is reached through a link into another stack',
  unreadable: 'is reached through a link into a folder Sencho cannot read',
  outside_compose: 'is reached through a link that leaves the compose folder',
  outside_stack: 'is reached through a link that leaves the stack folder',
  missing: 'is reached through a link to a missing file or folder',
  unresolved: 'is reached through a chain of links that is too long to follow',
};

const NOTHING_WRITTEN = 'so no files were written.';

export class RestoreLinkRefusedError extends Error {
  readonly code = RESTORE_LINK_REFUSED_CODE;

  /** `relPath` is relative to the stack folder; empty for the folder itself. */
  constructor(relPath: string, readonly destination: RestoreLinkDestination) {
    super(
      `${relPath === '' ? 'The stack folder' : `"${relPath}"`} ${DESTINATION_TEXT[destination]}, ${NOTHING_WRITTEN} `
      + 'Replace the link with a regular file or folder, then try again. '
      + 'To share a file between stacks, use include: instead of a link.',
    );
    this.name = 'RestoreLinkRefusedError';
  }
}

/**
 * The text of a refusal that came after mounted files had been kept. Those are
 * not put back: a file that takes the place of its copy can drop what was just
 * written to that copy.
 */
export function linkRefusalAfterKeep(error: RestoreLinkRefusedError): string {
  return error.message.replace(
    NOTHING_WRITTEN,
    'so the rollback stopped before it restored any file. '
    + 'Mounted files had already been replaced with copies of themselves and were not put back.',
  );
}

/** Why the undo of a refused rollback leaves one file as it found it. */
export class RestoreEntryChangedError extends Error {
  constructor(reason = 'is no longer the file or link it was before') {
    super(reason);
    this.name = 'RestoreEntryChangedError';
  }
}

/**
 * Thrown by the undo of a refused rollback when some files are not back as they
 * were. Every other file is. Unlike the refusal above, it always means that the
 * stack folder is not what it was before the rollback.
 */
export class RestoreUndoIncompleteError extends Error {
  /** `failures` holds what stopped each file, by path relative to the stack folder. */
  constructor(failures: ReadonlyMap<string, unknown>) {
    const reason = (cause: unknown): string => {
      if (cause instanceof RestoreEntryChangedError) return cause.message;
      if (cause instanceof RestoreLinkRefusedError) return DESTINATION_TEXT[cause.destination];
      return `failed with ${(cause as NodeJS.ErrnoException | null)?.code ?? 'an unknown error'}`;
    };
    const reasons = [...failures].map(([file, cause]) => `"${file}" ${reason(cause)}`);
    super(
      `Some stack files could not be put back after the rollback was refused: ${reasons.join('; ')}. `
      + 'Check them before deploying again.',
    );
    this.name = 'RestoreUndoIncompleteError';
  }
}

export function isRestoreLinkRefusedError(error: unknown): error is RestoreLinkRefusedError {
  return error instanceof RestoreLinkRefusedError;
}
