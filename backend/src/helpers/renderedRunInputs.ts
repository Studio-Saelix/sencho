/**
 * What a project opens outside its folder while Compose runs a command, read from
 * the model that Compose renders. Merge keys, `!reset`, includes, extends and
 * variables are applied in it, so nothing here follows them.
 */
import path from 'path';
import type { RunInput } from '../types/gitProjectManifest';
import { isSuppliedContext } from './composeInputParse';
import { unescapeRenderedDollar } from './senchoLabels';

/** Where the paths of a rendered model are placed. */
export interface RenderedPlaces {
  /** The folders whose files belong to the project. */
  roots: readonly string[];
  /** The project directory, which a relative seccomp profile starts from. */
  projectDir: string;
}

const isRecord = (value: unknown): value is Record<string, unknown> => (
  typeof value === 'object' && value !== null && !Array.isArray(value)
);

function isInside(file: string, roots: readonly string[]): boolean {
  return roots.some((root) => file === root || file.startsWith(root + path.sep));
}

/** Compose renders each folder of a build as an absolute path. Any other text is a source it fetches, or cannot be placed. */
function isOutsideFolder(value: unknown, roots: readonly string[]): boolean {
  if (typeof value !== 'string') return true;
  const folder = unescapeRenderedDollar(value);
  return path.isAbsolute(folder) ? !isInside(path.resolve(folder), roots) : !isSuppliedContext(folder);
}

function buildsFromOutside(build: unknown, { roots }: RenderedPlaces): boolean {
  if (!isRecord(build)) return true;
  const additional = build.additional_contexts ?? {};
  // A build secret is a file or a variable of the host, which a build step can print.
  if (Array.isArray(build.secrets) && build.secrets.length > 0) return true;
  if (!isRecord(additional)) return true;
  if ([build.context, ...Object.values(additional)].some((folder) => isOutsideFolder(folder, roots))) return true;
  if (build.dockerfile === undefined) return false;
  if (typeof build.dockerfile !== 'string') return true;
  const dockerfile = unescapeRenderedDollar(build.dockerfile);
  const context = unescapeRenderedDollar(String(build.context));
  if (path.isAbsolute(dockerfile) || path.isAbsolute(context)) return !isInside(path.resolve(context, dockerfile), roots);
  // The Dockerfile of a folder that is fetched is fetched with it.
  return path.normalize(dockerfile).split(path.sep)[0] === '..';
}

function usesOutsideProfile(options: unknown, { roots, projectDir }: RenderedPlaces): boolean {
  return (Array.isArray(options) ? options : []).some((option) => {
    const profile = /^seccomp[:=](.*)$/s.exec(unescapeRenderedDollar(String(option)))?.[1];
    return profile !== undefined && profile !== 'unconfined' && profile !== 'builtin'
      && !isInside(path.resolve(projectDir, profile), roots);
  });
}

/** The inputs outside the folder of the project that a rendered model names. */
export function renderedRunInputs(model: unknown, places: RenderedPlaces): RunInput[] {
  // A job is declared like a service.
  const definitions = (isRecord(model) ? [model.services, model.jobs] : [])
    .flatMap((section) => (isRecord(section) ? Object.values(section) : []))
    .filter(isRecord);
  return [
    ...(definitions.some(({ build }) => build !== undefined && build !== null && buildsFromOutside(build, places)) ? ['build' as const] : []),
    ...(definitions.some(({ security_opt: options }) => usesOutsideProfile(options, places)) ? ['seccomp' as const] : []),
  ];
}
