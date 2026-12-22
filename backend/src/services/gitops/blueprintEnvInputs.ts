/**
 * Environment inputs a Git-managed Blueprint rollout carries to its targets.
 *
 * The accepted generation's applied directory on the hub holds everything the
 * source materialized: the compose file, the synced stack-root `.env`, every
 * env file the compose names, and any other managed file. This module reads the
 * environment inputs as a bundle, with the path and size rules both ends of the
 * hub-to-node hop apply, so a declared input is either delivered or named as
 * the reason the rollout is refused.
 *
 * Generation rows do not persist the full input manifest, so the declared set is
 * read from what the generation holds: the stack-root `.env` Compose reads for
 * interpolation, every `env_file` the applied compose names, and every
 * environment input the generation's secret capability recorded.
 */
import { createHash } from 'crypto';
import { promises as fsPromises } from 'fs';
import path from 'path';
import { parse as parseYaml } from 'yaml';
import { normalizeEnvFileField } from '../../helpers/envFileResolution';
import { isDynamicPath, isHostAbsolutePath } from '../../helpers/composeInputParse';
import { BLUEPRINT_MARKER_FILENAME } from '../../helpers/blueprintMarker';
import { isValidRelativeStackPath } from '../../utils/validation';
import { sanitizeForLog } from '../../utils/safeLog';
import { readRegularFile } from '../../utils/regularFileRead';
import { classifyInputEncryption, parseSecretCapabilityFromJson } from './sops/capability';
import type { InputEncryptionKind, SecretCapability } from './sops/types';
import type { GitOpsApplicationRow, GitOpsGenerationRow } from './types';
import { stackManagedRoot } from './directApplication';
import { CANDIDATE_COMPLETE_MARKER } from '../GitProjectManifestService';
import type { FileSystemService } from '../FileSystemService';
import { NO_ENV_INPUTS, isKeptEnvReason, type KeptEnvFile, type KeptEnvReason } from './envInputEvidence';
import { envInputProblemSentence } from './preflight';

export const ENV_INPUTS_CONTRACT_VERSION = 1;
/** Largest single environment file a rollout carries. */
export const ENV_INPUT_FILE_CAP_BYTES = 64 * 1024;
/** Largest combined size of the environment files one apply carries. */
export const ENV_INPUT_TOTAL_CAP_BYTES = 128 * 1024;
/**
 * Most environment files one apply carries, and so the most a repair, the
 * presence check or the key probe names. One cap for all of them, so a set a
 * rollout could deliver is never too long for the checks that follow it. A
 * delivered file costs at least about 270 bytes of the apply's 512 KiB body
 * (its entry in the file list with its sha256, and its record in the marker,
 * which travels as an escaped string), so no deliverable set reaches 2,000
 * files, well under this cap.
 */
export const ENV_INPUT_FILE_COUNT_CAP = 4096;
/**
 * Most paths one presence question names, and most files one key probe names.
 * Those requests keep the default body limit, so the hub sends a longer list in
 * batches of this size rather than the node accepting a larger body.
 */
export const ENV_INPUT_PRESENCE_BATCH = 256;
export const KEY_PROBE_BATCH = 64;
/**
 * How many undelivered files the preview names. The list is evidence, never a
 * gate, so a large tree truncates it instead of failing the read.
 */
export const OTHER_INPUTS_LIST_LIMIT = 200;

const COMPOSE_FILENAME = 'compose.yaml';
const RESERVED_PATHS = new Set([COMPOSE_FILENAME, BLUEPRINT_MARKER_FILENAME]);

export interface DeliveryEnvInput {
  /** Stack-relative POSIX path. */
  path: string;
  encryption: InputEncryptionKind;
  recipients: string[];
  contentBase64: string;
  sha256: string;
}

export interface EnvInputRecord {
  path: string;
  sha256: string;
}

export type BundleProblemKind = 'input_missing' | 'input_too_large' | 'invalid_path' | 'project_directory';

export interface BundleProblem {
  path: string;
  kind: BundleProblemKind;
}

export interface DeliveryBundle {
  composeContent: string;
  envInputs: DeliveryEnvInput[];
  /** Materialized files that are not environment inputs, stack-relative. */
  otherInputs: string[];
  /** True when there were more such files than the list names. */
  otherInputsTruncated: boolean;
  problems: BundleProblem[];
}

export function sha256Hex(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

/**
 * A stack-relative path an environment input may be written to, in its one
 * clean spelling. The path is cleaned the way Compose cleans it (`./`, `//`,
 * `dir/..` and a trailing slash collapse lexically), so `./config/../app.env/`
 * is `app.env`. Nothing else is changed: a space at either end is part of the
 * name, as Compose reads it. A host-owned path (`isHostOwnedEnvFilePath`), a
 * reserved name, and a path with a backslash or a NUL (which Compose on Linux
 * reads as part of one literal file name, or which no file name can hold) have
 * no clean spelling. The host-owned check reads the path as written, before
 * cleaning, since cleaning drops the folder a variable or `~` points at.
 */
export function normalizeEnvInputPath(raw: string): string | null {
  if (raw.trim() === '' || isHostOwnedEnvFilePath(raw)) return null;
  // Defensive: a trailing-slash env_file (`app.env/`) does not reach a
  // rollout today, because the Git sync fails on it first when it copies the
  // clone. If one ever does, it names the same file as Compose reads it.
  const rel = path.posix.normalize(raw).replace(/\/+$/, '');
  // The stack-path check refuses a backslash, a NUL, an absolute path, and a
  // `.` or `..` segment left after cleaning.
  if (rel === '' || !isValidRelativeStackPath(rel)) return null;
  if (RESERVED_PATHS.has(rel) || rel === CANDIDATE_COMPLETE_MARKER) return null;
  return rel;
}

/** One digest over a set of delivered files, independent of order. Null for an empty set. */
export function envInputsDigest(records: readonly EnvInputRecord[]): string | null {
  if (records.length === 0) return null;
  const lines = records
    .map((record) => `${record.path}\0${record.sha256}`)
    .sort();
  return sha256Hex(lines.join('\n'));
}

export function envInputRecords(inputs: readonly Pick<DeliveryEnvInput, 'path' | 'sha256'>[]): EnvInputRecord[] {
  return inputs.map((input) => ({ path: input.path, sha256: input.sha256 }));
}

/**
 * The accepted generation has not been materialized on the hub yet. Distinct
 * from a read that failed: the first is waited out (dispatch blocks until it
 * exists), the second refuses the rollout.
 */
export class MaterializationMissingError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'MaterializationMissingError';
  }
}

