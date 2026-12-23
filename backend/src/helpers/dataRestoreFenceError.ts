/**
 * The refusal a container start or restart, or the Files & Volumes browser, gets
 * while the volume it mounts or opens is fenced by a staged overwrite.
 *
 * It lives in its own module so the Docker controller, the Files & Volumes
 * browser and the routes can all name it without importing the recovery engine
 * (which imports the controller).
 */
export const DATA_RESTORE_FENCE_CODE = 'data_restore';

/**
 * Who was refused, which decides the wording: a container is started, a volume is
 * opened, a start was refused because a directory was fenced while its mounts
 * were being checked (`recheck`), not because it mounts that directory, or
 * Sencho could not prove that what was asked stays clear of a fenced directory
 * (`unproven`): its own mounts, the node's volumes or the directory could not be read.
 * `files_recheck` is the file routes' `recheck`: a directory fenced while a file
 * operation was being admitted, or between the items of one that was running.
 * `stack` is a Compose command that would start a stack's containers,
 * `stack_recheck` the same command when a restore began, or its files changed,
 * while it was being checked, and `stack_unread` one whose mounts could not be read.
 */
export type FenceSubject = 'container' | 'browse' | 'recheck' | 'files_recheck' | 'unproven' | 'stack' | 'stack_recheck' | 'stack_unread';

/** What the restore is overwriting: a named volume, or a host directory a stack binds. */
export type FencedTargetKind = 'volume' | 'directory';

export class DataRestoreFenceError extends Error {
  readonly code = DATA_RESTORE_FENCE_CODE;
  /**
   * `browse` is the Files & Volumes browser, which opens the volume and starts no
   * container of the operator's, so it must not say a container will not start.
   */
  constructor(
    readonly volumeName: string,
    subject: FenceSubject = 'container',
    target: FencedTargetKind = 'volume',
  ) {
    const noun = target === 'directory' ? 'directory' : 'volume';
    super(
      subject === 'recheck'
        ? 'A data restore started overwriting a directory while Sencho was checking what this container mounts. '
          + 'Try again: the start is checked against that restore first.'
        : subject === 'files_recheck'
        ? 'A data restore started overwriting a directory while this file operation was being checked or was running. '
          + 'Try again: it is checked against that restore first.'
        : subject === 'stack_recheck'
        ? 'A data restore started, or the files of this stack changed, while Sencho was checking what the stack mounts. '
          + 'Try again: the stack is checked again first.'
        : subject === 'stack_unread'
        ? `A data restore is overwriting the ${noun} "${volumeName}", and Sencho cannot tell what this stack mounts `
          + '(its Compose files did not render, or Docker did not answer). '
          + 'Sencho will not start its containers until it can tell, or that restore has been resolved.'
        : subject === 'stack'
        ? `This stack uses the ${noun} "${volumeName}", which a data restore is overwriting. `
          + 'Sencho will not start its containers until that restore has been resolved.'
        : subject === 'unproven'
        ? `A data restore is overwriting the directory "${volumeName}", and Sencho cannot prove this stays clear of it `
          + '(it could not read its own mounts, the volumes of this node, or that directory). Try again shortly.'
        : subject === 'browse'
        ? target === 'directory'
          ? `This location overlaps the directory "${volumeName}", which a data restore is overwriting. `
            + 'Sencho will not open it until that restore has been resolved.'
          : `The volume "${volumeName}" is being overwritten by a data restore. `
            + 'Sencho will not open it until that restore has been resolved.'
        : `This container uses the ${noun} "${volumeName}", which a data restore is overwriting. `
          + 'Sencho will not start it until that restore has been resolved.',
    );
    this.name = 'DataRestoreFenceError';
  }
}

export function isDataRestoreFenceError(error: unknown): error is DataRestoreFenceError {
  return error instanceof DataRestoreFenceError;
}
