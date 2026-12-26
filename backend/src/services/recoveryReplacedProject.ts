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
 * A failed rollback leaves the restored project as it found it: a deploy can have
 * removed only some of its containers, and one that the rollback created or
 * started would keep the name or port that a replaced container needs again. An
 * `up` that is cut short can also leave one stopped, or a second copy of it.
 *
 * Only containers proven to be this stack's own are touched, and never their
 * volumes. A project name can come from a decrypted value, so messages name
 * containers by id only.
 */
import { ComposeProjectClaimError } from './ComposeService';
import DockerController, { type ProjectMember } from './DockerController';
import { lastDeployedProject, projectFingerprint, replacementVerdict, restoreLastDeployedProject } from './recoveryEarlierProject';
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

/** Compose keeps both when it recreates a container. */
const slotOf = ({ service, number }: ProjectMember): string => `${service}/${number}`;

/**
 * The engine finishes creating a container after the `up` that asked for it has
 * failed and ended: measured at 0.1 to 0.2 seconds, so a busy host has room.
 */
const ENGINE_SETTLE_MS = 2_000;

/** The start of `leftRunningNote`. */
export const LEFT_RUNNING =
  'Containers from this stack\'s folder still run under another project name, and Sencho left them alone';

/** A stored note repeats this refusal in the shapes `helpers/rollbackNote` lists. */
const REPLACEMENT_NOT_RECORDED =
  'The current files select another Compose project than this recovery point, and containers of this stack run under it. '
  + 'Sencho has no record of whether its last deploy started them, so it cannot tell whether a rollback may replace them';

export class ReplacedProject {
  private aside: Array<ProjectMember & { renamed: boolean }> = [];
  private target: string | null = null;
  /** The restored project's containers before the start; null when no other project is involved. */
  private before: ProjectMember[] | null = null;
  /** Fingerprint of the project Sencho deployed last before this rollback. */
  private lastDeployed: string | undefined;
  private stoppedAny = false;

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

  /** Whether running containers were stopped for the restore, even when they run again. */
  public get changedContainers(): boolean {
    return this.stoppedAny;
  }

