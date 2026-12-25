import type Database from 'better-sqlite3';
import fs from 'fs';
import path from 'path';
import { ENDPOINT_PROVIDER_DIR } from '../helpers/endpointProviderReplace';
import { GitStackScope, readRegularFile, type EntryNode } from './gitStackScope';
import { mebibytes, requestCompaction, roomForCopy } from './databaseCompaction';
import { isRecord } from './gitops/json';

/**
 * The one-time step that replaces the stored Compose message of a Git stack
 * with a fixed sentence.
 *
 * The entry stays: its time, stack, kind and outcome are what the history is
 * for. Only text a Compose command can have produced is replaced, so a sentence
 * Sencho wrote itself is left alone wherever the stored shape tells the two
 * apart.
 */
export const REMOVED_COMPOSE_MESSAGE = 'The Compose message for this entry is no longer stored.';

/** `system_state` key: when the stored entries were rewritten (ISO time). */
export const ENTRIES_MARKER = 'git_stack_messages_removed';
/** `system_state` key: when the operation files were rewritten (ISO time). */
export const FILES_MARKER = 'git_stack_message_files_removed';
/** `system_state` key: present while an entry names a stack here that has no readable folder, so nothing can place it. */
export const PLACED_PENDING = 'git_stack_messages_placed_pending';

/** Sentences Sencho writes where a Compose message can also stand. */
const FIXED_FAILURE = /^(?:Server restarted during execution$|Skipped ".*": another operation \(|Stack ".*" not found$|Node for webhook ".*" was not found$)/;

/**
 * What Sencho writes in front of a Compose message on a Git or GitOps entry.
 * Everything after the earliest one is the message.
 */
const GIT_MESSAGE_PREFIXES = [
  'but the deploy failed: ',
  'but deploy failed: ',
  'Candidate validation failed: ',
  'Compose validation failed: ',
  'Validation failed: ',
  'without recovery coverage: ',
  'did not complete cleanly: ',
  'a follow-up step failed: ',
] as const;
/** What stands in front of a reason an operator typed. */
const SUSPENSION_REASON = 'Reconciliation is suspended: ';
/**
 * How a rollout hold starts when the deploy it waited for failed. An operator
 * can type the same words, so this applies only to a hold Sencho placed.
 */
const FAILED_DEPLOY_HOLD = /^(?:The rollout could not advance(?: after a restart)?: )?Deploy to node \d+ failed: /;
const HOLD_ALERT = /^GitOps rollout paused for (?:Blueprint ".*?"|[^\s:]+): /;

/** Scheduled actions that run Compose. The others report Docker, scan or backup errors. */
const COMPOSE_TASK_ACTIONS = ['auto_start', 'auto_stop', 'auto_down', 'auto_backup'] as const;
const DISABLED_TASK_SUFFIX = /\. Cron expression "[^\n]*" is no longer valid; task has been disabled\.$/;
const TASK_FAILURE = /^(Scheduled task "([\s\S]*?)" \(([a-z_]+)\) failed: )([\s\S]*)$/;

/** The lines Sencho itself starts in the report of a scheduled update. */
const UPDATE_REPORT_LINE = /^(?:Stack "([^"]*)"( failed)?: |Node ".*" \(id=(\d+)\)( results)?:|Selector: stack-label=|No stacks currently match label ")/;

function withoutMessage(text: string, prefixLength: number): string {
  return text.slice(0, prefixLength) + REMOVED_COMPOSE_MESSAGE;
}

/**
 * Replace what follows a known Git failure prefix. Text without one is returned
 * as it is, and so is the reason an operator gave for a suspension.
 */
function removeGitMessage(text: string): string {
  let end = -1;
  let start = Infinity;
  for (const prefix of GIT_MESSAGE_PREFIXES) {
    const at = text.indexOf(prefix);
    if (at < 0 || at >= start) continue;
    start = at;
    end = at + prefix.length;
  }
  const suspension = text.indexOf(SUSPENSION_REASON);
  if (end < 0 || (suspension >= 0 && suspension < start)) return text;
  return withoutMessage(text, end);
}

