import type Database from 'better-sqlite3';
import fs from 'fs';
import path from 'path';
import { BLUEPRINT_MARKER_FILENAME, parseBlueprintMarker } from '../helpers/blueprintMarker';
import { ENDPOINT_PROVIDER_DIR } from '../helpers/endpointProviderReplace';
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
/** `system_state` key: present while the database file still has to be compacted. */
export const COMPACT_PENDING = 'git_stack_messages_compact_pending';

/** Sentences Sencho writes where a Compose message can also stand. */
const FIXED_FAILURE = /^(?:Skipped ".*": another operation \(|Stack ".*" not found$|Node for webhook ".*" was not found$)/;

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
/**
 * How a rollout hold starts when the deploy it waited for failed. Anchored,
 * because the same field also holds what an operator typed.
 */
const FAILED_DEPLOY_HOLD = /^(?:The rollout could not advance(?: after a restart)?: )?Deploy to node \d+ failed: /;
const HOLD_ALERT = /^GitOps rollout paused for (?:Blueprint ".*?"|[^\s:]+): /;

/** Scheduled actions that run Compose. The others report Docker, scan or backup errors. */
const COMPOSE_TASK_ACTIONS = ['auto_start', 'auto_stop', 'auto_down', 'auto_backup'] as const;
const DISABLED_TASK_SUFFIX = /\. Cron expression "[^\n]*" is no longer valid; task has been disabled\.$/;
const TASK_FAILURE = /^(Scheduled task "([\s\S]*?)" \((auto_start|auto_stop|auto_down|auto_backup|update)\) failed: )([\s\S]*)$/;

/** The lines Sencho itself starts in the report of a scheduled update. */
const UPDATE_REPORT_LINE = /^(?:Stack "([^"]*)"( failed)?: |Node ".*" \(id=(\d+)\)( results)?:|Selector: stack-label=|No stacks currently match label ")/;

function withoutMessage(text: string, prefixLength: number): string {
  return text.slice(0, prefixLength) + REMOVED_COMPOSE_MESSAGE;
}

