import DockerController from '../DockerController';
import { DatabaseService } from '../DatabaseService';
import { RollbackGenerationStore } from '../RollbackGenerationStore';
import { getErrorMessage } from '../../utils/errors';
import { sanitizeForLog } from '../../utils/safeLog';

/** A version, and the compose file that is all of it a node gets. */
export interface VersionFile {
  /** Null when there is none to name: `fromGit` then tells an Inline version from an unknown one. */
  generationId: string | null;
  artifactSetId: string | null;
  /** Whether its files are from Git. On the proven version also when files of a forgotten apply from Git can be left. */
  fromGit: boolean;
  composeSha256: string | null;
}

/**
 * What this node has proven about the version of a stack: one record per stack,
 * and the only thing a version is ever named from. The Blueprint marker and the
 * control instance say what was asked for, which is not what runs. Without a
 * record, no version is named.
 */
export interface StackVersion {
  /** The version whose compose file an up of the whole stack was last given and went through with, or a restore brought back. */
  version: VersionFile;
  /** The containers the stack had then. One that is not among them was made from something else. */
  containers: string[];
  /** What the last apply set out to bring, until an up of the whole stack goes through. It proves nothing. */
  next?: VersionFile;
}

export function readStackVersion(nodeId: number, stackName: string): StackVersion | null {
  const stored = DatabaseService.getInstance().getStackVersion(nodeId, stackName);
  return stored === null ? null : JSON.parse(stored) as StackVersion;
}

export function writeStackVersion(nodeId: number, stackName: string, record: StackVersion | null): void {
  DatabaseService.getInstance().setStackVersion(nodeId, stackName, record && JSON.stringify(record));
}

export function isComposeOneOff(labels: Record<string, string> | undefined): boolean {
  const value = labels?.['com.docker.compose.oneoff'];
  return typeof value === 'string' && value.toLowerCase() === 'true';
}

/** The containers of the stack, without the one-off ones. */
export async function listStackContainerIds(nodeId: number, stackName: string): Promise<string[]> {
  const containers = await DockerController.getInstance(nodeId).getDocker().listContainers({
    all: true, filters: { label: [`com.docker.compose.project=${stackName}`] },
  });
  return containers.filter((info) => !isComposeOneOff(info.Labels)).map((info) => info.Id);
}

/** Whether the stack has no container but these. Some of them can be gone. */
export async function hasOnlyContainers(nodeId: number, stackName: string, ids: string[]): Promise<boolean> {
  return (await listStackContainerIds(nodeId, stackName)).every((id) => ids.includes(id));
}

/**
 * The version the stack is proven to have now: its compose file is on disk, and
 * the stack has no container that was not made from it. Null in every other
 * case, whatever changed it: Sencho, a shell, or another release of Sencho.
 */
export async function provenVersion(nodeId: number, stackName: string): Promise<VersionFile | null> {
  const record = readStackVersion(nodeId, stackName);
  if (!record || record.version.composeSha256 === null) return null;
  if (await RollbackGenerationStore.composeFileSha256(nodeId, stackName) !== record.version.composeSha256) return null;
  return await hasOnlyContainers(nodeId, stackName, record.containers) ? record.version : null;
}

/** The containers to record after an up or a restore that went through. A stack that cannot be read proves nothing. */
export async function containersOrNone(nodeId: number, stackName: string): Promise<string[]> {
  try {
    return await listStackContainerIds(nodeId, stackName);
  } catch (error) {
    console.warn(
      '[StackVersion] Could not list the containers of %s, so its version counts as unknown: %s',
      sanitizeForLog(stackName),
      sanitizeForLog(getErrorMessage(error, 'unknown')),
    );
    return [];
  }
}

/** An up of the whole stack that was given this compose file went through. */
export async function stackWentThrough(nodeId: number, stackName: string, given: string | null): Promise<void> {
  const record = readStackVersion(nodeId, stackName);
  if (!record) return;
  const { version, next } = record;
  const brought = [next, version].find((file) => file && given !== null && file.composeSha256 === given);
  writeStackVersion(nodeId, stackName, brought
    ? { version: brought, containers: await containersOrNone(nodeId, stackName) }
    // The file can be an edited one of the apply that is forgotten here.
    : { version: { ...version, fromGit: version.fromGit || next?.fromGit === true }, containers: [] });
}

/** An up of part of a stack that had this proven version when it began went through. */
export async function partWentThrough(nodeId: number, stackName: string): Promise<void> {
  const record = readStackVersion(nodeId, stackName);
  if (record) writeStackVersion(nodeId, stackName, { ...record, containers: await containersOrNone(nodeId, stackName) });
}
