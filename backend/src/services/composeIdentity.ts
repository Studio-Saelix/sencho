import path from 'path';
import { promises as fs } from 'fs';
import { parseComposeYaml } from '../helpers/composeInputParse';
import { authoredComposeEnvFileArgs, authoredComposeFileArgs } from '../utils/authoredComposeArgs';
import { ComposeEnvFiles, expandComposeEnvTemplate } from '../utils/composeDotenv';

/**
 * The effective Compose project name for one stack, read from the same authored
 * invocation Compose runs. `unknown` means the name cannot be established, so
 * no Docker resource may be attributed to the stack.
 *
 * `absent` is not `unknown`: a stack whose compose file is gone makes no claim,
 * so callers fall back to the normalized directory name, as Compose would for a
 * project run there.
 */
export interface ComposeIdentity {
  project: string | null;
  unknown: boolean;
}

const COMPOSE_FILE_NAMES = ['compose.yaml', 'compose.yml', 'docker-compose.yaml', 'docker-compose.yml'] as const;
const COMPOSE_OVERRIDE_FILE_NAMES = [
  'compose.override.yaml',
  'compose.override.yml',
  'docker-compose.override.yaml',
  'docker-compose.override.yml',
] as const;
const MAX_ENV_FILE_BYTES = 1_048_576;

/**
 * Compose's project-name normalization: lowercase, keep only `[a-z0-9_-]`,
 * then strip leading separators. The Docker project label and every
 * project-prefixed resource use this spelling, so a directory `My.App` runs as
 * project `myapp`, and a top-level `name: UpperCase` runs as `uppercase`.
 */
export function normalizeComposeProjectName(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9_-]/g, '').replace(/^[_-]+/, '');
}

function flagValue(args: readonly string[], flags: readonly string[]): string | null {
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (!arg) continue;
    if (flags.includes(arg)) return args[index + 1] ?? null;
    for (const flag of flags) {
      if (arg.startsWith(`${flag}=`)) return arg.slice(flag.length + 1);
    }
  }
  return null;
}

function flagValues(args: readonly string[], flags: readonly string[]): string[] {
  const values: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (!arg) continue;
    if (flags.includes(arg)) {
      const value = args[index + 1];
      if (value) values.push(value);
      index += 1;
      continue;
    }
    for (const flag of flags) {
      if (arg.startsWith(`${flag}=`)) {
        const value = arg.slice(flag.length + 1);
        if (value) values.push(value);
      }
    }
  }
  return values;
}

function isMissing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

/** Read one authored compose file, or report that it is not there. */
async function readComposeFile(filePath: string): Promise<
  { kind: 'read'; document: unknown } | { kind: 'missing' } | { kind: 'unknown' }
> {
  let content: string;
  try {
    content = await fs.readFile(filePath, 'utf-8');
  } catch (error) {
    return isMissing(error) ? { kind: 'missing' } : { kind: 'unknown' };
  }
  try {
    return { kind: 'read', document: parseComposeYaml(content) };
  } catch {
    return { kind: 'unknown' };
  }
}

/** The files Compose would auto-discover in a project directory. */
async function discoverAuthoredFiles(projectDir: string): Promise<{ files: string[]; unknown: boolean }> {
  const existing = async (names: readonly string[]): Promise<string | null> => {
    for (const name of names) {
      const file = path.join(projectDir, name);
      try {
        const content = await fs.readFile(file, 'utf-8');
        if (content.length >= 0) return file;
      } catch (error) {
        if (!isMissing(error)) throw error;
      }
    }
    return null;
  };

  let root: string | null;
  let override: string | null;
  try {
    root = await existing(COMPOSE_FILE_NAMES);
    if (!root) return { files: [], unknown: false };
    override = await existing(COMPOSE_OVERRIDE_FILE_NAMES);
  } catch {
    return { files: [], unknown: true };
  }
  return { files: override ? [root, override] : [root], unknown: false };
}

/**
 * `COMPOSE_ENV_FILES` is a comma-separated list. Compose does not split it with
 * `COMPOSE_PATH_SEPARATOR` or the OS path delimiter, and it keeps each entry
 * verbatim, spaces included; only an empty entry is dropped.
 */
function splitComposeEnvFileList(value: string): string[] {
  return value.split(',').filter((entry) => entry.length > 0);
}

/**
 * `COMPOSE_FILE` is a chain whose separator is `COMPOSE_PATH_SEPARATOR` or the
 * OS path delimiter, not a comma. It is read from the same environment the
 * project name is, so a separator the stack `.env` supplies applies. Compose
 * takes each name as written, so a space at either end is part of it.
 */
function splitComposeFileList(value: string, separator: string | undefined): string[] {
  return value
    .split(separator === undefined || separator === '' ? path.delimiter : separator)
    .filter(Boolean);
}

/**
 * True or false as Go's strconv.ParseBool reads it, which is the check Compose
 * makes on `COMPOSE_DISABLE_ENV_FILE`; null for a value it refuses, so the
 * identity is unknown rather than guessed.
 */