/** Replace what follows a known Git failure prefix. Text without one is returned as it is. */
function removeGitMessage(text: string): string {
  let end = -1;
  let start = Infinity;
  for (const prefix of GIT_MESSAGE_PREFIXES) {
    const at = text.indexOf(prefix);
    if (at < 0 || at >= start) continue;
    start = at;
    end = at + prefix.length;
  }
  return end < 0 ? text : withoutMessage(text, end);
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

/**
 * The Git stacks this instance can name from what it stores.
 *
 * A remote node keeps its own sources, so a stack there is known here only
 * through a Git-backed Blueprint this instance places on it or a webhook that
 * pulls its source. Sharing a name with a local Git stack proves nothing.
 */
class GitStackScope {
  private readonly local = new Set<string>();
  private readonly remote = new Set<string>();
  readonly blueprintIds = new Set<number>();
  readonly blueprintNames = new Set<string>();
  private readonly remoteNodeIds: Set<number>;
  private readonly defaultNodeId: number | null;

  constructor(private readonly db: Database.Database) {
    const nodes = db.prepare('SELECT id, type, compose_dir, is_default FROM nodes').all() as Array<{
      id: number; type: string; compose_dir: string | null; is_default: number;
    }>;
    this.remoteNodeIds = new Set(nodes.filter(n => n.type === 'remote').map(n => n.id));
    this.defaultNodeId = nodes.find(n => n.is_default === 1)?.id ?? null;
    this.readLocalStacks();
    this.readBlueprints();
    this.readPullWebhooks();
    for (const node of nodes) {
      if (node.type !== 'remote') this.readBlueprintMarkers(node.compose_dir || process.env.COMPOSE_DIR || '/app/compose');
    }
  }

  /** `null` means the default node, as a webhook without a node resolves. */
  has(nodeId: number | null, stackName: string): boolean {
    const id = nodeId ?? this.defaultNodeId;
    return id !== null && this.remoteNodeIds.has(id)
      ? this.remote.has(`${id}\0${stackName}`)
      : this.local.has(stackName);
  }

  hasLocal(stackName: string | null): boolean {
    return stackName !== null && this.local.has(stackName);
  }

  private add(nodeId: number | null, stackName: string): void {
    const id = nodeId ?? this.defaultNodeId;
    if (id !== null && this.remoteNodeIds.has(id)) this.remote.add(`${id}\0${stackName}`);
    else this.local.add(stackName);
  }

  private readLocalStacks(): void {
    const rows = this.db.prepare(`
      SELECT stack_name AS name FROM stack_git_sources
      UNION SELECT stack_name FROM gitops_applications WHERE target_mode = 'direct'
      UNION SELECT configured_source_stack_name FROM gitops_applications WHERE configured_repo_url IS NOT NULL
      UNION SELECT stack_name FROM gitops_history WHERE target_mode = 'direct'
      UNION SELECT stack_name FROM gitops_create_checkpoints
      UNION SELECT stack_name FROM git_provider_endpoints
      UNION SELECT stack_name FROM notification_history WHERE category LIKE 'git\\_%' ESCAPE '\\'
    `).all() as Array<{ name: string | null }>;
    for (const { name } of rows) if (name) this.local.add(name);
  }

  private readBlueprints(): void {
    const ids = this.db.prepare(`
      SELECT blueprint_id AS id FROM gitops_applications WHERE target_mode = 'blueprint'
      UNION SELECT blueprint_id FROM gitops_history WHERE target_mode = 'blueprint'
    `).all() as Array<{ id: number | null }>;
    const names = this.db.prepare(`
      SELECT name FROM blueprints WHERE id = ?
      UNION SELECT deploy_stack_name FROM gitops_intent_revisions WHERE blueprint_id = ?
    `);
    const nodes = this.db.prepare(`
      SELECT node_id AS id FROM blueprint_deployments WHERE blueprint_id = ?
      UNION SELECT t.node_id FROM gitops_target_current t
        JOIN gitops_applications a ON a.id = t.application_id WHERE a.blueprint_id = ?
    `);
    for (const { id } of ids) {
      if (id === null) continue;
      this.blueprintIds.add(id);
      const nodeIds = nodes.all(id, id) as Array<{ id: number }>;
      for (const { name } of names.all(id, id) as Array<{ name: string }>) {
        this.blueprintNames.add(name);
        for (const node of nodeIds) this.add(node.id, name);
      }
    }
  }

  private readPullWebhooks(): void {
    const rows = this.db.prepare("SELECT node_id, stack_name FROM webhooks WHERE action = 'git-pull'")
      .all() as Array<{ node_id: number | null; stack_name: string }>;
    for (const row of rows) this.add(row.node_id || null, row.stack_name);
  }

  /** A stack another instance placed here from Git: only its marker file says so, by naming the application. */
  private readBlueprintMarkers(composeDir: string): void {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(composeDir, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        console.warn('[GitStackMessages] Could not list the compose directory:', (error as NodeJS.ErrnoException).code);
      }
      return;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const content = readMarker(path.join(composeDir, entry.name, BLUEPRINT_MARKER_FILENAME));
      if (content !== null && parseBlueprintMarker(content)?.applicationId) this.local.add(entry.name);
    }
  }
}

const MAX_MARKER_BYTES = 64 * 1024;

/**
 * Read a regular file that passes `accept`, or `null`. The check and the read
 * use one open handle, so both see the same file. A link is not followed, and
 * opening a pipe does not wait for a writer.
 */
function readRegularFile(file: string, accept: (stat: fs.Stats) => boolean): string | null {
  let handle: number;
  try {
    handle = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ELOOP') return null;
    throw error;
  }
  try {
    const stat = fs.fstatSync(handle);
    return stat.isFile() && accept(stat) ? fs.readFileSync(handle, 'utf8') : null;
  } finally {
    fs.closeSync(handle);
  }
}

function readMarker(file: string): string | null {
  try {
    return readRegularFile(file, stat => stat.size <= MAX_MARKER_BYTES);
  } catch (error) {
    console.warn('[GitStackMessages] Could not read a Blueprint marker:', (error as NodeJS.ErrnoException).code);
    return null;
  }
}

