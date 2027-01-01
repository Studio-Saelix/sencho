/**
 * The containers a rollback replaces when the files it restores select another
 * Compose project than the current ones.
 *
 * Compose only replaces containers of the project it runs, so an `up` of the
 * previous version under its own name leaves the renamed version running beside
 * it. This stops the renamed version just before that `up`, removes it once the
 * previous version is proven to run, and starts it again when it is not. It
 * stays stopped when the previous version passed the check but then restarted,
 * or when something failed after the restore was complete.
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
 * A `pre_start` hook of the replaced version is stopped and never started again:
 * that would run it a second time.
 *
 * Only containers proven to be this stack's own are touched, and never their
 * volumes. A project name can come from a decrypted value, so messages name
 * containers by id only.
 */
import { ComposeProjectClaimError } from './ComposeService';
import DockerController, { type ProjectMember } from './DockerController';
import { lastDeployedProject, projectFingerprint, replacementVerdict, restoreLastDeployedProject } from './recoveryEarlierProject';
import { isSetAside, setAsideName } from '../helpers/setAsideContainer';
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

/**
 * The check after a start looks once, and a version that crashes in a loop can be
 * up at that moment. Longer than most loops take to come round again.
 */
const SECOND_LOOK_MS = 5_000;

/** The start of what is said when the replaced version is not removed. A stored note repeats it (`helpers/rollbackNote`). */
export const KEPT_REPLACED = 'Sencho kept the stopped containers of the replaced version, because ';

/** The start of `leftRunningNote`. */
export const LEFT_RUNNING =
  'Containers from this stack\'s folder still run under another project name, and Sencho left them alone';

/** A stored note repeats this refusal in the shapes `helpers/rollbackNote` lists. */
const REPLACEMENT_NOT_RECORDED =
  'The current files select another Compose project than this recovery point, and containers of this stack run under it. '
  + 'Sencho has no record of whether its last deploy started them, so it cannot tell whether a rollback may replace them';

/** Not possible any more once the restored files are in place: Stop looks under the project those select. */
export const STOP_ANYWHERE = 'stop them, with Stop on the stack or on the host';

export class ReplacedProject {
  private aside: Array<ProjectMember & { renamed: boolean; marked: boolean }> = [];
  private target: string | null = null;
  /** The restored project's containers before the start; null when no other project is involved. */
  private before: ProjectMember[] | null = null;
  /** Fingerprint of the project Sencho deployed last before this rollback. */
  private lastDeployed: string | undefined;
  private stoppedAny = false;
  /** Restart counts of the restored containers at the check after the start, by id; null when they could not be read. */
  private restartsAtCheck: Map<string, number> | null = null;

  /** `current` is the project the current files select, or null when it could not be read. */
  constructor(
    private readonly nodeId: number,
    private readonly stackName: string,
    private readonly current: string | null,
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
    this.before = members.filter((member) => member.own && member.project === target && !isSetAside(member));
    this.aside = replaced.map((member) => ({ ...member, renamed: false, marked: false }));
    this.stoppedAny = this.aside.length > 0;
    const stops = await Promise.allSettled(this.aside.map(async (member) => {
      let step = 'stop';
      try {
        // The stop can take long, and one cut short there must leave a container that Start still finds.
        if (member.live) await this.docker.stopContainer(member.id, { endpointGuard: 'batch-checked' });
        // A fixed `container_name` would block the previous version from taking it.
        if (member.name && member.fixedName) {
          step = 'rename';
          await this.giveSetAsideName(member);
        }
      } catch (error) {
        throw withoutNames(step, member, error);
      }
    }));
    const failed = stops.find((stop) => stop.status === 'rejected');
    if (failed) throw failed.reason;
  }

