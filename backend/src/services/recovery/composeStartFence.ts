import { spawn } from 'child_process';
import { promises as fsPromises } from 'fs';
import path from 'path';
import type Docker from 'dockerode';
import { NodeRegistry } from '../NodeRegistry';
import { gitSecretsAreaBase } from '../gitops/managedPaths';
import { parseEffectiveModel, type EffectiveModel } from '../preflight/effectiveModel';
import { MAX_COMPOSE_INPUT_BYTES } from '../../helpers/composeExpansionGuard';
import { readComposeInputWithinCap } from '../../helpers/composeInputReadSink';
import { composeActionIndex } from '../../helpers/composeInvocation';
import { prepareFileWorkAdmission, spawnUnderLease, type ComposeProcessInput } from '../../helpers/composeArgvFence';
import { DataRestoreFenceError } from '../../helpers/dataRestoreFenceError';
import { errorMessageForLog, sanitizeForLog } from '../../utils/safeLog';
import {
  matchContainerToRoot,
  readOwnMounts,
  readsHostPath,
  readVolumeBindSources,
  type ContainerMount,
  type VolumeBindSources,
} from './fsRoots';
import { isFsTargetKey, type FsTargetPaths } from './fsTargets';
import { fsTargetMatchKey, RestoreFenceStore, settledInTime } from './restoreFence';
import { mapLimited, RENDER_CONCURRENCY } from './volumeSources';

/**
 * The restore fence for Compose commands that start containers.
 *
 * The stack lock refuses the stacks a restore recorded when it was admitted.
 * This refuses by what a command would mount, whichever stack it belongs to:
 * the model of the exact invocation, with every layer Sencho adds to it, is
 * compared with what each live restore holds, by the rule a single container
 * start is compared by (`matchContainerToRoot`). So is what Compose would carry
 * into a new container from the one it replaces. While nothing is held nothing
 * is rendered and Docker is not asked.
 *
 * A command and a fence cannot miss each other. `ComposeStart.admit` checks what
 * is held and registers the command in one synchronous step, as the fence is
 * recorded in one: either the command sees the fence, or the fence finds the
 * command and waits for it (`waitForComposeStartsOn`).
 */

/** The Compose actions that start containers. */
const START_ACTIONS: ReadonlySet<string> = new Set(['up', 'create', 'run', 'start', 'restart']);
/** The ones that start the containers a project already has, as they are. */
const EXISTING_CONTAINER_ACTIONS: ReadonlySet<string> = new Set(['start', 'restart']);
/** Flags of those actions whose value is the next argument, so it is not read as a service name. */
const ACTION_VALUE_FLAGS: ReadonlySet<string> = new Set(['--pull', '--scale', '--timeout', '-t', '--wait-timeout']);

/** The pull policies under which Compose runs the image the node has. */
const KEEPS_LOCAL_IMAGE: ReadonlySet<string> = new Set(['missing', 'if_not_present', 'never']);

const RENDER_TIMEOUT_MS = 20_000;
const MAX_RENDER_BYTES = 5 * 1024 * 1024;

/** Whether an argv is a Compose command that starts containers. */
export function startsContainers(args: readonly string[]): boolean {
  return START_ACTIONS.has(args[composeActionIndex(args)] ?? '');
}

/** What live restores hold. */
interface HeldData {
  volumes: readonly string[];
  directories: readonly FsTargetPaths[];
}

function heldNow(): HeldData {
  const store = RestoreFenceStore.getInstance();
  return {
    volumes: store.liveFencedVolumeNames().filter((name) => !isFsTargetKey(name)),
    directories: store.liveFencedFsTargets(),
  };
}

/** One command, with the state its input files had when it was checked. */
interface StartCommand {
  input: ComposeProcessInput;
  /** Null when the files it opens could not be told. */
  inputPaths: readonly string[] | null;
  inputState: string;
}

/** What a command mounts, and which held directories it was compared with. */
interface StartMatch {
  refusal: DataRestoreFenceError | null;
  /** Null when the mounts were not read. */
  mounts: { volumeNames: ReadonlySet<string>; onHostPath: boolean } | null;
  clearOf: ReadonlySet<string>;
}

const NOT_READ: StartMatch = { refusal: null, mounts: null, clearOf: new Set() };

