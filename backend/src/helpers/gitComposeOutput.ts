import { AsyncLocalStorage } from 'async_hooks';
import { spawn } from 'child_process';
import { promises as fsPromises } from 'fs';
import path from 'path';
import type { ServiceFileKey } from '../services/ComposeInputDiscoveryService';
import { DatabaseService } from '../services/DatabaseService';
import { gitSecretsAreaBase } from '../services/gitops/managedPaths';
import { NodeRegistry } from '../services/NodeRegistry';
import { BLUEPRINT_MARKER_FILENAME, parseBlueprintMarker } from './blueprintMarker';
import { prepareComposeAdmission, spawnUnderLease } from './composeArgvFence';
import { actionServices, composeActionIndex } from './composeInvocation';

/**
 * What Sencho keeps of the output of Docker Compose for a project from Git.
 *
 * Compose quotes an env or label file in two ways: in a warning about a
 * variable the file names, and in the error for a file it cannot parse. The
 * wording plays no part here:
 *
 * - warnings are not written, because Compose is asked for errors only;
 * - the output of a command is left out when Compose does not accept the
 *   project, which a run of `config --quiet` tells before the command, and
 *   Sencho says what to check instead.
 *
 * Once the project is accepted, the files have been read, and an error has
 * another cause. It is shown as it is. A project that names no such file, or
 * that does not come from Git, is not affected.
 */

/** Compose accepts the project once it leaves the service env files unread. */
export const UNREADABLE_ENV_FILE = 'Docker Compose could not read an env_file of this project. '
  + 'Check that each env_file exists and that each line in it is KEY=value. '
  + 'The message from Docker Compose is left out, because it can quote the file.';

/** Compose does not accept a project that reads a label file. */
export const UNREADABLE_PROJECT = 'Docker Compose did not accept this project. '
  + 'Check that each env_file and label_file exists and that each line in it is KEY=value, then check the compose files. '
  + 'The message from Docker Compose is left out, because it can quote one of those files.';

/** A helper container ran Compose on the project of Sencho itself, and that project is from Git. */
export const OWN_PROJECT_FAILURE = 'Docker Compose failed for the project that runs Sencho. '
  + 'Run "docker compose config" in its folder on the host to see why. '
  + 'The message from Docker Compose is left out, because it can quote an env or label file of the project.';

/** Sent once in place of the output of a command on a project Compose does not accept. */
export const LEFT_OUT_STREAM = '=== The output of Docker Compose is left out, because it can quote an env or label file of this project ===\n';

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
    return parseBlueprintMarker(await fsPromises.readFile(marker, 'utf8'))?.applicationId !== undefined;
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

/**
 * The service keys that name a file in the project of `stackName`, when it is
 * from Git. Empty when what Compose writes about it can be shown as it is.
 */
export async function gitServiceFileKeys(stackName: string, nodeId: number): Promise<readonly ServiceFileKey[]> {
  if (!await isGitProject(stackName, nodeId)) return [];
  const { GitSourceService } = await import('../services/GitSourceService');
  return GitSourceService.getInstance().liveServiceFileKeys(stackName, nodeId);
}

/** How to run one Compose command and what to keep of its output. */
export interface GitComposeCommand {
  /** The arguments to spawn `docker` with. */
  spawnArgs: string[];
  /** The keys that name a file this command may read and quote. Empty when its output is shown as it is. */
  fileKeys: readonly ServiceFileKey[];
}

/** The rule for `args`, a `docker` command that runs in `cwd`. */
export async function gitComposeCommand(args: string[], cwd: string, nodeId: number): Promise<GitComposeCommand> {
  const plain: GitComposeCommand = { spawnArgs: args, fileKeys: [] };
  if (args[0] !== 'compose' || args[composeActionIndex(args)] === 'version') return plain;
  const composeDir = path.resolve(NodeRegistry.getInstance().getComposeDir(nodeId));
  const stackDir = path.resolve(cwd);
  if (path.dirname(stackDir) !== composeDir) return plain;
  const named = await gitServiceFileKeys(path.basename(stackDir), nodeId);
  // This flag leaves the env files unread. A label file is still read.
  const fileKeys = args.includes('--no-env-resolution') ? named.filter((key) => key !== 'env_file') : named;
  return fileKeys.length === 0 ? plain : { spawnArgs: ['--log-level', 'error', ...args], fileKeys };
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

/** `config --quiet` for the files and services of a command: null when Compose accepts them, else what it wrote. */
async function checkProject(command: ComposeCommandContext, flags: readonly string[]): Promise<string | null> {
  const action = composeActionIndex(command.args);
  const services = command.args[action] === 'config' ? [] : actionServices(command.args);
  const args = [...command.args.slice(0, action), 'config', '--quiet', ...flags, ...services];
  // A stack runs in its own folder or in a decrypt overlay, nowhere else.
  // CodeQL credits one check on every path, and only outside a callback.
  const cwd = path.resolve(command.cwd);
  const composeBase = path.resolve(NodeRegistry.getInstance().getComposeDir(command.nodeId));
  const secretsBase = path.resolve(gitSecretsAreaBase());
  const allowedRoot = cwd.startsWith(composeBase + path.sep) ? composeBase : secretsBase;
  if (!cwd.startsWith(allowedRoot + path.sep)) throw new Error('Invalid stack path');
  const env = command.env ?? {
    ...process.env,
    PATH: process.env.PATH || '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
  };
  const admission = await prepareComposeAdmission({ cwd, args, env });
  const child = spawnUnderLease(admission, () => spawn('docker', ['--log-level', 'error', ...args], { cwd, env }));
  return new Promise((resolve, reject) => {
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error('docker compose config timed out'));
    }, CHECK_TIMEOUT_MS);
    child.stdout.on('data', () => undefined);
    child.stderr.on('data', (data: Buffer) => { stderr += data.toString(); });
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve(code === 0 ? null : stderr.trim() || `docker compose config exited with code ${code}`);
    });
  });
}

/**
 * Whether what a command writes can hold the text of an env or label file:
 * Compose does not accept its project, or the check for that cannot run. A
 * `config` is that check, so what it writes when it fails always can.
 */
export async function canQuoteServiceFile(command: ComposeCommandContext, { fileKeys }: GitComposeCommand): Promise<boolean> {
  if (fileKeys.length === 0) return false;
  if (command.args[composeActionIndex(command.args)] === 'config') return true;
  try {
    return await checkProject(command, []) !== null;
  } catch {
    // The command itself reports what stops it, a missing Docker CLI for example.
    return true;
  }
}

/** What to say for a command that failed on a project Compose does not accept. */
export async function unacceptedProjectMessage(
  command: ComposeCommandContext,
  { fileKeys }: GitComposeCommand,
): Promise<string> {
  try {
    return await hostFileFailure(fileKeys, () => checkProject(command, ['--no-env-resolution']));
  } catch {
    return UNREADABLE_PROJECT;
  }
}

/**
 * What to show for a command that failed: `message`, the words of Compose, or
 * Sencho's own when those can quote an env or label file.
 */
export async function shownComposeFailure(
  command: ComposeCommandContext,
  rule: GitComposeCommand,
  message: string,
): Promise<string> {
  return await canQuoteServiceFile(command, rule) ? unacceptedProjectMessage(command, rule) : message;
}
