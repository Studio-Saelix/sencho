/**
 * The one-time step that replaces the stored Compose message of a Git stack.
 *
 * Entries are written through the services that write them in use, the database
 * is closed, and the next open runs the step. Each case states what a reader of
 * the history sees afterwards: the entry with a fixed sentence, or the entry
 * exactly as it was.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import fs from 'fs';
import path from 'path';
import type { DatabaseService as DatabaseServiceClass } from '../services/DatabaseService';
import { cleanupTestDb, setupTestDb } from './helpers/setupTestDb';
import { blueprintApplicationFixture, directApplicationFixture } from './helpers/gitopsFixtures';

const OUTPUT = 'yaml: line 3: could not find expected value: MESSAGE_TEXT_7f3a\nservice "web" refers to undefined network MESSAGE_TEXT_7f3a';
const TEXT = 'MESSAGE_TEXT_7f3a';

let dataDir: string;
let DatabaseService: typeof DatabaseServiceClass;
let messages: typeof import('../services/gitStackMessages');
let store: typeof import('../services/gitops/store');
let transitions: typeof import('../services/gitops/transitions');
let outbox: typeof import('../services/gitops/outbox');
let localId: number;
let remoteId: number;

const db = () => DatabaseService.getInstance();
const sql = () => db().getDb();

function close(): void {
  db().getDb().close();
  (DatabaseService as unknown as { instance?: unknown }).instance = undefined;
}

/** Close and open again, as a restart does, once the GitOps announcements of this turn have run. */
async function restart(): Promise<void> {
  await new Promise(resolve => setImmediate(resolve));
  close();
  db();
}

/** Put the database back to before the step ran, with the entries written so far. */
async function restartForTheFirstTime(): Promise<void> {
  sql().prepare('DELETE FROM system_state WHERE key IN (?, ?)').run(messages.ENTRIES_MARKER, messages.FILES_MARKER);
  await restart();
}

function one<T = string>(statement: string, ...params: unknown[]): T {
  return sql().prepare(statement).pluck().get(...params) as T;
}

function gitSource(stackName: string): void {
  db().upsertGitSource({
    stack_name: stackName, repo_url: 'https://github.com/example/repo.git', branch: 'main',
    compose_path: 'compose.yaml', compose_paths: ['compose.yaml'], context_dir: null, sync_env: false, env_path: null,
    auth_type: 'none', encrypted_token: null, encrypted_deploy_key: null, ssh_known_hosts_entry: null,
    ssh_host_key_fingerprint: null, encrypted_ca_bundle: null, auto_apply_on_webhook: false, auto_deploy_on_apply: false,
    last_applied_commit_sha: null, last_applied_content_hash: null, pending_commit_sha: null, pending_compose_content: null,
    pending_env_content: null, pending_fetched_at: null, last_debounce_at: null,
  });
}

function notify(category: string, message: string, stackName?: string, extra: { actor?: string; nodeId?: number } = {}): number {
  return db().addNotificationHistory(extra.nodeId ?? localId, {
    level: 'error', category: category as never, message, timestamp: 1_700_000_000_000,
    stack_name: stackName, actor_username: extra.actor ?? 'admin',
  }).id as number;
}
const alertText = (id: number) => one('SELECT message FROM notification_history WHERE id = ?', id);

function blueprint(name: string, git: boolean): { id: number; applicationId: string } {
  const row = db().createBlueprint({
    name, description: null, compose_content: 'services: {}\n', selector: { type: 'nodes', ids: [localId] },
    drift_mode: 'observe', classification: 'stateless', classification_reasons: [], enabled: true, created_by: 'admin',
  });
  const applicationId = `app-${name}`;
  store.GitOpsStore.getInstance().insertApplication({
    ...blueprintApplicationFixture(applicationId, row.id),
    ...(git ? { target_mode: 'blueprint' as const, configured_repo_url: 'https://github.com/example/repo.git' } : {}),
  });
  return { id: row.id, applicationId };
}

let operation = 0;
const envelope = () => ({ operationId: `00000000-0000-4000-8000-${String(++operation).padStart(12, '0')}`, actor: 'admin', trigger: 'manual', at: Date.now() });

