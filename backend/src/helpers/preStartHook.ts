const HOOK_LABEL = 'com.docker.compose.hook';
const PRE_START = 'pre_start';

/** Docker's label filter for the containers of `pre_start` hooks. */
export const PRE_START_HOOK_FILTER = `${HOOK_LABEL}=${PRE_START}`;

/** True for the container of a `pre_start` hook. Compose keeps one that failed, and removes it apart from the service containers. */
export function isPreStartHookContainer(labels: Record<string, string> | undefined): boolean {
  return labels?.[HOOK_LABEL] === PRE_START;
}
