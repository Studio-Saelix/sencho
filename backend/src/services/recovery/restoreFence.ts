import type Docker from 'dockerode';
import { AsyncLocalStorage } from 'async_hooks';
import { errorMessageForLog, sanitizeForLog } from '../../utils/safeLog';
import { DataRestoreFenceError, isDataRestoreFenceError, type FenceSubject } from '../../helpers/dataRestoreFenceError';
import { recoveryDb } from './recoveryDb';
import { isFsTargetKey, parseFsTargetPaths, type FsTargetPaths } from './fsTargets';
import { RecoveryError } from './redaction';
import type { RestoreFenceState } from './restoreIntents';
import type { ContainerMount, OwnMounts } from './fsRoots';

/**
 * The durable restore fence.
 *
 * A staged overwrite stops every container that mounts the target volume. That
 * is only safe if nothing can start one again while the data is half swapped, so
 * three things are recorded before the first Docker call:
 *
 *   - which containers were fenced, with the restart policy each had and whether
 *     it was running;
 *   - the intent that owns the fence, so the fence survives a restart of Sencho
 *     or of the Docker daemon;
 *   - the policy change itself, so a daemon restart cannot bring a container
 *     back on data that is mid-swap.
 *
 * Every Sencho path that can start a workload consults this module: a Compose
 * lifecycle through `StackOpLockService`, by the stacks a restore recorded, and
 * through `composeStartFence`, by what it mounts; a single container start or restart
 * through `DockerController`, and the Files & Volumes browser. The stack file
 * routes register each operation on a host directory here as well, so a fence
 * on a directory waits for (or cuts off) the file work already running on it.
 * The fence matches containers by what they mount, never by comparing a Compose
 * project label to a stack name: the two can differ (a `name:` key, or case),
 * and an old container from an earlier project would be missed.
 *
 * A store this build cannot read (schema `newer`, or a failed migration) makes
 * the checks fail open with one log line. The Docker-level restart policy fence
 * still holds, because it is a daemon fact rather than a Sencho record. That is a
 * documented limit, not a claim that the fence is complete.
 */

export interface RestartPolicy {
  Name?: string;
  MaximumRetryCount?: number;
}

export interface FenceMemberInput {
  containerId: string;
  containerName: string;
  stackName: string | null;
  /** The Compose project label, because a caller can key the stack by it. */
  projectName: string | null;
  restartPolicy: RestartPolicy;
  wasRunning: boolean;
}

export interface FenceMember extends FenceMemberInput {
  intentId: string;
  releasedAt: number | null;
}

interface FenceRow {
  intent_id: string;
  container_id: string;
  container_name: string;
  stack_name: string | null;
  project_name: string | null;
  restart_policy_json: string;
  was_running: number;
  released_at: number | null;
}

/** An unsettled overwrite whose fence is held: its containers have to stay stopped. */
interface HoldingRestore {
  id: string;
  targetVolume: string | null;
  targetPaths: FsTargetPaths | null;
}

/** The policy a fence pins every container to, and the one Docker gives a container that has none. */
function isPinnedPolicy(policy: RestartPolicy): boolean {
  return !policy.Name || policy.Name === 'no';
}

function toMember(row: FenceRow): FenceMember {
  let policy: RestartPolicy = { Name: 'no' };
  try {
    const parsed: unknown = JSON.parse(row.restart_policy_json);
    if (parsed && typeof parsed === 'object') policy = parsed as RestartPolicy;
  } catch {
    // A row written by this build is always JSON. An unreadable one is treated
    // as "no policy", which is the safe direction on release: it starts nothing.
  }
  return {
    intentId: row.intent_id,
    containerId: row.container_id,
    containerName: row.container_name,
    stackName: row.stack_name,
    projectName: row.project_name,
    restartPolicy: policy,
    wasRunning: row.was_running === 1,
    releasedAt: row.released_at,
  };
}

/**
 * A fence is live from the moment its state says the workloads were pinned to
 * it, whatever phase the intent has since reached. That is what keeps a start
 * refused after a cleanup failure (`swapped`), after an unknown ending
 * (`completion_unknown`) and after a release that could not restore a policy
 * (`rolled_back` with `release_failed`). A `none` state means the containers were
 * never touched, and the storage lock covers that window instead.
 */
const LIVE_FENCE_STATE = "('held','release_failed')";

/** One log line for an unreadable store, not one per request. */
let warnedUnreadable = false;
/** Fenced restores whose directory paths could not be read, each logged once. */
const warnedUnreadableFsTargets = new Set<string>();

/** Test seam: allow the warnings again. */
export function resetRestoreFenceWarningForTests(): void {
  warnedUnreadable = false;
  warnedUnreadableFsTargets.clear();
}

function warnStoreUnreadable(err: unknown): void {
  if (warnedUnreadable) return;
  warnedUnreadable = true;
  console.warn(
    '[Recovery] The restore fence store cannot be read, so Sencho cannot tell which volumes are fenced: %s',
    errorMessageForLog(err),
  );
}

/** The restore intent whose own work is running in this async context, if any. */
const fenceOwnerScope = new AsyncLocalStorage<string>();

/**
 * Run `work` as the restore `intentId` itself: inside it, that restore's own
 * directory fence is not listed (`liveFencedFsTargets`), so the reads the
 * restore makes of the stacks that depend on its directory (the dependent
 * re-check renders each one's Compose model, before the swap starts) are not
 * refused by the fence the same restore holds. Every other restore's fence
 * still applies, and nothing outside `work` is affected.
 */
export function runAsFenceOwner<T>(intentId: string, work: () => Promise<T>): Promise<T> {
  return fenceOwnerScope.run(intentId, work);
}

/**
 * The facts of one container two restores recorded. The later one saw it already
 * stopped and pinned by the earlier, so whatever is not that is what it had before.
 */
function mergedFacts(
  one: Pick<FenceMemberInput, 'restartPolicy' | 'wasRunning'>,
  other: Pick<FenceMemberInput, 'restartPolicy' | 'wasRunning'>,
): Pick<FenceMemberInput, 'restartPolicy' | 'wasRunning'> {
  return {
    restartPolicy: isPinnedPolicy(other.restartPolicy) ? one.restartPolicy : other.restartPolicy,
    wasRunning: one.wasRunning || other.wasRunning,
  };
}