function task(name: string, action: string, target: string | null, nodeId: number | null, text: { error?: string; output?: string }) {
  const id = db().createScheduledTask({
    name, target_type: target === null ? 'fleet' : 'stack', target_id: target, node_id: nodeId, action: action as never,
    cron_expression: '0 3 * * *', enabled: 1, created_by: 'admin', created_at: 1, updated_at: 1, last_run_at: 1, next_run_at: null,
    last_status: text.error ? 'failure' : 'success', last_error: text.error ?? null, prune_targets: null, target_services: null,
    prune_label_filter: null, selector_type: null, selector_value: null, delete_after_run: 0, run_at: null,
  } as never);
  const run = db().createScheduledTaskRun({
    task_id: id, started_at: 1, completed_at: 2, status: text.error ? 'failure' : 'success',
    output: text.output ?? null, error: text.error ?? null, triggered_by: 'scheduler',
  });
  return {
    last: () => one<string | null>('SELECT last_error FROM scheduled_tasks WHERE id = ?', id),
    error: () => one<string | null>('SELECT error FROM scheduled_task_runs WHERE id = ?', run),
    output: () => one<string | null>('SELECT output FROM scheduled_task_runs WHERE id = ?', run),
  };
}

function webhookRun(nodeId: number | null, stackName: string, action: string, status: 'success' | 'failure', error: string) {
  const id = db().addWebhook({ node_id: nodeId, name: `${stackName}-${action}`, stack_name: stackName, action: action as never, secret: 's', enabled: true } as never);
  const run = db().addWebhookExecution({ webhook_id: id, action, status, trigger_source: 'test', duration_ms: 1, error, executed_at: 1 } as never);
  return () => one('SELECT error FROM webhook_executions WHERE id = ?', run);
}

beforeAll(async () => {
  dataDir = await setupTestDb();
  ({ DatabaseService } = await import('../services/DatabaseService'));
  messages = await import('../services/gitStackMessages');
  store = await import('../services/gitops/store');
  transitions = await import('../services/gitops/transitions');
  outbox = await import('../services/gitops/outbox');
  localId = db().getLocalNodeId() as number;
  remoteId = db().addNode({ name: 'edge', type: 'remote', compose_dir: '/app/compose', is_default: false, api_url: 'http://192.168.1.50:1852', api_token: 't' });
});

afterAll(() => cleanupTestDb(dataDir));

beforeEach(() => {
  for (const table of [
    'notification_history', 'gitops_settled_outbox', 'gitops_history', 'gitops_applications', 'stack_git_sources', 'blueprint_deployments',
    'blueprints', 'webhook_executions', 'webhooks', 'scheduled_task_runs', 'scheduled_tasks', 'audit_log',
  ]) sql().prepare(`DELETE FROM ${table}`).run();
  for (const name of ['image-operations', 'image-operation-current.json', 'endpoint-provider']) {
    fs.rmSync(path.join(dataDir, name), { recursive: true, force: true });
  }
  fs.rmSync(path.join(dataDir, 'compose'), { recursive: true, force: true });
  fs.mkdirSync(path.join(dataDir, 'compose'));
});

