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
import { isSetAside } from '../helpers/setAsideContainer';
import { secretFingerprint } from '../helpers/sealedSecretSeal';
import { getErrorMessage } from '../utils/errors';
import { sanitizeForLog } from '../utils/safeLog';

/** What a recovery point says about containers it took from an earlier project name. */
interface EarlierProject {
  /** Null when only their names tied them to the stack; the deploy removes those itself. */
  fingerprint: string | null;
  /** How many of its containers ran. */
  running: number;
  /** One of them used a volume that the captured files do not name, so a restore starts without it. */
  ownVolumes: boolean;
}

const PUT_BACK_FILES = 'put the earlier Compose files back and deploy';

/** After a restore under the changed name, for a version that used volumes. */
export const VOLUMES_OF_EARLIER_NAME =
  'The previous version runs under the changed project name, which has its own volumes. '
  + 'The rollback did not touch the volumes of the earlier name, and the stack does not use them now. '
  + `To use the named ones again, stop the stack's current containers first, because they can hold a port the earlier version needs, then ${PUT_BACK_FILES}.`;

/** A keyed fingerprint of a project name, as the records keep it. */
export const projectFingerprint = (stackName: string, project: string): string =>
  secretFingerprint('compose-project', stackName, project);

/** Remember that Sencho is about to deploy the stack as `project`. */
export function recordDeployedProject(nodeId: number, stackName: string, project: string): void {
  try {
    DatabaseService.getInstance().addDeployedProject(
      nodeId, stackName, projectFingerprint(stackName, normalizeComposeProjectName(project)),
    );
  } catch (error) {
    console.warn(
      '[StackUpdateRecovery] Could not record the Compose project %s is deployed under: %s',
      sanitizeForLog(stackName),
      sanitizeForLog(getErrorMessage(error, 'unknown')),
    );
  }
}

/** The fingerprint of the project Sencho deployed the stack under last, or undefined without a record. */
export function lastDeployedProject(nodeId: number, stackName: string): string | undefined {
  return DatabaseService.getInstance().getDeployedProjects(nodeId, stackName).at(-1);
}

/** After a restore that failed: the project behind `fingerprint` is again the one deployed last. */
export function restoreLastDeployedProject(nodeId: number, stackName: string, fingerprint: string): void {
  try {
    DatabaseService.getInstance().addDeployedProject(nodeId, stackName, fingerprint);
  } catch (error) {
    console.warn(
      '[StackUpdateRecovery] Could not put back which Compose project %s was deployed under last: %s',
      sanitizeForLog(stackName),
      sanitizeForLog(getErrorMessage(error, 'unknown')),
    );
  }
}

/**
 * Remove what a rollback kept of `project`, just before it is started again.
 * Compose would start those containers under the name they were set aside with,
 * and take the project for one that is already there. Volumes are kept.
 */
export async function removeSetAside(nodeId: number, stackName: string, project: string): Promise<void> {
  try {
    const docker = DockerController.getInstance(nodeId);
    const kept = (await docker.listProjectMembers(stackName))
      .filter((member) => member.own && member.project === normalizeComposeProjectName(project) && isSetAside(member));
    if (kept.length === 0) return;
    const left = (await docker.removeContainers(kept.map((member) => member.id))).filter((result) => !result.success);
    if (left.length > 0) throw new Error(`${left.length} of ${kept.length} could not be removed`);
  } catch (error) {
    console.warn(
      '[StackUpdateRecovery] Could not remove the containers a rollback of %s had kept: %s',
      sanitizeForLog(stackName),
      sanitizeForLog(getErrorMessage(error, 'unknown')),
    );
  }
}

/** The projects that have containers of this stack, for the recovery point to keep. */
export function projectsAtCapture(stackName: string, own: readonly ProjectMember[]): string {
  return JSON.stringify([...new Set(own.map((member) => member.project))].map((project) => projectFingerprint(stackName, project)));
}

/**
 * Fingerprint of the project a restore of `row` starts, when the row alone shows it.
 * A point without a content store restores only under the stack name.
 */
export function restoredProjectOf(
  row: Pick<StackUpdateRecoveryGenerationRow, 'stack_name' | 'content_path' | 'projects_at_capture' | 'earlier_project'>,
): string | undefined {
  if (!row.content_path) return projectFingerprint(row.stack_name, normalizeComposeProjectName(row.stack_name));
  const captured = row.projects_at_capture ? JSON.parse(row.projects_at_capture) as string[] : [];
  return captured.length === 1 && !row.earlier_project ? captured[0] : undefined;
}

/**
 * Whether a rollback may replace the containers under `project`, which the
 * current files select: only when Sencho deployed the stack under it last, and
 * the recovery point recorded that it had no containers then. `unknown` when
 * one of the two was never recorded.
 */