export class RestoreFenceStore {
  private static instance: RestoreFenceStore;
  /**
   * Containers another restore handed over in this process, as `intent\0container`.
   * Only a restore whose pipeline runs in this process refreshes its rows, so a
   * restart needs no trace of it.
   */
  private readonly handedOver = new Set<string>();

  static getInstance(): RestoreFenceStore {
    if (!RestoreFenceStore.instance) RestoreFenceStore.instance = new RestoreFenceStore();
    return RestoreFenceStore.instance;
  }

  /**
   * Write every member before the first Docker mutation. Idempotent on replay.
   *
   * It records who will be fenced, not that the fence is held: the rows exist
   * from admission, so a crash after admission still leaves the exact set to
   * release, while `isStackFenced` stays false until the pipeline advances the
   * intent and actually stops them.
   */
  recordMembers(intentId: string, members: readonly FenceMemberInput[], now = Date.now()): void {
    const db = recoveryDb();
    const insert = db.prepare(`
      INSERT INTO recovery_restore_fence_members
        (intent_id, container_id, container_name, stack_name, project_name, restart_policy_json, was_running)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (intent_id, container_id) DO UPDATE SET
        container_name = excluded.container_name,
        stack_name = COALESCE(excluded.stack_name, recovery_restore_fence_members.stack_name),
        project_name = COALESCE(excluded.project_name, recovery_restore_fence_members.project_name),
        restart_policy_json = excluded.restart_policy_json,
        -- The pipeline refreshes the facts once, before it stops anything, so the
        -- latest observation is the one that describes the fence. A container the
        -- operator stopped between admission and the fence must not be started
        -- again by the release.
        was_running = excluded.was_running
    `);
    db.transaction(() => {
      for (const observed of members) {
        const member = this.withHandedOverFacts(intentId, observed);
        insert.run(
          intentId,
          member.containerId,
          member.containerName,
          member.stackName,
          member.projectName,
          JSON.stringify(member.restartPolicy ?? { Name: 'no' }),
          member.wasRunning ? 1 : 0,
        );
      }
      db.prepare('UPDATE recovery_restore_intents SET updated_at = ? WHERE id = ?').run(now, intentId);
    })();
  }

  listMembers(intentId: string): FenceMember[] {
    const rows = recoveryDb().prepare(
      'SELECT * FROM recovery_restore_fence_members WHERE intent_id = ? ORDER BY rowid',
    ).all(intentId) as FenceRow[];
    return rows.map(toMember);
  }

  getMember(intentId: string, containerId: string): FenceMember | null {
    const row = recoveryDb().prepare(
      'SELECT * FROM recovery_restore_fence_members WHERE intent_id = ? AND container_id = ?',
    ).get(intentId, containerId) as FenceRow | undefined;
    return row ? toMember(row) : null;
  }

  /**
   * What a refresh records for a container another restore handed over: Docker
   * shows it stopped and pinned by that restore, so the handed over facts stand.
   */
  private withHandedOverFacts(intentId: string, observed: FenceMemberInput): FenceMemberInput {
    if (!this.handedOver.has(`${intentId}\0${observed.containerId}`)) return observed;
    const recorded = this.getMember(intentId, observed.containerId);
    if (!recorded) return observed;
    return { ...observed, ...mergedFacts(recorded, observed) };
  }

  /** Whether another restore handed this one a container, in this process. */
  wasHandedOver(intentId: string, containerId: string): boolean {
    return this.handedOver.has(`${intentId}\0${containerId}`);
  }

  /**
   * The other overwrites that still need their containers stopped: unsettled,
   * with a live fence. One that settled and only owes a release needs nothing
   * stopped, so it is not one of them.
   */
  otherHoldingRestores(intentId: string): HoldingRestore[] {
    const rows = recoveryDb().prepare(`
      SELECT id, target_volume AS volume, target_paths_json AS paths FROM recovery_restore_intents
      WHERE target_mode = 'staged_overwrite'
        AND fence_state IN ${LIVE_FENCE_STATE}
        AND phase NOT IN ('committed','rolled_back')
        AND id != ?
      ORDER BY rowid
    `).all(intentId) as Array<{ id: string; volume: string | null; paths: string | null }>;
    return rows.map((row) => ({ id: row.id, targetVolume: row.volume, targetPaths: parseFsTargetPaths(row.paths) }));
  }

  /**
   * How a restore stands to a container by its own record: it `holds` it, it is
   * `done` with it, or it has `no_record` of it.
   */
  memberStanding(intentId: string, containerId: string): 'holds' | 'done' | 'no_record' {
    const member = this.getMember(intentId, containerId);
    if (!member) return 'no_record';
    return member.releasedAt === null ? 'holds' : 'done';
  }

  /**
   * Leave a container to another restore that still needs it stopped, and settle
   * this one's claim on it, in one transaction. The other restore's release then
   * puts back the policy the container had before either of them, and starts it
   * when `start` and it was running then. False, and nothing written, when the
   * other restore stopped holding it since the caller looked.
   */
  handOver(member: FenceMember, holderId: string, start: boolean, now = Date.now()): boolean {
    const db = recoveryDb();
    return db.transaction((): boolean => {
      const holds = this.otherHoldingRestores(member.intentId).some((other) => other.id === holderId);
      const theirs = this.getMember(holderId, member.containerId);
      if (!holds || (theirs !== null && theirs.releasedAt !== null)) return false;
      const mine = { ...member, wasRunning: start && member.wasRunning };
      this.recordMembers(holderId, [{ ...(theirs ?? mine), ...(theirs ? mergedFacts(mine, theirs) : {}) }], now);
      this.handedOver.add(`${holderId}\0${member.containerId}`);
      this.markMemberReleased(member.intentId, member.containerId, now);
      return true;
    })();
  }

