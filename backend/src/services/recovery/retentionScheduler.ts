import { NodeRegistry } from '../NodeRegistry';
import { NotificationService } from '../NotificationService';
import { errorMessageForLog } from '../../utils/safeLog';
import { RecoveryOperationStore } from './operations';
import { RecoveryEngineService, sha256Digest } from './operationRunner';
import { buildRetentionPlan } from './retentionPlan';
import { latestRetentionOccurrence, previousRetentionOccurrence } from './retentionCron';
import { RetentionSettingsStore, toRetentionPolicy } from './retentionSettings';
import { SchedulerStateStore } from './schedulerState';
import { TERMINAL_OPERATION_STATES, type RecoveryOperation } from './types';

/**
 * The scheduled retention run.
 *
 * It only decides *when* to run. The plan is the same `buildRetentionPlan` an
 * administrator previews, and the run goes through the same
 * `admitRetentionExecute` gate as the manual one, with the plan digest and a
 * deterministic idempotency key per slot. That is what keeps the preview, the
 * manual run and the schedule on one decision.
 *
 * Off by default. With `enabled=false` it keeps its slot position current and
 * starts nothing. When enabled it runs at most once per cron occurrence, never
 * catches up a window it missed, and never starts a second run while one is in
 * flight.
 */

/** How often the scheduler looks at the cron. Missed windows are reported, not replayed. */
export const RETENTION_SCHEDULER_TICK_MS = 60_000;
/** A slot observed later than this is skipped and reported, not run late. */
export const RETENTION_SCHEDULER_LATE_GRACE_MS = 5 * 60_000;
/** A real run is awaited to a terminal state, but never forever. */
export const RETENTION_SCHEDULER_RUN_TIMEOUT_MS = 60 * 60 * 1000;
const TERMINAL_POLL_MS = 1_000;

export type RetentionSchedulerAlert = (
  level: 'warning' | 'error',
  message: string,
  nodeId: number,
) => Promise<unknown>;

interface RetentionSchedulerEngine {
  admitRetentionExecute(input: {
    actor: string;
    idempotencyKey: string;
    requestDigest: string;
    transport: 'local';
    planDigest: string;
  }): Promise<{ operation: RecoveryOperation; replayed: boolean }>;
}

export class RecoveryRetentionScheduler {
  private static instance: RecoveryRetentionScheduler;

  private intervalId: ReturnType<typeof setInterval> | null = null;
  private running = false;
  private staleLockAlerts = new Set<string>();
  private engineOverride: RetentionSchedulerEngine | null = null;
  private alertOverride: RetentionSchedulerAlert | null = null;
  private terminalWaiterOverride: ((operationId: string) => Promise<RecoveryOperation | null>) | null = null;

  static getInstance(): RecoveryRetentionScheduler {
    if (!RecoveryRetentionScheduler.instance) {
      RecoveryRetentionScheduler.instance = new RecoveryRetentionScheduler();
    }
    return RecoveryRetentionScheduler.instance;
  }

  start(): void {
    if (this.intervalId !== null) return;
    this.intervalId = setInterval(() => {
      void this.tick().catch((err: unknown) => {
        console.error('[Recovery] Retention scheduler tick failed:', errorMessageForLog(err));
      });
    }, RETENTION_SCHEDULER_TICK_MS);
    this.intervalId.unref?.();
    void this.tick().catch((err: unknown) => {
      console.error('[Recovery] Retention scheduler first tick failed:', errorMessageForLog(err));
    });
    console.log('[Recovery] Retention scheduler started');
  }

  stop(): void {
    if (this.intervalId !== null) {
      clearInterval(this.intervalId);
      this.intervalId = null;
    }
  }

  /** Test seams. */
  setEngineForTests(engine: RetentionSchedulerEngine | null): void {
    this.engineOverride = engine;
  }

  setAlertForTests(alert: RetentionSchedulerAlert | null): void {
    this.alertOverride = alert;
  }

  setTerminalWaiterForTests(waiter: ((operationId: string) => Promise<RecoveryOperation | null>) | null): void {
    this.terminalWaiterOverride = waiter;
  }

  resetForTests(): void {
    this.stop();
    this.running = false;
    this.staleLockAlerts.clear();
    this.engineOverride = null;
    this.alertOverride = null;
    this.terminalWaiterOverride = null;
  }

  isRunningForTests(): boolean {
    return this.running;
  }

