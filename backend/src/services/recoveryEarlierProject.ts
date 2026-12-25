/**
 * The previous version of a stack whose Compose project name changed.
 *
 * Compose ties containers and volumes to the project name, so an `up` under a
 * new name leaves the version under the earlier one running, with its data. A
 * container counts as that version only when Sencho deployed the stack under
 * its project name itself: anyone can start another project from the stack's
 * folder with `docker compose -p`, and that one is not Sencho's to replace.
 *
 * A project name can come from a decrypted value, so only a keyed fingerprint
 * of it is stored, and no message names it.
 */
import { DatabaseService, type StackUpdateRecoveryGenerationRow } from './DatabaseService';
import DockerController, { type ProjectMember } from './DockerController';
import { normalizeComposeProjectName } from './composeIdentity';
import { secretFingerprint } from '../helpers/sealedSecretSeal';
import { getErrorMessage } from '../utils/errors';
import { sanitizeForLog } from '../utils/safeLog';

/** What a recovery point says about containers it took from an earlier project name. */
interface EarlierProject {
  /** Null when only their names tied them to the stack; the deploy removes those itself. */
  fingerprint: string | null;
  /** How many of its containers ran. */
  running: number;
  /** One of them used a volume that Compose keeps per project name. */
  ownVolumes: boolean;
}

const PUT_BACK_FILES = 'put the earlier Compose files back and deploy';

/** After a restore under the changed name, for a version that used volumes. */
export const VOLUMES_OF_EARLIER_NAME =
  'The previous version runs under the changed project name, which has its own volumes. '
  + 'The rollback did not touch the volumes of the earlier name, and the stack does not use them now. '
  + `To use them again, ${PUT_BACK_FILES}.`;

const fingerprintOf = (stackName: string, project: string): string =>
  secretFingerprint('compose-project', stackName, project);

/** Remember that Sencho is about to deploy the stack as `project`. */
export function recordDeployedProject(nodeId: number, stackName: string, project: string): void {
  try {
    DatabaseService.getInstance().addDeployedProject(
      nodeId, stackName, fingerprintOf(stackName, normalizeComposeProjectName(project)),
    );
  } catch (error) {
    console.warn(
      '[StackUpdateRecovery] Could not record the Compose project %s is deployed under: %s',
      sanitizeForLog(stackName),
      sanitizeForLog(getErrorMessage(error, 'unknown')),
    );
  }
}

/**
 * The containers of the version before a rename, for a stack that has none under
 * the name its files select. Several earlier names can have some left: one that
 * runs, and then the one deployed last, holds the previous version.
 */
export async function findEarlierVersion(
  nodeId: number,
  stackName: string,
): Promise<{ ids: ReadonlySet<string>; fingerprint: string | null } | null> {
  const controller = DockerController.getInstance(nodeId);
  const named = new Set((await controller.getLegacyOrphanContainersByStack(stackName)).map(({ Id }) => Id));
  const deployed = DatabaseService.getInstance().getDeployedProjects(nodeId, stackName);
  if (named.size === 0 && deployed.length === 0) return null;

  const own = (await controller.listProjectMembers(stackName)).filter((member) => member.own);
  const known = new Map<string, { fingerprint: string; order: number }>();
  for (const project of new Set(own.map((member) => member.project))) {
    const fingerprint = fingerprintOf(stackName, project);
    const order = deployed.indexOf(fingerprint);
    // A stack last deployed before names were recorded ran under its own name,
    // and the deploy removes some of these containers as leftovers of it.
    const isStackName = project === normalizeComposeProjectName(stackName)
      && own.some((member) => member.project === project && named.has(member.id));
    if (order >= 0 || isStackName) known.set(project, { fingerprint, order });
  }
  const [latest] = own
    .filter((member) => known.has(member.project))
    .sort((a, b) => Number(b.live) - Number(a.live) || known.get(b.project)!.order - known.get(a.project)!.order);
  if (latest) {
    return {
      ids: new Set(own.filter((member) => member.project === latest.project).map((member) => member.id)),
      fingerprint: known.get(latest.project)!.fingerprint,
    };
  }
  return named.size > 0 ? { ids: named, fingerprint: null } : null;
}

