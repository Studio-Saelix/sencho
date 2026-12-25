import { AsyncLocalStorage } from 'async_hooks';
import { spawn } from 'child_process';
import { promises as fsPromises } from 'fs';
import path from 'path';
import type { ServiceFileKey } from '../services/ComposeInputDiscoveryService';
import type { RunInput } from '../types/gitProjectManifest';
import { DatabaseService } from '../services/DatabaseService';
import { gitSecretsAreaBase } from '../services/gitops/managedPaths';
import { NodeRegistry } from '../services/NodeRegistry';
import { initialProjectDirectory } from '../services/rollbackInventory';
import { getErrorMessage } from '../utils/errors';
import { sanitizeForLog } from '../utils/safeLog';
import { BLUEPRINT_MARKER_FILENAME, isMarkerFromGit, parseBlueprintMarker } from './blueprintMarker';
import { classifyFailure, namesMissingImage } from '../services/updateGuard/failureClassifier';
import type { FailureClassification } from '../services/updateGuard/types';
import { prepareComposeAdmission, spawnUnderLease } from './composeArgvFence';
import { actionServices, composeActionIndex } from './composeInvocation';
import { decryptedComposeOperation } from './decryptedComposeOutput';
import { ComposeExpansionRefusal } from './composeExpansionGuard';
import { readRenderedModel, type RenderedReads } from './renderedRunInputs';

/**
 * What Sencho keeps of the output of Docker Compose for a project from Git.
 *
 * The project can name files that the repository does not hold, and Compose can
 * quote them. The wording of a message plays no part here. What counts is when
 * Compose opens the file:
 *
 * - An env or label file is read with the project. Compose quotes it in a
 *   warning about a variable the file names, and in the error for a file it
 *   cannot parse. Warnings are not written, because Compose is asked for errors
 *   only. The output of a command is left out when Compose does not accept the
 *   project, which a run of `config --quiet` tells before the command. Once the
 *   project is accepted, Compose has read these files and does not quote them.
 * - A build input or a seccomp profile is opened only while Compose runs the
 *   command, so `config` accepts the project whatever the file holds, and a
 *   build prints lines of it even when it succeeds. Docker also quotes the
 *   profile, and what a Dockerfile says of the user and the command, each time
 *   it cannot start a container. When the project can name one outside the
 *   stack folder, or could before, the output of each command that builds,
 *   creates or starts is always left out. Both the compose files, as Sencho
 *   reads them, and the model that Compose renders right before such a command
 *   say so; what neither can place counts as outside.
 *
 * A project that Sencho cannot read the way Compose does can take any text from
 * such a file, an image name for example, and its model does not say where a
 * text came from. All output of the commands that run on it is left out. Once
 * the project is corrected, a command can still write the names of the
 * containers made before, so this stays so until Compose has replaced them.
 *
 * In each case Sencho says what to check instead. Any other output is shown as
 * it is. A project that does not come from Git is not affected.
 */

/** Compose accepts the project once it leaves the service env files unread. */
export const UNREADABLE_ENV_FILE = 'Docker Compose could not read an env_file of this project. '
  + 'Check that each env_file exists and that each line in it is KEY=value. '
  + 'The message from Docker Compose is left out, because it can quote the file.';

/** Compose does not accept a project that reads a label file. */
export const UNREADABLE_PROJECT = 'Docker Compose did not accept this project. '
  + 'Check that each env_file and label_file exists and that each line in it is KEY=value, then check the compose files. '
  + 'The message from Docker Compose is left out, because it can quote one of those files.';

/** The check whether Compose accepts the project did not finish, so nothing is known about the project. */
export const UNCHECKED_PROJECT = 'Docker Compose failed, and Sencho could not finish its check of this project. '
  + 'Run "docker compose config" in the stack folder on the host to see whether the project is accepted. '
  + 'The message from Docker Compose is left out, because it can quote an env_file or label_file of the project.';

/** A command failed that can open a build input or a seccomp profile outside the repository. */
export const RUN_INPUT_FAILURE = 'Docker Compose failed. '
  + 'Its message is left out, because this project can use, or can have used, a build input or a seccomp profile from outside the repository, and the message can quote it. '
  + 'Run the same action with Docker Compose in the stack folder on the host to see why.';