  /** One look at the schedule. `now` is injectable so tests are deterministic. */
  async tick(now: number = Date.now()): Promise<void> {
    let settingsRead: ReturnType<RetentionSettingsStore['read']>;
    try {
      settingsRead = RetentionSettingsStore.getInstance().read();
    } catch (err) {
      console.error('[Recovery] Retention scheduler could not read settings:', errorMessageForLog(err));
      return;
    }
    const settings = settingsRead.settings;
    const stateStore = SchedulerStateStore.getInstance();
    const latest = latestRetentionOccurrence(settings.cron, now);
    if (latest === null) return;

    // The run deletes from this instance's own repository, so it goes to this
    // machine's engine whichever node is the default.
    const nodeId = NodeRegistry.getInstance().getLocalNodeId();
    if (nodeId === null) return;

    if (!settings.enabled) {
      // Keep the slot position current while off, so turning the schedule on
      // later does not report the disabled period as a window it missed.
      const state = stateStore.read();
      if (state.lastSlot === null || state.lastSlot < latest) stateStore.claimSlot(latest, now);
      return;
    }

    this.alertStaleLocks(nodeId);

    const state = stateStore.read();
    if (state.lastSlot === null) {
      // First observation of this schedule: wait for the next occurrence rather
      // than starting one for a slot nobody was watching.
      stateStore.claimSlot(latest, now);
      return;
    }
    if (latest <= state.lastSlot) return;

    const previous = previousRetentionOccurrence(settings.cron, latest);
    const skippedWindow = previous === null || previous > state.lastSlot;
    // A slot observed later than the grace period is a missed window even when
    // it is the only one: the process was not there when it should have run, and
    // a late catch-up is exactly what the schedule must not do. Keep the
    // multi-window check above that shape so a longer outage still reports once.
    const outsideGrace = now - latest > RETENTION_SCHEDULER_LATE_GRACE_MS;
    if (skippedWindow || outsideGrace) {
      stateStore.record({
        lastSlot: latest,
        lastRunAt: now,
        lastOutcome: 'missed_window',
        lastMessage: 'The most recent scheduled retention window was missed or observed outside the allowed grace period; it was skipped, not replayed.',
      }, now);
      this.alert('warning', 'A scheduled retention window was missed or observed outside the allowed grace period. It was skipped, not replayed.', nodeId);
      return;
    }

    if (this.running) {
      // One run at a time. The slot is marked handled so the run that finishes
      // first does not make the scheduler start a second one for the same slot.
      stateStore.record({
        lastSlot: latest,
        lastRunAt: now,
        lastOutcome: 'already_running',
        lastMessage: 'A retention run was already in flight; this slot was not started again.',
      }, now);
      return;
    }

    let plan;
    try {
      plan = buildRetentionPlan({ now, policy: toRetentionPolicy(settings.policy) });
    } catch (err) {
      const message = 'The scheduled retention plan could not be built.';
      stateStore.record({ lastSlot: latest, lastRunAt: now, lastOutcome: 'failed', lastMessage: message }, now);
      this.alert('error', `${message} ${errorMessageForLog(err)}`.trim(), nodeId);
      return;
    }

    if (plan.summary.remove === 0) {
      stateStore.record({
        lastSlot: latest,
        lastRunAt: now,
        lastOutcome: 'nothing_to_do',
        lastMessage: 'Nothing to remove at this scheduled slot; no operation was created.',
      }, now);
      return;
    }

    // A node whose engine is still settling its boot has the slot still due:
    // start nothing and let the next tick try again, instead of recording a
    // failure for a run this process was never ready to start.
    if (!this.engineOverride) {
      const engine = RecoveryEngineService.getInstance(nodeId);
      if (!engine.isReady() || engine.isSettlingAtBoot()) return;
    }

    const slotIso = new Date(latest).toISOString();
    const idempotencyKey = `retention-scheduler:${slotIso}`;
    this.running = true;
    // Claim the slot before the first await: a restart from here on must not run
    // this same slot again.
    stateStore.claimSlot(latest, now);
    try {
      const engine = this.engineOverride ?? RecoveryEngineService.getInstance(nodeId);
      const admitted = await engine.admitRetentionExecute({
        actor: 'system:retention-scheduler',
        idempotencyKey,
        transport: 'local',
        planDigest: plan.digest,
        requestDigest: sha256Digest(['retention_scheduler', slotIso, plan.digest]),
      });
      const settled = await this.waitForTerminal(admitted.operation.id);
      this.recordOperationOutcome(settled, nodeId);
    } catch (err) {
      const message = 'The scheduled retention run could not be started.';
      stateStore.record({ lastRunAt: Date.now(), lastOutcome: 'failed', lastMessage: message }, Date.now());
      this.alert('error', `${message} ${errorMessageForLog(err)}`.trim(), nodeId);
    } finally {
      this.running = false;
    }
  }

