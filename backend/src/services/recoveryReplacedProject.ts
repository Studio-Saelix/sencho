/**
 * The containers a rollback replaces when the files it restores select another
 * Compose project than the current ones.
 *
 * Compose only replaces containers of the project it runs, so an `up` of the
 * previous version under its own name leaves the renamed version running beside
 * it. This stops the renamed version just before that `up`, removes it once the
 * previous version is proven to run, and starts it again when it is not.
 *
 * The files on disk do not prove which project that version is: a save or an
 * applied commit can name one that still runs an earlier version, or a copy
 * someone started by hand. A project is replaced only when Sencho deployed the
 * stack under its name last and it had no containers when the recovery point
 * was taken, so that this deploy started all of them.
 *
 * Only containers proven to be this stack's own are touched, and never their
 * volumes. A project name can come from a decrypted value, so messages name
 * containers by id only.
 */
import { ComposeProjectClaimError } from './ComposeService';
import DockerController, { type ProjectMember } from './DockerController';
import { recordDeployedProject, replacementVerdict } from './recoveryEarlierProject';
import { getErrorMessage } from '../utils/errors';
import { sanitizeForLog } from '../utils/safeLog';

/**
 * Docker quotes container names in its rename, stop and start errors, and a
 * name can hold a decrypted project name, so only the id and status are kept.
 */
function withoutNames(action: string, member: ProjectMember, error: unknown): Error {
  const status = (error as { statusCode?: unknown }).statusCode;
  return new Error(
    `Docker could not ${action} container ${member.id.slice(0, 12)}`
    + (typeof status === 'number' ? ` (status ${status})` : ''),
  );
}

const shortIds = (members: readonly ProjectMember[]): string =>
  members.map((member) => member.id.slice(0, 12)).join(', ');

/** The start of `leftRunningNote`. */
export const LEFT_RUNNING =
  'Containers of the stack under the project name that the files had before the rollback still run. '
  + 'Sencho left them alone, because a rollback removes only containers that its last deploy started under a new project name';

/** A stored note repeats this refusal in the shape `helpers/rollbackNote` lists. */
const REPLACEMENT_NOT_RECORDED =
  'The current files select another Compose project than this recovery point, and containers of this stack run under it. '
  + 'Sencho has no record of whether its last deploy started them, so it cannot tell whether a rollback may replace them';

export class ReplacedProject {
  private aside: Array<ProjectMember & { renamed: boolean }> = [];
  private leftRunning: ProjectMember[] = [];
  private target: string | null = null;
  private targetExisted = false;

  /** `current` is the project the current files select, or null when it could not be read. */
  constructor(
    private readonly nodeId: number,
    private readonly stackName: string,
    private readonly current: string | null,
    private readonly suffix: string,
    /** What the recovery point recorded about the projects that had containers of the stack. */
    private readonly atCapture: string | null | undefined,
  ) {}

  private get docker(): DockerController {
    return DockerController.getInstance(this.nodeId);
  }