/** A command failed on a project that Compose accepts and Sencho cannot read. */
export const UNREAD_PROJECT_FAILURE = 'Docker Compose failed. '
  + 'Its message is left out, because Sencho could not read the compose files of this stack the way Docker Compose does, and the message can quote a file from outside the repository. '
  + 'Correct the compose files in the repository and pull the change, or run the same action with Docker Compose in the stack folder on the host to see why.';

/** A command failed while the containers of the stack can be from a version of the project that Sencho could not read. */
export const WAS_UNREAD_FAILURE = 'Docker Compose failed. '
  + 'Its message is left out, because Sencho could not read an earlier version of the compose files of this stack, and the message can quote what the containers took from it. '
  + 'Messages are shown again after a deploy of the whole stack succeeds. '
  + 'To see why this one failed, run the same action with Docker Compose in the stack folder on the host.';

/** Docker did not start a container that can hold text from outside the repository. */
export const CONTAINER_START_FAILURE = 'Docker could not start the container. '
  + 'Its message is left out, because the container can use a build input or a seccomp profile from outside the repository, and the message can quote it. '
  + 'Run "docker start" with the name of the container on the host to see why.';

/** The same for a container that can be from a version of the project that Sencho could not read. */
export const UNREAD_START_FAILURE = 'Docker could not start the container. '
  + 'Its message is left out, because the container can be from compose files that Sencho could not read, and the message can quote what it took from them. '
  + 'Correct the compose files in the repository if needed, then deploy the whole stack. '
  + 'To see why this start failed, run "docker start" with the name of the container on the host.';

/** A helper container ran Compose on the project of Sencho itself, and that project is from Git. */
export const OWN_PROJECT_FAILURE = 'Docker Compose failed for the project that runs Sencho. '
  + 'Run "docker compose config" in its folder on the host to check the project, then run the update there to see why it fails. '
  + 'The message from Docker Compose is left out, because it can quote a file that the project names.';

/** Sent once in place of the output of a command, by why it is left out. */
export const LEFT_OUT_STREAM: Readonly<Record<LeftOutReason, string>> = {
  'refused': '=== The output of Docker Compose is left out, because it can quote an env or label file of this project ===\n',
  'unchecked': '=== The output of Docker Compose is left out, because it can quote an env or label file of this project ===\n',
  'unread': '=== The output of Docker Compose is left out, because Sencho could not read the compose files of this stack and the output can quote a file from outside the repository ===\n',
  'was-unread': '=== The output of Docker Compose is left out until a deploy of the whole stack succeeds, because it can quote what the containers took from compose files that Sencho could not read ===\n',
  'run-input': '=== The output of Docker Compose is left out, because it can quote a build input or a seccomp profile from outside the repository ===\n',
};

/**
 * What to say when Compose does not accept a project that can read env or label
 * files from outside the repository. `checkWithoutEnvFiles` runs the same check
 * with the env files unread and returns its message, or null when Compose
 * accepts the project; there is no such run for label files.
 */
export async function hostFileFailure(
  keys: readonly ServiceFileKey[],
  checkWithoutEnvFiles: () => Promise<string | null>,
): Promise<string> {
  if (keys.includes('label_file')) return UNREADABLE_PROJECT;
  return await checkWithoutEnvFiles() ?? UNREADABLE_ENV_FILE;
}

const storage = new AsyncLocalStorage<string>();

/**
 * Run `fn` with the project of `stackName` taken as one from Git, when `fromGit`
 * says so. For a Blueprint rollout and its rollback: until the rollout has
 * finished, nothing on the node says where the project comes from.
 */
export function runAsGitProject<T>(fromGit: boolean, stackName: string, fn: () => T): T {
  return fromGit ? storage.run(stackName, fn) : fn();
}

/** Whether a rollout of a Blueprint from Git put the project of this folder there. */
async function deployedByGitRollout(stackDir: string, composeDir: string): Promise<boolean> {
  const marker = path.resolve(stackDir, BLUEPRINT_MARKER_FILENAME);
  if (!marker.startsWith(composeDir + path.sep)) return false;
  try {
    const written = parseBlueprintMarker(await fsPromises.readFile(marker, 'utf8'));
    return written !== null && isMarkerFromGit(written);
  } catch (err) {
    return !['ENOENT', 'ENOTDIR'].includes((err as NodeJS.ErrnoException).code ?? '');
  }
}