describe('stack actions', () => {
  it('replaces the message of a Git stack and leaves every other entry alone', async () => {
    gitSource('shop');
    const failed = notify('deploy_failure', OUTPUT, 'shop');
    const kept = [
      notify('deploy_failure', OUTPUT, 'plain'),
      notify('deploy_success', `shop deployed ${TEXT}`, 'shop'),
      notify('monitor_alert', `CPU above 90% ${TEXT}`, 'shop'),
      notify('scan_finding', `Update blocked for "shop": ${TEXT}`, 'shop'),
      notify('deploy_failure', 'Skipped "shop": another operation (update) is already in progress.', 'shop'),
    ];
    const row = (id: number) => sql().prepare('SELECT * FROM notification_history WHERE id = ?').get(id) as Record<string, unknown>;
    const before = row(failed);
    const keptBefore = kept.map(row);

    await restartForTheFirstTime();

    expect(row(failed)).toEqual({ ...before, message: messages.REMOVED_COMPOSE_MESSAGE });
    expect(kept.map(row)).toEqual(keptBefore);
  });

  it('recognizes a stack whose source was removed from what GitOps and the activity kept', async () => {
    store.GitOpsStore.getInstance().insertApplication({ ...directApplicationFixture('app-old', 'unlinked'), lifecycle_status: 'detached' });
    notify('git_unlinked', 'Git source removed.', 'older');
    const ids = [notify('deploy_failure', OUTPUT, 'unlinked'), notify('deploy_failure', OUTPUT, 'older')];
    await restartForTheFirstTime();
    expect(ids.map(alertText)).toEqual(Array(2).fill(messages.REMOVED_COMPOSE_MESSAGE));
  });

  it('recognizes a stack another instance placed here from Git by its marker file', async () => {
    for (const [name, marker] of [
      ['placed', { blueprintId: 4, revision: 2, lastApplied: 1, applicationId: 'app-hub' }],
      ['inline', { blueprintId: 5, revision: 2, lastApplied: 1, generationId: 'gen' }],
    ] as const) {
      fs.mkdirSync(path.join(dataDir, 'compose', name));
      fs.writeFileSync(path.join(dataDir, 'compose', name, '.blueprint.json'), JSON.stringify(marker));
    }
    // A marker that is a link does not count as one.
    fs.mkdirSync(path.join(dataDir, 'compose', 'linked'));
    fs.symlinkSync('../placed/.blueprint.json', path.join(dataDir, 'compose', 'linked', '.blueprint.json'));
    const linked = notify('deploy_failure', OUTPUT, 'linked');
    const placed = notify('deploy_failure', OUTPUT, 'placed');
    const inline = notify('deploy_failure', OUTPUT, 'inline');
    await restartForTheFirstTime();
    expect(alertText(placed)).toBe(messages.REMOVED_COMPOSE_MESSAGE);
    expect(alertText(inline)).toBe(OUTPUT);
    expect(alertText(linked)).toBe(OUTPUT);
  });

  it('replaces webhook failures by the node and stack they ran on', async () => {
    gitSource('shop');
    const deploy = webhookRun(localId, 'shop', 'deploy', 'failure', OUTPUT);
    const unset = webhookRun(null, 'shop', 'pull', 'failure', OUTPUT);
    const pull = webhookRun(localId, 'shop', 'git-pull', 'failure', `Applied commit abc1234 but deploy failed: ${OUTPUT}`);
    const auth = webhookRun(localId, 'shop', 'git-pull', 'failure', 'AUTH_FAILED: The repository refused the credentials.');
    const missing = webhookRun(localId, 'shop', 'start', 'failure', 'Stack "shop" not found');
    const note = webhookRun(localId, 'shop', 'pull', 'success', 'update skipped by policy');
    const plain = webhookRun(localId, 'plain', 'deploy', 'failure', OUTPUT);
    // The same name on another node is another stack, until a webhook there pulls Git.
    const elsewhere = webhookRun(remoteId, 'shop', 'deploy', 'failure', OUTPUT);
    webhookRun(remoteId, 'edge-git', 'git-pull', 'success', 'Pending update ready at abc1234.');
    const edge = webhookRun(remoteId, 'edge-git', 'deploy', 'failure', OUTPUT);

    await restartForTheFirstTime();

    expect([deploy(), unset(), edge()]).toEqual(Array(3).fill(messages.REMOVED_COMPOSE_MESSAGE));
    expect(pull()).toBe(`Applied commit abc1234 but deploy failed: ${messages.REMOVED_COMPOSE_MESSAGE}`);
    expect(auth()).toBe('AUTH_FAILED: The repository refused the credentials.');
    expect(missing()).toBe('Stack "shop" not found');
    expect(note()).toBe('update skipped by policy');
    expect([plain(), elsewhere()]).toEqual([OUTPUT, OUTPUT]);
  });

  it('replaces the reason of a failed mesh redeploy in the audit log', async () => {
    gitSource('shop');
    const audit = (stack: string, nodeId: number) => db().insertAuditLog({
      timestamp: 1, username: 'admin', method: 'POST', path: `/api/mesh/nodes/${nodeId}/stacks/${stack}/redeploy`, status_code: 500,
      node_id: nodeId, ip_address: '127.0.0.1', summary: `Sencho Mesh: redeploy failed for ${stack}: ${OUTPUT}`,
    });
    audit('shop', localId);
    audit('plain', localId);
    audit('shop', remoteId);
    db().flushAuditLogBuffer();
    await restartForTheFirstTime();
    expect(sql().prepare('SELECT summary FROM audit_log ORDER BY id').pluck().all()).toEqual([
      `Sencho Mesh: redeploy failed for shop: ${messages.REMOVED_COMPOSE_MESSAGE}`,
      `Sencho Mesh: redeploy failed for plain: ${OUTPUT}`,
      `Sencho Mesh: redeploy failed for shop: ${OUTPUT}`,
    ]);
  });
});

