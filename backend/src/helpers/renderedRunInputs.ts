/**
 * What a project opens or runs outside its folder while Compose runs a command,
 * read from the model that Compose renders. Merge keys, `!reset`, includes,
 * extends and variables are applied in it, so nothing here follows them.
 */
import path from 'path';
import type { RunInput } from '../types/gitProjectManifest';
import { placeInStack } from './composeInputParse';
import { staysInFolder } from './repoTree';
import { isKnownServiceKey, namesNoOtherBuildInput, namesOutsideProfile } from './composeRunKeys';
import { unescapeRenderedDollar } from './senchoLabels';

/** Where the paths of a rendered model are placed. */
export interface RenderedPlaces {
  /** The folders whose files belong to the project. */
  roots: readonly string[];
  /** The project directory, which a relative seccomp profile starts from. */
  projectDir: string;
}

/** What a rendered model says of the project. */
export interface RenderedReads {
  runInputs: RunInput[];
  /** Whether a label file is outside the folder of the project. */
  hostLabelFile: boolean;
  /** Whether a service names a program that Compose runs on the host. */
  hasProvider: boolean;
}

const isRecord = (value: unknown): value is Record<string, unknown> => (
  typeof value === 'object' && value !== null && !Array.isArray(value)
);

/** The only build folders that Compose renders as they are written. It makes any other an absolute path. */
const FETCHED_FOLDER = /^(?:(?:https?|git|ssh|docker-image):\/\/|git@|github\.com\/)/;

/** Where the text of a model is in the stack folder, or null when it can be outside, also through a link. */
function placeOf(value: unknown, roots: readonly string[], base: string | null = null): string | null {
  const place = typeof value === 'string' ? placeInStack(unescapeRenderedDollar(value), base, roots) : null;
  return place !== null && roots.every((root) => staysInFolder(root, place)) ? place : null;
}

function buildsFromOutside(build: unknown, { roots }: RenderedPlaces): boolean {
  if (!isRecord(build) || typeof build.context !== 'string' || !namesNoOtherBuildInput(build)) return true;
  const context = path.isAbsolute(build.context) || FETCHED_FOLDER.test(build.context) ? placeOf(build.context, roots) : null;
  // A relative Dockerfile starts in the build folder.
  return context === null || (build.dockerfile !== undefined && placeOf(build.dockerfile, roots, context) === null);
}

function hasOutsideProfile(options: unknown, { roots, projectDir }: RenderedPlaces): boolean {
  // Compose leaves the text as it is written, `~` too, and places it when it opens the file.
  const base = placeInStack(projectDir, null, roots);
  return namesOutsideProfile(options, (profile) => (
    placeOf(profile, roots, base) !== null && (base !== null || path.isAbsolute(profile))
  ));
}

/** What a rendered model says of the project. Null when it is not a model. */
export function readRenderedModel(model: unknown, places: RenderedPlaces): RenderedReads | null {
  // Compose writes the services of every project, also when there are none. A job is declared like a service.
  if (!isRecord(model) || !isRecord(model.services) || !isRecord(model.jobs ?? {})) return null;
  const services = [model.services, model.jobs ?? {}].flatMap((section) => Object.values(section));
  // Each entry of `pre_start` defines a container of its own, with the keys of a service.
  const definitions = services.flatMap((service) => [service, ...Object.values((isRecord(service) ? service.pre_start : null) ?? {})]);
  if (!definitions.every(isRecord)) return null;
  const hasUnknownKey = definitions.some((definition) => !Object.keys(definition).every(isKnownServiceKey));
  const isDeclared = (value: unknown): boolean => value !== undefined && value !== null;
  const labelFiles = definitions.flatMap(({ label_file: files }) => (isDeclared(files) ? files : []));
  return {
    runInputs: [
      ...(hasUnknownKey || definitions.some(({ build }) => isDeclared(build) && buildsFromOutside(build, places)) ? ['build' as const] : []),
      ...(hasUnknownKey || definitions.some(({ security_opt: options }) => hasOutsideProfile(options, places)) ? ['seccomp' as const] : []),
    ],
    hostLabelFile: labelFiles.some((file) => placeOf(file, places.roots) === null),
    hasProvider: definitions.some(({ provider }) => isDeclared(provider)),
  };
}