/** Replace the deploy message a rollout hold carries. Any other hold reason is returned as it is. */
function removeHoldMessage(text: string): string {
  const failed = FAILED_DEPLOY_HOLD.exec(text);
  return failed ? withoutMessage(text, failed[0].length) : text;
}

function removeHoldAlertMessage(text: string): string {
  const alert = HOLD_ALERT.exec(text);
  return alert ? alert[0] + removeHoldMessage(text.slice(alert[0].length)) : text;
}

/** Replace a whole failure message, unless Sencho wrote it itself. */
function removeFailure(text: string): string {
  return FIXED_FAILURE.test(text) ? text : REMOVED_COMPOSE_MESSAGE;
}

function removeTaskFailure(text: string): string {
  const disabled = DISABLED_TASK_SUFFIX.exec(text);
  return disabled ? `${REMOVED_COMPOSE_MESSAGE}${disabled[0].slice(1)}` : removeFailure(text);
}

/** What an entry about a stack reads afterwards. One with nothing to remove needs no judging. */
function ifFromGit(scope: GitStackScope, node: EntryNode, stackName: string, text: string, next: string): string {
  return next !== text && scope.judge(node, stackName) ? next : text;
}

/** Rewrite the failed stacks of a scheduled update report, one report line (and what it wraps onto) at a time. */
function removeFromUpdateReport(text: string, taskNode: EntryNode, scope: GitStackScope): string {
  const kept: string[] = [];
  let node = taskNode;
  let dropping = false;
  for (const line of text.split('\n')) {
    const start = UPDATE_REPORT_LINE.exec(line);
    if (start) {
      dropping = false;
      if (start[4]) node = Number(start[3]);
      const message = line.slice(start[0].length);
      if (start[2] && ifFromGit(scope, node, start[1], message, removeFailure(message)) !== message) {
        kept.push(start[0] + REMOVED_COMPOSE_MESSAGE);
        dropping = true;
        continue;
      }
    }
    if (!dropping) kept.push(line);
  }
  return kept.join('\n');
}

interface TextRow { id: number | string; text: string }

/** Write back the rows whose text changed. `table` and `column` are literals of this file. */
function rewrite<Row extends TextRow>(
  db: Database.Database,
  table: string,
  column: string,
  rows: Row[],
  next: (row: Row) => string,
  key = 'id',
): number {
  const update = db.prepare(`UPDATE ${table} SET ${column} = ? WHERE ${key} = ?`);
  let changed = 0;
  for (const row of rows) {
    const text = next(row);
    if (text === row.text) continue;
    update.run(text, row.id);
    changed += 1;
  }
  return changed;
}

function rewriteJsonField(
  raw: string,
  field: string,
  next: (text: string, record: Record<string, unknown>) => string,
): string {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    console.warn('[GitStackMessages] Left an unreadable GitOps payload as it is');
    return raw;
  }
  if (!isRecord(value)) return raw;
  const text = value[field];
  if (typeof text !== 'string') return raw;
  const replaced = next(text, value);
  return replaced === text ? raw : JSON.stringify({ ...value, [field]: replaced });
}

/** Holds that no longer have a history entry are told apart by who placed them. */
function placedByOperator(actor: string | null): boolean {
  return actor !== null && !actor.startsWith('system:');
}

/** Whether an operator placed a hold, by its recorded origin. A hold on a single target carries none. */
function isOperatorHold(hold: Record<string, unknown>, actor: string | null): boolean {
  return typeof hold.pauseOrigin === 'string' ? hold.pauseOrigin === 'operator' : placedByOperator(actor);
}