/** A string that differs once any of the files was written, replaced, added or removed. */
async function fileState(paths: readonly string[]): Promise<string> {
  const states = await Promise.all(paths.map(async (file) => {
    try {
      const stat = await fsPromises.stat(file, { bigint: true });
      return `${stat.dev}:${stat.ino}:${stat.size}:${stat.ctimeNs}`;
    } catch (err) {
      return String((err as NodeJS.ErrnoException).code);
    }
  }));
  return states.join('\n');
}

/**
 * Whether any of the files may bring in others by `include` or `extends`. Those
 * are not among the files `fileState` follows. The words count wherever they
 * stand, a comment included, and so does an escape that could spell one. A file
 * Compose may read and this cannot (too large, not a regular file, a failed
 * read) counts too.
 */
async function mayReadOtherFiles(paths: readonly string[]): Promise<boolean> {
  const found = await Promise.all(paths.map(async (file) => {
    const read = await readComposeInputWithinCap(file, MAX_COMPOSE_INPUT_BYTES).catch(() => null);
    if (read === null) return true;
    if (read.content === null) return read.tooLarge || read.nonRegular !== undefined;
    return /include|extends|\\[xuU]/.test(read.content);
  }));
  return found.includes(true);
}

/** Whether an action names services. Compose then starts them whatever profile they are in. */
function namesServices(args: readonly string[]): boolean {
  for (let i = composeActionIndex(args) + 1; i < args.length; i += 1) {
    if (!args[i].startsWith('-')) return true;
    if (ACTION_VALUE_FLAGS.has(args[i])) i += 1;
  }
  return false;
}

/** The node Compose runs on: this instance's own. The default node can be a remote one. */
function localNodeId(): number {
  const nodeId = NodeRegistry.getInstance().getLocalNodeId();
  if (nodeId === null) throw new Error('this instance has no local node');
  return nodeId;
}

/**
 * The model Compose would act on: `config` with the global flags, working
 * directory and environment of the command. The render opens the command's
 * files, so it is admitted as file work like any other. Throws when there is no
 * model; what Compose printed is not kept, because it can quote a secret.
 */
async function renderModel({ input, inputPaths }: StartCommand): Promise<Record<string, unknown>> {
  const globalFlags = input.args.slice(0, composeActionIndex(input.args));
  const profiles = namesServices(input.args) ? ['--profile', '*'] : [];
  const admission = await prepareFileWorkAdmission(inputPaths ?? [], input.cwd);
  // A stack runs in its own directory or in a decrypt overlay, nowhere else.
  // CodeQL credits one check on every path, and only outside a callback, so the
  // options are built right after it.
  const cwd = path.resolve(input.cwd);
  const composeBase = path.resolve(NodeRegistry.getInstance().getComposeDir(localNodeId()));
  const secretsBase = path.resolve(gitSecretsAreaBase());
  const allowedRoot = cwd.startsWith(composeBase + path.sep) ? composeBase : secretsBase;
  if (!cwd.startsWith(allowedRoot + path.sep)) {
    throw new Error('the working directory is not one a stack runs in');
  }
  const options = {
    cwd,
    env: input.env ?? {
      ...process.env,
      PATH: process.env.PATH || '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
    },
  };
  const child = spawnUnderLease(admission, () => spawn('docker', [...globalFlags, ...profiles, 'config', '--format', 'json'], options));
  const output = await new Promise<string>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const giveUp = (reason: string): void => {
      reject(new Error(reason));
      child.kill('SIGKILL');
    };
    const timer = setTimeout(() => giveUp('the render did not finish in time'), RENDER_TIMEOUT_MS);
    child.stdout.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_RENDER_BYTES) giveUp('the rendered model is too large');
      else chunks.push(chunk);
    });
    child.stderr.on('data', () => undefined);
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(Buffer.concat(chunks).toString('utf8'));
      else reject(new Error(`the render ended with code ${code}`));
    });
  });
  let model: unknown;
  try {
    model = JSON.parse(output);
  } catch {
    // The parser's own message quotes the text, which can hold a secret.
    throw new Error('the rendered model is not JSON');
  }
  if (!model || typeof model !== 'object' || Array.isArray(model)) throw new Error('the rendered model is not an object');
  return model as Record<string, unknown>;
}

function recordOf(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? value as Record<string, unknown> : {};
}

