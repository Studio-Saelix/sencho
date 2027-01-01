/**
 * What a rollback would break by bringing a service back with fewer containers
 * than it has now.
 *
 * It starts as many containers of a service as ran at the capture, and Compose
 * removes the others. Two things go with a removed container: a service that
 * runs on its network, IPC or PID namespace or on its volumes cannot start, and
 * a volume without a name stays behind unused, so the next deploy starts with
 * an empty one. Such a rollback is refused before it changes anything.
 */
import type Docker from 'dockerode';
import { isPreStartHookContainer } from './preStartHook';
import { withoutSetAside } from './setAsideContainer';

/** Docker names an anonymous volume with a random 64-hex id. */
export const DOCKER_ANONYMOUS_VOLUME_NAME = /^[0-9a-f]{64}$/;

interface ServiceModel {
  scale?: number;
  deploy?: { replicas?: number } | null;
  container_name?: string;
  network_mode?: string;
  ipc?: string;
  pid?: string;
  volumes_from?: string[] | null;
}

/** A project as `docker compose config --format json` prints it. */
export interface ReplicaProject {
  services?: Record<string, ServiceModel | null>;
}

/** The containers of the project, as Docker lists them. */
export type ListedContainer = Pick<Docker.ContainerInfo, 'Id' | 'Names' | 'Labels' | 'State' | 'Mounts'>;

/** Ends every refusal. Rolling back again after a start would not help: the point keeps its count. */
const WAY_OUT = 'Nothing was changed. To go back, put the earlier Compose files back with an image version that worked '
  + '(the same tag may name a newer image now), and deploy.';

// A stored note repeats these refusals only in the shapes `helpers/rollbackNote` lists.
export const CONTAINER_LOSS_UNREADABLE =
  'Sencho could not check whether the rollback would remove a container that holds data, so the rollback did not start. Nothing was changed.';

/** Names are left out for a stack from Git, where they can come from a value that is not shown. */
const serviceText = (name: string, fromGit: boolean) => (fromGit || !/^[\w.-]+$/.test(name) ? 'a service' : `service "${name}"`);

export const sharedContainerRefusal = (user: string, target: string, fromGit: boolean): string =>
  `The rollback would remove the container of ${serviceText(target, fromGit)}, because it was not running when this recovery point was taken, `
  + `and ${serviceText(user, fromGit)} cannot start without that container: it uses its network, processes, memory or volumes. ${WAY_OUT}`;

export const unnamedVolumeRefusal = (name: string, fromGit: boolean): string =>
  `The rollback would remove a container of ${serviceText(name, fromGit)}, because fewer of its containers ran when this recovery point was taken, `
  + `and with it the use of a volume that has no name: the next deploy would start with an empty one. ${WAY_OUT}`;

const replicasOf = (service: ServiceModel | null | undefined): number => service?.scale ?? service?.deploy?.replicas ?? 1;

/** The containers of each service that the rollback counts: no one-off, no hook, none that an earlier rollback set aside. */
function containersByService(containers: readonly ListedContainer[]): Map<string, ListedContainer[]> {
  const byService = new Map<string, ListedContainer[]>();
  for (const container of withoutSetAside(containers)) {
    const service = container.Labels?.['com.docker.compose.service'];
    const isOneOff = container.Labels?.['com.docker.compose.oneoff']?.toLowerCase() === 'true';
    if (!service || isOneOff || isPreStartHookContainer(container.Labels)) continue;
    byService.set(service, [...(byService.get(service) ?? []), container]);
  }
  return byService;
}

/** What `service` runs on that is another container: `service:<name>` and `container:<name>` values. */
function sharedWith(service: ServiceModel): string[] {
  const namespaces = [service.network_mode, service.ipc, service.pid]
    .filter((value): value is string => typeof value === 'string' && /^(service|container):/.test(value));
  const volumes = (service.volumes_from ?? []).map((entry) => {
    const source = entry.replace(/:(ro|rw|z|Z)$/, '');
    return source.startsWith('container:') ? source : `service:${source}`;
  });
  return [...namespaces, ...volumes];
}

/** A service that will run on the container of one that comes back with none. */
export function findSharedLoss(
  restored: ReplicaProject, project: string, containers: readonly ListedContainer[],
): { user: string; target: string } | null {
  const services = Object.entries(restored.services ?? {});
  const current = containersByService(containers);
  const gone = services.filter(([, service]) => replicasOf(service) === 0);
  const isContainerOf = (reference: string, [name, service]: [string, ServiceModel | null]): boolean => (
    service?.container_name
      ? reference === service.container_name
      : reference.startsWith(`${project}-${name}-`) && /^\d+$/.test(reference.slice(`${project}-${name}-`.length))
  ) || (current.get(name) ?? []).some(({ Id, Names }) => (
    Names?.includes(`/${reference}`) || (/^[0-9a-f]{6,64}$/.test(reference) && Id.startsWith(reference))
  ));
  for (const [user, service] of services) {
    if (!service || replicasOf(service) === 0) continue;
    for (const source of sharedWith(service)) {
      // Docker takes a container name with or without its leading slash.
      const reference = source.slice(source.indexOf(':') + 1).replace(/^\//, '');
      const target = gone.find((entry) => (source.startsWith('service:') ? entry[0] === reference : isContainerOf(reference, entry)));
      if (target) return { user, target: target[0] };
    }
  }
  return null;
}

/**
 * The services that have more containers now than the rollback keeps. Those in
 * `madeByRun` are left out: the run that is rolled back made all their
 * containers, so no data from before it goes with them.
 */
export function findShrinking(
  restored: ReplicaProject, containers: readonly ListedContainer[], madeByRun: ReadonlySet<string> = new Set(),
): Map<string, ListedContainer[]> {
  const services = restored.services ?? {};
  return new Map([...containersByService(containers)]
    .filter(([name, own]) => !madeByRun.has(name) && Object.hasOwn(services, name) && own.length > replicasOf(services[name])));
}

/**
 * A layer that takes `scale` from `names`. Compose prints `deploy.replicas` for
 * a service that sets only `scale` beside a `deploy` block; with this layer it
 * prints the number only when the files set it there.
 */
export const withoutScaleLayer = (names: Iterable<string>): string =>
  `services:\n${[...names].map((name) => `  ${JSON.stringify(name)}:\n    scale: !reset null\n`).join('')}`;

/**
 * A service of `shrinking` that has a volume without a name. It counts only when
 * the files set the `deploy.replicas` of a service, this one or another, to a
 * number other than the captured one: an earlier release could not roll such a
 * project back, so no data was lost. `declared` is the project without the layer
 * of the rollback, which overwrites that number, and with `withoutScaleLayer`.
 * Which container Compose removes is not known, so each one counts. Throws when
 * the mounts of a container are not known.
 */
export function findUnnamedVolumeLoss(
  restored: ReplicaProject, declared: ReplicaProject, shrinking: ReadonlyMap<string, readonly ListedContainer[]>,
): string | null {
  const hasOtherNumber = Object.entries(restored.services ?? {}).some(([name, service]) => {
    const set = declared.services?.[name]?.deploy?.replicas;
    return set !== undefined && set !== replicasOf(service);
  });
  if (!hasOtherNumber) return null;
  for (const [name, containers] of shrinking) {
    for (const { Mounts } of containers) {
      if (!Array.isArray(Mounts)) throw new Error('Docker did not list the mounts of a container');
      if (Mounts.some((mount) => mount.Type === 'volume' && (!mount.Name || DOCKER_ANONYMOUS_VOLUME_NAME.test(mount.Name)))) return name;
    }
  }
  return null;
}