export function replacementVerdict(
  nodeId: number,
  stackName: string,
  project: string,
  atCapture: string | null | undefined,
): 'replace' | 'keep' | 'unknown' {
  const last = lastDeployedProject(nodeId, stackName);
  if (!last || !atCapture) return 'unknown';
  const fingerprint = projectFingerprint(stackName, project);
  return last === fingerprint && !(JSON.parse(atCapture) as string[]).includes(fingerprint) ? 'replace' : 'keep';
}

/** The running containers of the stack under another project name than the one it was deployed under last. */
export function runningUnderAnotherName(nodeId: number, stackName: string, own: readonly ProjectMember[]): ProjectMember[] {
  const last = lastDeployedProject(nodeId, stackName);
  return own.filter((member) => member.live && projectFingerprint(stackName, member.project) !== last);
}

/**
 * The containers of the version before a rename, for a stack that has none under
 * the name its files select. Several earlier names can have some left: one that
 * runs, and then the one deployed last, holds the previous version.
 */
export async function findEarlierVersion(
  nodeId: number,
  stackName: string,
  own: readonly ProjectMember[],
): Promise<{ ids: ReadonlySet<string>; fingerprint: string | null } | null> {
  const controller = DockerController.getInstance(nodeId);
  const named = new Set((await controller.getLegacyOrphanContainersByStack(stackName)).map(({ Id }) => Id));
  const deployed = DatabaseService.getInstance().getDeployedProjects(nodeId, stackName);
  if (named.size === 0 && deployed.length === 0) return null;

  const known = new Map<string, { fingerprint: string; order: number }>();
  for (const project of new Set(own.map((member) => member.project))) {
    const fingerprint = projectFingerprint(stackName, project);
    const order = deployed.indexOf(fingerprint);
    // A stack last deployed before names were recorded ran under its own name,
    // and the deploy removes some of these containers as leftovers of it.
    const isStackName = project === normalizeComposeProjectName(stackName)
      && own.some((member) => member.project === project && named.has(member.id));
    if (order >= 0 || isStackName) known.set(project, { fingerprint, order });
  }
  const idsOf = (project: string) => new Set(own.filter((member) => member.project === project).map((member) => member.id));
  const [latest] = own
    .filter((member) => known.has(member.project))
    .sort((a, b) => Number(b.live) - Number(a.live) || known.get(b.project)!.order - known.get(a.project)!.order);
  if (latest) {
    return {
      ids: idsOf(latest.project),
      fingerprint: known.get(latest.project)!.fingerprint,
    };
  }
  if (named.size === 0) return null;
  // The deploy removes only the containers that hold a name of the stack. When
  // more of the same project run, those stay up, so the version is not gone.
  const projects = new Set(own.filter((member) => named.has(member.id)).map((member) => member.project));
  const partly = own.find((member) => member.live && !named.has(member.id) && projects.has(member.project));
  return partly
    ? { ids: idsOf(partly.project), fingerprint: projectFingerprint(stackName, partly.project) }
    : { ids: named, fingerprint: null };
}

/**
 * Whether a container keeps data in a volume that the current files do not name,
 * so the previous version would start without it. An anonymous volume is never
 * named by them. `named` is null when the files could not be read for it.
 */
export function usesOtherVolume(
  mounts: ReadonlyArray<{ Type?: string; Name?: string }> | undefined,
  named: ReadonlySet<string> | null,
): boolean {
  return (mounts ?? []).some(({ Type, Name }) => Type === 'volume' && !(Name && named?.has(Name)));
}

/**
 * Whether a name of a captured image shows a Compose project name that must not
 * be stored: Compose names the image it builds after the project. A name that
 * the files or the stack name show in clear text is not one.
 */
export function showsHiddenProject(name: string | null, project: string | undefined, shown: ReadonlySet<string>): boolean {
  return !!name && !!project && !shown.has(normalizeComposeProjectName(project)) && name.includes(project);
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
    .filter((member) => member.own && !member.hook && member.live && projectFingerprint(row.stack_name, member.project) === earlier.fingerprint);
  return left.length > 0 ? { left: left.length, ran: earlier.running } : null;
}

/**
 * Remove the containers of the version deployed last, under the changed name,
 * when it had none as the recovery point was taken: then all of them are the
 * failed run's. Volumes are kept. Answers the ids that could not be removed, or
 * null when the records do not show that.
 */
export async function removeRenamedVersion(row: StackUpdateRecoveryGenerationRow): Promise<string[] | null> {
  const deployed = lastDeployedProject(row.node_id, row.stack_name);
  if (!deployed || deployed === earlierProjectOf(row)?.fingerprint) return null;
  if (!row.projects_at_capture || (JSON.parse(row.projects_at_capture) as string[]).includes(deployed)) return null;
  const docker = DockerController.getInstance(row.node_id);
  const started: ProjectMember[] = (await docker.listProjectMembers(row.stack_name))
    .filter((member) => member.own && projectFingerprint(row.stack_name, member.project) === deployed);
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
