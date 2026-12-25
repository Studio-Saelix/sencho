/**
 * The labels of running containers and built images that a view can show.
 *
 * A container keeps the labels it was created with, and Docker does not say
 * where one came from. For a stack from Git that names, or has named, a label
 * file outside its folder, a label is shown only when its origin is known:
 * Compose or Sencho set it, the image has it, or the project declares it with
 * the same value outside such a file. For one whose compose files Sencho cannot
 * read, or could not when the containers were made, only Compose, Sencho and the
 * project can vouch for a label.
 */
import type { ContainerInfo, ImageInspectInfo } from 'dockerode';
import fs from 'fs';
import path from 'path';
import { anyOutsideInput, CONTAINER_START_FAILURE, deletedStackBuiltFromOutside, deployedOutsideInputs, UNREAD_START_FAILURE, type OutsideInput } from '../helpers/gitComposeOutput';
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
  /** With or without the slash that Docker writes before it. */
  name: string | undefined;
  labels: Record<string, string>;
  /** The labels of its image, or null when they are not known. */
  imageLabels: Record<string, string> | null;
  /** The image to ask for them then. */
  imageId?: string;
}

export interface ShownLabels {
  labels: Record<string, string>;
  /** Set when labels were left out. */
  leftOut?: true;
  /** Set when the image can be built from outside the repository, so its command can be text from there. */
  outsideBuild?: true;
}