describe('scheduled tasks', () => {
  it('replaces a failed Compose action and keeps what Sencho added to it', async () => {
    gitSource('shop');
    const disabled = '. Cron expression "x y" is no longer valid; task has been disabled.';
    const start = task('Start shop', 'auto_start', 'shop', localId, { error: OUTPUT });
    const stop = task('Stop shop', 'auto_stop', 'shop', localId, { error: OUTPUT + disabled });
    const restartTask = task('Restart shop', 'restart', 'shop', localId, { error: 'No containers found for stack "shop"' });
    const plain = task('Start plain', 'auto_start', 'plain', localId, { error: OUTPUT });
    const remote = task('Start edge shop', 'auto_start', 'shop', remoteId, { error: OUTPUT });
    const alert = notify('system', `Scheduled task "Start shop" (auto_start) failed: ${OUTPUT}`, 'shop', { actor: 'system:scheduler' });
    const remoteAlert = notify('system', `Scheduled task "Start edge shop" (auto_start) failed: ${OUTPUT}`, 'shop', { actor: 'system:scheduler' });

    await restartForTheFirstTime();

    expect([start.last(), start.error()]).toEqual([messages.REMOVED_COMPOSE_MESSAGE, messages.REMOVED_COMPOSE_MESSAGE]);
    expect(stop.last()).toBe(`${messages.REMOVED_COMPOSE_MESSAGE}${disabled.slice(1)}`);
    expect(restartTask.error()).toBe('No containers found for stack "shop"');
    expect([plain.error(), remote.error(), remote.last()]).toEqual([OUTPUT, OUTPUT, OUTPUT]);
    expect(alertText(alert)).toBe(`Scheduled task "Start shop" (auto_start) failed: ${messages.REMOVED_COMPOSE_MESSAGE}`);
    expect(alertText(remoteAlert)).toContain(TEXT);
  });

  it('replaces only the Git stacks inside the report of an update of several stacks', async () => {
    gitSource('shop');
    const report = (shop: string) => [
      'Stack "blog": updated (nginx:1).',
      `Stack "shop" failed: ${shop}`,
      `Stack "plain" failed: ${OUTPUT}`,
      'Stack "last": no pullable images; skipped.',
    ].join('\n');
    const labelled = (shop: string) => [
      'Selector: stack-label="prod" · scope=entire fleet',
      `Node "main" (id=${localId}) results:\n${report(shop)}`,
      `Node "edge" (id=${remoteId}) results:\nStack "shop" failed: ${OUTPUT}`,
    ].join('\n');
    const fleet = task('Fleet update', 'update', null, localId, { output: report(OUTPUT) });
    const label = task('Label update', 'update', null, null, { error: labelled(OUTPUT) });
    const alert = notify('system', `Scheduled task "Label update" (update) failed: ${labelled(OUTPUT)}`, undefined, { actor: 'system:scheduler' });

    await restartForTheFirstTime();

    expect(fleet.output()).toBe(report(messages.REMOVED_COMPOSE_MESSAGE));
    expect([label.error(), label.last()]).toEqual(Array(2).fill(labelled(messages.REMOVED_COMPOSE_MESSAGE)));
    expect(alertText(alert)).toBe(`Scheduled task "Label update" (update) failed: ${labelled(messages.REMOVED_COMPOSE_MESSAGE)}`);
  });
});