/**
 * The environment files a generation's capability says the rollout carries:
 * its `env`-role inputs that the generation materialized. An input with no
 * materialized path is one discovery found unmanaged (a `.env` or an optional
 * `env_file` the repository does not hold): it belongs to the node's operator,
 * the rollout neither delivers nor requires it, and a rollback leaves it to the
 * ordinary read. One a node would look for elsewhere (`missedOnNode`) is not
 * delivered either: nothing would read it where the generation holds it, and
 * its place may be the one another entry reads. Every reader of the delivered
 * set takes it from here, so the bundle, the preflight, the dispatch, a
 * repair's requirement and a rollback cannot disagree about it. An env_file
 * the compose names joins the set only when it is not host-owned
 * (`isHostOwnedEnvFilePath`).
 */
export function deliveredCapabilityEnvPaths(capability: Pick<SecretCapability, 'inputs'> | null): string[] {
  const paths: string[] = [];
  for (const input of capability?.inputs ?? []) {
    if (input.role !== 'env' || !input.materializedPath || input.missedOnNode) continue;
    // Discovery keeps a trailing slash (`app.env/`); the rollout writes the
    // file under its clean spelling, so every reader takes that one. A path
    // with no clean spelling stays as recorded, for the bundle to refuse.
    paths.push(normalizeEnvInputPath(input.materializedPath) ?? input.materializedPath);
  }
  return paths;
}

/**
 * A generation's capability without the env files a rollout leaves out
 * (`missedOnNode`): what a stack a rollout wrote can hold and need a key for.
 */
export function capabilityOnNodes(capability: SecretCapability | null): SecretCapability | null {
  if (!capability?.inputs.some((input) => input.missedOnNode)) return capability;
  const inputs = capability.inputs.filter((input) => !input.missedOnNode);
  return { ...capability, inputs, requiredRecipients: [...new Set(inputs.flatMap((input) => input.recipientIds))] };
}

/**
 * Whether an `env_file` path belongs to the node's host rather than the
 * repository: a dynamic path (`$VAR`, `${VAR}`, with or without a default), a
 * home-relative or absolute path, or one that leaves the project directory.
 * Discovery records exactly these as unmanaged (the same helpers decide it
 * there), so a rollout never delivers or requires one: Compose on the node
 * resolves it, and fails there when a required one is absent. An optional one
 * that leads out of the stack folder to a file the repository holds is the
 * exception: discovery records it (`missedOnNode`) and the bundle refuses it.
 */
export function isHostOwnedEnvFilePath(raw: string): boolean {
  if (isDynamicPath(raw) || isHostAbsolutePath(raw)) return true;
  // Discovery reads a backslash as a separator, so a path that leads out of
  // the directory that way is unmanaged there and left to the node here too.
  // Any other path with a backslash is refused by `normalizeEnvInputPath`.
  const normalized = lexicalPath(raw);
  return normalized === '..' || normalized.startsWith('../');
}

/** One spelling for every way to write a path, with a backslash read as a separator. */
function lexicalPath(raw: string): string {
  return path.posix.normalize(raw.replace(/\\/g, '/'));
}

/** The applied directory of a generation, validated against the managed root. */
export function appliedDirFor(app: GitOpsApplicationRow, genRow: GitOpsGenerationRow): string {
  const stackName = app.configured_source_stack_name;
  if (!stackName) {
    throw new Error('Bound application has no retained source stack identity');
  }
  if (!genRow.applied_dir || genRow.applied_dir.trim() === '') {
    throw new MaterializationMissingError('accepted generation has no applied materialization directory');
  }
  const managedRoot = stackManagedRoot(stackName);
  const appliedAbs = path.resolve(managedRoot, genRow.applied_dir);
  if (!appliedAbs.startsWith(managedRoot + path.sep)) {
    throw new Error('applied materialization path escapes the managed root');
  }
  return appliedAbs;
}

function composeFileOrder(genRow: GitOpsGenerationRow): string[] {
  if (!genRow.compose_inputs_json) return [COMPOSE_FILENAME];
  try {
    const parsed = JSON.parse(genRow.compose_inputs_json) as { composeFileOrder?: unknown };
    if (Array.isArray(parsed.composeFileOrder)) {
      const files = parsed.composeFileOrder.filter((f): f is string => typeof f === 'string');
      if (files.length > 0) return files;
    }
  } catch {
    // A malformed record names no extra compose file; compose.yaml is still excluded.
  }
  return [COMPOSE_FILENAME];
}

/** `env_file` paths the compose names, with whether each is required. */
function declaredEnvFiles(composeContent: string): Array<{ rawPath: string; required: boolean }> {
  let doc: unknown;
  try {
    doc = parseYaml(composeContent);
  } catch {
    return [];
  }
  const services = (doc as { services?: unknown } | null)?.services;
  if (!services || typeof services !== 'object') return [];
  const byPath = new Map<string, boolean>();
  for (const svc of Object.values(services as Record<string, unknown>)) {
    if (!svc || typeof svc !== 'object') continue;
    for (const entry of normalizeEnvFileField((svc as Record<string, unknown>).env_file)) {
      byPath.set(entry.rawPath, (byPath.get(entry.rawPath) ?? false) || entry.required);
    }
  }
  return [...byPath].map(([rawPath, required]) => ({ rawPath, required }));
}