/** The stack that a container belongs to by its labels, or null when they name none. */
export function stackOfContainer(labels: Record<string, string>, nodeId: number): string | null {
  return stackOf(labels, nodeId, composeRootsOf(nodeId));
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

/**
 * The name that Docker gives a container that is started without one. When
 * Docker has no buildx plugin, each step of a build runs in such a container,
 * and the one of a step that fails stays on the node: its command and labels
 * are the text of the Dockerfile, and nothing in it says which project it is of.
 * A project that its labels name comes from the image it starts from.
 */
const GENERATED_NAME = /^\/?(?:[a-z]+_[a-z]+\d*|[0-9a-f]{12})$/;

/** Whether Compose made a container: it then has a label of Compose that its image does not have. */
function isMadeByCompose(labels: Record<string, string>, imageLabels: Record<string, string> | null): boolean {
  return imageLabels !== null
    && Object.keys(labels).some((key) => key.startsWith(COMPOSE_LABEL_PREFIX) && !Object.hasOwn(imageLabels, key));
}

/** The labels of an image, or null when Docker does not say. */
async function labelsOfImage(nodeId: number, imageId: string | undefined): Promise<Record<string, string> | null> {
  if (!imageId) return null;
  try {
    return (await DockerController.getInstance(nodeId).getDocker().getImage(imageId).inspect()).Config?.Labels ?? {};
  } catch (error) {
    console.warn('[RuntimeLabels] Could not read the labels of an image: %s', sanitizeForLog(getErrorMessage(error, 'unknown')));
    return null;
  }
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

  let anyBuild: Promise<boolean> | undefined;

  return async ({ name, labels, imageLabels, imageId }) => {
    if (GENERATED_NAME.test(name ?? '') && await (anyBuild ??= anyOutsideBuild(nodeId))
      && !isMadeByCompose(labels, imageLabels ?? await labelsOfImage(nodeId, imageId))) {
      return { labels: {}, leftOut: true, outsideBuild: true };
    }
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
 * It can quote the seccomp profile, the user and the command that the image
 * sets, and any text of a project that Sencho could not read. `inspect` reads
 * the container.
 */
export async function shownStartError(
  nodeId: number,
  error: unknown,
  inspect: () => Promise<{ Name?: string; Image?: string; Config?: { Labels?: Record<string, string> | null } }>,
): Promise<unknown> {
  const statusCode = (error as { statusCode?: number } | null)?.statusCode;
  // Without a status Docker was not reached; with these the container runs already or is gone.
  if (statusCode === undefined || statusCode === 304 || statusCode === 404) return error;
  let message: string | null = null;
  try {
    const { Name, Image, Config } = await inspect();
    const labels = Config?.Labels ?? {};
    const stackName = stackOfContainer(labels, nodeId);
    const outside = stackName === null ? new Set<OutsideInput>() : await deployedOutsideInputs(stackName, nodeId);
    if (outside.has('unread')) message = UNREAD_START_FAILURE;
    else if (outside.has('build') || outside.has('seccomp')
      || (GENERATED_NAME.test(Name ?? '') && await anyOutsideBuild(nodeId)
        && !isMadeByCompose(labels, await labelsOfImage(nodeId, Image)))) message = CONTAINER_START_FAILURE;
  } catch {
    // Nothing says which stack this is, so any on the node can be the one.
    const canHold = (input: OutsideInput) => anyStackHolds(nodeId, input, true).catch((error: unknown) => {
      console.warn('[RuntimeLabels] Could not read the stacks of the node: %s', sanitizeForLog(getErrorMessage(error, 'unknown')));
      return true;
    });
    if (await canHold('unread')) message = UNREAD_START_FAILURE;
    else if (deletedStackBuiltFromOutside(nodeId) || await canHold('build') || await canHold('seccomp')) message = CONTAINER_START_FAILURE;
  }
  return message === null ? error : Object.assign(new Error(message), { statusCode });
}

interface InspectedImage {
  inspect: ImageInspectInfo;
  history: ImageLayer[];
}

interface ImageLayer {
  Id: string;
  Created: number;
  CreatedBy: string;
  Size: number;
  Tags: string[] | null;
  Comment: string;
}

/** Whether the containers of any stack from Git on the node can hold such an input. `strict` throws when the stacks cannot be listed. */
async function anyStackHolds(nodeId: number, input: OutsideInput, strict = false): Promise<boolean> {
  if (anyOutsideInput(nodeId, input)) return true;
  // A stack that nothing has read yet has no record.
  const files = FileSystemService.getInstance(nodeId);
  for (const stackName of await (strict ? files.getStacksStrict() : files.getStacks())) {
    if ((await deployedOutsideInputs(stackName, nodeId)).has(input)) return true;
  }
  return false;
}

/** Whether any stack from Git on the node, a deleted one too, can have built an image from outside its folder. */
async function anyOutsideBuild(nodeId: number): Promise<boolean> {
  return deletedStackBuiltFromOutside(nodeId) || anyStackHolds(nodeId, 'build');
}

/**
 * Whether the project that built an image can have used a build input outside
 * its folder. A project that no stack has now can be a deleted or renamed one,
 * and a stack can have the name of a deleted one.
 */
async function builtFromOutside(project: string, nodeId: number): Promise<boolean> {
  const stacks = await FileSystemService.getInstance(nodeId).getStacks();
  const names = await DockerController.resolveProjectNameMap(stacks, NodeRegistry.getInstance().getComposeDir(nodeId), { nodeId });
  const stackName = names.get(project);
  if (stackName === undefined) return anyOutsideBuild(nodeId);
  return deletedStackBuiltFromOutside(nodeId, stackName) || deletedStackBuiltFromOutside(nodeId, project)
    || (await deployedOutsideInputs(stackName, nodeId)).has('build');
}

/**
 * Whether an image can have been built from outside the repository. Compose
 * labels each image it builds with its project, except when Docker has no
 * buildx plugin: it then names only the builder, and a project can only come
 * from the repository or from the image that this one starts from. The images
 * of the steps before the last one have no tag, and a project that one of them
 * names comes from there too.
 */
async function isOutsideImage(nodeId: number, { Config, RepoTags, RepoDigests }: Partial<ImageInspectInfo>): Promise<boolean> {
  const labels = Config?.Labels ?? {};
  const project = labels[`${COMPOSE_LABEL_PREFIX}project`];
  const isStep = !RepoTags?.length && !RepoDigests?.length;
  if (isStep || labels[`${COMPOSE_LABEL_PREFIX}image.builder`] !== undefined) return anyOutsideBuild(nodeId);
  return project !== undefined && builtFromOutside(project, nodeId);
}

/**
 * An image without the text of its Dockerfile, when a stack from Git built it
 * and can have used a build input outside its folder. Only the fields listed
 * here are shown then, because Docker puts that text in most of the others.
 */
export async function shownImage(nodeId: number, image: InspectedImage): Promise<{ inspect: Partial<ImageInspectInfo>; history: ImageLayer[] }> {
  const { inspect, history } = image;
  const labels = inspect.Config?.Labels ?? {};
  if (!await isOutsideImage(nodeId, inspect)) return image;
  const composeLabels = Object.fromEntries(Object.entries(labels).filter(([key]) => key.startsWith(COMPOSE_LABEL_PREFIX)));
  const { Id, RepoTags, RepoDigests, Created, Size, Architecture, Os, RootFS } = inspect;
  return {
    inspect: { Id, RepoTags, RepoDigests, Created, Size, Architecture, Os, RootFS, Config: { Labels: composeLabels } as ImageInspectInfo['Config'] },
    history: history.map((layer) => ({
      Id: layer.Id, Created: layer.Created, Size: layer.Size, Tags: layer.Tags, CreatedBy: OUTSIDE_IMAGE_TEXT, Comment: '',
    })),
  };
}

/** Docker names a volume like this when an image or a compose file asks for one without a name. */
const ANONYMOUS_VOLUME = /^[0-9a-f]{64}$/;

/** A listed container with the labels to show, and without what the image says when that can be text from outside the repository. */
export function shownContainer(container: ContainerInfo, shown: ShownLabels): Partial<ContainerInfo> {
  if (!shown.outsideBuild) return { ...container, Labels: shown.labels };
  const { Id, Names, Image, ImageID, Created, Ports, State, Status, HostConfig, NetworkSettings, Mounts } = container;
  return {
    Id, Names, Image, ImageID, Created, Ports, State, Status, HostConfig, NetworkSettings,
    Labels: shown.labels,
    Command: OUTSIDE_IMAGE_TEXT,
    Mounts: (Mounts ?? []).map((mount) => (
      mount.Type === 'volume' && ANONYMOUS_VOLUME.test(mount.Name ?? '') ? { ...mount, Destination: OUTSIDE_IMAGE_TEXT } : mount
    )),
  };
}

/** What Trivy says of an image besides its labels. */
const SBOM_IMAGE_FACTS: ReadonlySet<string> = new Set(['DiffID', 'ImageID', 'Reference', 'RepoDigest', 'RepoTag', 'SchemaVersion', 'Size']);
const TRIVY_PROPERTY = 'aquasecurity:trivy:';

type SbomRecord = Record<string, unknown>;
const recordsOf = (value: unknown): SbomRecord[] => (
  Array.isArray(value) ? value.filter((entry): entry is SbomRecord => typeof entry === 'object' && entry !== null) : []
);
const isImageFact = (text: unknown): boolean => typeof text === 'string' && SBOM_IMAGE_FACTS.has(text.split(':', 1)[0]);

/**
 * An SBOM that Trivy made, without the labels of the image when it can be built
 * from outside the repository. Of what Trivy says of the image itself, only the
 * facts listed above stay.
 */
export async function shownSbom(nodeId: number, imageRef: string, sbom: string): Promise<string> {
  let outside: boolean;
  try {
    outside = await isOutsideImage(nodeId, await DockerController.getInstance(nodeId).getDocker().getImage(imageRef).inspect());
  } catch (error) {
    // Compose did not build an image that is not on the node. Otherwise nothing says which project did.
    outside = (error as { statusCode?: number } | null)?.statusCode !== 404 && await anyOutsideBuild(nodeId);
  }
  if (!outside) return sbom;
  const document = JSON.parse(sbom) as { metadata?: { component?: SbomRecord }; packages?: unknown };
  const component = document.metadata?.component;
  if (component) {
    component.properties = recordsOf(component.properties)
      .filter(({ name }) => typeof name === 'string' && name.startsWith(TRIVY_PROPERTY) && isImageFact(name.slice(TRIVY_PROPERTY.length)));
  }
  for (const image of recordsOf(document.packages).filter(({ primaryPackagePurpose }) => primaryPackagePurpose === 'CONTAINER')) {
    image.annotations = recordsOf(image.annotations).filter(({ comment }) => isImageFact(comment));
    // Where older versions of Trivy put them.
    if (Array.isArray(image.attributionTexts)) image.attributionTexts = image.attributionTexts.filter(isImageFact);
  }
  return JSON.stringify(document, null, 2);
}
