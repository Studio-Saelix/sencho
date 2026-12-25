/**
 * The refusal a restore answers with when a link would carry one of its writes
 * out of the folder it restores. It is thrown before the first write, so it
 * always means that no file was written.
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

export class RestoreLinkRefusedError extends Error {
  readonly code = RESTORE_LINK_REFUSED_CODE;

  /** `relPath` is relative to the stack folder; empty for the folder itself. */
  constructor(relPath: string, destination: RestoreLinkDestination) {
    super(
      `${relPath === '' ? 'The stack folder' : `"${relPath}"`} ${DESTINATION_TEXT[destination]}, so no files were written. `
      + 'Replace the link with a regular file or folder, then try again. '
      + 'To share a file between stacks, use include: instead of a link.',
    );
    this.name = 'RestoreLinkRefusedError';
  }
}

export function isRestoreLinkRefusedError(error: unknown): error is RestoreLinkRefusedError {
  return error instanceof RestoreLinkRefusedError;
}