function removeFromHolds(db: Database.Database): number {
  const holds = (column: string, stage: string) => db.prepare(
    `SELECT id, operation_id, actor, ${column} AS text FROM gitops_history WHERE stage = ?`,
  ).all(stage) as Array<TextRow & { operation_id: string; actor: string | null }>;
  const operatorByOperation = new Map<string, boolean>();
  const next = (row: TextRow & { operation_id: string; actor: string | null }) => rewriteJsonField(
    row.text, 'pauseReason',
    (text, hold) => {
      const operator = isOperatorHold(hold, row.actor);
      operatorByOperation.set(row.operation_id, operator);
      return operator ? text : removeHoldMessage(text);
    },
  );
  const byOperator = (operationId: unknown, actor: string | null) => (
    (typeof operationId === 'string' ? operatorByOperation.get(operationId) : undefined) ?? placedByOperator(actor));
  const history = rewrite(db, 'gitops_history', 'after_json', holds('after_json', 'rollout_paused'), next);
  // Clearing a hold records what it said, under an operation of its own.
  const cleared = rewrite(db, 'gitops_history', 'before_json', holds('before_json', 'rollout_unpaused'), next);
  const current = rewrite(db, 'gitops_applications', 'pause_reason',
    db.prepare("SELECT id, pause_reason AS text FROM gitops_applications WHERE pause_reason IS NOT NULL AND pause_origin != 'operator'")
      .all() as TextRow[],
    row => removeHoldMessage(row.text));
  const waiting = rewriteOutbox(db, (text, event) => (
    event.stage === 'rollout_paused' && !byOperator(event.operationId, typeof event.actor === 'string' ? event.actor : null)
      ? removeHoldMessage(text) : text));
  const alerts = rewrite(db, 'notification_history', 'message',
    (db.prepare(`SELECT id, message AS text, gitops_operation_id, actor_username FROM notification_history
      WHERE category = 'gitops_rollout_paused'`)
      .all() as Array<TextRow & { gitops_operation_id: string | null; actor_username: string | null }>)
      .filter(row => !byOperator(row.gitops_operation_id, row.actor_username)),
    row => removeHoldAlertMessage(row.text));
  return history + cleared + current + waiting + alerts;
}

/** Rows still waiting here become notifications later in this start. */
function rewriteOutbox(db: Database.Database, next: (text: string, event: Record<string, unknown>) => string): number {
  return rewrite(db, 'gitops_settled_outbox', 'payload_json',
    db.prepare('SELECT settled_history_id AS id, payload_json AS text FROM gitops_settled_outbox').all() as TextRow[],
    row => rewriteJsonField(row.text, 'reason', next),
    'settled_history_id');
}

function removeFromGitResults(db: Database.Database): number {
  const history = rewrite(db, 'gitops_history', 'after_json',
    db.prepare("SELECT id, after_json AS text FROM gitops_history WHERE stage = 'source_reconcile_settled'").all() as TextRow[],
    row => rewriteJsonField(row.text, 'reason', text => removeGitMessage(text)));
  // An event that names a stage is a decision, such as a hold, and not a result.
  const waiting = rewriteOutbox(db, (text, event) => (event.stage === undefined ? removeGitMessage(text) : text));
  const alerts = rewrite(db, 'notification_history', 'message',
    db.prepare("SELECT id, message AS text FROM notification_history WHERE category LIKE 'git\\_%' ESCAPE '\\'").all() as TextRow[],
    row => removeGitMessage(row.text));
  return history + waiting + alerts;
}

function removeFromBlueprints(db: Database.Database, scope: GitStackScope): number {
  const deployments = rewrite(
    db, 'blueprint_deployments', 'last_error',
    (db.prepare(`SELECT id, last_error AS text, blueprint_id, node_id FROM blueprint_deployments
      WHERE last_error IS NOT NULL AND last_error != '' AND status != 'name_conflict'`)
      .all() as Array<TextRow & { blueprint_id: number; node_id: number }>).filter(row => scope.hasBlueprint(row.blueprint_id, row.node_id)),
    row => (row.text.startsWith('withdraw failed: ')
      ? withoutMessage(row.text, 'withdraw failed: '.length)
      : removeFailure(row.text)),
  );
  const alerts = rewrite(
    db, 'notification_history', 'message',
    (db.prepare(`SELECT id, message AS text, stack_name FROM notification_history
      WHERE category = 'blueprint_drift_correction_failed' AND stack_name IS NOT NULL`)
      .all() as Array<TextRow & { stack_name: string }>).filter(row => scope.blueprintNames.has(row.stack_name)),
    (row) => {
      const at = row.text.indexOf(' failed: ');
      return at < 0 ? row.text : withoutMessage(row.text, at + ' failed: '.length);
    },
  );
  return deployments + alerts;
}

