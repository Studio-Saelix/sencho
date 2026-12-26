/**
 * The labels and variables of a project from Git that come from a file outside
 * its stack folder.
 *
 * Compose merges an `env_file` and a `label_file` into the model it renders, and
 * the rendered model does not say which entry came from which file. A view gets
 * the entries that do not come from such a file from a second render, in which
 * each service names only its files inside the stack folder. The view then names
 * the other files instead of their content.
 */
import path from 'path';
import { proxyRoutesFromLabels, type ProxyRoute } from '../services/network/proxyRoutes';
import type { EffectiveModel } from '../services/preflight/effectiveModel';
import type { ServiceFileKey } from '../services/ComposeInputDiscoveryService';
import { staysInFolder } from './repoTree';
import { unescapeRenderedDollar } from './senchoLabels';

/** An env or label file outside the stack folder that a service names. */
export interface OutsideServiceFile {
  service: string;
  key: ServiceFileKey;
  path: string;
}

/** The model a view shows. */
export interface ShownModel {
  /** The rendered model, without what comes from `outsideFiles`. */
  parsed: unknown;
  /** The rendered model as it is. The same object as `parsed` when nothing is left out. */
  full: unknown;
  outsideFiles: OutsideServiceFile[];
}

type RenderedService = Record<string, unknown>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function servicesOf(parsed: unknown): Array<[string, RenderedService]> {
  const services = isRecord(parsed) ? parsed.services : undefined;
  return isRecord(services)
    ? Object.entries(services).filter((entry): entry is [string, RenderedService] => isRecord(entry[1]))
    : [];
}

function entriesOf(value: unknown): unknown[] {
  if (value === undefined || value === null) return [];
  return Array.isArray(value) ? value : [value];
}

/** The path of a rendered `env_file` or `label_file` entry, which is absolute. */
function entryPath(entry: unknown): string {
  return unescapeRenderedDollar(String(isRecord(entry) ? entry.path : entry));
}

const FILE_KEYS = ['env_file', 'label_file'] as const;

/**
 * The files outside `roots`, also through a link, that the services of a model
 * name, and the override that leaves them out. `parsed` is a render that did
 * not read the env files, because only that one lists them. `ownEnvFiles` are
 * the env files in a root that are the stack's own, whatever they link to.
 */
export function outsideServiceFiles(
  parsed: unknown,
  roots: readonly string[],
  ownEnvFiles: ReadonlySet<string>,
): { files: OutsideServiceFile[]; override: string } {
  const files: OutsideServiceFile[] = [];
  const lines = ['services:'];
  const isInside = (key: ServiceFileKey, entry: unknown): boolean => {
    const file = path.resolve(entryPath(entry));
    return roots.map((root) => path.resolve(root)).some((root) => file.startsWith(root + path.sep)
      && ((key === 'env_file' && ownEnvFiles.has(path.relative(root, file))) || staysInFolder(root, path.relative(root, file))));
  };
  for (const [service, definition] of servicesOf(parsed)) {
    const kept: string[] = [];
    for (const key of FILE_KEYS) {
      const entries = entriesOf(definition[key]);
      const outside = entries.filter((entry) => !isInside(key, entry));
      if (outside.length === 0) continue;
      files.push(...outside.map((entry) => ({ service, key, path: entryPath(entry) })));
      // JSON is YAML, and the render wrote each `$` the way Compose reads it back.
      kept.push(`    ${key}: !override ${JSON.stringify(entries.filter((entry) => isInside(key, entry)))}`);
    }
    if (kept.length > 0) lines.push(`  ${JSON.stringify(service)}:`, ...kept);
  }
  return { files, override: `${lines.join('\n')}\n` };
}

/** `parsed` with no labels and no variables in any service, for when their origin cannot be told. */
export function withoutLabelsAndVariables(parsed: unknown): unknown {
  const services = servicesOf(parsed).map(([name, { labels: _labels, environment: _environment, ...rest }]) => [name, rest]);
  return isRecord(parsed) ? { ...parsed, services: Object.fromEntries(services) as unknown } : parsed;
}

/** The label files outside the stack folder that `service` names. */
export function outsideLabelFiles(shown: ShownModel, service: string): string[] {
  return [...new Set(shown.outsideFiles
    .filter((file) => file.service === service && file.key === 'label_file')
    .map((file) => file.path))];
}

/**
 * The proxy routes to show per service. That a proxy is asked to route to a
 * service matters for its exposure, so a route that only a hidden label declares
 * stays, without its name and hosts.
 */
export function shownProxyRoutes(shown: ShownModel): Map<string, ProxyRoute[]> {
  const own = new Map(servicesOf(shown.parsed));
  return new Map(servicesOf(shown.full).map(([name, service]) => {
    const routes = proxyRoutesFromLabels(own.get(name)?.labels);
    const providers = new Set(proxyRoutesFromLabels(service.labels).map(({ provider }) => provider));
    for (const { provider } of routes) providers.delete(provider);
    return [name, [
      ...routes,
      ...[...providers].map((provider) => ({ provider, name: null, urls: [], wildcards: [], unreadHosts: true })),
    ]];
  }));
}

/** Put the proxy routes to show in `model`, which was read from `shown.full`. */
export function showProxyRoutes(model: EffectiveModel, shown: ShownModel): void {
  if (shown.parsed === shown.full) return;
  const routes = shownProxyRoutes(shown);
  for (const service of model.services) {
    const kept = routes.get(service.name) ?? [];
    if (kept.length > 0) service.proxyRoutes = kept;
    else delete service.proxyRoutes;
  }
}
