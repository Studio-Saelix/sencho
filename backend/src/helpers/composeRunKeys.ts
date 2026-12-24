/**
 * Which keys of a compose file can make Compose open a file while it runs a
 * command. The lists name what is known to be harmless; any other key counts as
 * one that can, so a key of a newer Compose is never overlooked. A test compares
 * them with the keys of the Compose version that Sencho ships.
 */

/** Keys of `build` that name no file. `context`, `dockerfile` and `cache_from` are looked into. */
const HARMLESS_BUILD_KEYS: ReadonlySet<string> = new Set([
  'args', 'cache_from', 'context', 'dockerfile', 'dockerfile_inline', 'extra_hosts', 'isolation', 'labels', 'network',
  'no_cache', 'platforms', 'pull', 'shm_size', 'tags', 'target', 'ulimits',
]);

/**
 * Keys of a service, a job or a `pre_start` container whose value Compose never quotes from a file while
 * it runs a command. `env_file` and `label_file` are read with the project, and
 * a config or a secret is mounted unread.
 */
const HARMLESS_SERVICE_KEYS: ReadonlySet<string> = new Set([
  'annotations', 'attach', 'blkio_config', 'cap_add', 'cap_drop', 'cgroup', 'cgroup_parent', 'command', 'configs',
  'container_name', 'cpu_count', 'cpu_percent', 'cpu_period', 'cpu_quota', 'cpu_rt_period', 'cpu_rt_runtime',
  'cpu_shares', 'cpus', 'cpuset', 'depends_on', 'deploy', 'develop', 'device_cgroup_rules', 'devices', 'dns', 'dns_opt',
  'dns_search', 'domainname', 'entrypoint', 'env_file', 'environment', 'expose', 'extends', 'external_links',
  'extra_hosts', 'gpus', 'group_add', 'healthcheck', 'hostname', 'image', 'init', 'ipc', 'isolation', 'label_file',
  'labels', 'links', 'logging', 'mac_address', 'mem_limit', 'mem_reservation', 'mem_swappiness', 'memswap_limit',
  'models', 'network_mode', 'networks', 'oom_kill_disable', 'oom_score_adj', 'per_replica', 'pid', 'pids_limit', 'platform', 'ports',
  'post_start', 'pre_stop', 'privileged', 'profiles', 'pull_policy', 'pull_refresh_after', 'read_only',
  'restart', 'runtime', 'scale', 'secrets', 'shm_size', 'stdin_open', 'stop_grace_period', 'stop_signal', 'storage_opt',
  'sysctls', 'tmpfs', 'triggers', 'tty', 'ulimits', 'umask', 'use_api_socket', 'user', 'userns_mode', 'uts', 'volumes',
  'volumes_from', 'working_dir',
]);

/** Keys of a service that are looked into: the build, the containers that run before it, the program it runs and the seccomp profile. */
const INSPECTED_SERVICE_KEYS: ReadonlySet<string> = new Set(['build', 'pre_start', 'provider', 'security_opt']);

/**
 * Keys that name a file and that a stack from Git cannot use in `pre_start`,
 * where each entry defines a container of its own. Compose gives such a
 * container the files that its service names.
 */
export const PRE_START_FILE_KEYS = ['env_file', 'label_file', 'security_opt', 'credential_spec'] as const;

const isExtension = (key: string): boolean => key.startsWith('x-');

/** Whether a key of a service, a job or a `pre_start` container is known, either as harmless or as one that is looked into. */
export function isKnownServiceKey(key: string): boolean {
  return HARMLESS_SERVICE_KEYS.has(key) || INSPECTED_SERVICE_KEYS.has(key) || isExtension(key);
}

/** An image by its name. Any other cache is a list of `key=value`, and can be a folder. */
const IMAGE_NAME = /^[a-z0-9][\w./:@-]*$/i;

/** Whether nothing in a `build` but its folder and its Dockerfile can name a file. */
export function namesNoOtherBuildInput(build: Record<string, unknown>): boolean {
  const caches = build.cache_from ?? [];
  // A merge key is not a key of the build itself.
  return Object.keys(build).every((key) => HARMLESS_BUILD_KEYS.has(key) || isExtension(key) || key === '<<')
    && Array.isArray(caches) && caches.every((cache) => typeof cache === 'string' && IMAGE_NAME.test(cache));
}

/** Security options that name no file. */
const HARMLESS_SECURITY_OPTION = /^(?:(?:no-new-privileges|label|apparmor|systempaths)(?:[:=]|$)|seccomp[:=](?:unconfined|builtin)$)/;

/**
 * Whether a `security_opt` list can name a file outside the project. `isInside`
 * says so of the path of a seccomp profile.
 */
export function namesOutsideProfile(options: unknown, isInside: (profile: string) => boolean): boolean {
  if (options === undefined || options === null) return false;
  return !Array.isArray(options) || !options.every((option) => {
    if (typeof option !== 'string') return false;
    const profile = /^seccomp[:=](.*)$/s.exec(option)?.[1];
    return HARMLESS_SECURITY_OPTION.test(option) || (profile !== undefined && isInside(profile));
  });
}