function parseComposeBoolean(raw: string): boolean | null {
  switch (raw) {
    case '1': case 't': case 'T': case 'TRUE': case 'true': case 'True':
      return true;
    case '0': case 'f': case 'F': case 'FALSE': case 'false': case 'False':
      return false;
    default:
      return null;
  }
}

interface ProjectEnvRead {
  env: ComposeEnvFiles;
  unknown: boolean;
  /** True when `--env-file` or `COMPOSE_ENV_FILES` selected the files. */
  explicitSelection: boolean;
  /** True when Compose skips the project `.env` because the disable flag is set. */
  disabled: boolean;
}

/**
 * Read the environment Compose uses for project-name interpolation: the
 * process environment first, then the selected env files in order; when no
 * file is selected, the project `.env` unless Compose's disable flag is set.
 */
async function readProjectEnv(
  projectDir: string,
  selectedEnvFiles: readonly string[],
): Promise<ProjectEnvRead> {
  const env = new ComposeEnvFiles((name) => process.env[name]);
  const unknownResult = (): ProjectEnvRead => ({ env, unknown: true, explicitSelection: false, disabled: false });

  // Selection comes first, as it does in Compose: an explicit `--env-file` or
  // `COMPOSE_ENV_FILES` replaces the default project `.env`, so the disable
  // flag that governs only that default input is neither read nor validated.
  const listedEnvFiles = process.env.COMPOSE_ENV_FILES
    ? splitComposeEnvFileList(process.env.COMPOSE_ENV_FILES)
    : [];
  const explicitSelection = selectedEnvFiles.length > 0 || listedEnvFiles.length > 0;

  // Only the implicit default input consults the disable flag. It is a Compose
  // boolean, not JavaScript truthiness: `false` and `0` leave the `.env`
  // enabled, while a present empty value and any spelling Go's ParseBool
  // refuses stops Compose, so identity is unknown rather than unset.
  let disabled = false;
  if (!explicitSelection) {
    const rawDisabled = process.env.COMPOSE_DISABLE_ENV_FILE;
    if (rawDisabled !== undefined) {
      const parsed = parseComposeBoolean(rawDisabled);
      if (parsed === null) return unknownResult();
      disabled = parsed;
    }
  }

  const files = selectedEnvFiles.length > 0
    ? [...selectedEnvFiles]
    : (listedEnvFiles.length > 0
      ? listedEnvFiles
      : (disabled ? [] : [path.join(projectDir, '.env')]));
  const implicit = !explicitSelection && !disabled;
  for (const file of files) {
    const resolvedFile = path.isAbsolute(file) ? file : path.resolve(projectDir, file);
    let content: string;
    try {
      content = await fs.readFile(resolvedFile, 'utf-8');
    } catch (error) {
      if (isMissing(error) && implicit) continue;
      return unknownResult();
    }
    if (content.length > MAX_ENV_FILE_BYTES) return unknownResult();
    try {
      env.read(content);
    } catch {
      return unknownResult();
    }
  }
  return { env, unknown: false, explicitSelection, disabled };
}

/**
 * Load the `.env` of a project directory `COMPOSE_FILE` (or `-f`) moved the
 * project to, at lower precedence than the stack root's own environment. The
 * earlier file wins; this one supplies only names still unset. A missing file
 * is ordinary, but a read error or malformed content makes identity unknown.
 */
async function readRelocatedProjectEnv(env: ComposeEnvFiles, projectDir: string): Promise<boolean> {
  const file = path.join(projectDir, '.env');
  let content: string;
  try {
    content = await fs.readFile(file, 'utf-8');
  } catch (error) {
    return isMissing(error);
  }
  if (content.length > MAX_ENV_FILE_BYTES) return false;
  try {
    env.readLowerPrecedence(content);
    return true;
  } catch {
    return false;
  }
}

/** The files a `COMPOSE_FILE` setting selects, or none when it is not set. */
function selectedComposeFiles(env: ComposeEnvFiles, projectDir: string): string[] {
  const configured = env.lookup('COMPOSE_FILE');
  if (!configured) return [];
  return splitComposeFileList(configured, env.lookup('COMPOSE_PATH_SEPARATOR'))
    .map((file) => path.resolve(projectDir, file));
}

/**
 * The first file a stack's `COMPOSE_FILE` setting selects, or null when it has
 * none or cannot be read. Its folder is the project directory Compose records on
 * the containers. A Git source with several files names them itself, and its
 * first one is always in the stack folder.
 */
export async function readSelectedComposeFile(
  stackName: string,
  nodeId: number,
  baseDirOverride: string,
): Promise<string | null> {
  const baseDir = path.resolve(baseDirOverride);
  const stackDir = path.resolve(baseDir, stackName);
  // Canonical js/path-injection barrier inline with the realpath sink.
  if (!stackDir.startsWith(baseDir + path.sep)) return null;
  try {
    if (flagValue(authoredComposeFileArgs(stackName, nodeId), ['-f', '--file']) !== null) return null;
    const projectDir = await fs.realpath(stackDir);
    const envFiles = flagValues(await authoredComposeEnvFileArgs(stackName, nodeId), ['--env-file']);
    const { env, unknown } = await readProjectEnv(projectDir, envFiles);
    return unknown ? null : selectedComposeFiles(env, projectDir)[0] ?? null;
  } catch {
    // Unread means no file is counted as the stack's, the safe answer.
    return null;
  }
}