  /** Wait for the operation row to reach a terminal state, bounded in time. */
  private async waitForTerminal(operationId: string): Promise<RecoveryOperation | null> {
    if (this.terminalWaiterOverride) return this.terminalWaiterOverride(operationId);
    const store = RecoveryOperationStore.getInstance();
    const deadline = Date.now() + RETENTION_SCHEDULER_RUN_TIMEOUT_MS;
    for (;;) {
      const operation = store.get(operationId);
      if (operation && TERMINAL_OPERATION_STATES.some((state) => state === operation.state)) return operation;
      if (Date.now() >= deadline) return operation;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, TERMINAL_POLL_MS);
        timer.unref?.();
      });
    }
  }

  private recordOperationOutcome(operation: RecoveryOperation | null, nodeId: number): void {
    const stateStore = SchedulerStateStore.getInstance();
    const now = Date.now();
    if (!operation) {
      const message = 'The scheduled retention run could not be found after admission.';
      stateStore.record({ lastRunAt: now, lastOutcome: 'completion_unknown', lastMessage: message }, now);
      this.alert('error', message, nodeId);
      return;
    }
    switch (operation.state) {
      case 'succeeded':
        stateStore.record({
          lastRunAt: operation.completedAt ?? now,
          lastOutcome: 'succeeded',
          lastMessage: 'The scheduled retention run completed successfully.',
        }, now);
        return;
      case 'partial': {
        const message = 'The scheduled retention run finished partially; some approved snapshots remain.';
        stateStore.record({ lastRunAt: operation.completedAt ?? now, lastOutcome: 'partial', lastMessage: message }, now);
        this.alert('warning', message, nodeId);
        return;
      }
      case 'failed': {
        const message = `The scheduled retention run failed${operation.errorClass ? ` (${operation.errorClass})` : ''}.`;
        stateStore.record({ lastRunAt: operation.completedAt ?? now, lastOutcome: 'failed', lastMessage: message }, now);
        this.alert('error', message, nodeId);
        return;
      }
      case 'cancelled':
        stateStore.record({
          lastRunAt: operation.completedAt ?? now,
          lastOutcome: 'cancelled',
          lastMessage: 'The scheduled retention run was cancelled.',
        }, now);
        return;
      case 'completion_unknown': {
        const message = 'The scheduled retention run ended with an unknown outcome; review the repository before the next run.';
        stateStore.record({ lastRunAt: operation.completedAt ?? now, lastOutcome: 'completion_unknown', lastMessage: message }, now);
        this.alert('error', message, nodeId);
        return;
      }
      default: {
        // Still queued or running at the bound: the operation keeps running, but
        // the scheduler records that it could not observe an ending.
        const message = 'The scheduled retention run did not reach a terminal state within the wait bound.';
        stateStore.record({ lastRunAt: now, lastOutcome: 'completion_unknown', lastMessage: message }, now);
        this.alert('error', message, nodeId);
      }
    }
  }

  /** A stale lock needs a person's review; alert once per lock, not every tick. */
  private alertStaleLocks(nodeId: number): void {
    let locks;
    try {
      locks = RecoveryOperationStore.getInstance().listLocks();
    } catch (err) {
      console.error('[Recovery] Retention scheduler could not read locks:', errorMessageForLog(err));
      return;
    }
    for (const lock of locks) {
      if (lock.staleSince === null) continue;
      const key = `${lock.scope}:${lock.resourceKey}:${lock.ownerOperationId}`;
      if (this.staleLockAlerts.has(key)) continue;
      this.staleLockAlerts.add(key);
      this.alert(
        'warning',
        `A ${lock.scope} recovery lock on ${lock.resourceKey} is stale and needs review before retention can run.`,
        nodeId,
      );
    }
  }

  private alert(level: 'warning' | 'error', message: string, nodeId: number): void {
    const send = this.alertOverride
      ?? ((alertLevel, alertMessage, alertNodeId) => NotificationService.getInstance().dispatchAlert(
        alertLevel,
        'system',
        alertMessage,
        { actor: 'system:retention-scheduler', nodeId: alertNodeId },
      ));
    void Promise.resolve(send(level, message, nodeId)).catch((err: unknown) => {
      console.error('[Recovery] Retention scheduler alert failed:', errorMessageForLog(err));
    });
  }
}

/** The scheduler is a singleton like the other background services. */
export function getRecoveryRetentionScheduler(): RecoveryRetentionScheduler {
  return RecoveryRetentionScheduler.getInstance();
}
