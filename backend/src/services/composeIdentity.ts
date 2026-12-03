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

function splitEnvFileList(value: string): string[] {
  const separator = process.env.COMPOSE_PATH_SEPARATOR || path.delimiter;
  return value.split(separator).map((entry) => entry.trim()).filter(Boolean);
}

/**
 * Read the environment Compose uses for project-name interpolation: the
 * process environment first, then the selected env files in order; when no
 * file is selected, the project `.env` unless Compose's disable flag is set.
 */
async function readProjectEnv(
  projectDir: string,
  selectedEnvFiles: readonly string[],
): Promise<{ env: ComposeEnvFiles; unknown: boolean }> {
  const env = new ComposeEnvFiles((name) => process.env[name]);
  const files = selectedEnvFiles.length > 0
    ? [...selectedEnvFiles]
    : (process.env.COMPOSE_ENV_FILES
      ? splitEnvFileList(process.env.COMPOSE_ENV_FILES)
      : (process.env.COMPOSE_DISABLE_ENV_FILE ? [] : [path.join(projectDir, '.env')]));
  const implicit = selectedEnvFiles.length === 0 && !process.env.COMPOSE_ENV_FILES;
  for (const file of files) {
    const resolvedFile = path.isAbsolute(file) ? file : path.resolve(projectDir, file);
    let content: string;
    try {
      content = await fs.readFile(resolvedFile, 'utf-8');
    } catch (error) {
      if (isMissing(error) && implicit) continue;
      return { env, unknown: true };
    }
    if (content.length > MAX_ENV_FILE_BYTES) return { env, unknown: true };
    try {
      env.read(content);
    } catch {
      return { env, unknown: true };
    }
  }
  return { env, unknown: false };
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
    projectDir = path.resolve(projectDirFlag ?? stackDir);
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

  const { env, unknown: envUnknown } = await readProjectEnv(projectDir, selectedEnvFiles);
  if (envUnknown) return { project: null, unknown: true };

  if (authoredFiles.length === 0) {
    const configuredComposeFiles = env.lookup('COMPOSE_FILE');
    if (configuredComposeFiles) {
      authoredFiles = splitEnvFileList(configuredComposeFiles).map((file) => path.resolve(projectDir, file));
    }
  }
  const explicitFiles = authoredFiles.length > 0;
  if (authoredFiles.length === 0) {
    const discovered = await discoverAuthoredFiles(projectDir);
    if (discovered.unknown) return { project: null, unknown: true };
    authoredFiles = discovered.files;
  }
  if (authoredFiles.length === 0) return { project: null, unknown: false };
  if (!explicitProjectDir) projectDir = path.dirname(authoredFiles[0] as string);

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