/**
 * The files the sent compose names that the repository holds and a node would
 * miss (`missedOnNode`), as problems. A path under the Project directory is
 * refused whether or not it is required. One that leads out of the stack
 * folder is refused only when every entry that names it is optional: Compose
 * on the node stops by itself when a required one is absent there. Entries of
 * a file the rollout does not send are not asked about.
 */
function missedOnNodeProblems(
  sentEntries: ReadonlyArray<{ rawPath: string; required: boolean }>,
  capability: SecretCapability | null,
): BundleProblem[] {
  const missed = (capability?.inputs ?? []).filter((input) => input.missedOnNode);
  const missedPaths = new Set(missed.flatMap((input) => input.missedOnNode?.declaredPaths ?? []));
  const requiredPaths = new Set(sentEntries.filter((entry) => entry.required).map((entry) => lexicalPath(entry.rawPath)));
  const problems: BundleProblem[] = [];
  for (const { rawPath } of sentEntries) {
    if (!missedPaths.has(rawPath)) continue;
    if (isHostOwnedEnvFilePath(rawPath)) {
      if (!requiredPaths.has(lexicalPath(rawPath))) problems.push({ path: rawPath, kind: 'invalid_path' });
    } else if (normalizeEnvInputPath(rawPath) !== null) {
      problems.push({ path: rawPath, kind: 'project_directory' });
    }
  }
  // The Project directory's own .env, unless the synced one takes its place at the stack root.
  const projectEnv = missed.find((input) => input.missedOnNode?.projectEnv)?.materializedPath;
  if (projectEnv && !deliveredCapabilityEnvPaths(capability).includes('.env')) {
    problems.push({ path: projectEnv, kind: 'project_directory' });
  }
  return problems;
}

/** The files under `root` other than `excluded`, at most `limit` of them. */
async function listOtherFiles(
  root: string,
  excluded: ReadonlySet<string>,
  limit: number,
): Promise<{ files: string[]; truncated: boolean }> {
  const out: string[] = [];
  const pending: string[] = [''];
  while (pending.length > 0) {
    const rel = pending.pop() as string;
    // Sorted, so a truncated list names the same files on every read.
    const entries = (await fsPromises.readdir(path.join(root, rel), { withFileTypes: true }))
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      const childRel = rel === '' ? entry.name : `${rel}/${entry.name}`;
      if (entry.isDirectory()) {
        pending.push(childRel);
        continue;
      }
      if (excluded.has(childRel)) continue;
      if (out.length >= limit) return { files: out.sort(), truncated: true };
      out.push(childRel);
    }
  }
  return { files: out.sort(), truncated: false };
}

/**
 * Read the compose file and every declared environment input of a generation.
 *
 * Encryption is classified from the bytes on disk, never from what a record
 * claims, so a record that calls an input plaintext cannot carry ciphertext
 * past the checks that read the class.
 */
export async function readAppliedDeliveryBundle(
  app: GitOpsApplicationRow,
  genRow: GitOpsGenerationRow,
): Promise<DeliveryBundle> {
  const appliedAbs = appliedDirFor(app, genRow);
  let composeContent: string;
  try {
    composeContent = await fsPromises.readFile(path.join(appliedAbs, COMPOSE_FILENAME), 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new MaterializationMissingError('accepted generation materialization is missing compose.yaml', { cause: err });
    }
    throw err;
  }

  // path -> required. A file that is required by any source stays required.
  const declared = new Map<string, boolean>();
  const capability = parseSecretCapabilityFromJson(genRow.secret_capability_json ?? null);
  const sentEntries = declaredEnvFiles(composeContent);
  const problems = missedOnNodeProblems(sentEntries, capability);
  const refused = new Set(problems.map((problem) => problem.path));
  const addDeclared = (raw: string, required: boolean): void => {
    const rel = normalizeEnvInputPath(raw);
    if (rel === null) {
      // A path inside the repository the rollout cannot write as a file of its
      // own (a reserved name, or one it cannot spell as a stack path). Host
      // paths never reach here. An optional one is left alone; a required one
      // refuses the rollout.
      if (required) problems.push({ path: raw, kind: 'invalid_path' });
      return;
    }
    declared.set(rel, (declared.get(rel) ?? false) || required);
  };

  // Compose reads the stack-root .env for interpolation whenever it exists.
  declared.set('.env', false);
  for (const entry of sentEntries) {
    if (!refused.has(entry.rawPath) && !isHostOwnedEnvFilePath(entry.rawPath)) addDeclared(entry.rawPath, entry.required);
  }
  const delivered = deliveredCapabilityEnvPaths(capability);
  for (const rel of delivered) addDeclared(rel, true);
  // Held for the source stack alone. Such a file can sit where a node reads
  // another entry of that name, so it is never taken for that one.
  const sourceOnly = new Set((capability?.inputs ?? []).flatMap((input) => (
    input.missedOnNode && input.materializedPath && !delivered.includes(input.materializedPath) ? [input.materializedPath] : []
  )));
  for (const rel of sourceOnly) declared.delete(rel);

  const envInputs: DeliveryEnvInput[] = [];
  let total = 0;
  for (const [rel, required] of [...declared].sort(([a], [b]) => a.localeCompare(b))) {
    const abs = path.resolve(appliedAbs, rel);
    if (!abs.startsWith(appliedAbs + path.sep)) {
      problems.push({ path: rel, kind: 'invalid_path' });
      continue;
    }
    // Once opened, one descriptor decides the file is regular, measures it and
    // reads it, never reading more than the per-file cap or what is left of the
    // total cap, whatever happens to the path afterwards.
    const read = await readRegularFile(abs, {
      noFollow: true,
      maxBytes: Math.min(ENV_INPUT_FILE_CAP_BYTES, ENV_INPUT_TOTAL_CAP_BYTES - total),
    });
    if (read.status === 'absent') {
      if (required) problems.push({ path: rel, kind: 'input_missing' });
      continue;
    }
    if (read.status === 'not_regular') {
      problems.push({ path: rel, kind: 'invalid_path' });
      continue;
    }
    if (read.status === 'too_large') {
      problems.push({ path: rel, kind: 'input_too_large' });
      continue;
    }
    const bytes = read.bytes;
    total += bytes.length;
    const classified = classifyInputEncryption(bytes.toString('utf8'), 'env');
    envInputs.push({
      path: rel,
      encryption: classified.encryption,
      recipients: classified.sopsRecipients,
      contentBase64: bytes.toString('base64'),
      sha256: sha256Hex(bytes),
    });
  }

  const excluded = new Set<string>([
    ...composeFileOrder(genRow).map((file) => normalizeComposePath(file)),
    CANDIDATE_COMPLETE_MARKER,
    ...declared.keys(),
    ...sourceOnly,
  ]);
  const other = await listOtherFiles(appliedAbs, excluded, OTHER_INPUTS_LIST_LIMIT);

  return { composeContent, envInputs, otherInputs: other.files, otherInputsTruncated: other.truncated, problems };
}