  private async giveSetAsideName(member: ProjectMember & { renamed: boolean }): Promise<void> {
    await this.docker.renameContainer(member.id, setAsideName(member.name, member.id));
    member.renamed = true;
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
        : STOP_ANYWHERE;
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

  /** Call when the check after the start has passed, for `removeUnlessRestarting` to compare with. */
  public async notePassedCheck(): Promise<void> {
    if (this.aside.length > 0) this.restartsAtCheck = await this.restartCounts();
  }

  /** The running restored containers and how often each has restarted, or null when that could not be read. */
  private async restartCounts(): Promise<Map<string, number> | null> {
    try {
      const running = (await this.docker.listProjectMembers(this.stackName))
        .filter((member) => member.own && member.live && member.project === this.target);
      return new Map(await Promise.all(running.map(
        async ({ id }) => [id, (await this.docker.getContainerRun(id))?.restarts ?? 0] as const,
      )));
    } catch (error) {
      this.reportUnchecked(error);
      return null;
    }
  }

  private reportUnchecked(error: unknown): void {
    console.warn(
      '[StackUpdateRecovery] Could not check whether the restored containers of "%s" keep running: %s',
      sanitizeForLog(this.stackName),
      sanitizeForLog(getErrorMessage(error, 'unknown')),
    );
  }

  /**
   * The previous version runs: remove the containers it replaced. Volumes are kept.
   * They stay, stopped, when a restored container restarted or stopped after the
   * check: the version that worked may then be the replaced one. Answers that.
   */
  public async removeUnlessRestarting(): Promise<string | null> {
    if (this.aside.length === 0) return null;
    await new Promise((resolve) => { setTimeout(resolve, SECOND_LOOK_MS); });
    const steady = await this.stayedUp();
    if (steady) {
      await this.remove();
      return null;
    }
    return this.keep(steady === null
      ? 'it could not check whether the previous version keeps running'
      : 'a container of the previous version restarted or stopped shortly after the start');
  }

  /** Whether every restored container still runs as it did at the check, or ended without an error; null when that could not be read. */
  private async stayedUp(): Promise<boolean | null> {
    if (!this.restartsAtCheck) return null;
    try {
      const now = await Promise.all([...this.restartsAtCheck].map(async ([id, restarts]) => {
        const run = await this.docker.getContainerRun(id);
        return run !== null && run.restarts === restarts && (run.running || run.endedWell);
      }));
      return now.every(Boolean);
    } catch (error) {
      this.reportUnchecked(error);
      return null;
    }
  }

  /**
   * Mark the replaced containers once the restore is complete: from then on they
   * are spare copies, also when Sencho stops before it removes them. A later
   * deploy knows them by their name, and Docker does not start them by itself.
   */
  public async setAside(): Promise<void> {
    for (const member of this.aside.filter(({ marked }) => !marked)) {
      try {
        if (!member.renamed) await this.giveSetAsideName(member);
      } catch (error) {
        this.report(withoutNames('rename', member, error));
      }
      try {
        await this.docker.disableContainerRestart(member.id);
      } catch (error) {
        this.report(withoutNames('turn off the restart policy of', member, error));
      }
      member.marked = true;
    }
  }

  /** Leave the replaced containers set aside. Answers which ones, `why`, and what to do, or null when there are none. */
  public async keep(why: string): Promise<string | null> {
    if (this.aside.length === 0) return null;
    await this.setAside();
    return `${KEPT_REPLACED}${why} (kept container ids: ${shortIds(this.aside)}). `
      + 'If the previous version does not work, stop it first, then deploy the replaced version again. '
      + 'If it works, remove the kept containers on the host. '
      + 'Until they are gone, Sencho does not delete the stack and can refuse to take it down with its volumes.';
  }

  /** Remove the replaced containers without a second look. */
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
    const aside = new Set(this.aside.map((member) => member.id));
    return this.runningNote((member) => (
      member.project !== this.target && !aside.has(member.id)
      && (everyCopy || member.project === this.current || projectFingerprint(this.stackName, member.project) === this.lastDeployed)
    ));
  }