/** Whether the project in the folder of `stackName` comes from Git. */
export async function isGitProject(stackName: string, nodeId: number): Promise<boolean> {
  if (DatabaseService.getInstance().getGitSource(stackName) || storage.getStore() === stackName) return true;
  const composeDir = path.resolve(NodeRegistry.getInstance().getComposeDir(nodeId));
  return deployedByGitRollout(path.resolve(composeDir, stackName), composeDir);
}

/** The files a project names that Compose can quote. */
export interface ProjectReads {
  /** The service keys that name a file, in the stack folder or not. */
  fileKeys: readonly ServiceFileKey[];
  /** Those that can name one outside the stack folder. */
  hostFileKeys: readonly ServiceFileKey[];
  /**
   * What Compose can open outside the stack folder only while it runs a command.
   * For a stack, also what an earlier version of the project named: its images
   * and containers can still hold it.
   */
  runInputs: readonly RunInput[];
  /**
   * Set when the project could not be read. Every input is then listed, so
   * nothing is quoted meanwhile, but none of them is known to be named.
   */
  unread?: true;
  /** Set when the project can be read now, and its containers can be from a version that could not. */
  wasUnread?: true;
}

const RUN_INPUTS: readonly RunInput[] = ['build', 'seccomp'];

/** A project that Sencho cannot read the way Compose reads it. */
export const UNREAD_PROJECT: ProjectReads = {
  fileKeys: ['env_file', 'label_file'], hostFileKeys: ['env_file', 'label_file'], runInputs: RUN_INPUTS, unread: true,
};

/** A project that names no such file. */
const NO_READS: ProjectReads = { fileKeys: [], hostFileKeys: [], runInputs: [] };

/**
 * The files that the project of `stackName` names, when it is from Git, as its
 * compose files say. None for any other project.
 */
export async function gitProjectReads(stackName: string, nodeId: number): Promise<ProjectReads> {
  if (!await isGitProject(stackName, nodeId)) return NO_READS;
  const { GitSourceService } = await import('../services/GitSourceService');
  const reads = await GitSourceService.getInstance().liveProjectReads(stackName, nodeId);
  if (reads.unread) return reads;
  const outside = rememberOutsideInputs(stackName, nodeId, reads);
  return {
    ...reads,
    runInputs: RUN_INPUTS.filter((input) => outside.has(input)),
    ...(outside.has('unread') ? { wasUnread: true } : {}),
  };
}

/**
 * Whether nothing that Docker writes about the images of `stackName` is shown:
 * the project cannot be read, or could not when its containers were made.
 */
export async function hidesPulls(stackName: string, nodeId: number): Promise<boolean> {
  const { unread, wasUnread } = await gitProjectReads(stackName, nodeId);
  return unread === true || wasUnread === true;
}

/**
 * An input outside the stack folder whose text a container or an image keeps.
 * `unread` stands for any text: the containers are from a project that Sencho
 * could not read.
 */
export type OutsideInput = 'label_file' | RunInput | 'unread';

const outsideInputsKey = (stackName: string, nodeId: number): string => `git_outside_inputs:${nodeId}:${stackName}`;
/** When a stack was deleted that can have left images behind. */
const leftImagesKey = (stackName: string, nodeId: number): string => `git_outside_images:${nodeId}:${stackName}`;

function parseOutsideInputs(stored: string | null): Set<OutsideInput> {
  const inputs = stored?.split(',') ?? [];
  return new Set((['label_file', ...RUN_INPUTS, 'unread'] as const).filter((input) => inputs.includes(input)));
}

function rememberedOutsideInputs(stackName: string, nodeId: number): Set<OutsideInput> {
  return parseOutsideInputs(DatabaseService.getInstance().getSystemState(outsideInputsKey(stackName, nodeId)));
}

/** Whether the containers of a stack are from before its Git source was connected, not from the repository. */
function isNotAppliedYet(stackName: string): boolean {
  return DatabaseService.getInstance().getGitSource(stackName)?.last_applied_commit_sha === null;
}

/**
 * Remember that the project names such an input, and return every one it has
 * named so far. A container and an image outlive the compose files they were
 * made from, and neither says which files those were.
 */