  /** Stop the current version so `target` can start. Refuses before touching anything it cannot prove is this stack's. */
  public async stepAside(target: string): Promise<void> {
    this.target = target;
    this.lastDeployed = lastDeployedProject(this.nodeId, this.stackName);
    const deployedElsewhere = this.lastDeployed !== undefined
      && this.lastDeployed !== projectFingerprint(this.stackName, target);
    if (this.current === target && !deployedElsewhere) return;

    const members = await this.docker.listProjectMembers(this.stackName);
    const replaced = this.current === target ? [] : await this.toReplace(members, target);
    this.before = members.filter((member) => member.own && member.project === target);
    this.aside = replaced.map((member) => ({ ...member, renamed: false }));
    this.stoppedAny = this.aside.length > 0;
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

  /** The containers this rollback replaces; none when they are left alone. Throws when it must not go ahead. */
  private async toReplace(members: readonly ProjectMember[], target: string): Promise<ProjectMember[]> {
    if (this.current === null) {
      const strays = members.filter((member) => member.own && member.live && member.project !== target);
      if (strays.length === 0) return [];
      throw new ComposeProjectClaimError(
        `Sencho cannot roll back "${this.stackName}" because it could not read which Compose project the current files select, `
        + `and containers started by this stack run under another project than the previous version (container ids: ${shortIds(strays)}). `
        + 'Nothing was started or replaced; fix the current files, or stop those containers on the host, then try again.',
      );
    }
    const selected = members.filter((member) => member.project === this.current);
    if (selected.length === 0) return [];
    const running = selected.filter((member) => member.own && member.live);
    const verdict = replacementVerdict(this.nodeId, this.stackName, this.current, this.atCapture);
    if (verdict === 'unknown' && running.length > 0) {
      // A stopped container keeps its name, so one with a fixed name can still be in the way.
      const step = running.some((member) => member.fixedName)
        ? 'remove them on the host'
        : 'stop them, with Stop on the stack or on the host';
      throw Object.assign(
        new Error(`${REPLACEMENT_NOT_RECORDED} (container ids: ${shortIds(running)}). `
          + `Nothing was changed. If nobody needs them, ${step}, then roll back again.`),
        { code: 'ROLLBACK_PROHIBITED' },
      );
    }
    if (verdict !== 'replace') return [];
    const unproven = selected.filter((member) => !member.own && member.live);
    if (unproven.length > 0) {
      throw new ComposeProjectClaimError(
        `Sencho cannot roll back "${this.stackName}" because the Compose project the current files select has running containers `
        + `it could not confirm belong to this stack (container ids: ${shortIds(unproven)}). `
        + 'Nothing was started or replaced; if nobody needs those containers, stop them on the host, then try again.',
      );
    }
    const own = selected.filter((member) => member.own);
    await this.docker.assertNoDockerEndpointContainers(own.map((member) => member.id), 'stop');
    return own;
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

  /**
   * Names the containers of the stack that run beside the restored version, or
   * null when none do. Without `everyCopy`, only those that the rollback could
   * have been expected to replace count: they run under the project that the
   * files selected or that was deployed last, not one someone started by hand.
   */
  public async leftRunningNote(everyCopy: boolean): Promise<string | null> {
    if (this.target === null || (this.before === null && !everyCopy)) return null;
    try {
      const aside = new Set(this.aside.map((member) => member.id));
      const left = (await this.docker.listProjectMembers(this.stackName)).filter((member) => (
        member.own && member.live && member.project !== this.target && !aside.has(member.id)
        && (everyCopy || member.project === this.current || projectFingerprint(this.stackName, member.project) === this.lastDeployed)
      ));
      return left.length === 0
        ? null
        : `${LEFT_RUNNING} (container ids: ${shortIds(left)}). If nobody needs them, stop or remove them on the host.`;
    } catch (error) {
      this.report(error);
      return 'Sencho could not check whether containers from this stack\'s folder still run under another project name.';
    }
  }

  /**
   * The previous version does not run: take away what the rollback started and
   * start the replaced containers again. Answers what happened and what else
   * still runs, or null when there is nothing to say. `upFailed` when the start
   * itself failed, so that the engine can still be creating a container.
   */
  public async putBack(upFailed = false): Promise<string | null> {
    if (this.before === null) return null;
    if (upFailed) await new Promise((resolve) => { setTimeout(resolve, ENGINE_SETTLE_MS); });
    await this.undoStart(this.before);
    // The restore was recorded as the last deploy; without this the next
    // rollback would not take these containers for the version to replace.
    if (this.lastDeployed) restoreLastDeployedProject(this.nodeId, this.stackName, this.lastDeployed);
    const failed: ProjectMember[] = [];
    for (const member of this.aside) {
      try {
        if (member.renamed) await this.docker.renameContainer(member.id, member.name);
      } catch (error) {
        // It runs just as well under the other name.
        this.report(withoutNames('give the name back to', member, error));
      }
      try {
        if (member.live) await this.docker.startContainer(member.id);
      } catch (error) {
        failed.push(member);
        this.report(withoutNames('start again', member, error));
      }
    }
    const notes = [await this.leftRunningNote(true)];
    if (failed.length > 0) {
      notes.unshift(`Some containers that the rollback had stopped could not be started again (container ids: ${shortIds(failed)}).`);
    } else if (this.aside.some((member) => member.live)) {
      notes.unshift('The containers that the rollback had stopped were started again.');
    }
    this.aside = [];
    return notes.filter(Boolean).join(' ') || null;
  }

  /**
   * Leave the restored project as it was `before`: remove what it did not have,
   * stop what did not run and start what did. One that ran and still runs is
   * left alone, recreated or not.
   */
  private async undoStart(before: readonly ProjectMember[]): Promise<void> {
    const ids = new Set(before.map((member) => member.id));
    const had = new Set(before.map(slotOf));
    const ran = new Set(before.filter((member) => member.live).map(slotOf));
    try {
      const now = (await this.docker.listProjectMembers(this.stackName))
        .filter((member) => member.own && member.project === this.target);
      // An `up` that fails while it recreates a container leaves the new one beside the old one.
      const original = new Set(now.filter((member) => ids.has(member.id)).map(slotOf));
      const created = now.filter((member) => !had.has(slotOf(member)) || (!ids.has(member.id) && original.has(slotOf(member))));
      if (created.length > 0) await this.docker.removeContainers(created.map((member) => member.id));
      for (const member of now.filter((one) => !created.includes(one) && one.live !== ran.has(slotOf(one)))) {
        try {
          if (member.live) await this.docker.stopContainer(member.id);
          else await this.docker.startContainer(member.id);
        } catch (error) {
          this.report(withoutNames(member.live ? 'stop' : 'start again', member, error));
        }
      }
    } catch (error) {
      this.report(error);
    }
  }

  private report(error: unknown): void {
    console.error(
      '[StackUpdateRecovery] Could not fully undo a failed rollback of "%s": %s',
      sanitizeForLog(this.stackName),
      sanitizeForLog(getErrorMessage(error, 'unknown')),
    );
  }
}
