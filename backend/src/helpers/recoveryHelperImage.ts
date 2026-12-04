/**
 * The label the recovery helper image is built with
 * (`docker/recovery-helper/Dockerfile`).
 *
 * A node pulls the helper by digest, so Docker keeps it untagged and unused by
 * any container. That is exactly what a dangling or unused image prune removes,
 * and the helper is the only program that can read this node's points. Every
 * prune path that runs outside `SelfIdentityService` (the shell prune after a
 * self-update, the endpoint-replacement helper, and Docker's bulk prune API)
 * names this label so the image survives.
 */
export const RECOVERY_HELPER_IMAGE_LABEL = 'dev.sencho.recovery.helper';

/** The `docker image prune` filter that keeps every image carrying the helper label. */
export const RECOVERY_HELPER_IMAGE_PRUNE_FILTER = `label!=${RECOVERY_HELPER_IMAGE_LABEL}`;