function rememberOutsideInputs(stackName: string, nodeId: number, reads: ProjectReads): ReadonlySet<OutsideInput> {
  const known = rememberedOutsideInputs(stackName, nodeId);
  const before = known.size;
  if (reads.hostFileKeys.includes('label_file')) known.add('label_file');
  for (const input of reads.runInputs) known.add(input);
  if (reads.unread && !isNotAppliedYet(stackName)) known.add('unread');
  if (known.size > before) DatabaseService.getInstance().setSystemState(outsideInputsKey(stackName, nodeId), [...known].join(','));
  return known;
}

/** Compose has replaced the containers that were made from a project that Sencho could not read. */
export function forgetUnread(stackName: string, nodeId: number): void {
  const known = rememberedOutsideInputs(stackName, nodeId);
  if (!known.delete('unread')) return;
  const db = DatabaseService.getInstance();
  if (known.size > 0) db.setSystemState(outsideInputsKey(stackName, nodeId), [...known].join(','));
  else db.deleteSystemState(outsideInputsKey(stackName, nodeId));
}

/**
 * Forget what a deleted stack named, so that a new stack of the same name starts
 * without it. The images that it built can still be on the node.
 */
export function forgetOutsideInputs(stackName: string, nodeId: number): void {
  const db = DatabaseService.getInstance();
  if (rememberedOutsideInputs(stackName, nodeId).has('build')) {
    db.setSystemState(leftImagesKey(stackName, nodeId), new Date().toISOString());
  }
  db.deleteSystemState(outsideInputsKey(stackName, nodeId));
}

/**
 * What the containers and images of a stack from Git can hold from outside its
 * folder. Empty for any other stack. They can hold any input of a project that
 * Sencho cannot read, also once it is corrected, until Compose has replaced them.
 */
export async function deployedOutsideInputs(stackName: string, nodeId: number): Promise<ReadonlySet<OutsideInput>> {
  if (!await isGitProject(stackName, nodeId)) return new Set();
  const reads = await gitProjectReads(stackName, nodeId);
  return reads.unread || reads.wasUnread ? new Set(['label_file', ...RUN_INPUTS, 'unread']) : rememberedOutsideInputs(stackName, nodeId);
}

/** Whether any stack from Git on the node has a note of such an input. */
export function anyOutsideInput(nodeId: number, input: OutsideInput): boolean {
  return DatabaseService.getInstance().listSystemState(outsideInputsKey('', nodeId)).some((stored) => parseOutsideInputs(stored).has(input));
}

/**
 * Whether a stack that is now deleted can have built an image from outside its
 * folder: the one of that name, or any on the node when no name is given.
 */
export function deletedStackBuiltFromOutside(nodeId: number, stackName?: string): boolean {
  const db = DatabaseService.getInstance();
  return stackName === undefined
    ? db.listSystemState(leftImagesKey('', nodeId)).length > 0
    : db.getSystemState(leftImagesKey(stackName, nodeId)) !== null;
}

/** How to run one Compose command and what to keep of its output. */
export interface GitComposeCommand {
  /** The arguments to spawn `docker` with. */
  spawnArgs: string[];
  /** The keys that name a file this command may read and quote. */
  fileKeys: readonly ServiceFileKey[];
  /** What this command can quote from outside the stack folder. */
  runInputs: readonly RunInput[];
  /** Set when Sencho cannot read the project, so anything the command writes can be text from outside the stack folder. */
  unread?: true;
  /** Set when anything the command writes can be about containers from a version of the project that Sencho could not read. */
  wasUnread?: true;
  /** The stack whose containers are all from the project as it is now once this command succeeds. Set only when that ends `wasUnread`. */
  replaces?: string;
}

/** The actions that can write text of each input. An image and a container keep it, so a start without a build can too. */
const QUOTED_BY: Readonly<Record<RunInput, ReadonlySet<string>>> = {
  build: new Set(['build', 'create', 'restart', 'run', 'start', 'up']),
  seccomp: new Set(['create', 'restart', 'run', 'start', 'up']),
};

/** The actions that put text of an input in an image or a container. */
const KEPT_BY: ReadonlySet<string> = new Set(['build', 'create', 'run', 'up']);