/** Rewrite the failed stacks of a scheduled update report, one report line (and what it wraps onto) at a time. */
function removeFromUpdateReport(text: string, taskNodeId: number | null, scope: GitStackScope): string {
  const kept: string[] = [];
  let nodeId = taskNodeId;
  let dropping = false;
  for (const line of text.split('\n')) {
    const start = UPDATE_REPORT_LINE.exec(line);
    if (start) {
      dropping = false;
      if (start[4]) nodeId = Number(start[3]);
      const message = line.slice(start[0].length);
      if (start[2] && scope.has(nodeId, start[1]) && !FIXED_FAILURE.test(message)) {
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

function rewriteJsonField(raw: string, field: string, next: (text: string) => string): string {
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
  const replaced = next(text);
  return replaced === text ? raw : JSON.stringify({ ...value, [field]: replaced });
}

function removeFromGitOps(db: Database.Database): number {
  const history = (column: string, stage: string) => db.prepare(
    `SELECT id, ${column} AS text FROM gitops_history WHERE stage = ?`,
  ).all(stage) as TextRow[];
  const holdReason = (row: TextRow) => rewriteJsonField(row.text, 'pauseReason', removeHoldMessage);
  const changed = [
    rewrite(db, 'gitops_history', 'after_json', history('after_json', 'source_reconcile_settled'),
      row => rewriteJsonField(row.text, 'reason', removeGitMessage)),
    rewrite(db, 'gitops_history', 'after_json', history('after_json', 'rollout_paused'), holdReason),
    // Clearing a hold records what it said.
    rewrite(db, 'gitops_history', 'before_json', history('before_json', 'rollout_unpaused'), holdReason),
    rewrite(db, 'gitops_applications', 'pause_reason',
      db.prepare('SELECT id, pause_reason AS text FROM gitops_applications WHERE pause_reason IS NOT NULL').all() as TextRow[],
      row => removeHoldMessage(row.text)),
    // Rows still waiting here become notifications later in this start.
    rewrite(db, 'gitops_settled_outbox', 'payload_json',
      db.prepare('SELECT settled_history_id AS id, payload_json AS text FROM gitops_settled_outbox').all() as TextRow[],
      row => rewriteJsonField(row.text, 'reason', text => removeHoldMessage(removeGitMessage(text))),
      'settled_history_id'),
    rewrite(db, 'notification_history', 'message',
      db.prepare("SELECT id, message AS text FROM notification_history WHERE category LIKE 'git\\_%' ESCAPE '\\'").all() as TextRow[],
      row => removeGitMessage(row.text)),
    rewrite(db, 'notification_history', 'message',
      db.prepare("SELECT id, message AS text FROM notification_history WHERE category = 'gitops_rollout_paused'").all() as TextRow[],
      row => removeHoldAlertMessage(row.text)),
  ];
  return changed.reduce((total, rows) => total + rows, 0);
}

function removeFromBlueprints(db: Database.Database, scope: GitStackScope): number {
  const deployments = rewrite(
    db, 'blueprint_deployments', 'last_error',
    (db.prepare(`SELECT id, last_error AS text, blueprint_id FROM blueprint_deployments
      WHERE last_error IS NOT NULL AND last_error != '' AND status != 'name_conflict'`)
      .all() as Array<TextRow & { blueprint_id: number }>).filter(row => scope.blueprintIds.has(row.blueprint_id)),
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

function removeFromStackActions(db: Database.Database, scope: GitStackScope): number {
  const alerts = rewrite(
    db, 'notification_history', 'message',
    (db.prepare("SELECT id, message AS text, stack_name FROM notification_history WHERE category = 'deploy_failure'")
      .all() as Array<TextRow & { stack_name: string | null }>).filter(row => scope.hasLocal(row.stack_name)),
    row => removeFailure(row.text),
  );
  const webhooks = rewrite(
    db, 'webhook_executions', 'error',
    (db.prepare(`SELECT e.id, e.error AS text, e.action, w.node_id, w.stack_name
      FROM webhook_executions e JOIN webhooks w ON w.id = e.webhook_id
      WHERE e.status = 'failure' AND e.error IS NOT NULL`)
      .all() as Array<TextRow & { action: string; node_id: number | null; stack_name: string }>)
      .filter(row => scope.has(row.node_id || null, row.stack_name)),
    row => (row.action === 'git-pull' ? removeGitMessage(row.text) : removeFailure(row.text)),
  );
  return alerts + webhooks;
}

function removeFromMeshRedeploys(db: Database.Database, scope: GitStackScope): number {
  return rewrite(
    db, 'audit_log', 'summary',
    db.prepare(`SELECT id, summary AS text, node_id FROM audit_log
      WHERE path LIKE '/api/mesh/nodes/%/redeploy' AND summary LIKE 'Sencho Mesh: redeploy failed for %'`)
      .all() as Array<TextRow & { node_id: number | null }>,
    (row) => {
      const match = /^Sencho Mesh: redeploy failed for ([^:\s]+): /.exec(row.text);
      return match && scope.has(row.node_id, match[1]) ? withoutMessage(row.text, match[0].length) : row.text;
    },
  );
}

interface TaskTarget { name: string; action: string; target_id: string | null; node_id: number | null }

function removeFromTaskText(text: string, task: Omit<TaskTarget, 'name'>, scope: GitStackScope): string {
  if (task.action === 'update') return removeFromUpdateReport(text, task.node_id, scope);
  if (!(COMPOSE_TASK_ACTIONS as readonly string[]).includes(task.action)) return text;
  return task.target_id !== null && scope.has(task.node_id, task.target_id) ? removeTaskFailure(text) : text;
}

function removeFromTaskAlerts(db: Database.Database, scope: GitStackScope, tasks: TaskTarget[]): number {
  return rewrite(
    db, 'notification_history', 'message',
    db.prepare(`SELECT id, message AS text, stack_name FROM notification_history
      WHERE category = 'system' AND message LIKE 'Scheduled task "%'`).all() as Array<TextRow & { stack_name: string | null }>,
    (row) => {
      const match = TASK_FAILURE.exec(row.text);
      if (!match) return row.text;
      const [, prefix, name, action, failure] = match;
      // The entry names the stack but not the node, which only its task knows.
      // Without the task it can only be read as this node's own stack.
      const owners = tasks.filter(t => t.name === name && t.action === action && t.target_id === row.stack_name);
      const targets = owners.length > 0 ? owners : [{ action, target_id: row.stack_name, node_id: null }];
      return prefix + targets.reduce((text, target) => removeFromTaskText(text, target, scope), failure);
    },
  );
}

function removeFromScheduledTasks(db: Database.Database, scope: GitStackScope): number {
  const tasks = db.prepare(`SELECT id, last_error AS text, name, action, target_id, node_id FROM scheduled_tasks
    WHERE target_type != 'container'`).all() as Array<Omit<TextRow, 'text'> & { text: string | null } & TaskTarget>;
  const latest = rewrite(
    db, 'scheduled_tasks', 'last_error',
    tasks.filter((task): task is TextRow & TaskTarget => task.text !== null),
    row => removeFromTaskText(row.text, row, scope),
  );
  let runs = 0;
  for (const column of ['error', 'output'] as const) {
    runs += rewrite(
      db, 'scheduled_task_runs', column,
      db.prepare(`SELECT r.id, r.${column} AS text, t.name, t.action, t.target_id, t.node_id
        FROM scheduled_task_runs r JOIN scheduled_tasks t ON t.id = r.task_id
        WHERE t.target_type != 'container' AND r.${column} IS NOT NULL ${column === 'output' ? "AND t.action = 'update'" : ''}`)
        .all() as Array<TextRow & TaskTarget>,
      row => removeFromTaskText(row.text, row, scope),
    );
  }
  return latest + runs + removeFromTaskAlerts(db, scope, tasks);
}

function readState(db: Database.Database, key: string): string | null {
  const row = db.prepare('SELECT value FROM system_state WHERE key = ?').get(key) as { value: string } | undefined;
  return row?.value ?? null;
}

function writeState(db: Database.Database, key: string): void {
  db.prepare('INSERT OR REPLACE INTO system_state (key, value) VALUES (?, ?)').run(key, new Date().toISOString());
}

/**
 * Rewrite the stored entries, once.
 *
 * The marker commits with the rows, so an interrupted run leaves neither and
 * the next start does the whole step again, and an entry written after it is
 * never looked at.
 */
function removeStoredMessages(db: Database.Database): void {
  const changed = db.transaction(() => {
    const scope = new GitStackScope(db);
    const count = removeFromGitOps(db)
      + removeFromBlueprints(db, scope)
      + removeFromStackActions(db, scope)
      + removeFromMeshRedeploys(db, scope)
      + removeFromScheduledTasks(db, scope);
    writeState(db, ENTRIES_MARKER);
    if (count > 0) writeState(db, COMPACT_PENDING);
    return count;
  })();
  if (changed > 0) console.log(`[GitStackMessages] Replaced the Compose message on ${changed} stored entries`);
}

/**
 * Rebuild the database file, because an UPDATE leaves the replaced text in the
 * unused part of its page. A rebuild needs free disk space, so one that fails is
 * tried again on the next start rather than keeping Sencho from starting.
 */
function compactAfterRemoval(db: Database.Database): void {
  if (readState(db, COMPACT_PENDING) === null) return;
  try {
    db.exec('VACUUM');
    db.prepare('DELETE FROM system_state WHERE key = ?').run(COMPACT_PENDING);
  } catch (error) {
    console.warn(
      '[GitStackMessages] Could not compact the database; the next start tries again:',
      (error as { code?: string }).code ?? 'unknown',
    );
  }
}

/** The stack directory and Compose project an operation on Sencho's own containers ran in. */
function operationStacks(record: Record<string, unknown>): string[] {
  const names: unknown[] = [record.project];
  if (isRecord(record.endpointProvider)) names.push(record.endpointProvider.project);
  if (typeof record.workingDir === 'string') names.push(path.basename(record.workingDir));
  if (typeof record.composeFilePath === 'string') names.push(path.basename(path.dirname(record.composeFilePath)));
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
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

/** A file this step may rewrite: one last written before the entries were. */
function readIfOlder(file: string, before: number): string | null {
  return readRegularFile(file, stat => stat.mtimeMs <= before);
}

function readRecord(file: string, before: number): Record<string, unknown> | null {
  const raw = readIfOlder(file, before);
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
 * Compose project is a Git stack.
 */
function removeFromOperationFiles(dataDir: string, scope: GitStackScope, before: number): void {
  const operations = path.join(dataDir, 'image-operations');
  const records = [
    path.join(dataDir, 'image-operation-current.json'),
    ...listDirectory(operations).filter(name => name.endsWith('.json')).map(name => path.join(operations, name)),
  ];
  for (const file of records) {
    const record = readRecord(file, before);
    if (record && operationStacks(record).some(name => scope.hasLocal(name))) {
      replaceFile(file, JSON.stringify(removeOperationMessages(record)));
    }
  }
  const helpers = path.join(dataDir, ENDPOINT_PROVIDER_DIR);
  for (const id of listDirectory(helpers)) {
    const plan = readRecord(path.join(helpers, id, 'plan.json'), before);
    if (!plan || !operationStacks(plan).some(name => scope.hasLocal(name))) continue;
    const outcomeFile = path.join(helpers, id, 'outcome.json');
    const outcome = readRecord(outcomeFile, before);
    if (outcome) replaceFile(outcomeFile, JSON.stringify(removeOperationMessages(outcome)));
    const logFile = path.join(helpers, id, 'helper.log');
    if (readIfOlder(logFile, before) !== null) replaceFile(logFile, `${REMOVED_COMPOSE_MESSAGE}\n`);
  }
}

/**
 * Run the one-time step. Called while the database opens, before anything reads
 * the entries or turns a waiting GitOps event into a notification.
 *
 * The files follow the entries and have their own marker: they cannot join the
 * transaction, and a file that cannot be rewritten must not keep Sencho from
 * starting. It is tried again on the next start, and only on files older than
 * the entries' own rewrite.
 */
export function removeStoredGitStackMessages(db: Database.Database, dataDir: string): void {
  if (readState(db, ENTRIES_MARKER) === null) removeStoredMessages(db);
  compactAfterRemoval(db);
  if (readState(db, FILES_MARKER) !== null) return;
  try {
    removeFromOperationFiles(dataDir, new GitStackScope(db), Date.parse(readState(db, ENTRIES_MARKER) ?? ''));
    writeState(db, FILES_MARKER);
  } catch (error) {
    console.warn(
      '[GitStackMessages] Could not rewrite an operation file; the next start tries again:',
      (error as NodeJS.ErrnoException).code ?? 'unknown',
    );
  }
}