describe('GitOps entries', () => {
  it('replaces the message in settled results and keeps the outcome readable', async () => {
    const { parseReconcileResultPayload } = await import('../services/gitops/outcomes');
    store.GitOpsStore.getInstance().insertApplication(directApplicationFixture('app-shop', 'shop'));
    const settle = (reason: string) => {
      const at = envelope();
      transitions.GitOpsTransitions.getInstance().settleReconcileAttempt('app-shop', at, {
        outcome: 'recovery_required', reason, nextAction: 'view_target_results', commitSha: 'a'.repeat(40),
      });
      outbox.repairGitOpsOutbox();
      return at.operationId;
    };
    const failed = settle(`The source applied, but the deploy failed: ${OUTPUT}`);
    const invalid = settle(`Candidate validation failed: ${OUTPUT}`);
    const fixed = settle('No Direct stack is bound to this application.');
    const payload = (id: string) => parseReconcileResultPayload(JSON.parse(one('SELECT after_json FROM gitops_history WHERE operation_id = ?', id)));
    const alert = (id: string) => one('SELECT message FROM notification_history WHERE gitops_operation_id = ?', id);
    const before = { failed: payload(failed), fixed: payload(fixed), alert: alert(fixed) };
    expect(alert(failed)).toContain(TEXT);

    await restartForTheFirstTime();

    expect(payload(failed)).toEqual({ ...before.failed, reason: `The source applied, but the deploy failed: ${messages.REMOVED_COMPOSE_MESSAGE}` });
    expect(payload(invalid)?.reason).toBe(`Candidate validation failed: ${messages.REMOVED_COMPOSE_MESSAGE}`);
    expect(payload(fixed)).toEqual(before.fixed);
    expect(alert(failed)).toBe(`GitOps recovery_required for shop: The source applied, but the deploy failed: ${messages.REMOVED_COMPOSE_MESSAGE}`);
    expect(alert(fixed)).toBe(before.alert);
    expect(sql().prepare('SELECT payload_json FROM gitops_settled_outbox').pluck().all().join()).not.toContain(TEXT);
  });

  it('announces an event that was still waiting without its message', async () => {
    store.GitOpsStore.getInstance().insertApplication(directApplicationFixture('app-shop', 'shop'));
    transitions.GitOpsTransitions.getInstance().settleReconcileAttempt('app-shop', envelope(), {
      outcome: 'recovery_required', reason: `The source applied, but the deploy failed: ${OUTPUT}`, nextAction: 'view_target_results',
    });
    sql().prepare('DELETE FROM notification_history').run();
    sql().prepare('UPDATE gitops_settled_outbox SET drained_at = NULL').run();
    await restartForTheFirstTime();
    outbox.repairGitOpsOutbox();
    expect(one('SELECT message FROM notification_history')).toBe(
      `GitOps recovery_required for shop: The source applied, but the deploy failed: ${messages.REMOVED_COMPOSE_MESSAGE}`,
    );
  });

  it('replaces a deploy message in a rollout hold and never what an operator wrote', async () => {
    const held = blueprint('fleet-web', true);
    const reviewed = blueprint('fleet-db', true);
    const tx = transitions.GitOpsTransitions.getInstance();
    const typed = 'Maintenance: Deploy to node 3 failed: ask the network team';
    const hold = envelope();
    tx.rolloutPaused(held.applicationId, null, `The rollout could not advance: Deploy to node ${localId} failed: ${OUTPUT}`, hold, 'system');
    tx.rolloutPaused(reviewed.applicationId, null, typed, envelope(), 'operator');
    outbox.repairGitOpsOutbox();

    await restartForTheFirstTime();

    const cleared = `The rollout could not advance: Deploy to node ${localId} failed: ${messages.REMOVED_COMPOSE_MESSAGE}`;
    const reason = (id: string) => one('SELECT pause_reason FROM gitops_applications WHERE id = ?', id);
    expect(reason(held.applicationId)).toBe(cleared);
    expect(reason(reviewed.applicationId)).toBe(typed);
    expect(JSON.parse(one('SELECT after_json FROM gitops_history WHERE operation_id = ?', hold.operationId))).toMatchObject({ pauseReason: cleared, pauseOrigin: 'system' });
    expect(sql().prepare("SELECT message FROM notification_history WHERE category = 'gitops_rollout_paused' ORDER BY message").pluck().all()).toEqual([
      `GitOps rollout paused for Blueprint "fleet-db": ${typed}`,
      `GitOps rollout paused for Blueprint "fleet-web": ${cleared}`,
    ]);
  });
});