/** The actions that only read, so Compose neither opens such an input nor runs a program for them. */
const READ_ONLY: ReadonlySet<string> = new Set(['config', 'images', 'logs', 'ps', 'top', 'version']);

function quotedRunInputs(args: readonly string[], runInputs: readonly RunInput[]): RunInput[] {
  const action = args[composeActionIndex(args)];
  return runInputs.filter((input) => QUOTED_BY[input].has(action));
}

/** What a command on this project does to the note that its containers are from one that Sencho could not read. */
function replacedBy(args: readonly string[], stackName: string, reads: ProjectReads): Pick<GitComposeCommand, 'replaces'> {
  const wholeStack = args[composeActionIndex(args)] === 'up' && actionServices(args).length === 0;
  return reads.wasUnread && wholeStack ? { replaces: stackName } : {};
}

/**
 * The rule for `args`, a `docker` command that runs in `cwd` with `env`, or with
 * the environment of this process. Throws `ComposeExpansionRefusal` for a
 * command that can make Compose run a program that a project from Git names.
 */
export async function gitComposeCommand(
  args: string[],
  cwd: string,
  nodeId: number,
  env?: Record<string, string | undefined>,
): Promise<GitComposeCommand> {
  const plain: GitComposeCommand = { spawnArgs: args, fileKeys: [], runInputs: [] };
  const action = args[composeActionIndex(args)];
  if (args.length === 0 || (args[0] === 'compose' && action === 'version')) return plain;
  const command = { args, cwd, nodeId, ...(env ? { env } : {}) };
  // Compose runs in a folder of its own then, and none of its output is shown.
  const decrypted = decryptedComposeOperation();
  if (decrypted) {
    if (args[0] !== 'compose' || READ_ONLY.has(action)) return plain;
    return { ...plain, ...replacedBy(args, decrypted.stackName, await commandReads(decrypted.stackName, command)) };
  }
  const composeDir = path.resolve(NodeRegistry.getInstance().getComposeDir(nodeId));
  const stackDir = path.resolve(cwd);
  if (path.dirname(stackDir) !== composeDir) return plain;
  const stackName = path.basename(stackDir);
  // The project says what another `docker` command works on, the image to pull for example.
  const readOnly = args[0] === 'compose' && READ_ONLY.has(action);
  const reads = await (args[0] !== 'compose' || readOnly ? gitProjectReads(stackName, nodeId) : commandReads(stackName, command));
  const hidden = {
    ...(reads.unread ? { unread: true as const } : {}),
    // A command that only reads works on the project, not on its containers.
    ...(reads.wasUnread && !readOnly ? { wasUnread: true as const } : {}),
  };
  if (args[0] !== 'compose') return { ...plain, ...hidden };
  const runInputs = quotedRunInputs(args, reads.runInputs);
  // This flag leaves the env files unread. A label file is still read.
  const fileKeys = args.includes('--no-env-resolution') ? reads.fileKeys.filter((key) => key !== 'env_file') : reads.fileKeys;
  return {
    spawnArgs: fileKeys.length === 0 ? args : ['--log-level', 'error', ...args],
    fileKeys,
    runInputs,
    ...hidden,
    ...replacedBy(args, stackName, reads),
  };
}

/** The command a check stands for. */
export interface ComposeCommandContext {
  args: readonly string[];
  cwd: string;
  nodeId: number;
  /** The environment of the command; omitted when it inherits this process's. */
  env?: Record<string, string | undefined>;
}

const CHECK_TIMEOUT_MS = 30_000;

class CheckTimeoutError extends Error {}

/** More than any model of a real project. */
const MAX_MODEL_CHARS = 16 * 1024 * 1024;

/** A stack runs in its own folder or in a decrypt overlay, nowhere else. */
function stackFolder(dir: string, nodeId: number): string {
  const folder = path.resolve(dir);
  const composeBase = path.resolve(NodeRegistry.getInstance().getComposeDir(nodeId));
  const secretsBase = path.resolve(gitSecretsAreaBase());
  // CodeQL credits one check on every path, and only outside a callback.
  const allowedRoot = folder.startsWith(composeBase + path.sep) ? composeBase : secretsBase;
  if (!folder.startsWith(allowedRoot + path.sep)) throw new Error('Invalid stack path');
  return folder;
}