/** The files the services mount as secrets and configs. Compose binds each one read-only. */
function secretAndConfigMounts(root: Record<string, unknown>): ContainerMount[] {
  const mounts: ContainerMount[] = [];
  for (const kind of ['secrets', 'configs']) {
    const declared = recordOf(root[kind]);
    for (const service of Object.values(recordOf(root.services))) {
      const used = recordOf(service)[kind];
      for (const entry of Array.isArray(used) ? used : []) {
        const source = typeof entry === 'string' ? entry : recordOf(entry).source;
        const file = typeof source === 'string' ? recordOf(declared[source]).file : undefined;
        if (typeof file === 'string') mounts.push({ Type: 'bind', Source: file, RW: false });
      }
    }
  }
  return mounts;
}

/** A path in a container, in the one form it is compared in. */
const mountPoint = (target: string): string => path.posix.resolve('/', target);

/** The name a volume's declaration is compared under. Docker allows no colon in a volume name. */
const declaredName = (key: string): string => `declared:${key}`;

function serviceMounts(model: EffectiveModel): ContainerMount[] {
  const mounts: ContainerMount[] = [];
  for (const mount of model.services.flatMap((service) => service.storageMounts)) {
    const RW = !mount.readOnly;
    if (mount.type === 'bind') mounts.push({ Type: 'bind', Source: mount.source, RW });
    if (mount.type !== 'named' || mount.source === undefined) continue;
    const volume = model.volumes[mount.source];
    mounts.push({ Type: 'volume', Name: volume?.name ?? mount.source, RW });
    if (volume?.bindDevice !== undefined) mounts.push({ Type: 'volume', Name: declaredName(mount.source), RW });
  }
  return mounts;
}

/**
 * The volumes of the node, with those the model declares: a volume that does not
 * exist yet binds what its declaration says, and one that exists binds what it
 * was created with. Both are compared, because Compose can recreate it.
 */
function withDeclaredVolumes(listed: VolumeBindSources, model: EffectiveModel): VolumeBindSources {
  if (listed === 'unreadable') return listed;
  const volumes = new Map(listed);
  for (const [key, volume] of Object.entries(model.volumes)) {
    if (!volumes.has(volume.name)) volumes.set(volume.name, null);
    if (volume.bindDevice !== undefined) volumes.set(declaredName(key), volume.bindDevice);
  }
  return volumes;
}

/**
 * The paths the image of a service declares as a VOLUME, or null when they
 * cannot be told: the image is not on the node, or the command may fetch or
 * build another one first.
 */
async function imageVolumeTargets(
  docker: Docker,
  image: string,
  pullPolicy: unknown,
  args: readonly string[],
): Promise<ReadonlySet<string> | null> {
  const keepsImage = args[args.indexOf('--pull') + 1] === 'never'
    || pullPolicy === undefined || KEEPS_LOCAL_IMAGE.has(String(pullPolicy));
  if (!keepsImage) return null;
  try {
    const { Config } = await docker.getImage(image).inspect();
    return new Set(Object.keys(Config?.Volumes ?? {}).map(mountPoint));
  } catch (err) {
    console.warn('[Recovery] Could not read the volumes of image %s: %s', sanitizeForLog(image), errorMessageForLog(err));
    return null;
  }
}

/**
 * The mounts Compose carries from a project's containers into the ones that
 * replace them. It keeps what the old container has at a path where the image
 * declares a volume, or the service one without a source, unless the service
 * mounts something of its own there. A path whose image cannot be told counts.
 */
async function carriedMounts(
  docker: Docker,
  containers: readonly Docker.ContainerInfo[],
  root: Record<string, unknown>,
  model: EffectiveModel,
  args: readonly string[],
): Promise<ContainerMount[]> {
  const carried = await Promise.all(model.services.map(async (service) => {
    const replaced = new Set(service.storageMounts.filter((mount) => mount.source !== undefined).map((mount) => mountPoint(mount.target)));
    const kept = containers
      .filter((container) => container.Labels['com.docker.compose.service'] === service.name)
      .flatMap((container) => container.Mounts ?? [])
      .filter((mount) => !replaced.has(mountPoint(mount.Destination)));
    if (kept.length === 0) return [];
    const unnamed = new Set(service.storageMounts.filter((mount) => mount.source === undefined).map((mount) => mountPoint(mount.target)));
    const pullPolicy = recordOf(recordOf(root.services)[service.name]).pull_policy;
    const declared = await imageVolumeTargets(docker, service.image ?? `${model.projectName}-${service.name}`, pullPolicy, args);
    return kept.filter(({ Destination }) => (
      declared === null || declared.has(mountPoint(Destination)) || unnamed.has(mountPoint(Destination))
    ));
  }));
  return carried.flat();
}