function removeFromStackActions(db: Database.Database, scope: GitStackScope, until: number): number {
  const alerts = rewrite(
    db, 'notification_history', 'message',
    db.prepare(`SELECT id, message AS text, stack_name FROM notification_history
      WHERE category = 'deploy_failure' AND stack_name IS NOT NULL AND timestamp <= ?`)
      .all(until) as Array<TextRow & { stack_name: string }>,
    row => ifFromGit(scope, 'local', row.stack_name, row.text, removeFailure(row.text)),
  );
  return alerts + removeFromWebhookRuns(db, scope, until);
}

interface WebhookRun extends TextRow {
  action: string; executed_at: number; duration_ms: number | null;
  node_id: number | null; stack_name: string; updated_at: number;
}

/**
 * A run does not say which stack it ran on. The webhook does, unless it was
 * edited since: then the run counts as one of a Git stack when there is any.
 */
function removeFromWebhookRuns(db: Database.Database, scope: GitStackScope, until: number): number {
  const runs = db.prepare(`SELECT e.id, e.error AS text, e.action, e.executed_at, e.duration_ms, w.node_id, w.stack_name, w.updated_at
    FROM webhook_executions e JOIN webhooks w ON w.id = e.webhook_id
    WHERE e.status = 'failure' AND e.error IS NOT NULL AND e.executed_at <= ?`).all(until) as WebhookRun[];
  return rewrite(db, 'webhook_executions', 'error', runs, (run) => {
    // What a pull says in front of the message is only ever written for a Git stack.
    if (run.action === 'git-pull') return removeGitMessage(run.text);
    const edited = run.updated_at >= run.executed_at - (run.duration_ms ?? 0);
    if (edited) return scope.countsUnplaced ? removeFailure(run.text) : run.text;
    return ifFromGit(scope, run.node_id || null, run.stack_name, run.text, removeFailure(run.text));
  });
}

function removeFromMeshRedeploys(db: Database.Database, scope: GitStackScope, until: number): number {
  return rewrite(
    db, 'audit_log', 'summary',
    db.prepare(`SELECT id, summary AS text, node_id FROM audit_log
      WHERE path LIKE '/api/mesh/nodes/%/redeploy' AND summary LIKE 'Sencho Mesh: redeploy failed for %' AND timestamp <= ?`)
      .all(until) as Array<TextRow & { node_id: number | null }>,
    (row) => {
      const match = /^Sencho Mesh: redeploy failed for ([^:\s]+): /.exec(row.text);
      return match ? ifFromGit(scope, row.node_id, match[1], row.text, withoutMessage(row.text, match[0].length)) : row.text;
    },
  );
}

interface Task {
  id: number; name: string; action: string; target_type: string; target_id: string | null; node_id: number | null;
  last_error: string | null; last_run_at: number | null;
}
interface TaskAlert extends TextRow { stack_name: string | null; timestamp: number }
interface TaskTarget { action: string; target_id: string | null; node: EntryNode }

/** How long after a run ended its alert can carry its time. */
const ALERT_DELAY_MS = 60_000;

/**
 * What a scheduled task targeted at a given time.
 *
 * A run does not say which stack it ran on. The task does, unless it was edited
 * since, which only the audit log shows. For an edited task, the alert of the
 * same failure still names the stack and the action.
 */
class TaskHistory {
  readonly tasks: Task[];
  readonly alerts: TaskAlert[];
  private readonly alertsByTaskName = new Map<string, Array<{ action: string; stackName: string | null; timestamp: number }>>();
  private readonly lastEdit = new Map<number, number>();
  private readonly auditSince: number;