  /** Stop the current version so `target` can start. Refuses before touching anything it cannot prove is this stack's. */
  public async stepAside(target: string): Promise<void> {
    if (this.current === target) return;
    const members = await this.docker.listProjectMembers(this.stackName);
    if (this.current === null) {
      const strays = members.filter((member) => member.own && member.live && member.project !== target);
      if (strays.length === 0) return;
      throw new ComposeProjectClaimError(
        `Sencho cannot roll back "${this.stackName}" because it could not read which Compose project the current files select, `
        + `and containers started by this stack run under another project than the previous version (container ids: ${shortIds(strays)}). `
        + 'Nothing was started or replaced; fix the current files, or stop those containers on the host, then try again.',
      );
    }
    const replaced = members.filter((member) => member.project === this.current);
    if (replaced.length === 0) return;
    const running = replaced.filter((member) => member.own && member.live);
    const verdict = replacementVerdict(this.nodeId, this.stackName, this.current, this.atCapture);
    if (verdict === 'unknown' && running.length > 0) {
      throw Object.assign(
        new Error(`${REPLACEMENT_NOT_RECORDED} (container ids: ${shortIds(running)}). `
          + 'Nothing was changed. If nobody needs them, remove them on the host, then roll back again.'),
        { code: 'ROLLBACK_PROHIBITED' },
      );
    }
    if (verdict !== 'replace') {
      this.leftRunning = running;
      this.target = target;
      this.targetExisted = members.some((member) => member.project === target);
      return;
    }
    const unproven = replaced.filter((member) => !member.own && member.live);
    if (unproven.length > 0) {
      throw new ComposeProjectClaimError(
        `Sencho cannot roll back "${this.stackName}" because the Compose project the current files select has running containers `
        + `it could not confirm belong to this stack (container ids: ${shortIds(unproven)}). `
        + 'Nothing was started or replaced; if nobody needs those containers, stop them on the host, then try again.',
      );
    }
    const own = replaced.filter((member) => member.own);
    await this.docker.assertNoDockerEndpointContainers(own.map((member) => member.id), 'stop');

    this.target = target;
    this.targetExisted = members.some((member) => member.project === target);
    this.aside = own.map((member) => ({ ...member, renamed: false }));
    const stops = await Promise.allSettled(this.aside.map(async (member) => {
      try {
        // A fixed `container_name` would block the previous version from taking it.
        if (member.name && member.fixedName) {
          await this.docker.renameContainer(member.id, `${member.name}-replaced-${this.suffix}`);
          member.renamed = true;
        }
        if (member.live) await this.docker.stopContainer(member.id, { endpointGuard: 'batch-checked' });
      } catch (error) {
        throw withoutNames('stop', member, error);
      }
    }));
    const failed = stops.find((stop) => stop.status === 'rejected');
    if (failed) throw failed.reason;
  }

  /** The previous version runs: remove the containers it replaced. Volumes are kept. */
  public async remove(): Promise<void> {
    if (this.aside.length === 0) return;
    const results = await this.docker.removeContainers(this.aside.map((member) => member.id));
    this.aside = [];
    const left = results.filter((result) => !result.success);
    if (left.length > 0) {
      console.warn(
        '[StackUpdateRecovery] Rolled back "%s", but %d stopped container(s) of the replaced version could not be removed: %s',
        sanitizeForLog(this.stackName),
        left.length,
        left.map((result) => result.id.slice(0, 12)).join(', '),
      );
    }
  }

  /** Says that containers were left running beside the restored version, or null when none were. */
  public leftRunningNote(): string | null {
    return this.leftRunning.length === 0
      ? null
      : `${LEFT_RUNNING} (container ids: ${shortIds(this.leftRunning)}). If nobody needs them, remove them on the host.`;
  }

  /**
   * The previous version does not run: remove what the rollback created for it
   * and start the replaced containers again. Answers what happened, or null
   * when nothing had been set aside or left running.
   */
  public async putBack(): Promise<string | null> {
    if (this.aside.length === 0 && this.leftRunning.length === 0) return null;
    if (!this.targetExisted) {
      try {
        const created = (await this.docker.listProjectMembers(this.stackName))
          .filter((member) => member.own && member.project === this.target);
        await this.docker.removeContainers(created.map((member) => member.id));
      } catch (error) {
        this.report(error);
      }
    }
    if (this.aside.length === 0) return this.leftRunningNote();
    // The restore was recorded as the last deploy; without this the next
    // rollback would not take these containers for the version to replace.
    recordDeployedProject(this.nodeId, this.stackName, this.aside[0].project);
    const failed: ProjectMember[] = [];
    for (const member of this.aside) {
      try {
        if (member.renamed) await this.docker.renameContainer(member.id, member.name);
        if (member.live) await this.docker.startContainer(member.id);
      } catch (error) {
        failed.push(member);
        this.report(withoutNames('start again', member, error));
      }
    }
    this.aside = [];
    return failed.length === 0
      ? 'The containers that ran before the rollback were started again.'
      : `Some containers that ran before the rollback could not be started again (container ids: ${shortIds(failed)}).`;
  }

  private report(error: unknown): void {
    console.error(
      '[StackUpdateRecovery] Could not fully undo a failed rollback of "%s": %s',
      sanitizeForLog(this.stackName),
      sanitizeForLog(getErrorMessage(error, 'unknown')),
    );
  }
}