describe('Blueprint deployments', () => {
  it('replaces the last error of a Git-backed Blueprint only', async () => {
    const git = blueprint('fleet-web', true);
    const inline = blueprint('inline-web', false);
    const conflict = blueprint('fleet-db', true);
    db().upsertDeployment({ blueprint_id: git.id, node_id: localId, status: 'failed', last_error: OUTPUT });
    db().upsertDeployment({ blueprint_id: git.id, node_id: remoteId, status: 'failed', last_error: `withdraw failed: ${OUTPUT}` });
    db().upsertDeployment({ blueprint_id: inline.id, node_id: localId, status: 'failed', last_error: OUTPUT });
    db().upsertDeployment({ blueprint_id: conflict.id, node_id: localId, status: 'name_conflict', last_error: 'A stack named "fleet-db" already exists on this node and is not managed by Sencho.' });
    const fix = (name: string) => notify('blueprint_drift_correction_failed', `Auto-fix for "${name}" on node "edge" failed: ${OUTPUT}`, name);
    const alerts = [fix('fleet-web'), fix('inline-web')];
    const redeploy = notify('deploy_failure', OUTPUT, 'fleet-web');

    await restartForTheFirstTime();

    const errorOf = (blueprintId: number, nodeId: number) => db().getDeployment(blueprintId, nodeId)?.last_error;
    expect(errorOf(git.id, localId)).toBe(messages.REMOVED_COMPOSE_MESSAGE);
    expect(errorOf(git.id, remoteId)).toBe(`withdraw failed: ${messages.REMOVED_COMPOSE_MESSAGE}`);
    expect(errorOf(inline.id, localId)).toBe(OUTPUT);
    expect(errorOf(conflict.id, localId)).toContain('already exists on this node');
    expect(alertText(alerts[0])).toBe(`Auto-fix for "fleet-web" on node "edge" failed: ${messages.REMOVED_COMPOSE_MESSAGE}`);
    expect(alertText(alerts[1])).toContain(TEXT);
    expect(alertText(redeploy)).toBe(messages.REMOVED_COMPOSE_MESSAGE);
  });
});

describe('operation files', () => {
  const ID = '11111111-1111-4111-8111-111111111111';
  const write = (file: string, value: unknown) => {
    fs.mkdirSync(path.dirname(path.join(dataDir, file)), { recursive: true });
    fs.writeFileSync(path.join(dataDir, file), typeof value === 'string' ? value : JSON.stringify(value));
  };
  const read = (file: string) => fs.readFileSync(path.join(dataDir, file), 'utf8');
  const operationFor = (project: string) => ({
    schemaVersion: 1, operationId: ID, kind: 'reapply', state: 'failed', failureCode: 'update_failed',
    composeFilePath: `/srv/${project}/compose.yaml`, endpointProvider: { project, service: 'proxy' },
    failureDetail: `Replacing the Docker endpoint "proxy" failed: ${TEXT}`, rollback: { attempted: true, restored: false, error: TEXT },
  });
  const seed = (project: string) => {
    write('image-operation-current.json', operationFor(project));
    write(`image-operations/${ID}.json`, operationFor(project));
    write(`endpoint-provider/${ID}/plan.json`, { project, workingDir: `/srv/${project}` });
    write(`endpoint-provider/${ID}/outcome.json`, { operationId: ID, ok: false, phase: 'provider', error: TEXT, rollback: { attempted: false } });
    write(`endpoint-provider/${ID}/helper.log`, `provider failed: ${TEXT}\n`);
  };
  const files = ['image-operation-current.json', `image-operations/${ID}.json`, `endpoint-provider/${ID}/outcome.json`, `endpoint-provider/${ID}/helper.log`];

  it('replaces the message when the project of Sencho itself is a Git stack', async () => {
    gitSource('sencho-self');
    seed('sencho-self');
    await restartForTheFirstTime();
    expect(files.map(read).join()).not.toContain(TEXT);
    expect(JSON.parse(read(files[0]))).toEqual({
      ...operationFor('sencho-self'),
      failureDetail: `Replacing the Docker endpoint "proxy" failed: ${messages.REMOVED_COMPOSE_MESSAGE}`,
      rollback: { attempted: true, restored: false, error: messages.REMOVED_COMPOSE_MESSAGE },
    });
  });

  it('leaves the files of any other project alone', async () => {
    gitSource('shop');
    seed('sencho-self');
    const before = files.map(read);
    await restartForTheFirstTime();
    expect(files.map(read)).toEqual(before);
  });

  it('starts when a file cannot be rewritten, and finishes on the next start without touching newer files', async () => {
    gitSource('sencho-self');
    seed('sencho-self');
    const rename = vi.spyOn(fs, 'renameSync').mockImplementation(() => { throw Object.assign(new Error('denied'), { code: 'EACCES' }); });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      await restartForTheFirstTime();
    } finally {
      rename.mockRestore();
    }
    expect(warn.mock.calls.flat().join(' ')).not.toContain(TEXT);
    warn.mockRestore();
    expect(db().getSystemState(messages.ENTRIES_MARKER)).not.toBeNull();
    expect(db().getSystemState(messages.FILES_MARKER)).toBeNull();

    const later = new Date(Date.now() + 60_000);
    fs.utimesSync(path.join(dataDir, files[3]), later, later);
    await restart();
    expect(files.slice(0, 3).map(read).join()).not.toContain(TEXT);
    expect(read(files[3])).toContain(TEXT);
    expect(db().getSystemState(messages.FILES_MARKER)).not.toBeNull();
  });
});

