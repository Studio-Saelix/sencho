import { recoveryDb } from './recoveryDb';

/**
 * The scheduler's durable position: the last scheduled slot it handled, when it
 * last acted, and how that ended.
 *
 * It is one row. Writing the slot before a run starts is what makes a restart
 * safe: a process that dies mid-run does not run the same slot again, and the
 * missed-window check compares against a slot that really was claimed.
 */

export type SchedulerOutcome =
  | 'succeeded'
  | 'partial'
  | 'failed'
  | 'cancelled'
  | 'completion_unknown'
  | 'nothing_to_do'
  | 'already_running'
  | 'missed_window';

export interface SchedulerState {
  /** Epoch milliseconds (UTC) of the most recent cron occurrence handled. */
  lastSlot: number | null;
  lastRunAt: number | null;
  lastOutcome: SchedulerOutcome | null;
  lastMessage: string | null;
  updatedAt: number;
}

export interface SchedulerStatePatch {
  lastSlot?: number | null;
  lastRunAt?: number | null;
  lastOutcome?: SchedulerOutcome | null;
  lastMessage?: string | null;
}

interface SchedulerStateRow {
  id: number;
  last_slot: number | null;
  last_run_at: number | null;
  last_outcome: string | null;
  last_message: string | null;
  updated_at: number;
}

const EMPTY_STATE: SchedulerState = {
  lastSlot: null,
  lastRunAt: null,
  lastOutcome: null,
  lastMessage: null,
  updatedAt: 0,
};

const OUTCOMES: ReadonlySet<string> = new Set([
  'succeeded', 'partial', 'failed', 'cancelled', 'completion_unknown',
  'nothing_to_do', 'already_running', 'missed_window',
]);

function rowToState(row: SchedulerStateRow): SchedulerState {
  return {
    lastSlot: row.last_slot,
    lastRunAt: row.last_run_at,
    lastOutcome: row.last_outcome !== null && OUTCOMES.has(row.last_outcome)
      ? row.last_outcome as SchedulerOutcome
      : null,
    lastMessage: row.last_message,
    updatedAt: row.updated_at,
  };
}

export class SchedulerStateStore {
  private static instance: SchedulerStateStore;

  static getInstance(): SchedulerStateStore {
    if (!SchedulerStateStore.instance) SchedulerStateStore.instance = new SchedulerStateStore();
    return SchedulerStateStore.instance;
  }

  read(): SchedulerState {
    const row = recoveryDb().prepare(
      'SELECT * FROM recovery_scheduler_state WHERE id = 1',
    ).get() as SchedulerStateRow | undefined;
    return row ? rowToState(row) : { ...EMPTY_STATE };
  }

  /**
   * Claim a slot before starting its run, so a restart cannot run it twice. Only
   * the slot and the timestamp move; the last outcome stays readable until this
   * run settles.
   */
  claimSlot(slot: number, now = Date.now()): SchedulerState {
    this.write({ lastSlot: slot }, now);
    return this.read();
  }

  /** Record how the most recent action ended, without moving the claimed slot. */
  record(patch: SchedulerStatePatch, now = Date.now()): SchedulerState {
    this.write(patch, now);
    return this.read();
  }

  /** Test seam: drop the row. */
  clear(): void {
    recoveryDb().prepare('DELETE FROM recovery_scheduler_state WHERE id = 1').run();
  }

  private write(patch: SchedulerStatePatch, now: number): void {
    const current = this.read();
    recoveryDb().prepare(`
      INSERT INTO recovery_scheduler_state
        (id, last_slot, last_run_at, last_outcome, last_message, updated_at)
      VALUES (1, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        last_slot = excluded.last_slot,
        last_run_at = excluded.last_run_at,
        last_outcome = excluded.last_outcome,
        last_message = excluded.last_message,
        updated_at = excluded.updated_at
    `).run(
      patch.lastSlot !== undefined ? patch.lastSlot : current.lastSlot,
      patch.lastRunAt !== undefined ? patch.lastRunAt : current.lastRunAt,
      patch.lastOutcome !== undefined ? patch.lastOutcome : current.lastOutcome,
      patch.lastMessage !== undefined ? patch.lastMessage : current.lastMessage,
      now,
    );
  }
}

/** Test seam: forget the singleton between test databases. */
export function resetSchedulerStateStoreForTests(): void {
  delete (SchedulerStateStore as unknown as { instance?: SchedulerStateStore }).instance;
}