  constructor(db: Database.Database, readonly until: number) {
    this.tasks = db.prepare('SELECT id, name, action, target_type, target_id, node_id, last_error, last_run_at FROM scheduled_tasks')
      .all() as Task[];
    this.alerts = db.prepare(`SELECT id, message AS text, stack_name, timestamp FROM notification_history
      WHERE category = 'system' AND message LIKE 'Scheduled task "%' AND timestamp <= ?`).all(until) as TaskAlert[];
    for (const alert of this.alerts) {
      const match = TASK_FAILURE.exec(alert.text);
      if (!match) continue;
      const named = this.alertsByTaskName.get(match[2]) ?? [];
      named.push({ action: match[3], stackName: alert.stack_name, timestamp: alert.timestamp });
      this.alertsByTaskName.set(match[2], named);
    }
    this.auditSince = (db.prepare('SELECT MIN(timestamp) FROM audit_log').pluck().get() as number | null) ?? Infinity;
    const edits = db.prepare(`SELECT path, MAX(timestamp) AS at FROM audit_log
      WHERE method = 'PUT' AND status_code BETWEEN 200 AND 299 AND path LIKE '/api/scheduled-tasks/%' GROUP BY path`)
      .all() as Array<{ path: string; at: number }>;
    for (const edit of edits) {
      const id = Number(/^\/api\/scheduled-tasks\/(\d+)\/?$/.exec(edit.path)?.[1]);
      this.lastEdit.set(id, Math.max(edit.at, this.lastEdit.get(id) ?? 0));
    }
  }

  /** Also true when the audit log does not reach back that far. */
  mayBeEditedSince(task: Task, at: number): boolean {
    return at < this.auditSince || (this.lastEdit.get(task.id) ?? 0) >= at;
  }

  /**
   * The targets of a run, or `null` when nothing stored says what they were. A
   * task on a container has none: a container can share the name of a stack.
   */
  targetsOf(task: Task, startedAt: number, endedAt: number): TaskTarget[] | null {
    if (task.target_type === 'container') return [];
    if (!this.mayBeEditedSince(task, startedAt)) return [{ action: task.action, target_id: task.target_id, node: task.node_id }];
    const named = (this.alertsByTaskName.get(task.name) ?? [])
      .filter(alert => alert.timestamp >= startedAt && alert.timestamp <= endedAt + ALERT_DELAY_MS)
      .map(alert => ({ action: alert.action, target_id: alert.stackName, node: 'any' as const }));
    return named.length > 0 ? named : null;
  }

  /** The targets an alert can be about: it names the stack and the action, and its task knows the node. */
  targetsOfAlert(alert: TaskAlert, name: string, action: string): TaskTarget[] {
    const owners = this.tasks.filter(t => t.name === name && t.action === action && t.target_id === alert.stack_name
      && (t.target_type === 'container' || !this.mayBeEditedSince(t, alert.timestamp - ALERT_DELAY_MS)));
    return owners.length > 0
      ? owners.filter(t => t.target_type !== 'container').map(t => ({ action, target_id: t.target_id, node: t.node_id }))
      : [{ action, target_id: alert.stack_name, node: 'any' }];
  }
}

function removeFromTaskText(text: string, target: TaskTarget, scope: GitStackScope): string {
  if (target.action === 'update') return removeFromUpdateReport(text, target.node, scope);
  if (!(COMPOSE_TASK_ACTIONS as readonly string[]).includes(target.action)) return text;
  return target.target_id !== null ? ifFromGit(scope, target.node, target.target_id, text, removeTaskFailure(text)) : text;
}

function removeFromTaskFailure(text: string, targets: TaskTarget[] | null, scope: GitStackScope): string {
  if (targets !== null) return targets.reduce((kept, target) => removeFromTaskText(kept, target, scope), text);
  // Nothing says which stack or action this was. A report names its stacks; any
  // other text counts as the message of a Git stack when there is any.
  if (UPDATE_REPORT_LINE.test(text)) return removeFromUpdateReport(text, 'any', scope);
  return scope.countsUnplaced ? removeTaskFailure(text) : text;
}

interface TaskRun { id: number; task_id: number; started_at: number; completed_at: number | null; error: string | null; output: string | null }