function normalizeComposePath(file: string): string {
  let rel = file;
  while (rel.startsWith('./')) rel = rel.slice(2);
  return rel;
}

export interface ParsedEnvInputFile {
  path: string;
  encryption: InputEncryptionKind;
  content: Buffer;
  sha256: string;
}

const ENCRYPTION_KINDS: ReadonlySet<string> = new Set(['none', 'sops-age', 'sops-unsupported']);

/**
 * Validate the `envInputs` body a hub sends on `apply-local`. Strict on shape so
 * a malformed request is refused rather than half applied.
 */
export function parseEnvInputsBody(
  raw: unknown,
): { ok: true; files: ParsedEnvInputFile[] } | { ok: false; error: string } {
  if (!raw || typeof raw !== 'object') return { ok: false, error: 'envInputs must be an object' };
  const obj = raw as { contractVersion?: unknown; files?: unknown };
  if (obj.contractVersion !== ENV_INPUTS_CONTRACT_VERSION) {
    return { ok: false, error: `envInputs.contractVersion must be ${ENV_INPUTS_CONTRACT_VERSION}` };
  }
  if (!Array.isArray(obj.files)) return { ok: false, error: 'envInputs.files must be an array' };
  if (obj.files.length > ENV_INPUT_FILE_COUNT_CAP) return { ok: false, error: 'envInputs names too many files' };
  const files: ParsedEnvInputFile[] = [];
  const seen = new Set<string>();
  let total = 0;
  for (const entry of obj.files) {
    if (!entry || typeof entry !== 'object') return { ok: false, error: 'envInputs.files entries must be objects' };
    const file = entry as Record<string, unknown>;
    if (typeof file.path !== 'string') return { ok: false, error: 'envInputs file path must be a string' };
    const rel = normalizeEnvInputPath(file.path);
    if (rel === null || rel !== file.path) return { ok: false, error: 'envInputs file path is not a stack-relative file path' };
    if (seen.has(rel)) return { ok: false, error: 'envInputs names a path twice' };
    seen.add(rel);
    if (typeof file.encryption !== 'string' || !ENCRYPTION_KINDS.has(file.encryption)) {
      return { ok: false, error: 'envInputs file encryption is not recognized' };
    }
    if (typeof file.contentBase64 !== 'string' || typeof file.sha256 !== 'string') {
      return { ok: false, error: 'envInputs file needs contentBase64 and sha256' };
    }
    const content = Buffer.from(file.contentBase64, 'base64');
    if (content.length > ENV_INPUT_FILE_CAP_BYTES) return { ok: false, error: 'envInputs file is too large' };
    total += content.length;
    if (total > ENV_INPUT_TOTAL_CAP_BYTES) return { ok: false, error: 'envInputs files are too large together' };
    if (sha256Hex(content) !== file.sha256) return { ok: false, error: 'envInputs file sha256 does not match its content' };
    files.push({ path: rel, encryption: file.encryption as InputEncryptionKind, content, sha256: file.sha256 });
  }
  return { ok: true, files };
}

/** What one apply did with the environment files, as the node reports it to the hub. */
export interface EnvInputsEcho {
  contractVersion: typeof ENV_INPUTS_CONTRACT_VERSION;
  written: EnvInputRecord[];
  removed: string[];
  kept: Array<{ path: string; reason: KeptEnvReason }>;
}

/** A node that cannot decrypt was sent SOPS ciphertext; nothing was written. */
export class EnvInputEncryptedUnsupportedError extends Error {
  readonly code = 'env_input_encrypted_unsupported' as const;
  constructor(message: string) {
    super(message);
    this.name = 'EnvInputEncryptedUnsupportedError';
  }
}

/**
 * A file already at a delivered path is too large to keep a copy of, so the
 * apply could not put it back if it failed; the apply refuses before writing it.
 */