/** Whether a container keeps data in a volume that another project name would not reuse. */
export function usesProjectVolume(
  mounts: ReadonlyArray<{ Type?: string; Name?: string }> | undefined,
  project: string | undefined,
): boolean {
  return (mounts ?? []).some(({ Type, Name = '' }) => Type === 'volume'
    && ((!!project && Name.startsWith(`${project}_`)) || /^[0-9a-f]{64}$/.test(Name)));
}

export function earlierProjectOf(row: Pick<StackUpdateRecoveryGenerationRow, 'earlier_project'>): EarlierProject | null {
  return row.earlier_project ? JSON.parse(row.earlier_project) as EarlierProject : null;
}

export interface EarlierVersionLeft {
  left: number;
  ran: number;
}

/** The containers of the recorded earlier version that still run, or null when none does. */
export async function earlierVersionLeft(row: StackUpdateRecoveryGenerationRow): Promise<EarlierVersionLeft | null> {
  const earlier = earlierProjectOf(row);
  if (!earlier?.fingerprint) return null;
  const left = (await DockerController.getInstance(row.node_id).listProjectMembers(row.stack_name))
    .filter((member) => member.own && member.live && fingerprintOf(row.stack_name, member.project) === earlier.fingerprint);
  return left.length > 0 ? { left: left.length, ran: earlier.running } : null;
}

/**
 * Remove the containers of the version deployed last, under the changed name. It
 * had none when the recovery point was taken, so all of them are the failed
 * run's. Volumes are kept. Answers the ids that could not be removed, or null
 * when the record does not say what was deployed last.
 */
export async function removeRenamedVersion(row: StackUpdateRecoveryGenerationRow): Promise<string[] | null> {
  const deployed = DatabaseService.getInstance().getDeployedProjects(row.node_id, row.stack_name).at(-1);
  if (!deployed || deployed === earlierProjectOf(row)?.fingerprint) return null;
  const docker = DockerController.getInstance(row.node_id);
  const started: ProjectMember[] = (await docker.listProjectMembers(row.stack_name))
    .filter((member) => member.own && fingerprintOf(row.stack_name, member.project) === deployed);
  const results = await docker.removeContainers(started.map((member) => member.id));
  return results.filter((result) => !result.success).map((result) => result.id.slice(0, 12));
}

function stillRuns({ left, ran }: EarlierVersionLeft): string {
  return left >= ran
    ? 'The version before the project name changed was not touched and still runs under its earlier name.'
    : `${left} of the ${ran} containers of the version before the project name changed still ${left === 1 ? 'runs' : 'run'} under its earlier name. `
      + 'The others stopped or were removed before this rollback.';
}

export function earlierVersionRefusal(earlier: EarlierVersionLeft): string {
  return `${stillRuns(earlier)} A rollback would start a second copy of it without its data, so nothing was changed. `
    + `To go back to it, ${PUT_BACK_FILES}.`;
}

/** After an automatic rollback that only removed what the failed run started; `kept` is what `removeRenamedVersion` answers. */
export function earlierVersionLeftRunning(earlier: EarlierVersionLeft, kept: readonly string[] | null): string {
  let removed = 'The containers of the new version were removed.';
  if (kept === null) removed = 'Sencho could not confirm which containers the new version started, so it removed none.';
  else if (kept.length > 0) removed = `Some containers of the new version could not be removed (container ids: ${kept.join(', ')}).`;
  return `${stillRuns(earlier)} ${removed} To go on with the earlier version, ${PUT_BACK_FILES}. To use the new name, stop the earlier containers on the host first.`;
}