function removeFromTaskRuns(db: Database.Database, scope: GitStackScope, history: TaskHistory): number {
  const tasks = new Map(history.tasks.map(task => [task.id, task]));
  const errors: Array<TextRow & { targets: TaskTarget[] | null }> = [];
  const outputs: Array<TextRow & { node: EntryNode }> = [];
  const runs = db.prepare('SELECT id, task_id, started_at, completed_at, error, output FROM scheduled_task_runs WHERE started_at <= ?')
    .all(history.until) as TaskRun[];
  for (const run of runs) {
    const task = tasks.get(run.task_id);
    if (!task) continue;
    if (run.error !== null) {
      errors.push({ id: run.id, text: run.error, targets: history.targetsOf(task, run.started_at, run.completed_at ?? run.started_at) });
    }
    // Only a report of an update has lines to replace, whatever the task does today.
    if (run.output !== null) {
      outputs.push({ id: run.id, text: run.output, node: history.mayBeEditedSince(task, run.started_at) ? 'any' : task.node_id });
    }
  }
  return rewrite(db, 'scheduled_task_runs', 'error', errors, row => removeFromTaskFailure(row.text, row.targets, scope))
    + rewrite(db, 'scheduled_task_runs', 'output', outputs, row => removeFromUpdateReport(row.text, row.node, scope));
}

/** The last error of a task is the one of its last run, when that is still there. */
function removeFromLatestTaskErrors(db: Database.Database, scope: GitStackScope, history: TaskHistory): number {
  const lastRuns = new Map((db.prepare(
    'SELECT task_id, MAX(started_at) AS started_at, completed_at FROM scheduled_task_runs GROUP BY task_id',
  ).all() as Array<Pick<TaskRun, 'task_id' | 'started_at' | 'completed_at'>>).map(run => [run.task_id, run]));
  const latest = history.tasks.flatMap((task) => {
    if (task.last_error === null) return [];
    const startedAt = lastRuns.get(task.id)?.started_at ?? task.last_run_at ?? 0;
    const endedAt = lastRuns.get(task.id)?.completed_at ?? task.last_run_at ?? startedAt;
    if (startedAt > history.until) return [];
    return [{ id: task.id, text: task.last_error, targets: history.targetsOf(task, startedAt, endedAt) }];
  });
  return rewrite(db, 'scheduled_tasks', 'last_error', latest, row => removeFromTaskFailure(row.text, row.targets, scope));
}

function removeFromTaskAlerts(db: Database.Database, scope: GitStackScope, history: TaskHistory): number {
  return rewrite(db, 'notification_history', 'message', history.alerts, (alert) => {
    const match = TASK_FAILURE.exec(alert.text);
    if (!match) return alert.text;
    const [, prefix, name, action, failure] = match;
    return prefix + removeFromTaskFailure(failure, history.targetsOfAlert(alert, name, action), scope);
  });
}

function removeFromScheduledTasks(db: Database.Database, scope: GitStackScope, until: number): number {
  const history = new TaskHistory(db, until);
  return removeFromTaskRuns(db, scope, history)
    + removeFromLatestTaskErrors(db, scope, history)
    + removeFromTaskAlerts(db, scope, history);
}

function readState(db: Database.Database, key: string): string | null {
  const row = db.prepare('SELECT value FROM system_state WHERE key = ?').get(key) as { value: string } | undefined;
  return row?.value ?? null;
}

function writeState(db: Database.Database, key: string): void {
  db.prepare('INSERT OR REPLACE INTO system_state (key, value) VALUES (?, ?)').run(key, new Date().toISOString());
}

/** Record whether entries are left that could not be judged. Writes only on a change: most later starts find what the last one left. */
function writePending(db: Database.Database, scope: GitStackScope): void {
  const pending = readState(db, PLACED_PENDING) !== null;
  if (scope.unjudged.size > 0 && !pending) {
    writeState(db, PLACED_PENDING);
    console.warn(`[GitStackMessages] No readable folder here for ${scope.unjudged.size} of the stacks with stored failures. Later starts look for them again.`);
  }
  if (scope.unjudged.size === 0 && pending) db.prepare('DELETE FROM system_state WHERE key = ?').run(PLACED_PENDING);
}