/**
 * Resolve the effective project name of a stack. Every input is the one
 * Compose itself would receive: the authored file set and project pin, the
 * selected env files, the project `.env`, and Compose's interpolation and
 * precedence. A read failure, malformed YAML, unresolved variable or empty
 * project name is unknown rather than a guess.
 */
export async function readComposeProjectIdentity(
  stackName: string,
  nodeId: number,
  baseDirOverride?: string,
): Promise<ComposeIdentity> {
  const baseDir = path.resolve(
    baseDirOverride ??
    // Imported lazily to keep this module free of a NodeRegistry import cycle in
    // tests that mock the authored helpers.
    (await import('./NodeRegistry')).NodeRegistry.getInstance().getComposeDir(nodeId),
  );
  const stackDir = path.resolve(baseDir, stackName);

  let authoredFiles: string[];
  let projectDir: string;
  let pinnedProject: string | null;
  let explicitProjectDir: boolean;
  try {
    const fileArgs = authoredComposeFileArgs(stackName, nodeId);
    pinnedProject = flagValue(fileArgs, ['-p', '--project-name']);
    if (pinnedProject !== null) {
      const normalized = normalizeComposeProjectName(pinnedProject.trim());
      return normalized ? { project: normalized, unknown: false } : { project: null, unknown: true };
    }
    const projectDirFlag = flagValue(fileArgs, ['--project-directory']);
    explicitProjectDir = projectDirFlag !== null;
    // Compose runs in the stack folder and reads its own working directory with
    // links followed, so a folder that is a link gives the name of its target. A
    // `--project-directory` keeps the name it is given.
    if (projectDirFlag !== null) {
      projectDir = path.resolve(projectDirFlag);
    } else {
      // Canonical js/path-injection barrier inline with the realpath sink.
      if (!stackDir.startsWith(baseDir + path.sep)) return { project: null, unknown: true };
      projectDir = await fs.realpath(stackDir).catch(() => stackDir);
    }
    authoredFiles = flagValues(fileArgs, ['-f', '--file']).map((file) => path.resolve(projectDir, file));
  } catch {
    return { project: null, unknown: true };
  }
  let selectedEnvFiles: string[];
  try {
    selectedEnvFiles = flagValues(
      await authoredComposeEnvFileArgs(stackName, nodeId),
      ['--env-file'],
    );
  } catch {
    return { project: null, unknown: true };
  }

  const projectEnv = await readProjectEnv(projectDir, selectedEnvFiles);
  const { env } = projectEnv;
  if (projectEnv.unknown) return { project: null, unknown: true };

  if (authoredFiles.length === 0) authoredFiles = selectedComposeFiles(env, projectDir);
  const explicitFiles = authoredFiles.length > 0;
  if (authoredFiles.length === 0) {
    const discovered = await discoverAuthoredFiles(projectDir);
    if (discovered.unknown) return { project: null, unknown: true };
    authoredFiles = discovered.files;
  }
  if (authoredFiles.length === 0) return { project: null, unknown: false };
  if (!explicitProjectDir) {
    const composedDir = path.dirname(authoredFiles[0] as string);
    // Compose reads the project directory's own `.env` once the first compose
    // file has moved the project away from the directory the earlier env was
    // loaded from. It sits below the process environment and the stack `.env`,
    // and is skipped when an explicit env file replaced that input or when the
    // disable flag is set.
    if (composedDir !== projectDir && !projectEnv.explicitSelection && !projectEnv.disabled) {
      if (!(await readRelocatedProjectEnv(env, composedDir))) return { project: null, unknown: true };
    }
    projectDir = composedDir;
  }

  let rawName: string | null = null;
  for (const file of authoredFiles) {
    const read = await readComposeFile(file);
    if (read.kind === 'unknown') return { project: null, unknown: true };
    if (read.kind === 'missing') {
      // An explicitly named file that is gone is not an absent project: Compose
      // cannot run it, so its identity is unknown.
      if (explicitFiles) return { project: null, unknown: true };
      continue;
    }
    const document = read.document;
    if (!document || typeof document !== 'object' || Array.isArray(document)) continue;
    if (!('name' in document)) continue;
    const value = (document as Record<string, unknown>).name;
    if (value === null || value === undefined) continue;
    if (typeof value !== 'string') return { project: null, unknown: true };
    rawName = value;
  }

  const environmentProject = env.lookup('COMPOSE_PROJECT_NAME');
  let chosen: string;
  if (environmentProject !== undefined) {
    if (environmentProject.trim() === '') return { project: null, unknown: true };
    chosen = environmentProject;
  } else if (rawName !== null) {
    try {
      chosen = expandComposeEnvTemplate(rawName, (name) => env.lookup(name));
    } catch {
      return { project: null, unknown: true };
    }
  } else {
    chosen = path.basename(projectDir);
  }

  const project = normalizeComposeProjectName(chosen.trim());
  return project ? { project, unknown: false } : { project: null, unknown: true };
}