  /**
   * Bring every record of a container in line just before a release gives it back.
   *
   * A settled restore that only owes its release has nothing left to protect, so
   * this release takes its claim over and gives the container back once, with the
   * policy it had before any restore. A restore admitted while the container was
   * already stopped learns that policy too. With `start` false the claim to a
   * start stays with the restore that has it.
   */
  mergeOpenRecords(member: FenceMember, start: boolean, now = Date.now()): FenceMember {
    const db = recoveryDb();
    const write = db.prepare(`
      UPDATE recovery_restore_fence_members SET restart_policy_json = ?, was_running = ?
      WHERE intent_id = ? AND container_id = ?
    `);
    return db.transaction((): FenceMember => {
      const rows = db.prepare(`
        SELECT m.*, i.phase IN ('committed','rolled_back') AS settled
        FROM recovery_restore_fence_members m
        JOIN recovery_restore_intents i ON i.id = m.intent_id
        WHERE m.container_id = ? AND m.intent_id != ? AND m.released_at IS NULL
          AND i.target_mode = 'staged_overwrite'
          AND (i.phase NOT IN ('committed','rolled_back') OR i.fence_state IN ${LIVE_FENCE_STATE})
      `).all(member.containerId, member.intentId) as Array<FenceRow & { settled: number }>;
      let merged = member;
      for (const row of rows.filter((entry) => entry.settled === 1)) {
        const owed = toMember(row);
        const facts = mergedFacts(merged, owed);
        merged = { ...merged, restartPolicy: facts.restartPolicy, wasRunning: start ? facts.wasRunning : merged.wasRunning };
        if (start) this.markMemberReleased(owed.intentId, owed.containerId, now);
      }
      write.run(JSON.stringify(merged.restartPolicy), merged.wasRunning ? 1 : 0, member.intentId, member.containerId);
      for (const row of rows.filter((entry) => entry.settled === 0)) {
        const facts = mergedFacts({ ...merged, wasRunning: start && merged.wasRunning }, toMember(row));
        write.run(JSON.stringify(facts.restartPolicy), facts.wasRunning ? 1 : 0, row.intent_id, row.container_id);
      }
      return merged;
    })();
  }

  markMemberReleased(intentId: string, containerId: string, now = Date.now()): void {
    recoveryDb().prepare(
      'UPDATE recovery_restore_fence_members SET released_at = ? WHERE intent_id = ? AND container_id = ?',
    ).run(now, intentId, containerId);
  }

  setFenceState(intentId: string, state: RestoreFenceState, now = Date.now()): void {
    recoveryDb().prepare('UPDATE recovery_restore_intents SET fence_state = ?, updated_at = ? WHERE id = ?')
      .run(state, now, intentId);
  }

  /**
   * The volumes a live overwrite holds. Empty when no overwrite is past its
   * fence, which is the common case, so the Docker lookups behind start and
   * restart pay nothing.
   */
  liveFencedVolumeNames(): string[] {
    try {
      const rows = recoveryDb().prepare(`
        SELECT target_volume AS name FROM recovery_restore_intents
        WHERE target_mode = 'staged_overwrite'
          AND target_volume IS NOT NULL
          AND fence_state IN ${LIVE_FENCE_STATE}
      `).all() as Array<{ name: string }>;
      return rows.map((row) => row.name);
    } catch (err) {
      warnStoreUnreadable(err);
      return [];
    }
  }

  isVolumeFenced(volumeName: string): boolean {
    return this.liveFencedVolumeNames().includes(volumeName);
  }

  /**
   * The host directories a live overwrite holds, with where each lives. Empty in
   * the common case, so the callers that check it pay one query.
   */
  liveFencedFsTargets(): FsTargetPaths[] {
    const owner = fenceOwnerScope.getStore() ?? null;
    try {
      const rows = recoveryDb().prepare(`
        SELECT id, target_paths_json AS paths FROM recovery_restore_intents
        WHERE target_mode = 'staged_overwrite'
          AND target_volume LIKE 'fs:%'
          AND fence_state IN ${LIVE_FENCE_STATE}
      `).all() as Array<{ id: string; paths: string | null }>;
      return rows.filter((row) => row.id !== owner).map((row) => {
        const paths = parseFsTargetPaths(row.paths);
        if (paths) return paths;
        // A fenced directory whose record cannot be read is still fenced. It
        // stands for every host path, so nothing that binds one starts and no
        // file route touches one until the restore is resolved.
        if (!warnedUnreadableFsTargets.has(row.id)) {
          warnedUnreadableFsTargets.add(row.id);
          console.warn('[Recovery] The paths of fenced restore %s cannot be read; refusing every host directory until it is resolved', sanitizeForLog(row.id));
        }
        return { senchoPath: '/', hostPath: '/', aliases: [] };
      });
    } catch (err) {
      warnStoreUnreadable(err);
      return [];
    }
  }

  /**
   * Whether a stack has a container under a live fence. Both the stack directory
   * name and its Compose project name are matched, because callers key by either.
   */
  isStackFenced(stackName: string): boolean {
    if (!stackName) return false;
    try {
      const row = recoveryDb().prepare(`
        SELECT 1 AS found
        FROM recovery_restore_fence_members m
        JOIN recovery_restore_intents i ON i.id = m.intent_id
        WHERE i.target_mode = 'staged_overwrite'
          AND i.fence_state IN ${LIVE_FENCE_STATE}
          AND (m.stack_name = ? OR m.project_name = ?)
        LIMIT 1
      `).get(stackName, stackName) as { found: number } | undefined;
      if (row !== undefined) return true;
      // A stack can declare the volume without running a container right now. The
      // deploy that would start one is exactly what this fence has to refuse, so
      // the recorded dependent set counts as fenced as well.
      const dependent = recoveryDb().prepare(`
        SELECT dependent_stacks_json AS stacks
        FROM recovery_restore_intents
        WHERE target_mode = 'staged_overwrite'
          AND fence_state IN ${LIVE_FENCE_STATE}
          AND dependent_stacks_json IS NOT NULL
      `).all() as Array<{ stacks: string }>;
      return dependent.some((entry) => {
        try {
          const parsed: unknown = JSON.parse(entry.stacks);
          return Array.isArray(parsed) && parsed.includes(stackName);
        } catch {
          return false;
        }
      });
    } catch (err) {
      warnStoreUnreadable(err);
      return false;
    }
  }