/** Run `config` with the files, folder and environment of a command. */
async function runConfig(command: ComposeCommandContext, args: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const cwd = stackFolder(command.cwd, command.nodeId);
  const env = command.env ?? {
    ...process.env,
    PATH: process.env.PATH || '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
  };
  const admission = await prepareComposeAdmission({ cwd, args, env });
  const child = spawnUnderLease(admission, () => spawn('docker', ['--log-level', 'error', ...args], { cwd, env }));
  return new Promise((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new CheckTimeoutError('docker compose config timed out'));
    }, CHECK_TIMEOUT_MS);
    child.stdout.on('data', (data: Buffer) => { if (stdout.length <= MAX_MODEL_CHARS) stdout += data.toString(); });
    child.stderr.on('data', (data: Buffer) => { stderr += data.toString(); });
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

/** `config --quiet` for the files and services of a command: null when Compose accepts them, else what it wrote. */
async function checkProject(command: ComposeCommandContext, flags: readonly string[]): Promise<string | null> {
  const action = composeActionIndex(command.args);
  const services = command.args[action] === 'config' ? [] : actionServices(command.args);
  const { code, stderr } = await runConfig(command, [...command.args.slice(0, action), 'config', '--quiet', ...flags, ...services]);
  return code === 0 ? null : stderr.trim() || `docker compose config exited with code ${code}`;
}

/** What a rendered model says of the project of `stackName`. Null when it is not a model. */
async function readModelOf(stackName: string, nodeId: number, rendered: string, cwd: string, projectDir: string): Promise<RenderedReads | null> {
  let model: unknown;
  try {
    model = JSON.parse(rendered);
  } catch {
    return null;
  }
  // A decrypted project runs in a folder of its own, and can still name its stack folder.
  const ownFolder = path.join(NodeRegistry.getInstance().getComposeDir(nodeId), stackName);
  const folders = [stackFolder(cwd, nodeId), stackFolder(ownFolder, nodeId)];
  const roots = [...folders, ...await Promise.all(folders.map((dir) => fsPromises.realpath(dir).catch(() => dir)))];
  return readRenderedModel(model, { roots, projectDir });
}

/** Compose would run a program for this project, and the repository can supply that program. */
export const PROVIDER_REFUSAL = 'A service of this stack uses "provider", which makes Docker Compose run a program on the host. '
  + 'A stack from Git cannot use it, so Sencho did not run the command. '
  + 'Remove "provider" from the compose files in the repository, pull the change, then try again.';

/** Compose accepts a project that Sencho cannot read, so nothing says whether it would run a program. */
export const UNREAD_PROVIDER_REFUSAL = 'Sencho could not read this project the way Docker Compose does, so it cannot tell whether a service uses "provider", which a stack from Git cannot use. '
  + 'Sencho did not run the command. Correct the compose files in the repository, pull the change, then try again.';

/** The same for the project that runs Sencho itself, which a helper container reads. */
export const OWN_PROJECT_UNREAD_REFUSAL = 'Sencho could not read the project that runs it, so it cannot tell whether a service uses "provider", which a stack from Git cannot use. '
  + 'Run "docker compose config" in its folder on the host to check the project, correct it in the repository, pull the change, then try again.';

/**
 * Refuse to take a project from Git down with a model that names a provider.
 * `rendered` is the model that the command runs on.
 */
export async function refuseProvider(stackName: string, nodeId: number, rendered: string): Promise<void> {
  if (!await isGitProject(stackName, nodeId)) return;
  const stackDir = path.join(NodeRegistry.getInstance().getComposeDir(nodeId), stackName);
  const model = await readModelOf(stackName, nodeId, rendered, stackDir, stackDir);
  if (model === null) throw new ComposeExpansionRefusal(UNREAD_PROVIDER_REFUSAL);
  if (model.hasProvider) throw new ComposeExpansionRefusal(PROVIDER_REFUSAL);
}

/** Whether a rendered model names a program that Compose runs. Null when it is not a model. */
export function modelHasProvider(rendered: string): boolean | null {
  try {
    return readRenderedModel(JSON.parse(rendered), { roots: [], projectDir: path.sep })?.hasProvider ?? null;
  } catch {
    return null;
  }
}

/**
 * Whether Compose can quote a file of this project when a command runs on it
 * outside Sencho. True when the project cannot be read, or could not when its
 * containers were made.
 */