export class EnvInputRestoreTooLargeError extends Error {
  readonly code = 'env_input_restore_too_large' as const;
  /** `resolvedRel` is the stack-relative file `rel` leads to, when a link makes it another one. */
  constructor(rel: string, resolvedRel?: string) {
    const via = resolvedRel && resolvedRel !== rel ? ` (a link to "${resolvedRel}")` : '';
    super(
      `"${rel}"${via} on this node is larger than ${ENV_INPUT_FILE_CAP_BYTES / 1024} KiB, so the rollout cannot keep a copy to put back if the apply fails, and does not overwrite it. Move or shrink the file on the node, then retry.`,
    );
    this.name = 'EnvInputRestoreTooLargeError';
  }
}

/**
 * Refuse, before the apply changes anything, a delivery to a path whose
 * existing file is too large to keep a copy of. Each path is read the way the
 * apply's undo copy reads it (a link inside the stack is followed), so the
 * write phase meets the same answer unless the file grows in between, which
 * that phase refuses too.
 */
export async function assertEnvInputsRestorable(
  fs: Pick<FileSystemService, 'readRegularStackFile'>,
  stackName: string,
  files: readonly ParsedEnvInputFile[],
): Promise<void> {
  for (const file of files) {
    let read: Awaited<ReturnType<typeof fs.readRegularStackFile>>;
    try {
      read = await fs.readRegularStackFile(stackName, file.path, { maxBytes: ENV_INPUT_FILE_CAP_BYTES });
    } catch (err) {
      // A link that leads out of the stack, or to nothing, has no copy the
      // apply could put back: name it and say how to clear it.
      if ((err as { code?: unknown }).code === 'SYMLINK_ESCAPE') throw new Error(linkedEnvFileMessage(file.path), { cause: err });
      throw err;
    }
    if (read.status === 'too_large') throw new EnvInputRestoreTooLargeError(file.path, read.resolvedRel);
  }
}

/** A file the rollout delivers sits behind a link out of the stack, or a link to nothing, on the node. */
export function linkedEnvFileMessage(rel: string): string {
  return `"${rel}", which this rollout delivers, is a link on this node that leads out of the stack or to nothing, so the rollout cannot keep a copy of it to put back if the apply fails. Nothing was changed on this node. Replace the link with a regular file, then resume the rollout.`;
}

/** The marker the hub sent does not record the files the same request carries. */
export class EnvInputsMarkerMismatchError extends Error {
  readonly code = 'env_inputs_marker_mismatch' as const;
  constructor() {
    super('The Blueprint marker does not record the environment files this apply carries');
    this.name = 'EnvInputsMarkerMismatchError';
  }
}

/**
 * A drift repair the node refuses because an environment file the target's
 * generation delivers is not in the stack, or the stack directory is gone. A
 * repair carries no environment files, so going ahead would start the
 * services on Compose defaults.
 */
export class EnvInputsAbsentError extends Error {
  readonly code = 'env_inputs_absent' as const;
  constructor(readonly path: string, state: EnvInputAbsence['state'] = 'absent', nodeMessage?: string) {
    super(nodeMessage ?? `"${path}" ${state === 'absent' ? 'is not in the stack' : 'is no longer a regular file in the stack'} on this node, so the repair was not applied: it carries no environment files and would start the services without it.`);
    this.name = 'EnvInputsAbsentError';
  }
}

/**
 * The stack-relative environment files a target actually received with its
 * acknowledged generation, which a drift repair needs present on the node
 * before it may run.
 *
 * The requirement comes from the target's own delivery evidence, read the way
 * `envInputsDelivered` reads it: a target with no recorded delivery (one
 * acknowledged before rollouts carried environment files, or one that was sent
 * none) received nothing, and a repair requires nothing of it. Only a target
 * that recorded a delivery is held to the files its generation declares.
 */
export async function deliveredEnvInputPaths(
  app: GitOpsApplicationRow,
  genRow: GitOpsGenerationRow,
  target: { applied_env_inputs_digest?: string | null } | undefined,
): Promise<string[]> {
  if (!target?.applied_env_inputs_digest) return [];
  if (!genRow.env_inputs_digest || genRow.env_inputs_digest === NO_ENV_INPUTS) return [];
  const bundle = await readAppliedDeliveryBundle(app, genRow);
  return bundle.envInputs.map((input) => input.path);
}

/** Why a delivered file does not count as present: gone, or no longer a regular file in the stack. */
export type EnvInputAbsence = { path: string; state: 'absent' | 'not_regular' };

/** A required env_file Compose cannot read on the node: gone, a link to nothing, or not a file. */
export type UnreadableEnvFile = { path: string; state: 'absent' | 'dangling_link' | 'not_regular' };

/**
 * The first file an earlier rollout delivered that the compose requires as an
 * `env_file` and that Compose cannot read in the stack directory, or null.
 * Such a file makes `docker compose config` fail, so it is a cause of a failed
 * render, and naming it is true. A file read only for interpolation (a `.env`
 * no `env_file` names) is not one: Compose renders without it. Links are
 * followed, as Compose follows them, so a link to a readable file is not one.
 */
export async function unreadableRequiredEnvFile(
  stackDir: string,
  composeContent: string,
  delivered: readonly string[],
): Promise<UnreadableEnvFile | null> {
  const required = new Set<string>();
  for (const entry of declaredEnvFiles(composeContent)) {
    if (!entry.required) continue;
    const rel = normalizeEnvInputPath(entry.rawPath);
    if (rel !== null) required.add(rel);
  }
  const root = path.resolve(stackDir);
  for (const rel of delivered) {
    if (normalizeEnvInputPath(rel) !== rel || !required.has(rel)) continue;
    // Only a path inside the stack is looked at, whatever the marker says.
    const abs = path.resolve(root, rel);
    if (!abs.startsWith(root + path.sep)) continue;
    try {
      if (!(await fsPromises.stat(abs)).isFile()) return { path: rel, state: 'not_regular' };
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR' && code !== 'ELOOP') throw err;
      let isLink = false;
      try {
        isLink = (await fsPromises.lstat(abs)).isSymbolicLink();
      } catch (lstatErr) {
        const lstatCode = (lstatErr as NodeJS.ErrnoException).code;
        if (lstatCode !== 'ENOENT' && lstatCode !== 'ENOTDIR') throw lstatErr;
      }
      return { path: rel, state: isLink ? 'dangling_link' : 'absent' };
    }
  }
  return null;
}