/** What the containers a command starts would mount. Throws when that cannot be read. */
async function readStartMounts(
  command: StartCommand,
  listVolumes: boolean,
): Promise<{ mounts: ContainerMount[]; volumeBinds: VolumeBindSources }> {
  const { args } = command.input;
  const root = await renderModel(command);
  const model = parseEffectiveModel(root, '');
  const docker = NodeRegistry.getInstance().getDocker(localNodeId());
  if (!model.projectName) throw new Error('the rendered model names no project');
  const containers = await docker.listContainers({
    all: true,
    filters: { label: [`com.docker.compose.project=${model.projectName}`] },
  });
  let mounts: ContainerMount[];
  if (EXISTING_CONTAINER_ACTIONS.has(args[composeActionIndex(args)])) {
    mounts = containers.flatMap((container) => container.Mounts ?? []);
  } else {
    const donors = new Set(model.services.flatMap((service) => service.volumesFromContainers ?? []));
    const donated = await Promise.all([...donors].map(async (name) => (await docker.getContainer(name).inspect()).Mounts ?? []));
    const carried = await carriedMounts(docker, containers, root, model, args);
    mounts = [...serviceMounts(model), ...secretAndConfigMounts(root), ...donated.flat(), ...carried];
  }
  const hasVolumes = mounts.some((mount) => mount.Type === 'volume');
  const listed = listVolumes && hasVolumes ? await readVolumeBindSources(docker) : 'unreadable';
  return { mounts, volumeBinds: withDeclaredVolumes(listed, model) };
}

/** Compare what a command mounts with what is held. What cannot be read or compared counts as reaching it. */
async function matchStart(command: StartCommand, held: HeldData): Promise<StartMatch> {
  let read: Awaited<ReturnType<typeof readStartMounts>>;
  try {
    read = await readStartMounts(command, held.directories.length > 0);
  } catch (err) {
    console.warn(
      '[Recovery] Could not read what the stack in %s mounts while a data restore holds data: %s',
      sanitizeForLog(command.input.cwd),
      errorMessageForLog(err),
    );
    const refusal = held.directories.length > 0
      ? new DataRestoreFenceError(held.directories[0].hostPath, 'stack_unread', 'directory')
      : new DataRestoreFenceError(held.volumes[0], 'stack_unread');
    return { ...NOT_READ, refusal };
  }
  const { mounts, volumeBinds } = read;
  const volumeNames = new Set(mounts.flatMap((mount) => (mount.Type === 'volume' && mount.Name ? [mount.Name] : [])));
  const onHostPath = mounts.some((mount) => readsHostPath(mount, volumeBinds));
  const clearOf = new Set<string>();
  const answer = (refusal: DataRestoreFenceError | null): StartMatch => ({ refusal, mounts: { volumeNames, onHostPath }, clearOf });

  const volume = held.volumes.find((name) => volumeNames.has(name));
  if (volume !== undefined) return answer(new DataRestoreFenceError(volume, 'stack'));
  if (held.directories.length === 0 || !onHostPath) return answer(null);
  const ownMounts = await readOwnMounts().catch(() => 'unreadable' as const);
  for (const target of held.directories) {
    if (ownMounts === 'unreadable') return answer(new DataRestoreFenceError(target.hostPath, 'unproven', 'directory'));
    const match = await matchContainerToRoot({ Mounts: mounts }, target, ownMounts, volumeBinds);
    if (match.depends || match.throughVolume) return answer(new DataRestoreFenceError(target.hostPath, 'stack', 'directory'));
    if (match.unproven) return answer(new DataRestoreFenceError(target.hostPath, 'unproven', 'directory'));
    clearOf.add(fsTargetMatchKey(target));
  }
  return answer(null);
}

