/**
 * The label the recovery helper image is built with
 * (`docker/recovery-helper/Dockerfile`).
 *
 * A node pulls the helper by digest, so Docker keeps it untagged and unused by
 * any container. That is exactly what a dangling or unused image prune removes,
 * and the helper is the only program that can read this node's points. The
 * verified image prune excludes it by this durable label before considering a
 * candidate; the label is defense in depth, never the only guarantee.
 */
export const RECOVERY_HELPER_IMAGE_LABEL = 'dev.sencho.recovery.helper';