/**
 * A rollout onto an existing stack stopped on this node before changing it:
 * the recovery point it records first renders the stack as it stands, and a
 * required env_file an earlier rollout delivered cannot be read there. Other
 * nodes of the same rollout are not held back by it.
 */
export function deliveredFileGoneMessage(unreadable: UnreadableEnvFile): string {
  const where = {
    absent: 'is not in the stack',
    dangling_link: 'is a link to nothing in the stack',
    not_regular: 'is no longer a regular file in the stack',
  }[unreadable.state];
  return `"${unreadable.path}", which an earlier rollout delivered and the compose requires as an env_file, ${where} on this node, so Compose cannot read the stack and the recovery point taken before replacing it could not be recorded. Nothing was changed on this node. Put the file back on the node and resume the rollout, or remove the stack folder on the node (with anything else in it) and push a new commit to the source.`;
}

/**
 * The first of these files that is not a regular file in a stack directory on
 * this instance, or null when every one is. A file counts only when it is a
 * regular file itself, not a link, and every directory on its path is a real
 * directory inside the stack: what a rollout wrote. Nothing is opened, so a
 * FIFO or a link does not block the check. A missing stack directory makes
 * every file absent. Any other failure to look is thrown, never read as
 * present.
 *
 * The local repair check, the node's answer to the hub's presence question,
 * and the node's own check under the stack lease all use this, so the three
 * agree on a dangling link, a directory and a FIFO.
 */
export async function envInputAbsence(
  baseDir: string,
  stackName: string,
  paths: readonly string[],
): Promise<EnvInputAbsence | null> {
  if (paths.length === 0) return null;
  // The stack directory must sit inside the compose root, checked here at the
  // sink rather than trusted from the caller: a name such as `..` or an
  // absolute path is refused, never looked at.
  const base = path.resolve(baseDir);
  const stackDir = path.resolve(base, stackName);
  if (!stackDir.startsWith(base + path.sep)) {
    throw Object.assign(new Error('Invalid stack path'), { code: 'INVALID_PATH' });
  }
  let realStack: string;
  try {
    realStack = await fsPromises.realpath(stackDir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { path: paths[0], state: 'absent' };
    throw err;
  }
  for (const rel of paths) {
    // Each file and its directory must resolve inside the real stack
    // directory before either is looked at; a path that leaves it, or whose
    // directory is a link that leaves it, is not a file the rollout wrote.
    const expectedParent = path.resolve(realStack, path.dirname(rel));
    const target = path.resolve(realStack, rel);
    if (!target.startsWith(realStack + path.sep)) return { path: rel, state: 'not_regular' };
    if (expectedParent !== realStack && !expectedParent.startsWith(realStack + path.sep)) {
      return { path: rel, state: 'not_regular' };
    }
    let parent: string;
    try {
      parent = await fsPromises.realpath(expectedParent);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') return { path: rel, state: 'absent' };
      if (code === 'ENOTDIR' || code === 'ELOOP') return { path: rel, state: 'not_regular' };
      throw err;
    }
    if (parent !== expectedParent) return { path: rel, state: 'not_regular' };
    try {
      const stat = await fsPromises.lstat(target);
      if (!stat.isFile()) return { path: rel, state: 'not_regular' };
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') return { path: rel, state: 'absent' };
      // A directory on the path replaced by a file, or a link loop: whatever
      // is there, it is not the file the rollout wrote.
      if (code === 'ENOTDIR' || code === 'ELOOP') return { path: rel, state: 'not_regular' };
      throw err;
    }
  }
  return null;
}

/** A presence answer from a node, or null when the body is not one. */
export function parseEnvInputAbsenceAnswer(raw: unknown): { missing: EnvInputAbsence | null } | null {
  const body = raw as { contractVersion?: unknown; missing?: unknown } | null;
  if (!body || body.contractVersion !== 1) return null;
  if (body.missing === null) return { missing: null };
  const missing = body.missing as { path?: unknown; state?: unknown } | undefined;
  if (!missing || typeof missing.path !== 'string' || (missing.state !== 'absent' && missing.state !== 'not_regular')) return null;
  return { missing: { path: missing.path, state: missing.state } };
}

/** A required-files list as a node accepts it, or null when it is not one. */
export function parseRequiredEnvInputs(raw: unknown, max = ENV_INPUT_FILE_COUNT_CAP): string[] | null {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > max) return null;
  if (!raw.every((entry) => typeof entry === 'string' && normalizeEnvInputPath(entry) === entry)) return null;
  return raw as string[];
}


/**
 * Refuse encrypted environment files on a node that has no Blueprint decrypt
 * path: Compose would otherwise pass the ciphertext to the containers.
 */
export function assertEnvInputsDeliverableHere(
  files: readonly ParsedEnvInputFile[],
  opts: { canDecryptAge: boolean } = { canDecryptAge: false },
): void {
  const encrypted = files.find((file) => file.encryption !== 'none' && !(opts.canDecryptAge && file.encryption === 'sops-age'));
  if (encrypted) {
    throw new EnvInputEncryptedUnsupportedError(
      `"${encrypted.path}" is SOPS-encrypted, and this node cannot decrypt environment files for a Blueprint rollout.`,
    );
  }
}

/**
 * The marker is the removal authority for the next apply, so it must record
 * exactly the files this apply writes.
 */