/** The refusal that asks for another try, for the first thing held. */
function recheckRefusal(held: HeldData): DataRestoreFenceError {
  return held.directories.length > 0
    ? new DataRestoreFenceError(held.directories[0].hostPath, 'stack_recheck', 'directory')
    : new DataRestoreFenceError(held.volumes[0], 'stack_recheck');
}

/** The refusal for data that became held after a command was compared, or null. */
function heldSince({ mounts, clearOf }: StartMatch): DataRestoreFenceError | null {
  const held = heldNow();
  const volume = held.volumes.find((name) => mounts === null || mounts.volumeNames.has(name));
  if (volume !== undefined) return new DataRestoreFenceError(volume, 'stack_recheck');
  if (mounts !== null && !mounts.onHostPath) return null;
  const directory = held.directories.find((target) => !clearOf.has(fsTargetMatchKey(target)));
  return directory ? new DataRestoreFenceError(directory.hostPath, 'stack_recheck', 'directory') : null;
}

interface StartInFlight {
  command: StartCommand;
  startedAt: number;
  done: Promise<void>;
}

/** Commands admitted and not finished. */
const startsInFlight = new Set<StartInFlight>();

/** A command that starts containers, compared with what is held and ready to be admitted. */
export interface ComposeStart {
  /**
   * Register the command, or throw the refusal for data held since it was
   * compared. Synchronous. The caller calls the function it returns once the
   * command has ended; calling it again does nothing.
   */
  admit(): () => void;
}

/**
 * Compare a command that starts containers with what live restores hold, and
 * throw the refusal when it reaches any of it. `inputPaths` are the files the
 * command opens, or null when they could not be told.
 */
export async function prepareComposeStart(input: ComposeProcessInput, inputPaths: readonly string[] | null): Promise<ComposeStart> {
  const command: StartCommand = { input, inputPaths, inputState: await fileState(inputPaths ?? []) };
  const held = heldNow();
  const nothingHeld = held.volumes.length === 0 && held.directories.length === 0;
  const match = nothingHeld ? NOT_READ : await matchStart(command, held);
  if (match.refusal) throw match.refusal;
  // Edited meanwhile: what was compared may not be what Compose will read.
  if (!nothingHeld && await fileState(inputPaths ?? []) !== command.inputState) throw recheckRefusal(held);
  return {
    admit: () => {
      const late = heldSince(match);
      if (late) throw late;
      let settle: () => void = () => undefined;
      const entry: StartInFlight = {
        command,
        startedAt: performance.now(),
        done: new Promise<void>((resolve) => { settle = resolve; }),
      };
      startsInFlight.add(entry);
      return () => {
        if (startsInFlight.delete(entry)) settle();
      };
    },
  };
}

/**
 * Whether a running command may reach what a restore has just taken. Its model
 * is rendered now, so it only answers for the command while the files are the
 * ones it was started with. A command that may read files other than those it
 * was started with counts as reaching it.
 */
async function mayReach(command: StartCommand, held: HeldData): Promise<boolean> {
  if (command.inputPaths === null) return true;
  const { refusal } = await matchStart(command, held);
  return refusal !== null
    || await mayReadOtherFiles(command.inputPaths)
    || await fileState(command.inputPaths) !== command.inputState;
}

/**
 * Wait until every running command that may reach a restore's target has ended.
 * Called after the restore's fence is recorded, so no other can be admitted on
 * it. False when one did not end in time (`settledInTime`).
 */
export async function waitForComposeStartsOn(target: { targetVolume: string | null; targetPaths: FsTargetPaths | null }): Promise<boolean> {
  const { targetVolume, targetPaths } = target;
  const isDirectory = targetVolume !== null && isFsTargetKey(targetVolume);
  // A target with no readable record could be anything, so every command is waited for.
  const held: HeldData | null = isDirectory
    ? targetPaths && { volumes: [], directories: [targetPaths] }
    : targetVolume === null ? null : { volumes: [targetVolume], directories: [] };
  const waitFor = await mapLimited([...startsInFlight], RENDER_CONCURRENCY, async (entry) => (
    startsInFlight.has(entry) && (held === null || await mayReach(entry.command, held)) ? entry : null
  ));
  const live = waitFor.filter((entry): entry is StartInFlight => entry !== null && startsInFlight.has(entry));
  return settledInTime(live, 'A deploy that can reach the data being restored');
}
