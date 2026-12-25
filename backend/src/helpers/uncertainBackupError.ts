/** Refusal of a backup that would replace a recovery point by an uncertain one. */
export const UNCERTAIN_BACKUP_CODE = 'RECOVERY_POINT_UNCERTAIN';

function refusal(message: string): Error {
  return Object.assign(new Error(message), { code: UNCERTAIN_BACKUP_CODE });
}

/**
 * The stack is between two versions, although all of it can run: a deploy by
 * hand does not complete a rollout that was cut short. Also answers a snapshot
 * restore, so it does not speak of a backup.
 */
export function unfinishedStackError(stackName: string): Error {
  return refusal(
    `Nothing was changed: a deployment or rollback of "${stackName}" did not finish, `
    + 'and a recovery point taken now would replace the one that still holds a whole version. '
    + "Roll out the Blueprint again, or use the stack's Rollback to go back to that version, then try again.",
  );
}

/** A service is down that nobody is known to have stopped, so the new point could not bring it back. */
export function unsettledServicesError(stackName: string, services: string[]): Error {
  return refusal(
    `Nothing was changed: in "${stackName}", not every service runs normally (${services.join(', ')}). `
    + 'A recovery point taken now would leave that down when restored, and would replace the one the stack has. '
    + 'Get it running, or roll out the Blueprint again, then try again.',
  );
}