export function assertMarkerRecordsEnvInputs(
  marker: { envInputs?: EnvInputRecord[] },
  files: readonly ParsedEnvInputFile[],
): void {
  const recorded = marker.envInputs ?? [];
  if (envInputsDigest(recorded) !== envInputsDigest(envInputRecords(files))) {
    throw new EnvInputsMarkerMismatchError();
  }
}

type EnvFileSystem = Pick<
  FileSystemService,
  'writeStackFile' | 'removeDeliveredStackFile' | 'readRegularStackFile' | 'removeRegularStackFile'
>;

/**
 * Write the delivered environment files owner-only and remove the ones the
 * previous apply delivered that this one does not. A removal candidate is
 * deleted only while it is still the regular file that was delivered; an
 * edited file, a link, or a path that no longer resolves inside the stack is
 * kept and reported.
 *
 * Every path it writes or removes is read first, and `undo` puts each one
 * back, so an apply that fails after this point leaves the environment files
 * as they were. A failure partway through runs `undo` itself before it
 * rethrows. A file it keeps is never touched, by the apply or by `undo`.
 */
export async function writeDeliveredEnvInputs(
  fs: EnvFileSystem,
  stackName: string,
  files: readonly ParsedEnvInputFile[],
  previousMarker: { envInputs?: EnvInputRecord[] } | null,
): Promise<{ echo: EnvInputsEcho; undo: () => Promise<void> }> {
  const before = new Map<string, Buffer | null>();
  // A copy of the file a delivery writes (through a link inside the stack,
  // as the write goes), never read past the per-file cap. A file too large to
  // keep refuses the delivery; the apply already refused it before changing
  // anything, so this answer only comes from a file that grew since.
  const rememberDelivered = async (rel: string): Promise<void> => {
    if (before.has(rel)) return;
    const read = await fs.readRegularStackFile(stackName, rel, { maxBytes: ENV_INPUT_FILE_CAP_BYTES });
    if (read.status === 'too_large') throw new EnvInputRestoreTooLargeError(rel, read.resolvedRel);
    before.set(rel, read.status === 'ok' ? read.bytes : null);
  };
  // Two paths can be one file (a link to another delivered path). Its first
  // snapshot holds the original bytes, a later one what this apply wrote, so
  // undo replays newest first and the first snapshot is the last write. A
  // restore that fails does not stop the others; every failure is named at
  // the end, by path only.
  const undo = async (): Promise<void> => {
    const failed: string[] = [];
    for (const [rel, bytes] of [...before].reverse()) {
      try {
        if (bytes === null) await fs.removeRegularStackFile(stackName, rel);
        else await fs.writeStackFile(stackName, rel, bytes, { mode: 0o600 });
      } catch (err) {
        failed.push(rel);
        console.error(
          '[blueprintEnvInputs] Could not put back "%s" in "%s": %s',
          sanitizeForLog(rel),
          sanitizeForLog(stackName),
          sanitizeForLog((err as NodeJS.ErrnoException).code ?? 'error'),
        );
      }
    }
    if (failed.length > 0) {
      throw new Error(`Could not put back ${failed.length === 1 ? 'an environment file' : `${failed.length} environment files`}: ${failed.join(', ')}`);
    }
  };

  const removed: string[] = [];
  const kept: EnvInputsEcho['kept'] = [];
  try {
    for (const file of files) {
      await rememberDelivered(file.path);
      await fs.writeStackFile(stackName, file.path, file.content, { mode: 0o600 });
    }
    const delivered = new Set(files.map((file) => file.path));
    for (const prior of previousMarker?.envInputs ?? []) {
      if (delivered.has(prior.path)) continue;
      if (normalizeEnvInputPath(prior.path) !== prior.path) {
        kept.push({ path: prior.path, reason: 'invalid_path' });
        continue;
      }
      let outcome: Awaited<ReturnType<FileSystemService['removeDeliveredStackFile']>>;
      try {
        // The copy is of the path itself, as the removal judges it: a link
        // there is no longer a regular file and is left alone, and a regular
        // file grown past the cap cannot be what was delivered (every
        // delivery is within it), so it is kept as edited, unread. A link out
        // of the stack is judged the same way: kept as not a regular file and
        // still recorded in the marker, so it stays reported; nothing is
        // removed through it.
        const leaf = await fs.readRegularStackFile(stackName, prior.path, { maxBytes: ENV_INPUT_FILE_CAP_BYTES, leaf: true });
        if (leaf.status === 'not_regular') {
          outcome = 'not_regular';
        } else if (leaf.status === 'too_large') {
          outcome = 'modified';
        } else {
          before.set(prior.path, leaf.status === 'ok' ? leaf.bytes : null);
          outcome = await fs.removeDeliveredStackFile(stackName, prior.path, prior.sha256);
        }
      } catch (err) {
        const code = (err as { code?: unknown }).code;
        if (code !== 'INVALID_PATH' && code !== 'SYMLINK_ESCAPE') throw err;
        before.delete(prior.path);
        kept.push({ path: prior.path, reason: 'invalid_path' });
        continue;
      }
      if (outcome === 'removed') {
        removed.push(prior.path);
      } else {
        // Nothing was changed at this path, so undo must leave it alone.
        before.delete(prior.path);
        if (outcome === 'modified' || outcome === 'not_regular') kept.push({ path: prior.path, reason: outcome });
      }
    }
  } catch (err) {
    try {
      await undo();
    } catch (undoErr) {
      console.error(
        '[blueprintEnvInputs] Could not put back environment files for "%s" after a failed write: %s',
        sanitizeForLog(stackName),
        sanitizeForLog(undoErr instanceof Error ? undoErr.message : String(undoErr)),
      );
    }
    throw err;
  }
  return {
    echo: {
      contractVersion: ENV_INPUTS_CONTRACT_VERSION,
      written: envInputRecords(files),
      removed,
      kept,
    },
    undo,
  };
}

