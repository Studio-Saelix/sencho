/**
 * The labels of running containers and built images that a view can show.
 *
 * A container keeps the labels it was created with, and Docker does not say
 * where one came from. For a stack from Git that names, or has named, a label
 * file outside its folder, a label is shown only when its origin is known:
 * Compose or Sencho set it, the image has it, or the project declares it with
 * the same value outside such a file.
 */
import fs from 'fs';
import path from 'path';
import { anyRunInput, CONTAINER_START_FAILURE, deployedOutsideInputs, type OutsideInput } from '../helpers/gitComposeOutput';
import type { ShownModel } from '../helpers/outsideServiceFiles';
import { isManagedSenchoLabel, parseLabelEntries, unescapeRenderedDollar } from '../helpers/senchoLabels';
import { getErrorMessage } from '../utils/errors';
import { sanitizeForLog } from '../utils/safeLog';
import { ComposeService } from './ComposeService';
import DockerController from './DockerController';
import { FileSystemService } from './FileSystemService';
import { gitSecretsAreaBase } from './gitops/managedPaths';
import { withComposeRenderSlot } from './network/composeRenderSemaphore';
import { NodeRegistry } from './NodeRegistry';
import { shownModel } from './shownModel';

const COMPOSE_LABEL_PREFIX = 'com.docker.compose.';

/** Shown in place of what a Dockerfile outside the repository says. */
export const OUTSIDE_IMAGE_TEXT = 'Left out: this image can be built from a file outside the repository';

export interface LabelledContainer {
  labels: Record<string, string>;
  /** The labels of its image, or null when they are not known. */
  imageLabels: Record<string, string> | null;
}

export interface ShownLabels {
  labels: Record<string, string>;
  /** Set when labels were left out. */
  leftOut?: true;
  /** Set when the image can be built from outside the repository, so its command can be text from there. */
  outsideBuild?: true;
}

/**
 * The stack a container belongs to: the one whose folder, or whose folder for
 * decrypted files, Compose ran in, else its project.
 */
function stackOf(labels: Record<string, string>, nodeId: number, composeRoots: readonly string[]): string | null {
  const workingDir = path.resolve(labels[`${COMPOSE_LABEL_PREFIX}project.working_dir`] || path.sep);
  const root = composeRoots.find((dir) => workingDir.startsWith(dir + path.sep));
  if (root !== undefined) return path.relative(root, workingDir).split(path.sep)[0];
  const parts = workingDir.split(path.sep);
  const area = parts.lastIndexOf(path.basename(gitSecretsAreaBase()));
  if (area >= 0 && parts[area + 1] === String(nodeId) && parts[area + 2]) return parts[area + 2];
  return labels[`${COMPOSE_LABEL_PREFIX}project`] ?? null;
}

/** The compose folder of the node, as configured and with its links resolved. */
function composeRootsOf(nodeId: number): string[] {
  const composeDir = path.resolve(NodeRegistry.getInstance().getComposeDir(nodeId));
  try {
    return [...new Set([composeDir, fs.realpathSync(composeDir)])];
  } catch {
    // A folder that does not exist has no other form.
    return [composeDir];
  }
}

async function declaredModel(nodeId: number, stackName: string): Promise<ShownModel | null> {
  try {
    const { rendered } = await ComposeService.getInstance(nodeId).renderConfig(stackName);
    return rendered === null ? null : await shownModel(nodeId, stackName, rendered);
  } catch (error) {
    console.warn('[RuntimeLabels] Could not read the labels that %s declares: %s',
      sanitizeForLog(stackName), sanitizeForLog(getErrorMessage(error, 'unknown')));
    return null;
  }
}

function serviceLabels(model: ShownModel | null, service: string): ReadonlyMap<string, string> {
  const services = (model?.parsed as { services?: Record<string, { labels?: unknown }> } | undefined)?.services ?? {};
  return parseLabelEntries(Object.hasOwn(services, service) ? services[service]?.labels : undefined);
}