  /**
   * The overwrite that owns a volume, or null.
   *
   * An overwrite owns its volume from admission, before the fence exists, until
   * it settles and until its fence is released. Both conditions count: an intent
   * that settled `committed` or `rolled_back` while its release failed still
   * has the workloads stopped with their restart policy pinned to `no`, and a
   * second overwrite admitted then would record that pinned policy as the
   * original.
   */
  liveIntentForVolume(volumeName: string): string | null {
    try {
      const row = recoveryDb().prepare(`
        SELECT id FROM recovery_restore_intents
        WHERE target_mode = 'staged_overwrite'
          AND target_volume = ?
          AND (
            phase NOT IN ('committed','rolled_back','completion_unknown')
            OR fence_state IN ${LIVE_FENCE_STATE}
          )
        LIMIT 1
      `).get(volumeName) as { id: string } | undefined;
      return row?.id ?? null;
    } catch (err) {
      warnStoreUnreadable(err);
      return null;
    }
  }
}

// --- Docker side ------------------------------------------------------------

type ContainerMounts = Array<{ Type?: string; Name?: string; Source?: string; RW?: boolean }>;

interface InspectableContainer {
  inspect(): Promise<{
    Id?: string;
    Name?: string;
    State?: { Running?: boolean };
    HostConfig?: { RestartPolicy?: RestartPolicy };
    Mounts?: ContainerMounts;
    Config?: { Labels?: Record<string, string> };
  }>;
  update(options: { RestartPolicy: RestartPolicy }): Promise<unknown>;
  stop(options?: { t?: number }): Promise<unknown>;
  start(): Promise<unknown>;
}

type FenceDocker = Pick<Docker, 'getContainer'>;

/** A release also lists the volumes, to compare a container with a directory another restore overwrites. */
type ReleaseDocker = FenceDocker & Pick<Docker, 'listVolumes'>;

/** Docker answers 304 for an operation that is already in the asked state. */
function isNotModified(err: unknown): boolean {
  return (err as { statusCode?: number }).statusCode === 304;
}

/**
 * Stop every fenced container and pin its restart policy to `no`.
 *
 * The policy is changed before the stop, so a daemon restart in the middle of
 * the fence cannot bring the container back. A container that is already stopped
 * still gets the policy change, because `docker start` or a daemon restart would
 * otherwise honour `always`.
 */
export async function applyRestoreFence(
  intentId: string,
  docker: FenceDocker,
  members: readonly FenceMember[],
): Promise<void> {
  // Recorded first: every start and deploy from this instant on is refused.
  RestoreFenceStore.getInstance().setFenceState(intentId, 'held');
  // A start that passed its check before that line is still on its way to the
  // daemon. Waiting for it means the stop below finds the container started,
  // instead of the start landing after the stop and on the swap. A start that
  // does not answer in time is not something to stop around: refuse the fence.
  if (!await waitForStartsInFlight()) {
    console.warn('[Recovery] A container start did not answer before the fence was applied; refusing the fence.');
    throw new RecoveryError('fence_unavailable');
  }
  for (const member of members) {
    const container = docker.getContainer(member.containerId) as unknown as InspectableContainer;
    try {
      await container.update({ RestartPolicy: { Name: 'no' } });
      try {
        await container.stop({ t: 30 });
      } catch (err) {
        if (!isNotModified(err)) throw err;
      }
    } catch (err) {
      console.warn(
        '[Recovery] Could not fence container %s:',
        sanitizeForLog(member.containerName),
        errorMessageForLog(err),
      );
      throw new RecoveryError('fence_unavailable');
    }
  }
}

/** Whether a container's mounts reach what a restore overwrites. What cannot be told counts as reaching it. */
async function mountsReachRestore(docker: ReleaseDocker, mounts: ContainerMounts, restore: HoldingRestore): Promise<boolean> {
  if (restore.targetVolume === null) return true;
  if (!isFsTargetKey(restore.targetVolume)) {
    return mounts.some((mount) => mount.Type === 'volume' && mount.Name === restore.targetVolume);
  }
  const { matchContainerToRoot, readOwnMounts, readsHostPath, readVolumeBindSources } = await import('./fsRoots');
  const volumeBinds = mounts.some((mount) => mount.Type === 'volume') ? await readVolumeBindSources(docker) : new Map<string, null>();
  if (!mounts.some((mount) => readsHostPath(mount, volumeBinds))) return false;
  if (!restore.targetPaths) return true;
  const ownMounts = await readOwnMounts().catch(() => 'unreadable' as const);
  if (ownMounts === 'unreadable') return true;
  // `unproven` also covers a container that reaches the directory through a named volume.
  const match = await matchContainerToRoot({ Mounts: mounts }, restore.targetPaths, ownMounts, volumeBinds);
  return match.depends || match.unproven;
}

/**
 * Another unsettled restore that still needs this container stopped, and the
 * restores its mounts were found clear of. A restore's own record decides; one
 * that has none (the container was created after its fence) is compared by what
 * the container mounts.
 */
async function findHolder(
  docker: ReleaseDocker,
  intentId: string,
  container: InspectableContainer,
  containerId: string,
): Promise<{ holderId: string | null; clear: ReadonlySet<string> }> {
  const store = RestoreFenceStore.getInstance();
  const clear = new Set<string>();
  const others = store.otherHoldingRestores(intentId);
  const recorded = others.find((other) => store.memberStanding(other.id, containerId) === 'holds');
  if (recorded) return { holderId: recorded.id, clear };
  const unrecorded = others.filter((other) => store.memberStanding(other.id, containerId) === 'no_record');
  if (unrecorded.length === 0) return { holderId: null, clear };
  const mounts = (await container.inspect()).Mounts ?? [];
  for (const other of unrecorded) {
    if (await mountsReachRestore(docker, mounts, other)) return { holderId: other.id, clear };
    clear.add(other.id);
  }
  return { holderId: null, clear };
}

/**
 * Give one container back: its restart policy, and a start when it was running.
 * While another unsettled restore needs it stopped it gets neither (a policy can
 * start it too, when Docker restarts) and is left to that restore instead, so the
 * last restore that holds a container is the one that starts it.
 *
 * The two Docker calls are registered as one start: a fence that goes up while
 * they run waits for them, and one that went up first is seen by `heldSince`. The
 * member is then left as it is, and the caller, which reads it again, repeats this.
 */