export async function namesQuotableFile(stackName: string, nodeId: number): Promise<boolean> {
  if (!await isGitProject(stackName, nodeId)) return false;
  const { fileKeys, runInputs, wasUnread } = await gitProjectReads(stackName, nodeId);
  if (fileKeys.length > 0 || runInputs.length > 0 || wasUnread) return true;
  const { ComposeService } = await import('../services/ComposeService');
  const render = (allProfiles: boolean) => ComposeService.getInstance(nodeId).renderConfig(stackName, { allProfiles, noEnvResolution: true });
  const rendered = (await render(true)).rendered ?? (await render(false)).rendered;
  if (rendered === null) return true;
  const stackDir = path.resolve(NodeRegistry.getInstance().getComposeDir(nodeId), stackName);
  return (await readModelOf(stackName, nodeId, rendered, stackDir, stackDir))?.runInputs.length !== 0;
}

/**
 * What the model that Compose renders says: of every profile, or of what the
 * command itself uses. Null when there is no such model.
 */
async function commandModel(stackName: string, command: ComposeCommandContext, of: 'every-profile' | 'command'): Promise<RenderedReads | null> {
  const [profiles, services] = of === 'command' ? [[], actionServices(command.args)] : [['--profile', '*'], []];
  const args = ['compose', ...profiles, ...command.args.slice(1, composeActionIndex(command.args)), 'config', '--format', 'json', '--no-env-resolution', ...services];
  try {
    const { code, stdout } = await runConfig(command, args);
    if (code !== 0 || stdout.length > MAX_MODEL_CHARS) return null;
    return await readModelOf(stackName, command.nodeId, stdout, command.cwd, initialProjectDirectory(command.args, command.cwd));
  } catch (error) {
    console.warn('[GitComposeOutput] Could not read the model of %s: %s', sanitizeForLog(stackName), sanitizeForLog(getErrorMessage(error, 'unknown')));
    return null;
  }
}

/** Whether Compose can run a command on a project of which it renders no model. */
async function canStillRun(command: ComposeCommandContext): Promise<boolean> {
  try {
    return await checkProject(command, []) === null;
  } catch (error) {
    // Compose can still accept the project after a check that took too long. Without a Docker CLI nothing runs.
    return error instanceof CheckTimeoutError;
  }
}

/** What the model says that a project names which Sencho could not read. */
function namedByModel(reads: ProjectReads, model: RenderedReads | null): ProjectReads {
  return { ...reads, hostFileKeys: model?.hostLabelFile ? ['label_file'] : [], runInputs: model?.runInputs ?? [] };
}

/**
 * Remember a project that Compose accepts and Sencho cannot read, before the
 * files in its folder are replaced: its containers stay. `command` is one that
 * Compose ran on it.
 */
export async function noteUnreadProject(stackName: string, command: ComposeCommandContext): Promise<void> {
  const reads = await gitProjectReads(stackName, command.nodeId);
  if (!reads.unread || isNotAppliedYet(stackName)) return;
  const model = await commandModel(stackName, command, 'every-profile') ?? await commandModel(stackName, command, 'command');
  rememberOutsideInputs(stackName, command.nodeId, namedByModel(reads, model));
}

/**
 * What the project of a command names: what its compose files say and what
 * Compose makes of them. Both are remembered, and an input of a project that
 * neither can read is remembered only when Compose accepts the project: a
 * mistake in a compose file, or a folder that is not there for a moment, ends
 * with its cause.
 */
async function commandReads(stackName: string, command: ComposeCommandContext): Promise<ProjectReads> {
  if (!await isGitProject(stackName, command.nodeId)) return NO_READS;
  const reads = await gitProjectReads(stackName, command.nodeId);
  // A profile can build what the command does not name. Profiles that never run
  // together can be at odds, and Compose still accepts the command.
  const model = await commandModel(stackName, command, 'every-profile') ?? await commandModel(stackName, command, 'command');
  if (model?.hasProvider) throw new ComposeExpansionRefusal(PROVIDER_REFUSAL);
  const remembered = (named: ProjectReads): ProjectReads => {
    const known = rememberOutsideInputs(stackName, command.nodeId, named);
    return { ...reads, runInputs: RUN_INPUTS.filter((input) => known.has(input)) };
  };
  if (model !== null) {
    // Of a project that Sencho could not read, only the model says what it names.
    return remembered(reads.unread
      ? namedByModel(reads, model)
      : { ...reads, runInputs: [...reads.runInputs, ...model.runInputs] });
  }
  // Compose does not run the command for a project that it refuses.
  if (!await canStillRun(command)) return reads;
  if (reads.unread) {
    remembered(namedByModel(reads, null));
    throw new ComposeExpansionRefusal(UNREAD_PROVIDER_REFUSAL);
  }
  const everything = { ...reads, runInputs: RUN_INPUTS };
  return KEPT_BY.has(command.args[composeActionIndex(command.args)]) ? remembered(everything) : everything;
}

