/** Refusal of a backup that would replace a recovery point by an uncertain one. */
export const UNCERTAIN_BACKUP_CODE = 'RECOVERY_POINT_UNCERTAIN';

export function uncertainBackupError(stackName: string): Error {
  return Object.assign(new Error(
    `No backup was taken: a rollout of "${stackName}" did not finish, or one of its services is not running normally, `
    + 'and the backup would replace the recovery point of an earlier version. '
    + "Send the rollout again or use the stack's Rollback, then back up again.",
  ), { code: UNCERTAIN_BACKUP_CODE });
}