  private async runningNote(counts: (member: ProjectMember) => boolean): Promise<string | null> {
    try {
      const left = (await this.docker.listProjectMembers(this.stackName))
        .filter((member) => member.own && member.live && counts(member));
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
   * start the replaced containers again. Answers what happened, what could not
   * be undone and what else still runs, or null when there is nothing to say.
   * `upFailed` when the start itself failed, so that the engine can still be
   * creating a container.
   */
  public async putBack(upFailed = false): Promise<string | null> {
    if (this.before === null) {
      // No other project was involved, or the rollback was refused with the ids in its message.
      return this.target !== null && this.target === this.current ? this.leftRunningNote(true) : null;
    }
    if (upFailed) await new Promise((resolve) => { setTimeout(resolve, ENGINE_SETTLE_MS); });
    const undone = await this.undoStart(this.before);
    // The restore was recorded as the last deploy; without this the next
    // rollback would not take these containers for the version to replace.
    if (this.lastDeployed) restoreLastDeployedProject(this.nodeId, this.stackName, this.lastDeployed);
    for (const member of this.aside.filter(({ renamed }) => renamed)) {
      try {
        await this.docker.renameContainer(member.id, member.name);
      } catch (error) {
        // It runs just as well under the other name.
        this.report(withoutNames('give the name back to', member, error));
      }
    }
    const stopped = this.aside.filter((member) => member.live && !member.hook);
    const down = await this.startAll([...undone.toStart, ...stopped]);
    const notes: Array<string | null> = [];
    if (undone.unknown) {
      notes.push('Sencho could not check which containers the rollback had started, so some of them can still be there.');
    }
    if (undone.stayed.length > 0) {
      notes.push(`Some containers that the rollback had started could not be stopped or removed (container ids: ${shortIds(undone.stayed)}).`);
    }
    if (down.length > 0) {
      notes.push(`Some containers that the rollback had stopped could not be started again (container ids: ${shortIds(down)}).`);
    } else if (stopped.length > 0) {
      notes.push('The containers that the rollback had stopped were started again. Sencho did not check that they keep running.');
    }
    // The restored project is the other one again, so what ran there before counts too.
    const named = new Set([...this.aside, ...undone.stayed].map((member) => member.id));
    notes.push(await this.runningNote((member) => !named.has(member.id)
      && (member.project !== this.target || (this.current !== null && member.project !== this.current))));
    this.aside = [];
    return notes.filter(Boolean).join(' ') || null;
  }

  /**
   * Leave the restored project as it was `before`: remove what it did not have
   * and stop what did not run. `toStart` ran and does not run now, `stayed`
   * could not be removed or stopped, and `unknown` says that nothing could be
   * checked. One that ran and still runs is left alone, recreated or not. So is
   * a hook from before; one that the start made is removed.
   */
  private async undoStart(before: readonly ProjectMember[]): Promise<{ toStart: ProjectMember[]; stayed: ProjectMember[]; unknown: boolean }> {
    try {
      const now = (await this.docker.listProjectMembers(this.stackName))
        .filter((member) => member.own && member.project === this.target);
      const present = new Set(now.map((member) => member.id));
      const live = new Map(before.map((member) => [member.id, member.live]));
      const gone = before.filter((member) => !member.hook && !present.has(member.id));
      const recreated = new Set(gone.map(slotOf));
      const ran = new Set(gone.filter((member) => member.live).map(slotOf));
      // A new container is one that Compose recreated only when the one it replaces is gone:
      // an `up` that fails halfway leaves the new one beside the old one.
      const created = now.filter((member) => !live.has(member.id) && !recreated.has(slotOf(member)));
      const removals = created.length > 0 ? await this.docker.removeContainers(created.map((member) => member.id)) : [];
      const refused = new Set(removals.filter((result) => !result.success).map((result) => result.id));
      const stayed = created.filter((member) => refused.has(member.id));

      const halfMade = new Set(created.map(slotOf));
      const toStart: ProjectMember[] = [];
      await Promise.all(now.filter((member) => !member.hook && !created.includes(member)).map(async (member) => {
        const shouldRun = live.get(member.id) ?? ran.has(slotOf(member));
        // Compose stops a container once its copy exists. It can still be stopping, and looks as if it runs until then.
        const stopping = member.live && shouldRun && halfMade.has(slotOf(member));
        if (shouldRun && (!member.live || stopping)) toStart.push(member);
        if (member.live && (!shouldRun || stopping)) {
          try {
            await this.docker.stopContainer(member.id);
          } catch (error) {
            if (!shouldRun) stayed.push(member);
            this.report(withoutNames('stop', member, error));
          }
        }
      }));
      return { toStart, stayed, unknown: false };
    } catch (error) {
      this.report(error);
      return { toStart: [], stayed: [], unknown: true };
    }
  }

  /**
   * Start the containers and answer those that do not start. One that shares the
   * network of another starts only once that one runs, so the ones that failed are
   * tried again for as long as a pass starts something.
   */
  private async startAll(members: readonly ProjectMember[]): Promise<ProjectMember[]> {
    // Docker lists the newest first, and Compose creates a dependency before what needs it.
    let waiting = [...members].reverse();
    for (;;) {
      const failed: Array<{ member: ProjectMember; error: unknown }> = [];
      for (const member of waiting) {
        try {
          await this.docker.startContainer(member.id);
        } catch (error) {
          failed.push({ member, error });
        }
      }
      if (failed.length === 0 || failed.length === waiting.length) {
        for (const { member, error } of failed) this.report(withoutNames('start again', member, error));
        return failed.map(({ member }) => member);
      }
      waiting = failed.map(({ member }) => member);
    }
  }

  private report(error: unknown): void {
    console.error(
      '[StackUpdateRecovery] A container step in the rollback of "%s" failed: %s',
      sanitizeForLog(this.stackName),
      sanitizeForLog(getErrorMessage(error, 'unknown')),
    );
  }
}