/** A reader of the labels to show. It renders each project once, and only for a stack that can hold such labels. */
export function runtimeLabelReader(nodeId: number): (container: LabelledContainer) => Promise<ShownLabels> {
  const composeRoots = composeRootsOf(nodeId);
  const inputs = new Map<string, Promise<ReadonlySet<OutsideInput>>>();
  const models = new Map<string, Promise<ShownModel | null>>();
  const once = <T>(cache: Map<string, Promise<T>>, key: string, read: () => Promise<T>): Promise<T> => {
    const known = cache.get(key) ?? read();
    cache.set(key, known);
    return known;
  };

  return async ({ labels, imageLabels }) => {
    const stackName = stackOf(labels, nodeId, composeRoots);
    if (stackName === null) return { labels };
    const outside = await once(inputs, stackName, () => deployedOutsideInputs(stackName, nodeId));
    if (!outside.has('label_file') && !outside.has('build')) return { labels };

    const outsideBuild = outside.has('build') ? { outsideBuild: true as const } : {};
    const fromImage = outside.has('build') ? null : imageLabels;
    const unknown = Object.entries(labels).filter(([key, value]) =>
      !key.startsWith(COMPOSE_LABEL_PREFIX) && !isManagedSenchoLabel(key) && fromImage?.[key] !== value);
    if (unknown.length === 0) return { labels, ...outsideBuild };

    const model = await once(models, stackName, () => withComposeRenderSlot(nodeId, () => declaredModel(nodeId, stackName)));
    const declared = serviceLabels(model, labels[`${COMPOSE_LABEL_PREFIX}service`] ?? '');
    const hidden = new Set(unknown
      .filter(([key, value]) => {
        const own = declared.get(key);
        return own === undefined || (own !== value && unescapeRenderedDollar(own) !== value);
      })
      .map(([key]) => key));
    if (hidden.size === 0) return { labels, ...outsideBuild };
    return {
      labels: Object.fromEntries(Object.entries(labels).filter(([key]) => !hidden.has(key))),
      leftOut: true,
      ...outsideBuild,
    };
  };
}

/**
 * The error to pass on when Docker answers that it could not start a container.
 * It can quote the seccomp profile, and the user and the command that the image
 * sets. `readLabels` reads the labels of the container.
 */
export async function shownStartError(
  nodeId: number,
  error: unknown,
  readLabels: () => Promise<Record<string, string> | null | undefined>,
): Promise<unknown> {
  const statusCode = (error as { statusCode?: number } | null)?.statusCode;
  // Without a status Docker was not reached; with these the container runs already or is gone.
  if (statusCode === undefined || statusCode === 304 || statusCode === 404) return error;
  let quotable: boolean;
  try {
    const stackName = stackOf(await readLabels() ?? {}, nodeId, composeRootsOf(nodeId));
    const outside = stackName === null ? new Set<OutsideInput>() : await deployedOutsideInputs(stackName, nodeId);
    quotable = outside.has('build') || outside.has('seccomp');
  } catch {
    // Nothing says which stack this is, so any on the node can be the one.
    quotable = anyRunInput(nodeId, 'build') || anyRunInput(nodeId, 'seccomp');
  }
  return quotable ? Object.assign(new Error(CONTAINER_START_FAILURE), { statusCode }) : error;
}

interface InspectedImage {
  inspect: { Config?: { Labels?: Record<string, string> | null } | null };
  history: Array<{ CreatedBy?: string; Comment?: string }>;
}

/**
 * Whether the project that built an image can have used a build input outside
 * its folder. A project that no stack has now can be a deleted or renamed one.
 */
async function builtFromOutside(project: string, nodeId: number): Promise<boolean> {
  if (!anyRunInput(nodeId, 'build')) return false;
  const stacks = await FileSystemService.getInstance(nodeId).getStacks();
  const names = await DockerController.resolveProjectNameMap(stacks, NodeRegistry.getInstance().getComposeDir(nodeId), { nodeId });
  const stackName = names.get(project);
  return stackName === undefined || (await deployedOutsideInputs(stackName, nodeId)).has('build');
}

/**
 * An image without the text of its Dockerfile, when a stack from Git built it
 * and can have used a build input outside its folder. Compose labels each image
 * it builds with its project.
 */
export async function shownImage<T extends InspectedImage>(nodeId: number, image: T): Promise<T> {
  const labels = image.inspect.Config?.Labels ?? {};
  const project = labels[`${COMPOSE_LABEL_PREFIX}project`];
  if (project === undefined || !await builtFromOutside(project, nodeId)) return image;
  const composeLabels = Object.fromEntries(Object.entries(labels).filter(([key]) => key.startsWith(COMPOSE_LABEL_PREFIX)));
  return {
    ...image,
    inspect: { ...image.inspect, Config: { Labels: composeLabels } },
    history: image.history.map((layer) => ({ ...layer, CreatedBy: OUTSIDE_IMAGE_TEXT, Comment: '' })),
  };
}