async function releaseMember(
  docker: ReleaseDocker,
  intentId: string,
  containerId: string,
  restart: boolean,
  now: number,
): Promise<void> {
  const store = RestoreFenceStore.getInstance();
  const recorded = store.getMember(intentId, containerId);
  // Another release took this claim over while this one waited for its turn.
  if (!recorded || recorded.releasedAt !== null) return;
  const container = docker.getContainer(containerId) as unknown as InspectableContainer;
  const { holderId, clear } = await findHolder(docker, intentId, container, containerId);
  if (holderId !== null) {
    if (store.handOver(recorded, holderId, restart, now)) {
      console.warn(
        '[Recovery] Container %s stays stopped: restore %s still holds it, and gives it back when it is resolved.',
        sanitizeForLog(recorded.containerName),
        sanitizeForLog(holderId),
      );
    }
    return;
  }
  const heldSince = (): DataRestoreFenceError | null => {
    const holder = store.otherHoldingRestores(intentId).find((other) => {
      const standing = store.memberStanding(other.id, containerId);
      return standing === 'holds' || (standing === 'no_record' && !clear.has(other.id));
    });
    return holder ? new DataRestoreFenceError(holder.targetVolume ?? '', 'recheck') : null;
  };
  const member = store.mergeOpenRecords(recorded, restart, now);
  try {
    await startUnderFence([], async () => {
      // `no` is what a fence sets, so a recorded `no` leaves nothing to put back: the
      // container has it, or this fence never reached it and its own policy stands.
      if (!isPinnedPolicy(member.restartPolicy)) await container.update({ RestartPolicy: member.restartPolicy });
      if (!restart || !member.wasRunning) return;
      try {
        await container.start();
      } catch (err) {
        if (!isNotModified(err)) throw err;
      }
    }, 'container', heldSince);
  } catch (err) {
    if (isDataRestoreFenceError(err)) return;
    throw err;
  }
  store.markMemberReleased(intentId, containerId, now);
}

/** The last release of each container that is still under way. */
const releasesUnderWay = new Map<string, Promise<void>>();

/**
 * Run one release of a container after any other of the same container, so each
 * one reads what the release before it recorded.
 */
async function inTurnFor(containerId: string, release: () => Promise<void>): Promise<void> {
  const run = (releasesUnderWay.get(containerId) ?? Promise.resolve()).then(release);
  const ended = run.catch(() => undefined);
  releasesUnderWay.set(containerId, ended);
  try {
    await run;
  } finally {
    if (releasesUnderWay.get(containerId) === ended) releasesUnderWay.delete(containerId);
  }
}

/**
 * Restore every recorded restart policy. `restart` starts only the containers
 * that were running when the fence was taken; a container that was stopped stays
 * stopped, and its policy is still put back exactly as it was. `nodeId` is the
 * node of the containers, so an error of Docker is logged only as far as it can be shown.
 *
 * A container another unsettled restore still needs stopped is left to that
 * restore (see `releaseMember`). Every release goes through here, so the rule is
 * the same however a restore is settled.
 */
export async function releaseRestoreFence(
  intentId: string,
  docker: ReleaseDocker,
  options: { restart: boolean; nodeId?: number },
  now = Date.now(),
): Promise<void> {
  const store = RestoreFenceStore.getInstance();
  // A release that starts nothing accepts the data as it is, and a container it lets go
  // can run from then on. That is recorded before the first one: until the release ends
  // it reads as unfinished, so it can be sent again and no later step moves the data.
  if (!options.restart) store.setFenceState(intentId, 'release_failed', now);
  const failed = new Set<string>();
  // Read again for each one: another restore may hand a container over meanwhile.
  // The last read and the state below are one synchronous step, so none is missed.
  const next = (): FenceMember | undefined => store.listMembers(intentId)
    .find((member) => member.releasedAt === null && !failed.has(member.containerId));
  for (let member = next(); member; member = next()) {
    try {
      const { containerId } = member;
      await inTurnFor(containerId, () => releaseMember(docker, intentId, containerId, options.restart, now));
    } catch (err) {
      if ((err as { statusCode?: number }).statusCode === 404) {
        // The container is gone (removed or recreated since the fence): there is
        // no policy to restore and nothing to start, and retrying can never
        // succeed, so it must not hold the volume fenced.
        console.warn('[Recovery] Fenced container %s no longer exists; nothing to release.', sanitizeForLog(member.containerName));
        store.markMemberReleased(intentId, member.containerId, now);
        continue;
      }
      failed.add(member.containerId);
      const { containerId } = member;
      const { shownStartError } = await import('../shownRuntimeLabels');
      const shown = options.nodeId === undefined ? err : await shownStartError(options.nodeId, err, async () =>
        (await (docker.getContainer(containerId) as unknown as InspectableContainer).inspect()).Config?.Labels);
      console.warn(
        '[Recovery] Could not release the fence on container %s:',
        sanitizeForLog(member.containerName),
        errorMessageForLog(shown),
      );
    }
  }
  store.setFenceState(intentId, failed.size > 0 ? 'release_failed' : 'released', now);
  if (failed.size > 0) throw new RecoveryError('fence_unavailable');
}

/**
 * Give up a fence that was recorded and has stopped nothing yet, so a release
 * does not act on facts from admission. What another restore handed over in the
 * meantime is stopped, and stays this restore's to release: the fence is then
 * kept for those containers alone.
 */
export function abandonRestoreFence(intentId: string, now = Date.now()): void {
  const store = RestoreFenceStore.getInstance();
  const members = store.listMembers(intentId);
  const owed = members.filter((member) => member.releasedAt === null && store.wasHandedOver(intentId, member.containerId));
  if (owed.length === 0) {
    store.setFenceState(intentId, 'none', now);
    return;
  }
  for (const member of members) {
    if (!owed.includes(member)) store.markMemberReleased(intentId, member.containerId, now);
  }
}

/**
 * Starts that passed the fence check and have not been answered by the daemon,
 * with the time each began. The entries never reject: only the settling matters.
 */
const startsInFlight = new Map<Promise<void>, number>();

/**
 * The longest a fence waits for a start already in flight. A restart includes the
 * container's stop grace period, so this is minutes, not moments.
 */
let startDrainTimeoutMs = 120_000;

