/** Docker Compose plugin version baked into the Sencho production image (Dockerfile compose-builder). */
export const BUNDLED_COMPOSE_PLUGIN_VERSION = '5.8.1';

/** Prior bundled version; stacks created before the bump may still record this on containers. */
export const PRIOR_BUNDLED_COMPOSE_PLUGIN_VERSION = '5.6.0';