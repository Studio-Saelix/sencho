import DockerController from '../DockerController';
import { normalizeComposeProjectName } from '../composeIdentity';
import { projectFingerprint } from '../recoveryEarlierProject';
import { isSetAside } from '../../helpers/setAsideContainer';
import { isPreStartHookContainer } from '../../helpers/preStartHook';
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
  /**
   * The recovery point that holds what ran before the first apply that has not
   * finished. That can be seen only before the apply changes anything, so it is
   * noted then. The name of a point does not say it: one of the same version
   * can hold an older image or a stopped service.
   */
  held?: HeldPoint;
}

export interface HeldPoint {
  point: string;
  /** The containers the stack had then, and whether each one ran. */
  containers: Record<string, boolean>;
}

export interface StackContainer { id: string; service: string; imageId: string; isRunning: boolean }

/** The record of the stack. One that cannot be read proves nothing, so it counts as none. */
export function readStackVersion(nodeId: number, stackName: string): StackVersion | null {
  const stored = DatabaseService.getInstance().getStackVersion(nodeId, stackName);
  if (stored === null) return null;
  try {
    const record = JSON.parse(stored) as Partial<StackVersion> | null;
    if (record?.version && Array.isArray(record.containers)) return record as StackVersion;
  } catch {
    // Reported below, like one of another shape.
  }
  console.warn('[StackVersion] The version record of %s cannot be read, so its version counts as unknown', sanitizeForLog(stackName));
  return null;
}

export function writeStackVersion(nodeId: number, stackName: string, record: StackVersion | null): void {
  DatabaseService.getInstance().setStackVersion(nodeId, stackName, record && JSON.stringify(record));
}

export function isComposeOneOff(labels: Record<string, string> | undefined): boolean {
  const value = labels?.['com.docker.compose.oneoff'];
  return typeof value === 'string' && value.toLowerCase() === 'true';
}

/**
 * The containers of the stack, without the one-off ones, those of hooks and
 * those a rollback set aside. They run under the project Sencho deployed the
 * stack as last. The ones left under a name it was deployed as before count too
 * when they are the stack's own: until an apply of a new name is through, they
 * are what runs.
 */
export async function listStackContainers(nodeId: number, stackName: string): Promise<StackContainer[]> {
  const controller = DockerController.getInstance(nodeId);
  const stackProject = projectFingerprint(stackName, normalizeComposeProjectName(stackName));
  const deployed = DatabaseService.getInstance().getDeployedProjects(nodeId, stackName);
  const latest = deployed.at(-1) ?? stackProject;
  const projectOf = (info: { Labels?: Record<string, string> }) => (
    projectFingerprint(stackName, normalizeComposeProjectName(info.Labels?.['com.docker.compose.project'] ?? ''))
  );
  const known = (await controller.getDocker().listContainers({
    all: true, filters: { label: ['com.docker.compose.project'] },
  })).filter((info) => !isComposeOneOff(info.Labels) && !isPreStartHookContainer(info.Labels)
    && !isSetAside({ name: info.Names?.[0] ?? '', live: !['created', 'exited', 'dead'].includes(info.State) })
    && [stackProject, ...deployed].includes(projectOf(info)));
  const own = known.every((info) => projectOf(info) === latest)
    ? null
    : new Set((await controller.listProjectMembers(stackName)).filter((member) => member.own).map(({ id }) => id));
  return known.filter((info) => projectOf(info) === latest || own?.has(info.Id)).map((info) => ({
    id: info.Id,
    service: info.Labels?.['com.docker.compose.service'] ?? '',
    imageId: info.ImageID,
    isRunning: info.State === 'running',
  }));
}

export function heldBy(point: string, containers: StackContainer[]): HeldPoint {
  return { point, containers: Object.fromEntries(containers.map(({ id, isRunning }) => [id, isRunning])) };
}

/** Whether the stack has no container but these. Some of them can be gone. */
export async function hasOnlyContainers(nodeId: number, stackName: string, ids: string[]): Promise<boolean> {
  return (await listStackContainers(nodeId, stackName)).every(({ id }) => ids.includes(id));
}

/**
 * The version the stack is proven to have now: its compose file is on disk, and
 * the stack has no container that was not made from it. Null in every other
 * case, whatever changed it: Sencho, a shell, or another release of Sencho.
 * A capture passes the checksum of the compose file it holds.
 */
export async function provenVersion(nodeId: number, stackName: string, captured?: string | null): Promise<VersionFile | null> {
  const record = readStackVersion(nodeId, stackName);
  if (!record || record.version.composeSha256 === null) return null;
  const composeSha256 = captured === undefined ? await RollbackGenerationStore.composeFileSha256(nodeId, stackName) : captured;
  if (composeSha256 !== record.version.composeSha256) return null;
  return await hasOnlyContainers(nodeId, stackName, record.containers) ? record.version : null;
}

/** The containers to record after an up or a restore that went through. A stack that cannot be read proves nothing. */
export async function containersOrNone(nodeId: number, stackName: string): Promise<StackContainer[]> {
  try {
    return await listStackContainers(nodeId, stackName);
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
    ? {
      version: brought,
      containers: (await containersOrNone(nodeId, stackName)).map(({ id }) => id),
    }
    // The file can be an edited one of the apply that is forgotten here.
    : { version: { ...version, fromGit: version.fromGit || next?.fromGit === true }, containers: [] });
}

/** An up of part of a stack that had this proven version when it began went through. */
export async function partWentThrough(nodeId: number, stackName: string): Promise<void> {
  const record = readStackVersion(nodeId, stackName);
  if (!record) return;
  writeStackVersion(nodeId, stackName, { ...record, containers: (await containersOrNone(nodeId, stackName)).map(({ id }) => id) });
}