/**
 * The environment-file list the marker this apply writes must carry. It is the
 * removal authority for the next apply:
 * - an apply that carries the contract records what it wrote, plus every file
 *   it kept in place (edited, or no longer a regular file), so that file stays
 *   reported until it is gone or Git declares it again;
 * - an apply without the contract (a drift repair, an older hub) keeps the
 *   previous list, so it never forgets what was delivered.
 */
export function markerEnvInputsAfterApply(
  echo: EnvInputsEcho | undefined,
  previousMarker: { envInputs?: EnvInputRecord[] } | null,
): EnvInputRecord[] | undefined {
  if (!echo) return previousMarker?.envInputs;
  const keptPaths = new Set(
    echo.kept.filter((entry) => entry.reason !== 'invalid_path').map((entry) => entry.path),
  );
  const keptRecords = (previousMarker?.envInputs ?? []).filter((record) => keptPaths.has(record.path));
  return [...echo.written, ...keptRecords];
}

/** What a confirmed apply delivered, in the form the ack records. */
export interface EnvDelivery {
  digest: string | null;
  kept: EnvInputsEcho['kept'];
}

export function toParsedEnvInputs(inputs: readonly DeliveryEnvInput[]): ParsedEnvInputFile[] {
  return inputs.map((input) => ({
    path: input.path,
    encryption: input.encryption,
    content: Buffer.from(input.contentBase64, 'base64'),
    sha256: input.sha256,
  }));
}

export function envDeliveryFrom(sent: readonly DeliveryEnvInput[], echo: EnvInputsEcho | null | undefined): EnvDelivery {
  return { digest: envInputsDigest(envInputRecords(sent)), kept: echo?.kept ?? [] };
}

/**
 * The node's echo must name exactly the files that were sent. A node that
 * answers without an echo either ignored the field or is an older build; with
 * files to deliver that is a failed apply, not a quiet success. With nothing to
 * deliver, a missing echo dropped nothing, so the apply stands. Such an older
 * node also removes no file an earlier rollout delivered; the next apply on a
 * current build does.
 */
export function verifyEnvInputsEcho(
  nodeName: string,
  sent: readonly DeliveryEnvInput[],
  raw: unknown,
): EnvInputsEcho | null {
  const echo = parseEnvInputsEcho(raw);
  if (!echo) {
    if (sent.length === 0) return null;
    throw new Error(
      `Remote node "${nodeName}" did not confirm the environment files it received, so the deploy is not counted as delivered.`,
    );
  }
  if (envInputsDigest(echo.written) !== envInputsDigest(envInputRecords(sent))) {
    throw new Error(
      `Remote node "${nodeName}" confirmed different environment files than were sent, so the deploy is not counted as delivered.`,
    );
  }
  return echo;
}

function parseEnvInputsEcho(raw: unknown): EnvInputsEcho | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  if (obj.contractVersion !== ENV_INPUTS_CONTRACT_VERSION) return null;
  if (!Array.isArray(obj.written) || !Array.isArray(obj.removed) || !Array.isArray(obj.kept)) return null;
  const written: EnvInputRecord[] = [];
  for (const entry of obj.written) {
    const e = entry as Record<string, unknown> | null;
    if (!e || typeof e.path !== 'string' || typeof e.sha256 !== 'string') return null;
    written.push({ path: e.path, sha256: e.sha256 });
  }
  const removed = obj.removed.filter((p): p is string => typeof p === 'string');
  const kept: EnvInputsEcho['kept'] = [];
  for (const entry of obj.kept) {
    const e = entry as Record<string, unknown> | null;
    if (!e || typeof e.path !== 'string' || !isKeptEnvReason(e.reason)) return null;
    kept.push({ path: e.path, reason: e.reason });
  }
  return { contractVersion: ENV_INPUTS_CONTRACT_VERSION, written, removed, kept };
}

/** Record what a generation declares, so the read model can ask for delivery evidence. */
export function recordDeclaredEnvInputs(
  store: { setGenerationEnvInputsDigest(generationId: string, digest: string): void },
  generationId: string,
  bundle: Pick<DeliveryBundle, 'envInputs'> & Partial<Pick<DeliveryBundle, 'problems'>>,
): void {
  // A file the generation declares but cannot deliver is part of what it
  // declares: it joins the digest under a marker no delivery can produce, so a
  // target is never counted as having received the whole set.
  const records = [
    ...envInputRecords(bundle.envInputs),
    ...(bundle.problems ?? []).map((problem) => ({ path: problem.path, sha256: `undeliverable:${problem.kind}` })),
  ];
  store.setGenerationEnvInputsDigest(generationId, envInputsDigest(records) ?? NO_ENV_INPUTS);
}

/** One operator-facing sentence for the first problem; paths only, never values. */
export function bundleProblemReason(problems: readonly BundleProblem[]): string {
  const first = problems[0];
  if (!first) return 'The environment files of this generation could not be read.';
  return envInputProblemSentence(first.kind, first.path);
}

/** Whether the compose file reads this stack-relative env file: the root `.env`, or an `env_file`. */
export function composeReadsEnvFile(composeContent: string, rel: string): boolean {
  if (rel === '.env') return true;
  return declaredEnvFiles(composeContent).some((entry) => normalizeEnvInputPath(entry.rawPath) === rel);
}

/** The ack's form of a confirmed delivery: each kept file marked with whether Compose still reads it. */
export function ackEnvDelivery(delivery: EnvDelivery, composeContent: string): { digest: string | null; kept: KeptEnvFile[] } {
  return {
    digest: delivery.digest,
    kept: delivery.kept.map((file) => ({ ...file, readByCompose: composeReadsEnvFile(composeContent, file.path) })),
  };
}