describe('running once', () => {
  it('never looks at an entry written after it', async () => {
    gitSource('shop');
    notify('deploy_failure', OUTPUT, 'shop');
    await restartForTheFirstTime();
    const marker = db().getSystemState(messages.ENTRIES_MARKER);
    const later = notify('deploy_failure', 'port is already allocated', 'shop');
    const dump = () => sql().prepare('SELECT * FROM notification_history ORDER BY id').all();
    const before = dump();
    await restart();
    expect(alertText(later)).toBe('port is already allocated');
    expect(dump()).toEqual(before);
    expect(db().getSystemState(messages.ENTRIES_MARKER)).toBe(marker);
  });

  it('leaves nothing half done when it is interrupted, and completes on the next start', async () => {
    gitSource('shop');
    const alert = notify('deploy_failure', OUTPUT, 'shop');
    const run = webhookRun(localId, 'shop', 'deploy', 'failure', OUTPUT);
    sql().prepare('DELETE FROM system_state WHERE key IN (?, ?)').run(messages.ENTRIES_MARKER, messages.FILES_MARKER);
    // The webhook row is rewritten after the alert, so the alert is already changed when this fires.
    sql().exec("CREATE TRIGGER stop_here BEFORE UPDATE ON webhook_executions BEGIN SELECT RAISE(ABORT, 'interrupted'); END");
    close();
    expect(() => db()).toThrow('interrupted');

    const raw = new Database(path.join(dataDir, 'sencho.db'));
    expect(raw.prepare('SELECT message FROM notification_history WHERE id = ?').pluck().get(alert)).toBe(OUTPUT);
    expect(raw.prepare('SELECT COUNT(*) FROM system_state WHERE key = ?').pluck().get(messages.ENTRIES_MARKER)).toBe(0);
    raw.exec('DROP TRIGGER stop_here');
    raw.close();
    expect([alertText(alert), run()]).toEqual(Array(2).fill(messages.REMOVED_COMPOSE_MESSAGE));
  });

  it('compacts the file on the next start when it could not at first', async () => {
    gitSource('shop');
    for (let i = 0; i < 40; i++) notify('deploy_failure', `${OUTPUT}\n${TEXT.repeat(60)}`, 'shop');
    const exec = Database.prototype.exec;
    const full = vi.spyOn(Database.prototype, 'exec').mockImplementation(function (this: Database.Database, source: string) {
      if (source === 'VACUUM') throw Object.assign(new Error('database or disk is full'), { code: 'SQLITE_FULL' });
      return exec.call(this, source);
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      await restartForTheFirstTime();
      expect(db().getSystemState(messages.COMPACT_PENDING)).not.toBeNull();
    } finally {
      full.mockRestore();
      warn.mockRestore();
    }
    await restart();
    expect(db().getSystemState(messages.COMPACT_PENDING)).toBeNull();
    expect(fs.readFileSync(path.join(dataDir, 'sencho.db')).includes(TEXT)).toBe(false);
  });

  it('keeps no copy of the text in the database file and logs none of it', async () => {
    gitSource('shop');
    for (let i = 0; i < 40; i++) notify('deploy_failure', `${OUTPUT}\n${TEXT.repeat(60)}`, 'shop');
    store.GitOpsStore.getInstance().insertApplication(directApplicationFixture('app-shop', 'shop'));
    transitions.GitOpsTransitions.getInstance().settleReconcileAttempt('app-shop', envelope(), {
      outcome: 'recovery_required', reason: `The source applied, but the deploy failed: ${TEXT.repeat(500)}`, nextAction: 'view_target_results',
    });
    const file = path.join(dataDir, 'sencho.db');
    expect(fs.readFileSync(file).includes(TEXT)).toBe(true);
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    await restartForTheFirstTime();
    const logged = log.mock.calls.flat().join(' ');
    log.mockRestore();
    close();
    expect(fs.readdirSync(dataDir).filter(name => name.startsWith('sencho.db'))).toEqual(['sencho.db']);
    expect(fs.readFileSync(file).includes(TEXT)).toBe(false);
    expect(logged).toContain('Replaced the Compose message on ');
    expect(logged).not.toContain(TEXT);
  });
});