/**
 * Rewrite the stored entries, once.
 *
 * The marker commits with the rows, so an interrupted run leaves neither and
 * the next start does the whole step again, and an entry written after it is
 * never looked at. While an entry names a stack that has no readable folder
 * here, every start looks again for the stacks another instance placed, and for
 * nothing else, among the entries stored before the first run.
 */
function removeStoredMessages(db: Database.Database, scope: GitStackScope, firstRunAt: number | null): void {
  const changed = db.transaction(() => {
    const until = firstRunAt ?? Infinity;
    let count = removeFromStackActions(db, scope, until)
      + removeFromMeshRedeploys(db, scope, until)
      + removeFromScheduledTasks(db, scope, until);
    if (firstRunAt === null) {
      count += removeFromGitResults(db) + removeFromHolds(db) + removeFromBlueprints(db, scope);
      writeState(db, ENTRIES_MARKER);
    }
    writePending(db, scope);
    // An entry deleted earlier can still have its text in the file.
    if (count > 0 || (firstRunAt === null && !scope.empty)) requestCompaction(db);
    return count;
  })();
  if (changed > 0) console.log(`[GitStackMessages] Replaced the Compose message on ${changed} stored entries`);
}

/** The first run, before which nothing is served. Without room for it Sencho does not start, so the error says what to do. */
function removeStoredMessagesFirst(db: Database.Database, scope: GitStackScope): void {
  try {
    removeStoredMessages(db, scope, null);
  } catch (error) {
    if ((error as { code?: string }).code !== 'SQLITE_FULL') throw error;
    throw new Error(`The disk of ${path.dirname(db.name)} is full. Sencho was replacing the stored Docker Compose messages of stacks from Git and `
      + `needs up to ${mebibytes(roomForCopy(db))} MiB of free space there. Nothing was changed. Free that space and start Sencho again.`, { cause: error });
  }
}

/** Work a later start can finish must not keep Sencho from starting. */
function attemptAgain(work: () => void): void {
  try {
    work();
  } catch (error) {
    console.warn('[GitStackMessages] Could not finish; the next start tries again:', (error as { code?: string }).code ?? 'unknown');
  }
}

/** The stack directory an operation on Sencho's own containers ran in. */
function operationFolders(record: Record<string, unknown>): string[] {
  const folders: string[] = [];
  if (typeof record.workingDir === 'string') folders.push(path.resolve(record.workingDir));
  if (typeof record.composeFilePath === 'string') folders.push(path.resolve(path.dirname(record.composeFilePath)));
  return folders;
}

/** That directory and the Compose project, by name. */
function operationStacks(record: Record<string, unknown>): string[] {
  const names: unknown[] = [record.project, ...operationFolders(record).map(folder => path.basename(folder))];
  if (isRecord(record.endpointProvider)) names.push(record.endpointProvider.project);
  return names.filter((name): name is string => typeof name === 'string' && name.length > 0);
}

const REPLACE_FAILURE = /^Replacing the Docker endpoint "[^"]*" (?:failed|did not start): /;

function removeOperationMessages(record: Record<string, unknown>): Record<string, unknown> {
  const next = { ...record };
  if (typeof next.failureDetail === 'string') {
    next.failureDetail = withoutMessage(next.failureDetail, REPLACE_FAILURE.exec(next.failureDetail)?.[0].length ?? 0);
  }
  if (typeof next.error === 'string') next.error = REMOVED_COMPOSE_MESSAGE;
  if (isRecord(next.rollback) && typeof next.rollback.error === 'string') {
    next.rollback = { ...next.rollback, error: REMOVED_COMPOSE_MESSAGE };
  }
  return next;
}

function listDirectory(directory: string): string[] {
  try {
    return fs.readdirSync(directory);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return [];
    throw error;
  }
}

/** A file this step may rewrite: one last written before `until`. */
function readIfOlder(file: string, until: number): string | null {
  return readRegularFile(file, stat => stat.mtimeMs <= until);
}