/**
 * A start pending this long is a hung daemon call. A fence does not wait for it
 * again (that would make every fence pay the whole cap), and does not go ahead
 * around it either: it refuses at once, because the start may still land.
 */
let hungStartAfterMs = 10 * 60_000;

/** Test seam: shorten the waits so a hung start can be exercised. */
export function setStartDrainTimeoutForTests(ms: number, hungAfterMs = 10 * 60_000): void {
  startDrainTimeoutMs = ms;
  hungStartAfterMs = hungAfterMs;
}

/**
 * Run a start that must not land on a fenced volume.
 *
 * The check and the registration are one synchronous step with the fence write
 * that closes the other side (`setFenceState` is synchronous too), so a start
 * either sees the fence and is refused, or is registered before the fence exists
 * and is waited for by `applyRestoreFence`. There is no third order. It guards the
 * starts Sencho makes of a single container (the start and restart of
 * `DockerController`), the Files & Volumes helper container, and the starts of a
 * fence's own release, which names no volume because its own fence is still up and
 * checks the other restores itself (`releaseMember`). The recovery helper's
 * containers start without it on purpose, and a Compose lifecycle is held by the
 * stack lock and by what it mounts instead (`composeStartFence`).
 *
 * `subject` words the refusal for whichever asked.
 */
export function startUnderFence<T>(
  volumeNames: readonly string[],
  start: () => Promise<T>,
  subject: FenceSubject = 'container',
  /**
   * A refusal to evaluate in the same synchronous step as the registration. The
   * directory match is asynchronous, so it runs before; this re-reads the
   * fenced directories here and refuses one that appeared after the match.
   */
  recheck?: () => DataRestoreFenceError | null,
): Promise<T> {
  const fenced = RestoreFenceStore.getInstance().liveFencedVolumeNames();
  const hit = volumeNames.find((name) => fenced.includes(name));
  if (hit) return Promise.reject(new DataRestoreFenceError(hit, subject));
  const late = recheck?.() ?? null;
  if (late) return Promise.reject(late);
  let run: Promise<T>;
  try {
    run = start();
  } catch (err) {
    return Promise.reject(err);
  }
  const settled = run.then(() => undefined, () => undefined);
  startsInFlight.set(settled, performance.now());
  void settled.then(() => startsInFlight.delete(settled));
  return run;
}

/**
 * Wait until every start that is in flight now has been answered. False means a
 * start was still unanswered when the cap ran out, so the caller cannot treat the
 * containers it observes as settled and must not stop them as if they were.
 *
 * A start that has itself been pending for ten minutes is a hung daemon call. It
 * is not waited for (one hung call must not make every later fence pay the whole
 * cap), but it is not stepped around either: it may still land on the volume, so
 * the answer is false at once, the same as when the cap runs out. The refusal
 * lasts until that call answers or Sencho restarts, and it is not scoped to the
 * volume: a start registers before anyone knows what it mounts.
 */