/**
 * Why the output of a command is left out: Compose does not accept the project,
 * the check for that did not finish, Sencho cannot read the project, or could
 * not when its containers were made, or the command can quote a file outside
 * the stack folder that no check covers.
 */
export type LeftOutReason = 'refused' | 'unchecked' | 'unread' | 'was-unread' | 'run-input';

/**
 * Why what a command writes can hold the text of a file the project names, or
 * null when it cannot. A `config` is itself the check whether Compose accepts
 * the project, so what it writes when it fails always can.
 */
export async function leftOutReason(command: ComposeCommandContext, rule: GitComposeCommand): Promise<LeftOutReason | null> {
  if (rule.fileKeys.length > 0) {
    if (command.args[composeActionIndex(command.args)] === 'config') return 'refused';
    try {
      if (await checkProject(command, []) !== null) return 'refused';
    } catch {
      // The command itself reports what stops it, a missing Docker CLI for example.
      return 'unchecked';
    }
  }
  if (rule.unread) return 'unread';
  if (rule.wasUnread) return 'was-unread';
  return rule.runInputs.length > 0 ? 'run-input' : null;
}

/** What to say for a command that failed and whose output is left out. */
export async function leftOutMessage(
  command: ComposeCommandContext,
  { fileKeys }: GitComposeCommand,
  reason: LeftOutReason,
): Promise<string> {
  if (reason === 'unchecked') return UNCHECKED_PROJECT;
  if (reason === 'unread') return UNREAD_PROJECT_FAILURE;
  const unchecked = reason === 'was-unread' ? WAS_UNREAD_FAILURE : RUN_INPUT_FAILURE;
  try {
    if (reason === 'refused') return await hostFileFailure(fileKeys, () => checkProject(command, ['--no-env-resolution']));
    // The check opens no build input and no container, so what it says about the project can be shown.
    const refusal = fileKeys.length === 0 ? await checkProject(command, []) : null;
    return refusal ?? unchecked;
  } catch {
    return reason === 'refused' ? UNCHECKED_PROJECT : unchecked;
  }
}

/**
 * What to show for a command that failed: `message`, the words of Compose, or
 * Sencho's own when those can quote a file the project names.
 */
export async function shownComposeFailure(
  command: ComposeCommandContext,
  rule: GitComposeCommand,
  message: string,
): Promise<string> {
  const reason = await leftOutReason(command, rule);
  return reason === null ? message : leftOutMessage(command, rule, reason);
}

/** A failed command whose output is left out, with what the output says about the cause: fixed words only. */
export class LeftOutComposeError extends Error {
  readonly failure: FailureClassification;
  readonly missingImage: boolean;

  constructor(message: string, output: string) {
    super(message);
    this.name = 'LeftOutComposeError';
    const failure = classifyFailure(output);
    this.failure = failure.reason === 'unknown' ? UNKNOWN_LEFT_OUT_FAILURE : failure;
    this.missingImage = namesMissingImage(output);
  }
}

const UNKNOWN_LEFT_OUT_FAILURE: FailureClassification = {
  reason: 'unknown',
  label: 'Unclassified failure',
  suggestion: 'Run the same action with Docker Compose in the stack folder on the host to see the full error.',
};

/** The error of a command whose output is left out, itself or inside the error of a failed operation. */
export function leftOutComposeError(error: unknown): LeftOutComposeError | null {
  const cause = (error as { originalError?: unknown } | null | undefined)?.originalError ?? error;
  return cause instanceof LeftOutComposeError ? cause : null;
}
