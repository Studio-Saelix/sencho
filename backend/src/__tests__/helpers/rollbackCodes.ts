/** A Compose error as a guard's refusal or an older node quotes it, with a value from the project's `.env`. */
export const RAW_ROLLBACK_ERROR = 'Sencho could not render "app" (open /srv/app/.env: invalid hostPort: hunter2-S3cretPw)';

/** Every code a failed restore can carry whose reason is shown, with the words shown for it. */
export const QUOTED_ROLLBACK_CODES: Record<string, string> = {
  docker_endpoint_protected: 'the check that protects the Docker connection of this node refused it',
  secret_volume_protected: 'the check that protects volumes holding secrets refused it',
  project_claim_conflict: 'the check that no other folder uses this Compose project refused it',
  data_restore: 'a data restore stood in its way',
  restore_link_refused: 'a link in the stack leads somewhere a rollback must not write',
  self_stack_protected: 'the stack is the running Sencho instance',
  GENERATION_CONTENT_MISSING: 'the files of the rollback point are missing or incomplete',
  HELD_IMAGE_MISSING: 'an image held for the rollback is missing',
  NO_PREVIOUS_VERSION: 'the stack had no running containers under its project name before, so there was no version to bring back',
  PREVIOUS_VERSION_RUNS: 'the version before the project name changed still runs under its earlier name, so it was left alone',
  RECOVERY_PROBE_FAILED: 'the restored containers did not pass the check after the start',
  NO_RECOVERY_POINT: 'the node holds no rollback point for this stack',
  RECOVERY_POINT_MISMATCH: 'the rollback point on the node is not proven to hold the version to go back to',
  RESTORE_NOT_SENT: 'Sencho could not send the request to the node',
  STACK_NOT_FOUND: 'the stack is not on the node',
  STACK_BUSY: 'another operation was running on the stack',
  stack_op_in_progress: 'another operation was running on the stack',
  PERMISSION_DENIED: 'the node did not allow it',
  // Refusals Sencho words in several ways: an unknown one is not repeated.
  ROLLBACK_PROHIBITED: '',
};
