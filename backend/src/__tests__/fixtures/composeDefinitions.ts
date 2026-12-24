/**
 * Every definition in the schema of the Docker Compose version that Sencho ships:
 * where the schema uses it, the keys that can make Compose open a file or run a
 * program (`opens`), and the other keys. A place is the path of the keys that
 * lead to it, `[]` for an entry of a list and `.*` for one of a map.
 *
 * A new use of a definition, or a new key, fails the test that compares this with
 * the schema. Decide then what Compose does with it, and where Sencho has to
 * look at it, before you list it here.
 */
export interface ClassifiedDefinition {
    usedAt: string[];
    opens?: Record<string, string>;
    other?: Record<string, string>;
}

export const COMPOSE_DEFINITIONS: Record<string, ClassifiedDefinition> = {
    project: {
        usedAt: [],
        opens: {
            '': 'include',
        },
        other: {
            '': 'configs jobs models name networks secrets services version volumes',
        },
    },
    container_spec: {
        usedAt: ['job', 'pre_start_hook', 'service'],
        opens: {
            '': 'credential_spec env_file label_file security_opt',
            'credential_spec': 'file',
        },
        other: {
            '': 'annotations blkio_config cap_add cap_drop cgroup cgroup_parent command configs cpu_count cpu_percent '
                + 'cpu_period cpu_quota cpu_rt_period cpu_rt_runtime cpu_shares cpus cpuset device_cgroup_rules devices dns '
                + 'dns_opt dns_search domainname entrypoint environment extra_hosts gpus group_add hostname image init ipc '
                + 'isolation labels logging mac_address mem_limit mem_reservation mem_swappiness memswap_limit models '
                + 'network_mode networks oom_kill_disable oom_score_adj pid pids_limit platform privileged pull_policy '
                + 'pull_refresh_after read_only runtime secrets shm_size stop_grace_period stop_signal storage_opt sysctls tmpfs '
                + 'ulimits umask use_api_socket user userns_mode uts volumes volumes_from working_dir',
            'blkio_config': 'device_read_bps device_read_iops device_write_bps device_write_iops weight weight_device',
            'credential_spec': 'config registry',
            'devices[]': 'permissions source target',
            'logging': 'driver options',
            'models.*': 'endpoint_var model_var',
            'networks.*': 'aliases driver_opts gw_priority interface_name ipv4_address ipv6_address link_local_ips mac_address priority '
                + 'use_service_name_alias',
            'volumes[]': 'bind consistency image read_only source target tmpfs type volume',
            'volumes[].bind': 'create_host_path propagation recursive selinux',
            'volumes[].volume': 'labels nocopy subpath',
            'volumes[].tmpfs': 'mode size',
            'volumes[].image': 'subpath',
        },
    },
    service: {
        usedAt: ['project:services.*'],
        opens: {
            '': 'extends pre_start provider',
            'provider': 'options type',
            'extends': 'file',
        },
        other: {
            '': 'attach container_name deploy develop external_links links post_start pre_stop profiles restart scale',
            'extends': 'service',
        },
    },
    job: {
        usedAt: ['project:jobs.*'],
        opens: {
            '': 'extends',
            'extends': 'file',
        },
        other: {
            '': 'profiles triggers',
            'extends': 'service',
            'triggers': 'manual schedule',
        },
    },
    schedule: {
        usedAt: ['job:triggers.schedule[]'],
        other: {
            '': 'concurrency cron missed_fires timezone',
        },
    },
    healthcheck: {
        usedAt: ['workload_spec:healthcheck'],
        other: {
            '': 'disable interval retries start_interval start_period test timeout',
        },
    },
    development: {
        usedAt: ['service:develop'],
        other: {
            '': 'watch',
            'watch[]': 'action exec ignore include initial_sync path target',
        },
    },
    deployment: {
        usedAt: ['service:deploy'],
        other: {
            '': 'endpoint_mode labels mode placement replicas resources restart_policy rollback_config update_config',
            'rollback_config': 'delay failure_action max_failure_ratio monitor order parallelism',
            'update_config': 'delay failure_action max_failure_ratio monitor order parallelism',
            'resources': 'limits reservations',
            'resources.limits': 'cpus memory pids',
            'resources.reservations': 'cpus devices generic_resources memory',
            'restart_policy': 'condition delay max_attempts window',
            'placement': 'constraints max_replicas_per_node preferences',
            'placement.preferences[]': 'spread',
        },
    },
    generic_resources: {
        usedAt: ['deployment:resources.reservations.generic_resources'],
        other: {
            '[]': 'discrete_resource_spec',
            '[].discrete_resource_spec': 'kind value',
        },
    },
    devices: {
        usedAt: ['deployment:resources.reservations.devices'],
        other: {
            '[]': 'capabilities count device_ids driver options',
        },
    },
    gpus: {
        usedAt: ['container_spec:gpus'],
        other: {
            '[]': 'capabilities count device_ids driver options',
        },
    },
    include: {
        usedAt: ['project:include[]'],
        opens: {
            '': 'env_file path project_directory',
        },
    },
    network: {
        usedAt: ['project:networks.*'],
        other: {
            '': 'attachable driver driver_opts enable_ipv4 enable_ipv6 external internal ipam labels name',
            'ipam': 'config driver options',
            'ipam.config[]': 'aux_addresses gateway ip_range subnet',
            'external': 'name',
        },
    },
    volume: {
        usedAt: ['project:volumes.*'],
        other: {
            '': 'driver driver_opts external labels name',
            'external': 'name',
        },
    },
    secret: {
        usedAt: ['project:secrets.*'],
        opens: {
            '': 'file',
        },
        other: {
            '': 'driver driver_opts environment external labels name template_driver',
            'external': 'name',
        },
    },
    config: {
        usedAt: ['project:configs.*'],
        opens: {
            '': 'file',
        },
        other: {
            '': 'content environment external labels name template_driver',
            'external': 'name',
        },
    },
    model: {
        usedAt: ['project:models.*'],
        other: {
            '': 'context_size model name runtime_flags',
        },
    },
    service_hook: {
        usedAt: ['development:watch[].exec', 'service:post_start[]', 'service:pre_stop[]'],
        other: {
            '': 'command environment privileged user working_dir',
        },
    },
    pre_start_hook: {
        usedAt: ['service:pre_start[]'],
        other: {
            '': 'per_replica',
        },
    },
    env_file: {
        usedAt: ['container_spec:env_file'],
        opens: {
            '[]': 'path',
        },
        other: {
            '[]': 'format required',
        },
    },
    blkio_limit: {
        usedAt: ['container_spec:blkio_config.device_read_bps[]', 'container_spec:blkio_config.device_read_iops[]', 'container_spec:blkio_config.device_write_bps[]', 'container_spec:blkio_config.device_write_iops[]'],
        other: {
            '': 'path rate',
        },
    },
    blkio_weight: {
        usedAt: ['container_spec:blkio_config.weight_device[]'],
        other: {
            '': 'path weight',
        },
    },
    service_config_or_secret: {
        usedAt: ['container_spec:configs', 'container_spec:secrets', 'workload_spec:build.secrets'],
        other: {
            '[]': 'gid mode source target uid',
        },
    },
    ulimits: {
        usedAt: ['container_spec:ulimits', 'workload_spec:build.ulimits'],
        other: {
            '.*': 'hard soft',
        },
    },
    workload_spec: {
        usedAt: ['job', 'service'],
        opens: {
            '': 'build',
            'build': 'additional_contexts cache_from cache_to context dockerfile entitlements no_cache_filter privileged provenance '
                + 'sbom secrets ssh',
        },
        other: {
            '': 'depends_on expose healthcheck ports stdin_open tty',
            'build': 'args dockerfile_inline extra_hosts isolation labels network no_cache platforms pull shm_size tags target '
                + 'ulimits',
            'depends_on.*': 'condition required restart',
            'ports[]': 'app_protocol host_ip mode name protocol published target',
        },
    },
};