function readRecord(file: string, until: number): Record<string, unknown> | null {
  const raw = readIfOlder(file, until);
  if (raw === null) return null;
  try {
    const value: unknown = JSON.parse(raw);
    return isRecord(value) ? value : null;
  } catch {
    console.warn('[GitStackMessages] Left an unreadable operation record as it is');
    return null;
  }
}

function replaceFile(file: string, content: string): void {
  const temporary = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, content, { mode: 0o600 });
  fs.renameSync(temporary, file);
}

/**
 * Rewrite the records of updates to Sencho's own containers, when Sencho's own
 * Compose project is a Git stack. Each file stands alone, so one that cannot be
 * read or written does not keep the others. Returns whether nothing is left.
 */
function removeFromOperationFiles(dataDir: string, scope: GitStackScope, until: number): boolean {
  let complete = true;
  const attempt = (name: string, work: () => void) => {
    try {
      work();
    } catch (error) {
      complete = false;
      console.warn(`[GitStackMessages] Could not rewrite ${name}; the next start tries again:`, (error as NodeJS.ErrnoException).code ?? 'unknown');
    }
  };
  const ofGitStack = (record: Record<string, unknown>) => {
    const known = operationStacks(record).some(name => scope.has('local', name));
    if (!known && operationFolders(record).some(folder => scope.missesFolder(folder))) complete = false;
    return known;
  };
  const rewriteRecord = (file: string) => attempt(path.basename(file), () => {
    const record = readRecord(file, until);
    if (record && ofGitStack(record)) replaceFile(file, JSON.stringify(removeOperationMessages(record)));
  });

  rewriteRecord(path.join(dataDir, 'image-operation-current.json'));
  const operations = path.join(dataDir, 'image-operations');
  attempt('image-operations', () => listDirectory(operations).filter(name => name.endsWith('.json'))
    .forEach(name => rewriteRecord(path.join(operations, name))));
  const helpers = path.join(dataDir, ENDPOINT_PROVIDER_DIR);
  attempt(ENDPOINT_PROVIDER_DIR, () => listDirectory(helpers).forEach(id => attempt('plan.json', () => {
    const plan = readRecord(path.join(helpers, id, 'plan.json'), until);
    if (!plan || !ofGitStack(plan)) return;
    attempt('outcome.json', () => {
      const file = path.join(helpers, id, 'outcome.json');
      const outcome = readRecord(file, until);
      if (outcome) replaceFile(file, JSON.stringify(removeOperationMessages(outcome)));
    });
    attempt('helper.log', () => {
      const file = path.join(helpers, id, 'helper.log');
      if (readIfOlder(file, until) !== null) replaceFile(file, `${REMOVED_COMPOSE_MESSAGE}\n`);
    });
  })));
  return complete;
}

/**
 * Run the one-time step. Called while the database opens, before anything reads
 * the entries or turns a waiting GitOps event into a notification.
 *
 * The files follow the entries and have their own marker: they cannot join the
 * transaction. What is left of either is tried again on the next start, and then
 * only on what is older than the first run. Only the first run of the entries
 * can keep Sencho from starting.
 */
export function removeStoredGitStackMessages(db: Database.Database, dataDir: string): void {
  const firstRun = readState(db, ENTRIES_MARKER);
  const entriesDone = firstRun !== null && readState(db, PLACED_PENDING) === null;
  const filesDone = readState(db, FILES_MARKER) !== null;
  if (entriesDone && filesDone) return;

  const firstRunAt = firstRun === null ? null : Date.parse(firstRun);
  const until = firstRunAt ?? Infinity;
  const scope = new GitStackScope(db, until);
  if (firstRunAt === null) removeStoredMessagesFirst(db, scope);
  else if (!entriesDone) attemptAgain(() => removeStoredMessages(db, new GitStackScope(db, until, true), firstRunAt));
  if (!filesDone) attemptAgain(() => { if (removeFromOperationFiles(dataDir, scope, until)) writeState(db, FILES_MARKER); });
}