export async function waitForStartsInFlight(timeoutMs = startDrainTimeoutMs): Promise<boolean> {
  const now = performance.now();
  const hung = [...startsInFlight.values()].filter((startedAt) => now - startedAt >= hungStartAfterMs);
  if (hung.length > 0) {
    // Not volume-scoped: a start registers before anyone knows which volumes it
    // mounts, so any hung start refuses every fence until it answers.
    console.warn('[Recovery] %d container start(s) have been pending for over %d seconds; refusing the fence.', hung.length, Math.round(hungStartAfterMs / 1000));
    return false;
  }
  const pending = [...startsInFlight.keys()];
  if (pending.length === 0) return true;
  let timer: NodeJS.Timeout | undefined;
  const capped = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), timeoutMs);
  });
  try {
    return await Promise.race([Promise.all(pending).then(() => true), capped]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Wait for the work a fence just recorded must not run under: every container
 * start in flight, for a host directory every stack file operation on it (see
 * `waitForFsWorkOn`), and every Compose command that may start a container on the
 * target (see `waitForComposeStartsOn`). Null when all of it has finished;
 * otherwise which kind did not, and the fence is refused.
 */
export async function waitForWorkBeforeFence(
  target: { targetVolume: string | null; targetPaths: FsTargetPaths | null },
): Promise<'start' | 'file_operation' | 'deploy' | null> {
  if (!await waitForStartsInFlight()) return 'start';
  const isDirectory = target.targetVolume !== null && isFsTargetKey(target.targetVolume);
  if (isDirectory && target.targetPaths && !await waitForFsWorkOn(target.targetPaths)) return 'file_operation';
  const { waitForComposeStartsOn } = await import('./composeStartFence');
  if (!await waitForComposeStartsOn(target)) return 'deploy';
  return null;
}

/**
 * Wait until all of `live` has finished. False when the cap ran out first, or at
 * once when one has been running long enough to count as hung.
 */
export async function settledInTime(
  live: ReadonlyArray<{ startedAt: number; done: Promise<void> }>,
  what: string,
  timeoutMs = startDrainTimeoutMs,
): Promise<boolean> {
  if (live.length === 0) return true;
  const now = performance.now();
  if (live.some((entry) => now - entry.startedAt >= hungStartAfterMs)) {
    console.warn('[Recovery] %s has been running for over %d seconds; refusing the fence.', what, Math.round(hungStartAfterMs / 1000));
    return false;
  }
  let timer: NodeJS.Timeout | undefined;
  const capped = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), timeoutMs);
  });
  try {
    return await Promise.race([Promise.all(live.map((entry) => entry.done)).then(() => true), capped]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** A container's mounts compared with the fenced directories. */
export interface MountFenceMatch {
  refusal: DataRestoreFenceError | null;
  /**
   * The refusal for a directory fenced after the match, which was never compared
   * with these mounts. Evaluated at registration, which is synchronous with the
   * fence write, so a fence is either matched or seen here; the caller retries.
   */
  recheck: () => DataRestoreFenceError | null;
}

/**
 * Compare the mounts of a container about to start with every fenced host
 * directory, by the dependency rule: a bind of it, of a path inside it, or of an
 * ancestor that can write it, directly or through a named volume. A read-only
 * ancestor (a monitoring agent) still starts. Docker's volumes are listed only
 * while a directory is fenced.
 */
export async function matchMountsToFencedDirectories(
  docker: Pick<Docker, 'listVolumes'>,
  mounts: readonly ContainerMount[],
  subject: 'container' | 'browse',
): Promise<MountFenceMatch> {
  const { matchContainerToRoot, readOwnMounts, readsHostPath, readVolumeBindSources } = await import('./fsRoots');
  const fsTargets = RestoreFenceStore.getInstance().liveFencedFsTargets();
  // With nothing fenced there is nothing to compare, so the volumes are not
  // listed and each one counts as a directory that could be fenced later.
  const volumeBinds = fsTargets.length > 0 ? await readVolumeBindSources(docker) : 'unreadable';
  const onHostPath = mounts.some((mount) => readsHostPath(mount, volumeBinds));
  const checked = new Set<string>();
  const recheck = (): DataRestoreFenceError | null => {
    if (!onHostPath) return null;
    const unchecked = RestoreFenceStore.getInstance().liveFencedFsTargets().find((target) => !checked.has(target.hostPath));
    return unchecked ? new DataRestoreFenceError(unchecked.hostPath, subject === 'browse' ? 'files_recheck' : 'recheck', 'directory') : null;
  };
  if (fsTargets.length === 0 || !onHostPath) return { refusal: null, recheck };
  // `null` means Sencho is not in a container, so its paths are the host's.
  // Mounts that cannot be read are not that: without them a symlinked or
  // second spelling of the fenced directory cannot be recognised, so a start
  // that reads any host path is refused until they can be read again.
  const ownMounts = await readOwnMounts().catch(() => 'unreadable' as const);
  if (ownMounts === 'unreadable') {
    return { refusal: new DataRestoreFenceError(fsTargets[0].hostPath, 'unproven', 'directory'), recheck };
  }
  for (const target of fsTargets) {
    const match = await matchContainerToRoot({ Mounts: [...mounts] }, target, ownMounts, volumeBinds);
    if (match.depends || match.throughVolume) {
      return { refusal: new DataRestoreFenceError(target.hostPath, subject, 'directory'), recheck };
    }
    // A mount whose relationship to the fenced directory could not be read
    // could be another spelling of it: refused like an unreadable mount table.
    if (match.unproven) {
      return { refusal: new DataRestoreFenceError(target.hostPath, 'unproven', 'directory'), recheck };
    }
    checked.add(target.hostPath);
  }
  return { refusal: null, recheck };
}

/**
 * Start or restart one container unless a volume or a directory it mounts is fenced. Called
 * from `DockerController`, through which every single-container start and
 * restart of the Sencho process passes. The mounts are read only while a fence is live, so
 * the common case costs one query; the registration still happens, because a
 * fence installed a moment later has to find this start.
 */
export async function startContainerUnderFence<T>(
  docker: FenceDocker & Pick<Docker, 'listVolumes'>,
  containerId: string,
  start: () => Promise<T>,
): Promise<T> {
  if (RestoreFenceStore.getInstance().liveFencedVolumeNames().length === 0) return startUnderFence([], start);
  let mounts: ContainerMount[];
  try {
    const inspected = await (docker.getContainer(containerId) as unknown as InspectableContainer).inspect();
    mounts = inspected.Mounts ?? [];
  } catch (err) {
    if ((err as { statusCode?: number }).statusCode === 404) return startUnderFence([], start);
    throw err;
  }
  const names = mounts
    .filter((m) => m.Type === 'volume' && m.Name !== undefined)
    .map((m) => m.Name as string);
  const directories = await matchMountsToFencedDirectories(docker, mounts, 'container');
  if (directories.refusal) throw directories.refusal;
  return startUnderFence(names, start, 'container', directories.recheck);
}

// --- Stack file work under a directory fence --------------------------------

/** How a fenced directory is told apart from another in a `checked` set. */
export function fsTargetMatchKey(target: FsTargetPaths): string {
  return `${target.senchoPath}\0${target.hostPath}`;
}

/** The fenced directories a file operation was compared with and found clear of, and its refusal if it was not. */
export interface FsWorkMatch {
  refusal: DataRestoreFenceError | null;
  checked: ReadonlySet<string>;
}

/** The paths one piece of file work is known by: one, or every spelling a link on the way gives it. */
function spellingsOf(senchoPaths: string | readonly string[]): readonly string[] {
  return typeof senchoPaths === 'string' ? [senchoPaths] : senchoPaths;
}

/**
 * How one piece of file work, known by each of `spellings`, sits relative to a
 * fenced directory: `overlap` when any spelling overlaps it, else `unknown`
 * when any spelling cannot be placed, else `unrelated`.
 */
async function relateSpellingsToFencedDirectory(
  spellings: readonly string[],
  target: FsTargetPaths,
  ownMounts: OwnMounts | 'unreadable',
): Promise<'overlap' | 'unrelated' | 'unknown'> {
  const { relateToFencedDirectory } = await import('./fsRoots');
  let unknown = false;
  for (const spelling of spellings) {
    const relation = await relateToFencedDirectory(spelling, target, ownMounts);
    if (relation === 'overlap') return 'overlap';
    if (relation === 'unknown') unknown = true;
  }
  return unknown ? 'unknown' : 'unrelated';
}

/**
 * Compare a file or directory a stack file operation reads or writes, in
 * Sencho's namespace, with every directory a live overwrite holds, by each
 * spelling either has (see `relateToFencedDirectory`). A file reached through
 * links is passed with every spelling the links give it (`linkSpellings`): a
 * link whose target a restore has just moved aside resolves to nothing, so its
 * own path alone would look unrelated to the directory it points into. An
 * overlap by any spelling is refused, and so is a relationship that cannot be
 * proven. One query when nothing is fenced.
 */
export async function matchFsWorkToFences(senchoPaths: string | readonly string[]): Promise<FsWorkMatch> {
  const targets = RestoreFenceStore.getInstance().liveFencedFsTargets();
  const checked = new Set<string>();
  if (targets.length === 0) return { refusal: null, checked };
  const { readOwnMounts } = await import('./fsRoots');
  const ownMounts = await readOwnMounts().catch(() => 'unreadable' as const);
  const spellings = spellingsOf(senchoPaths);
  for (const target of targets) {
    const relation = await relateSpellingsToFencedDirectory(spellings, target, ownMounts);
    if (relation === 'overlap') return { refusal: new DataRestoreFenceError(target.hostPath, 'browse', 'directory'), checked };
    if (relation === 'unknown') return { refusal: new DataRestoreFenceError(target.hostPath, 'unproven', 'directory'), checked };
    checked.add(fsTargetMatchKey(target));
  }
  return { refusal: null, checked };
}

/** A stack file operation admitted against the directory fences, held until it has finished. */
export interface FsWorkLease {
  /**
   * The refusal for a directory fenced since this work was admitted that it has
   * not been proven clear of, or null. Synchronous: work that does more than one
   * step (the items of a bulk operation, an upload after its body arrived) asks
   * before each one, so a fence waiting for it does not wait for the rest.
   */
  recheck(): DataRestoreFenceError | null;
  /**
   * How to cut this work off instead of waiting for it, or null when it must be
   * waited for. A read, or an upload still receiving its body, writes nothing
   * the restore replaces, so a fence ends it at once rather than letting a slow
   * client hold the restore off; a write already under way is waited for.
   */
  setAbort(abort: (() => void) | null): void;
  /** The work has finished. Idempotent. */
  release(): void;
}

interface FsWorkEntry {
  /** Every spelling the work was matched by, so a fence's drain compares the same ones. */
  senchoPaths: readonly string[];
  startedAt: number;
  /** Fenced directories this work is proven clear of; a fence's drain adds to it. */
  checked: Set<string>;
  abort: (() => void) | null;
  done: Promise<void>;
}

/** Stack file operations admitted and not finished. */
const fsWorkInFlight = new Set<FsWorkEntry>();

function uncheckedFsFence(checked: ReadonlySet<string>): DataRestoreFenceError | null {
  const unchecked = RestoreFenceStore.getInstance().liveFencedFsTargets()
    .find((target) => !checked.has(fsTargetMatchKey(target)));
  return unchecked ? new DataRestoreFenceError(unchecked.hostPath, 'files_recheck', 'directory') : null;
}

/**
 * Admit a stack file operation that `matchFsWorkToFences` cleared, or refuse it.
 *
 * The check and the registration are one synchronous step, as for a container
 * start, and the fence write that closes the other side is synchronous too: the
 * work either sees a directory fenced after its match and is refused, or is
 * registered before the fence exists and is waited for by `waitForFsWorkOn`.
 */
export function admitFsWork(
  senchoPaths: string | readonly string[],
  checked: ReadonlySet<string>,
  abort: (() => void) | null = null,
): FsWorkLease | DataRestoreFenceError {
  const late = uncheckedFsFence(checked);
  if (late) return late;
  let settle: () => void = () => undefined;
  const entry: FsWorkEntry = {
    senchoPaths: spellingsOf(senchoPaths),
    startedAt: performance.now(),
    checked: new Set(checked),
    abort,
    done: new Promise<void>((resolve) => { settle = resolve; }),
  };
  fsWorkInFlight.add(entry);
  return {
    recheck: () => (fsWorkInFlight.has(entry) ? uncheckedFsFence(entry.checked) : null),
    setAbort: (next) => { entry.abort = next; },
    release: () => {
      if (!fsWorkInFlight.delete(entry)) return;
      settle();
    },
  };
}

/** Test seam: how many stack file operations are admitted and unfinished. */
export function fsWorkInFlightCountForTests(): number {
  return fsWorkInFlight.size;
}

/**
 * Wait until every stack file operation that overlaps `target`, or whose
 * relationship to it cannot be proven, has finished. One that can be cut off
 * (a read, an upload still receiving its body) is cut off instead, and one
 * whose cut-off fails is waited for. Called after the fence on
 * `target` is recorded, so no operation can be admitted on it from then on and
 * the set looked at here is complete. An operation proven clear of it is marked
 * so, and its rechecks pass. False means one was still running when the cap ran
 * out, or has been running long enough to count as hung: the fence is refused
 * rather than taken under work that may still write.
 */
export async function waitForFsWorkOn(target: FsTargetPaths, timeoutMs = startDrainTimeoutMs): Promise<boolean> {
  const entries = [...fsWorkInFlight];
  if (entries.length === 0) return true;
  const { readOwnMounts } = await import('./fsRoots');
  const ownMounts = await readOwnMounts().catch(() => 'unreadable' as const);
  const key = fsTargetMatchKey(target);
  const pending: FsWorkEntry[] = [];
  for (const entry of entries) {
    if (!fsWorkInFlight.has(entry)) continue;
    if (await relateSpellingsToFencedDirectory(entry.senchoPaths, target, ownMounts) === 'unrelated') entry.checked.add(key);
    else pending.push(entry);
  }
  // Work that writes nothing yet is cut off, not waited for: a client that reads
  // slowly, or sends an upload slowly, cannot hold the restore off that way.
  // One whose cut-off failed is waited for like a write.
  const cutOff = new Set<FsWorkEntry>();
  for (const entry of pending) {
    const abort = entry.abort;
    if (!abort || !fsWorkInFlight.has(entry)) continue;
    try {
      abort();
      cutOff.add(entry);
    } catch (err) {
      console.warn('[Recovery] Could not cut off a file operation on the directory:', errorMessageForLog(err));
    }
  }
  const live = pending.filter((entry) => fsWorkInFlight.has(entry) && !cutOff.has(entry));
  return settledInTime(live, 'A file operation on the directory', timeoutMs);
}

/**
 * The stack and project names to record for a container. The stack is resolved
 * from the Compose project label through the same map the recovery routes use,
 * and the container's own project label is kept because a caller can key the
 * workload by either spelling.
 */
export function fenceIdentityFor(
  container: { Labels?: Record<string, string> },
  projectToStack: ReadonlyMap<string, string>,
  _knownStackNames: readonly string[],
): { stackName: string | null; projectName: string | null } {
  const projectName = container.Labels?.['com.docker.compose.project'] ?? null;
  if (!projectName) return { stackName: null, projectName: null };
  // Only a resolved project is ownership evidence. A raw directory-name
  // fallback can attribute an explicit-named stack's alias to another project.
  const stackName = projectToStack.get(projectName) ?? null;
  return { stackName, projectName };
}
