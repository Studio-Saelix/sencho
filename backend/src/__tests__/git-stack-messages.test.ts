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
import { blueprintApplicationFixture, directApplicationFixture, generationFixture, intentFixture } from './helpers/gitopsFixtures';

const OUTPUT = 'yaml: line 3: could not find expected value: MESSAGE_TEXT_7f3a\nservice "web" refers to undefined network MESSAGE_TEXT_7f3a';
const TEXT = 'MESSAGE_TEXT_7f3a';

let dataDir: string;
let DatabaseService: typeof DatabaseServiceClass;
let messages: typeof import('../services/gitStackMessages');
let compaction: typeof import('../services/databaseCompaction');
let store: typeof import('../services/gitops/store');
let transitions: typeof import('../services/gitops/transitions');
let outbox: typeof import('../services/gitops/outbox');
let producers: typeof import('../services/gitops/blueprintDeploymentProducers');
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
  sql().prepare('DELETE FROM system_state WHERE key = ?').run(messages.PLACED_PENDING);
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
  store.GitOpsStore.getInstance().insertIntentRevision(intentFixture(`intent-${name}`, applicationId, row.id, name));
  store.GitOpsStore.getInstance().insertApplication({
    ...blueprintApplicationFixture(applicationId, row.id), intent_revision_id: `intent-${name}`,
    ...(git ? { target_mode: 'blueprint' as const, configured_repo_url: 'https://github.com/example/repo.git' } : {}),
  });
  return { id: row.id, applicationId };
}

/** Send a Blueprint to a node and record the answer, as a deploy does. */
function deployBlueprint(id: number, nodeId: number, answer: 'deploy_ack' | 'deploy_fail' | 'name_conflict', error?: string): void {
  const status = { deploy_ack: 'active', deploy_fail: 'failed', name_conflict: 'name_conflict' } as const;
  producers.commitBlueprintDeploymentCause('deploy_start', id, nodeId, { status: 'deploying' }, 'admin');
  producers.commitBlueprintDeploymentCause(answer, id, nodeId, { status: status[answer], last_error: error ?? null }, 'admin');
}

function recoveryPoint(stackName: string, generation: string | null): void {
  db().insertStackUpdateRecoveryGeneration({
    id: `point-${stackName}`, node_id: localId, stack_name: stackName, status: 'superseded', phase: 'immediate_verified', is_current: 0,
    backup_slot_id: null, content_path: null, operation_kind: null, override_path: null, services_json: '[]', health_gate_id: null, gate_retain_until: null,
    artifact_expires_at: null, operation_lease_expires_at: null, created_at: 1, updated_at: 1, created_by: null,
    artifacts_retired: 0, released_at: null, released_by: null, gitops_generation_id: generation,
  });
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

function audit(method: string, requestPath: string, nodeId: number | null, extra: { status?: number; at?: number; summary?: string } = {}): void {
  db().insertAuditLog({
    timestamp: extra.at ?? 1, username: 'admin', method, path: requestPath, status_code: extra.status ?? 200,
    node_id: nodeId, ip_address: '127.0.0.1', summary: extra.summary ?? '',
  });
  db().flushAuditLogBuffer();
}

/** Add a stack folder that cannot be read until the mock is restored. */
function unreadableFolder(name: string, compose = 'compose') {
  const folder = path.join(dataDir, compose, name);
  fs.mkdirSync(folder, { recursive: true });
  const open = fs.openSync;
  return vi.spyOn(fs, 'openSync').mockImplementation(((file: string, ...rest: [number]) => {
    if (file.startsWith(folder)) throw Object.assign(new Error('denied'), { code: 'EACCES' });
    return open(file, ...rest);
  }) as never);
}

function webhookRun(nodeId: number | null, stackName: string, action: string, status: 'success' | 'failure', error: string) {
  const id = db().addWebhook({ node_id: nodeId, name: `${stackName}-${action}`, stack_name: stackName, action: action as never, secret: 's', enabled: true } as never);
  const run = db().addWebhookExecution({ webhook_id: id, action, status, trigger_source: 'test', duration_ms: 1, error, executed_at: Date.now() + 1000 } as never);
  return () => one('SELECT error FROM webhook_executions WHERE id = ?', run);
}

beforeAll(async () => {
  dataDir = await setupTestDb();
  ({ DatabaseService } = await import('../services/DatabaseService'));
  messages = await import('../services/gitStackMessages');
  compaction = await import('../services/databaseCompaction');
  store = await import('../services/gitops/store');
  transitions = await import('../services/gitops/transitions');
  outbox = await import('../services/gitops/outbox');
  producers = await import('../services/gitops/blueprintDeploymentProducers');
  localId = db().getLocalNodeId() as number;
  remoteId = db().addNode({ name: 'edge', type: 'remote', compose_dir: '/app/compose', is_default: false, api_url: 'http://192.168.1.50:1852', api_token: 't' });
});

afterAll(() => cleanupTestDb(dataDir));

beforeEach(() => {
  for (const table of [
    'notification_history', 'gitops_settled_outbox', 'gitops_history', 'gitops_applications', 'stack_git_sources', 'blueprint_deployments',
    'blueprints', 'webhook_executions', 'webhooks', 'scheduled_task_runs', 'scheduled_tasks', 'audit_log',
    'stack_update_recovery_generations', 'gitops_generations', 'gitops_intent_revisions', 'gitops_target_current',
  ]) sql().prepare(`DELETE FROM ${table}`).run();
  // The audit log reaches back to before anything these tests store.
  audit('POST', '/api/auth/login', null, { at: 0 });
  for (const name of ['image-operations', 'image-operation-current.json', 'endpoint-provider']) {
    fs.rmSync(path.join(dataDir, name), { recursive: true, force: true });
  }
  sql().prepare("DELETE FROM nodes WHERE name = 'second'").run();
  for (const name of ['compose', 'compose-second']) fs.rmSync(path.join(dataDir, name), { recursive: true, force: true });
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

  it('recognizes a stack whose source was removed from what GitOps and the audit log kept', async () => {
    store.GitOpsStore.getInstance().insertApplication({ ...directApplicationFixture('app-old', 'unlinked'), lifecycle_status: 'detached' });
    audit('PUT', '/api/stacks/older/git-source', localId);
    const ids = [notify('deploy_failure', OUTPUT, 'unlinked'), notify('deploy_failure', OUTPUT, 'older')];
    await restartForTheFirstTime();
    expect(ids.map(alertText)).toEqual(Array(2).fill(messages.REMOVED_COMPOSE_MESSAGE));
  });

  it('recognizes a stack another instance placed here from Git by its marker file', async () => {
    for (const [name, marker] of [
      ['placed', { blueprintId: 4, revision: 2, lastApplied: 1, applicationId: 'app-hub' }],
      ['repaired', { blueprintId: 6, revision: 2, lastApplied: 1, generationId: 'gen', rolloutGenerationId: 'rollout', artifactSetId: 'set' }],
      ['inline', { blueprintId: 5, revision: 2, lastApplied: 1, generationId: 'gen', artifactSetId: 'set' }],
    ] as const) {
      fs.mkdirSync(path.join(dataDir, 'compose', name));
      fs.writeFileSync(path.join(dataDir, 'compose', name, '.blueprint.json'), JSON.stringify(marker));
    }
    // A marker that is a link does not count as one.
    fs.mkdirSync(path.join(dataDir, 'compose', 'linked'));
    fs.symlinkSync('../placed/.blueprint.json', path.join(dataDir, 'compose', 'linked', '.blueprint.json'));
    const linked = notify('deploy_failure', OUTPUT, 'linked');
    const placed = notify('deploy_failure', OUTPUT, 'placed');
    const repaired = notify('deploy_failure', OUTPUT, 'repaired');
    const inline = notify('deploy_failure', OUTPUT, 'inline');
    await restartForTheFirstTime();
    expect([placed, repaired].map(alertText)).toEqual(Array(2).fill(messages.REMOVED_COMPOSE_MESSAGE));
    expect(alertText(inline)).toBe(OUTPUT);
    expect(alertText(linked)).toBe(OUTPUT);
  });

  it('recognizes a stack by a recovery point that names the commit it ran', async () => {
    store.GitOpsStore.getInstance().insertGeneration(generationFixture('gen-own', 'app-gone'));
    recoveryPoint('recovered', 'gen-own');
    recoveryPoint('placed', 'gen-hub');
    recoveryPoint('by-hand', null);
    const [recovered, placed, byHand] = ['recovered', 'placed', 'by-hand'].map(name => notify('deploy_failure', OUTPUT, name));
    await restartForTheFirstTime();
    expect([recovered, placed].map(alertText)).toEqual(Array(2).fill(messages.REMOVED_COMPOSE_MESSAGE));
    expect(alertText(byHand)).toBe(OUTPUT);
  });

  it('leaves an Inline Blueprint alone after a recovery point that names its own generation', async () => {
    const { inlineBlueprintSource } = await import('../services/gitops/generationSource');
    const inline = blueprint('inline-web', false);
    const renamed = blueprint('renamed-web', false);
    store.GitOpsStore.getInstance().insertGeneration({ ...generationFixture('gen-inline', inline.applicationId), repo_url: inlineBlueprintSource(inline.id) });
    store.GitOpsStore.getInstance().insertGeneration(generationFixture('gen-before-detach', renamed.applicationId));
    recoveryPoint('inline-web', 'gen-inline');
    recoveryPoint('renamed-web', 'gen-before-detach');
    const alerts = ['inline-web', 'renamed-web'].map(name => notify('deploy_failure', OUTPUT, name));
    const moved = webhookRun(localId, 'plain', 'deploy', 'failure', OUTPUT);
    sql().prepare('UPDATE webhooks SET updated_at = ?').run(Date.now() + 5000);
    await restartForTheFirstTime();
    expect([...alerts.map(alertText), moved()]).toEqual(Array(3).fill(OUTPUT));
  });

  it('does not take a stack for one from Git because an attempt with Git failed on it', async () => {
    // A create from Git that failed or never finished leaves its name free.
    const failedCreate = { failure_stage: 'create' as const, lifecycle_status: 'deleted' as const };
    store.GitOpsStore.getInstance().insertApplication({ ...directApplicationFixture('app-failed', 'failed-create'), ...failedCreate });
    store.GitOpsStore.getInstance().insertApplication({ ...directApplicationFixture('app-stuck', 'stuck-create'), lifecycle_status: 'creating' });
    notify('git_pull_failed', 'Git pull failed for pulled', 'pulled');
    for (const request of ['dismiss-pending', 'suspend', 'resume', 'retry', 'webhook-pull']) audit('POST', `/api/stacks/asked/git-source/${request}`, localId);
    audit('DELETE', '/api/stacks/asked/git-source', localId);
    // A Blueprint from Git is refused by a node that has a stack of that name.
    deployBlueprint(blueprint('taken', true).id, localId, 'name_conflict', 'A stack named "taken" already exists on this node and is not managed by Sencho.');
    const alerts = ['failed-create', 'stuck-create', 'pulled', 'asked', 'taken'].map(name => notify('deploy_failure', OUTPUT, name));
    await restartForTheFirstTime();
    expect(alerts.map(alertText)).toEqual(Array(5).fill(OUTPUT));
  });

  it('looks for placed stacks again when the compose directory was not there', async () => {
    const compose = path.join(dataDir, 'compose');
    fs.mkdirSync(path.join(compose, 'placed'));
    fs.writeFileSync(path.join(compose, 'placed', '.blueprint.json'), JSON.stringify({ blueprintId: 4, revision: 2, lastApplied: 1, applicationId: 'app-hub' }));
    fs.renameSync(compose, `${compose}-away`);
    const old = notify('deploy_failure', OUTPUT, 'placed');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await restartForTheFirstTime();
    expect(warn.mock.calls.flat().join(' ')).toContain('Could not read a compose directory: ENOENT');
    warn.mockRestore();
    expect(alertText(old)).toBe(OUTPUT);
    expect(db().getSystemState(messages.PLACED_PENDING)).not.toBeNull();

    // An entry from after the first run is not touched when the folder is back.
    const later = notify('deploy_failure', OUTPUT, 'placed');
    sql().prepare('UPDATE notification_history SET timestamp = ? WHERE id = ?').run(Date.now() + 60_000, later);
    fs.renameSync(`${compose}-away`, compose);
    await restart();
    expect(alertText(old)).toBe(messages.REMOVED_COMPOSE_MESSAGE);
    expect(alertText(later)).toBe(OUTPUT);
    expect(db().getSystemState(messages.PLACED_PENDING)).toBeNull();
  });

  it('replaces nothing of an ordinary stack that was changed after the first start, when it looks again', async () => {
    gitSource('shop');
    const denied = unreadableFolder('neighbour');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const hook = webhookRun(localId, 'plain', 'deploy', 'failure', OUTPUT);
    const start = task('Start plain', 'auto_start', 'plain', localId, { error: OUTPUT });
    const alert = notify('deploy_failure', OUTPUT, 'plain');
    try {
      sql().prepare('UPDATE webhook_executions SET executed_at = ?').run(Date.now());
      sql().prepare('UPDATE webhooks SET updated_at = 1').run();
      await restartForTheFirstTime();
      expect(db().getSystemState(messages.PLACED_PENDING)).not.toBeNull();
      const kept = [hook(), start.error(), start.last(), alertText(alert)];
      expect(kept).toEqual(Array(4).fill(OUTPUT));

      sql().prepare('UPDATE webhooks SET enabled = 0, updated_at = ?').run(Date.now() + 5000);
      audit('PUT', `/api/scheduled-tasks/${one<number>('SELECT id FROM scheduled_tasks')}`, localId, { at: Date.now() });
      gitSource('plain');
      await restart();
      expect(db().getSystemState(messages.PLACED_PENDING)).not.toBeNull();
      expect([hook(), start.error(), start.last(), alertText(alert)]).toEqual(kept);
    } finally {
      denied.mockRestore();
      warn.mockRestore();
    }
  });

  it('replaces nothing of a stack that came from Git only after the first start, when it looks again', async () => {
    const marker = path.join(dataDir, 'compose', 'web', '.blueprint.json');
    fs.mkdirSync(path.dirname(marker));
    fs.writeFileSync(marker, JSON.stringify({ blueprintId: 4, revision: 1, lastApplied: 1 }));
    const alert = notify('deploy_failure', OUTPUT, 'web');
    notify('deploy_failure', OUTPUT, 'neighbour');
    const denied = unreadableFolder('neighbour');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      await restartForTheFirstTime();
      expect(db().getSystemState(messages.PLACED_PENDING)).not.toBeNull();
    } finally {
      denied.mockRestore();
      warn.mockRestore();
    }

    fs.writeFileSync(marker, JSON.stringify({ blueprintId: 4, revision: 2, lastApplied: Date.now() + 5000, applicationId: 'app-hub', rolloutGenerationId: 'r1' }));
    await restart();
    expect(alertText(alert)).toBe(OUTPUT);
  });

  describe.each([['empty', []], ['another one', ['unrelated']]])('when the compose directory of the first start is %s', (_, others) => {
    const compose = () => path.join(dataDir, 'compose');
    const marker = (lastApplied: number) => {
      fs.mkdirSync(path.join(compose(), 'placed'), { recursive: true });
      fs.writeFileSync(path.join(compose(), 'placed', '.blueprint.json'), JSON.stringify({ blueprintId: 4, revision: 2, lastApplied, applicationId: 'app-hub' }));
    };
    const entries = (stack: string) => {
      const alert = notify('deploy_failure', OUTPUT, stack);
      const hook = webhookRun(localId, stack, 'deploy', 'failure', OUTPUT);
      sql().prepare('UPDATE webhook_executions SET executed_at = ?').run(Date.now());
      sql().prepare('UPDATE webhooks SET updated_at = 1').run();
      const start = task(`Start ${stack}`, 'auto_start', stack, localId, { error: OUTPUT });
      const report = task(`Update ${stack}`, 'update', null, localId, { output: `Stack "${stack}" failed: ${OUTPUT}` });
      return () => [alertText(alert), hook(), start.error(), start.last(), report.output()];
    };
    const kept = (stack: string) => [OUTPUT, OUTPUT, OUTPUT, OUTPUT, `Stack "${stack}" failed: ${OUTPUT}`];
    const pending = () => db().getSystemState(messages.PLACED_PENDING);

    /** The first start with the wrong directory. Returns how to bring the right one back. */
    async function firstStart(): Promise<() => void> {
      marker(1);
      fs.mkdirSync(path.join(compose(), 'plain'));
      fs.renameSync(compose(), `${compose()}-right`);
      for (const name of ['', ...others]) fs.mkdirSync(path.join(compose(), name));
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      await restartForTheFirstTime();
      expect(warn.mock.calls.flat().join(' ')).toContain('No readable folder here for ');
      warn.mockRestore();
      return () => {
        fs.rmSync(compose(), { recursive: true });
        fs.renameSync(`${compose()}-right`, compose());
      };
    }

    it('replaces the messages of a placed stack once the right one is there', async () => {
      const placed = entries('placed');
      const plain = entries('plain');
      const bringBack = await firstStart();
      expect([placed(), plain()]).toEqual([kept('placed'), kept('plain')]);
      const since = pending();
      expect(since).not.toBeNull();
      await restart();
      expect([placed(), pending()]).toEqual([kept('placed'), since]);

      bringBack();
      await restart();
      expect(placed().join()).not.toContain(TEXT);
      expect(plain()).toEqual(kept('plain'));
      expect(pending()).toBeNull();
    });

    it('still does when the stack was placed again in the wrong one', async () => {
      const placed = entries('placed');
      const bringBack = await firstStart();
      marker(Date.now() + 5000);
      await restart();
      expect(placed()).toEqual(kept('placed'));
      expect(pending()).not.toBeNull();
      bringBack();
      await restart();
      expect(placed().join()).not.toContain(TEXT);
    });
  });

  it.each(['compose directory', 'marker'])('looks again when a %s of a second local node could not be read, also for a name the first one has', async (missing) => {
    const second = path.join(dataDir, 'compose-second');
    // Not possible to add today, but a database from before that rule keeps it.
    sql().prepare("INSERT INTO nodes (name, type, compose_dir, is_default, status, created_at) VALUES ('second', 'local', ?, 0, 'online', 1)").run(second);
    fs.mkdirSync(path.join(dataDir, 'compose', 'web'));
    const placeStack = () => {
      fs.mkdirSync(path.join(second, 'web'), { recursive: true });
      fs.writeFileSync(path.join(second, 'web', '.blueprint.json'), JSON.stringify({ blueprintId: 4, revision: 2, lastApplied: 1, applicationId: 'app-hub' }));
    };
    const alert = notify('deploy_failure', OUTPUT, 'web');
    const denied = missing === 'marker' ? unreadableFolder('web', 'compose-second') : null;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      await restartForTheFirstTime();
      expect(alertText(alert)).toBe(OUTPUT);
      expect(db().getSystemState(messages.PLACED_PENDING)).not.toBeNull();
    } finally {
      denied?.mockRestore();
      warn.mockRestore();
    }

    placeStack();
    await restart();
    expect(alertText(alert)).toBe(messages.REMOVED_COMPOSE_MESSAGE);
    expect(db().getSystemState(messages.PLACED_PENDING)).toBeNull();
  });

  it('is done at once when every stack with a failure has its folder', async () => {
    fs.mkdirSync(path.join(dataDir, 'compose', 'plain'));
    gitSource('shop');
    for (const stack of ['shop', 'plain']) notify('deploy_failure', OUTPUT, stack);
    // Neither has a message to remove, so nobody needs to know where they come from.
    task('Start gone', 'auto_start', 'gone', localId, { error: 'Stack "gone" not found' });
    notify('deploy_success', 'gone deployed', 'gone');
    await restartForTheFirstTime();
    expect(db().getSystemState(messages.PLACED_PENDING)).toBeNull();
  });

  it('looks again for a failed mesh redeploy of a placed stack', async () => {
    const compose = path.join(dataDir, 'compose');
    fs.mkdirSync(path.join(compose, 'placed'));
    fs.writeFileSync(path.join(compose, 'placed', '.blueprint.json'), JSON.stringify({ blueprintId: 4, revision: 2, lastApplied: 1, applicationId: 'app-hub' }));
    fs.renameSync(compose, `${compose}-away`);
    audit('POST', `/api/mesh/nodes/${localId}/stacks/placed/redeploy`, localId, { status: 500, summary: `Sencho Mesh: redeploy failed for placed: ${OUTPUT}` });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await restartForTheFirstTime();
    warn.mockRestore();
    const summary = () => one("SELECT summary FROM audit_log WHERE path LIKE '/api/mesh/%'");
    expect(summary()).toContain(TEXT);
    fs.renameSync(`${compose}-away`, compose);
    await restart();
    expect(summary()).toBe(`Sencho Mesh: redeploy failed for placed: ${messages.REMOVED_COMPOSE_MESSAGE}`);
    expect(db().getSystemState(messages.PLACED_PENDING)).toBeNull();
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

  it('recognizes a stack on another node from a pull of its source or a request about it', async () => {
    const pulled = webhookRun(remoteId, 'pulled', 'deploy', 'failure', OUTPUT);
    const hook = one<number>("SELECT id FROM webhooks WHERE stack_name = 'pulled'");
    db().addWebhookExecution({ webhook_id: hook, action: 'git-pull', status: 'success', trigger_source: 'test', duration_ms: 1, error: null, executed_at: Date.now() + 2000 } as never);
    const sourceless = webhookRun(remoteId, 'sourceless', 'deploy', 'failure', OUTPUT);
    db().addWebhookExecution({ webhook_id: one('SELECT MAX(id) FROM webhooks'), action: 'git-pull', status: 'failure', trigger_source: 'test', duration_ms: 1, error: 'No Git source configured for this stack', executed_at: Date.now() + 2000 } as never);
    // A pull that failed, one that is only set up, and one from before the webhook was moved here say nothing.
    const pullFails = webhookRun(remoteId, 'pull-fails', 'git-pull', 'failure', 'connect ECONNREFUSED');
    const pullFailsDeploy = task('Start pull-fails', 'auto_start', 'pull-fails', remoteId, { error: OUTPUT }).error;
    webhookRun(remoteId, 'moved-here', 'git-pull', 'success', 'Pending update ready at abc1234.');
    sql().prepare("UPDATE webhooks SET updated_at = ? WHERE stack_name = 'moved-here'").run(Date.now() + 5000);
    const movedHere = task('Start moved-here', 'auto_start', 'moved-here', remoteId, { error: OUTPUT }).error;
    audit('PUT', '/api/stacks/requested/git-source', remoteId);
    audit('POST', '/api/stacks/refused/git-source/apply', remoteId, { status: 404 });
    audit('POST', '/api/stacks/browsed/git-source/browse', remoteId);
    audit('POST', '/api/stacks/unlinked/git-source/pull', localId);
    audit('POST', '/api/stacks/elsewhere/git-source/pull', 9999);
    const errors = ['requested', 'refused', 'browsed'].map(name => task(`Start ${name}`, 'auto_start', name, remoteId, { error: OUTPUT }).error);
    const local = notify('deploy_failure', OUTPUT, 'unlinked');
    const other = notify('deploy_failure', OUTPUT, 'elsewhere');

    await restartForTheFirstTime();

    expect([pulled(), errors[0](), alertText(local)]).toEqual(Array(3).fill(messages.REMOVED_COMPOSE_MESSAGE));
    expect([sourceless(), errors[1](), errors[2](), pullFailsDeploy(), movedHere()]).toEqual(Array(5).fill(OUTPUT));
    expect(pullFails()).toBe('connect ECONNREFUSED');
    // A request on a node that is gone says nothing about a local stack of that name.
    expect(alertText(other)).toBe(OUTPUT);
  });

  it('counts the runs of a webhook edited since as runs of a Git stack', async () => {
    gitSource('shop');
    const moved = webhookRun(localId, 'shop', 'deploy', 'failure', OUTPUT);
    const skipped = webhookRun(localId, 'shop', 'deploy', 'failure', 'Skipped "shop": another operation (update) is already in progress.');
    const untouched = webhookRun(localId, 'plain', 'deploy', 'failure', OUTPUT);
    sql().prepare("UPDATE webhooks SET stack_name = 'plain', updated_at = ? WHERE stack_name = 'shop'").run(Date.now() + 5000);
    await restartForTheFirstTime();
    expect(moved()).toBe(messages.REMOVED_COMPOSE_MESSAGE);
    expect(skipped()).toContain('another operation');
    expect(untouched()).toBe(OUTPUT);
  });

  it('leaves the runs of an edited webhook alone where no stack comes from Git', async () => {
    const moved = webhookRun(localId, 'one', 'deploy', 'failure', OUTPUT);
    sql().prepare("UPDATE webhooks SET stack_name = 'two', updated_at = ?").run(Date.now() + 5000);
    await restartForTheFirstTime();
    expect(moved()).toBe(OUTPUT);
  });

  it('replaces the reason of a failed mesh redeploy in the audit log', async () => {
    gitSource('shop');
    const redeploy = (stack: string, nodeId: number) => audit('POST', `/api/mesh/nodes/${nodeId}/stacks/${stack}/redeploy`, nodeId, {
      status: 500, summary: `Sencho Mesh: redeploy failed for ${stack}: ${OUTPUT}`,
    });
    redeploy('shop', localId);
    redeploy('plain', localId);
    redeploy('shop', remoteId);
    await restartForTheFirstTime();
    expect(sql().prepare("SELECT summary FROM audit_log WHERE path LIKE '/api/mesh/%' ORDER BY id").pluck().all()).toEqual([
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

  it.each([
    ['', 1],
    [', also when the log does not reach back to the run', Number.MAX_SAFE_INTEGER],
  ])('leaves a task on a container alone when a Git stack has the same name%s', async (_, at) => {
    gitSource('shop');
    const stop = task('Stop container', 'auto_stop', 'shop', localId, { error: OUTPUT });
    sql().prepare("UPDATE scheduled_tasks SET target_type = 'container'").run();
    sql().prepare('DELETE FROM audit_log').run();
    audit('GET', '/api/stacks', localId, { at });
    const alert = notify('system', `Scheduled task "Stop container" (auto_stop) failed: ${OUTPUT}`, 'shop', { actor: 'system:scheduler' });
    await restartForTheFirstTime();
    expect([stop.error(), stop.last()]).toEqual([OUTPUT, OUTPUT]);
    expect(alertText(alert)).toContain(TEXT);
  });

  it('keeps the reason of a run that a restart of Sencho cut off', async () => {
    gitSource('shop');
    const start = task('Start shop', 'auto_start', 'shop', localId, {});
    sql().prepare("UPDATE scheduled_task_runs SET status = 'running'").run();
    db().markStaleRunsAsFailed();
    const reason = start.error();
    await restartForTheFirstTime();
    expect(reason).toBeTruthy();
    expect(start.error()).toBe(reason);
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

describe('scheduled tasks edited after they ran', () => {
  // Runs start at 1 and end at 2; the alert follows, and the edit comes last.
  const edit = (name: string, target: string, action: string) => {
    const id = one<number>('SELECT id FROM scheduled_tasks WHERE name = ?', name);
    sql().prepare('UPDATE scheduled_tasks SET target_id = ?, action = ? WHERE id = ?').run(target, action, id);
    audit('PUT', `/api/scheduled-tasks/${id}`, localId, { at: 100 });
  };
  const failed = (name: string, action: string, stack: string) => {
    const run = task(name, action, stack, localId, { error: OUTPUT });
    const id = notify('system', `Scheduled task "${name}" (${action}) failed: ${OUTPUT}`, stack, { actor: 'system:scheduler' });
    sql().prepare('UPDATE notification_history SET timestamp = 3 WHERE id = ?').run(id);
    return { ...run, id };
  };

  it('follows the stack and action the alert of the same failure names', async () => {
    gitSource('shop');
    const away = failed('Moved away', 'auto_start', 'shop');
    edit('Moved away', 'plain', 'auto_start');
    const here = failed('Moved here', 'auto_start', 'plain');
    edit('Moved here', 'shop', 'auto_start');
    const changed = failed('Changed action', 'auto_start', 'shop');
    edit('Changed action', 'shop', 'scan');

    await restartForTheFirstTime();

    for (const run of [away, changed]) {
      expect([run.error(), run.last()]).toEqual(Array(2).fill(messages.REMOVED_COMPOSE_MESSAGE));
      expect(alertText(run.id)).toMatch(new RegExp(`failed: ${messages.REMOVED_COMPOSE_MESSAGE}$`));
    }
    expect([here.error(), here.last()]).toEqual([OUTPUT, OUTPUT]);
    expect(alertText(here.id)).toContain(TEXT);
  });

  it('counts a run as one of a Git stack when no alert names its stack', async () => {
    gitSource('shop');
    const moved = task('Moved', 'auto_start', 'shop', localId, { error: OUTPUT });
    edit('Moved', 'plain', 'scan');
    const report = (shop: string) => `Stack "shop" failed: ${shop}\nStack "plain" failed: ${OUTPUT}`;
    const update = task('Update', 'update', 'shop', localId, { error: report(OUTPUT), output: report(OUTPUT) });
    edit('Update', 'plain', 'scan');
    await restartForTheFirstTime();
    expect([moved.error(), moved.last()]).toEqual(Array(2).fill(messages.REMOVED_COMPOSE_MESSAGE));
    expect([update.error(), update.last(), update.output()]).toEqual(Array(3).fill(report(messages.REMOVED_COMPOSE_MESSAGE)));
  });

  it('treats a run from before the audit log starts as edited', async () => {
    sql().prepare('UPDATE audit_log SET timestamp = 50').run();
    const alone = task('Alone', 'auto_start', 'plain', localId, { error: OUTPUT });
    await restartForTheFirstTime();
    expect(alone.error()).toBe(OUTPUT);
    gitSource('shop');
    await restartForTheFirstTime();
    expect(alone.error()).toBe(messages.REMOVED_COMPOSE_MESSAGE);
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
    const typed = settle('Reconciliation is suspended: Validation failed: ask the network team');
    const payload = (id: string) => parseReconcileResultPayload(JSON.parse(one('SELECT after_json FROM gitops_history WHERE operation_id = ?', id)));
    const alert = (id: string) => one('SELECT message FROM notification_history WHERE gitops_operation_id = ?', id);
    const before = { failed: payload(failed), fixed: payload(fixed), alert: alert(fixed) };
    expect(alert(failed)).toContain(TEXT);

    await restartForTheFirstTime();

    expect(payload(failed)).toEqual({ ...before.failed, reason: `The source applied, but the deploy failed: ${messages.REMOVED_COMPOSE_MESSAGE}` });
    expect(payload(invalid)?.reason).toBe(`Candidate validation failed: ${messages.REMOVED_COMPOSE_MESSAGE}`);
    expect(payload(fixed)).toEqual(before.fixed);
    expect(payload(typed)?.reason).toBe('Reconciliation is suspended: Validation failed: ask the network team');
    expect(alert(typed)).toContain('Validation failed: ask the network team');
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
    const typed = 'Deploy to node 2 failed: waiting for the new disk';
    const hold = envelope();
    tx.rolloutPaused(held.applicationId, null, `The rollout could not advance: Deploy to node ${localId} failed: ${OUTPUT}`, hold, 'system');
    const own = envelope();
    tx.rolloutPaused(reviewed.applicationId, null, typed, own, 'operator');
    outbox.repairGitOpsOutbox();
    const pauseOf = (id: string) => one('SELECT after_json FROM gitops_history WHERE operation_id = ?', id);
    const ownBefore = pauseOf(own.operationId);
    // Holds whose history was cleaned up are told apart by who placed them.
    const orphan = (actor: string) => notify('gitops_rollout_paused', `GitOps rollout paused for Blueprint "old": Deploy to node 2 failed: ${OUTPUT}`, undefined, { actor });
    const orphans = [orphan('admin'), orphan('system:rollout-dispatch')];

    await restartForTheFirstTime();

    const cleared = `The rollout could not advance: Deploy to node ${localId} failed: ${messages.REMOVED_COMPOSE_MESSAGE}`;
    const reason = (id: string) => one('SELECT pause_reason FROM gitops_applications WHERE id = ?', id);
    expect(reason(held.applicationId)).toBe(cleared);
    expect(reason(reviewed.applicationId)).toBe(typed);
    expect(JSON.parse(one('SELECT after_json FROM gitops_history WHERE operation_id = ?', hold.operationId))).toMatchObject({ pauseReason: cleared, pauseOrigin: 'system' });
    expect(pauseOf(own.operationId)).toBe(ownBefore);
    expect(sql().prepare('SELECT payload_json FROM gitops_settled_outbox').pluck().all().join()).toContain(typed);
    expect(alertText(orphans[0])).toContain(TEXT);
    expect(alertText(orphans[1])).toBe(`GitOps rollout paused for Blueprint "old": Deploy to node 2 failed: ${messages.REMOVED_COMPOSE_MESSAGE}`);
    expect(sql().prepare("SELECT message FROM notification_history WHERE category = 'gitops_rollout_paused' AND message NOT LIKE '%\"old\"%' ORDER BY message").pluck().all()).toEqual([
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
    const first = blueprint('fleet-new', true);
    deployBlueprint(git.id, localId, 'deploy_ack');
    deployBlueprint(git.id, localId, 'deploy_fail', OUTPUT);
    deployBlueprint(git.id, remoteId, 'deploy_ack');
    db().upsertDeployment({ blueprint_id: git.id, node_id: remoteId, status: 'failed', last_error: `withdraw failed: ${OUTPUT}` });
    deployBlueprint(first.id, localId, 'deploy_fail', OUTPUT);
    deployBlueprint(inline.id, localId, 'deploy_ack');
    deployBlueprint(inline.id, localId, 'deploy_fail', OUTPUT);
    deployBlueprint(conflict.id, localId, 'name_conflict', 'A stack named "fleet-db" already exists on this node and is not managed by Sencho.');
    // This error is from before the Blueprint was connected to Git.
    const connected = blueprint('fleet-old', true);
    db().upsertDeployment({ blueprint_id: connected.id, node_id: localId, status: 'failed', last_error: OUTPUT });
    const fix = (name: string) => notify('blueprint_drift_correction_failed', `Auto-fix for "${name}" on node "edge" failed: ${OUTPUT}`, name);
    const alerts = [fix('fleet-web'), fix('inline-web')];
    const redeploy = notify('deploy_failure', OUTPUT, 'fleet-web');

    await restartForTheFirstTime();

    const errorOf = (blueprintId: number, nodeId: number) => db().getDeployment(blueprintId, nodeId)?.last_error;
    expect(errorOf(git.id, localId)).toBe(messages.REMOVED_COMPOSE_MESSAGE);
    expect(errorOf(first.id, localId)).toBe(messages.REMOVED_COMPOSE_MESSAGE);
    expect(errorOf(connected.id, localId)).toBe(OUTPUT);
    expect(errorOf(git.id, remoteId)).toBe(`withdraw failed: ${messages.REMOVED_COMPOSE_MESSAGE}`);
    expect(errorOf(inline.id, localId)).toBe(OUTPUT);
    expect(errorOf(conflict.id, localId)).toContain('already exists on this node');
    expect(alertText(alerts[0])).toBe(`Auto-fix for "fleet-web" on node "edge" failed: ${messages.REMOVED_COMPOSE_MESSAGE}`);
    expect(alertText(alerts[1])).toContain(TEXT);
    expect(alertText(redeploy)).toBe(messages.REMOVED_COMPOSE_MESSAGE);
  });
});

describe('a Blueprint that was detached from Git', () => {
  it('still counts where it ran while it came from Git, and nowhere else', async () => {
    const detached = blueprint('fleet-web', true);
    deployBlueprint(detached.id, localId, 'deploy_ack');
    sql().prepare("UPDATE gitops_applications SET target_mode = 'inline_blueprint', configured_repo_url = NULL WHERE id = ?").run(detached.applicationId);
    deployBlueprint(detached.id, remoteId, 'deploy_fail', OUTPUT);
    const here = notify('deploy_failure', OUTPUT, 'fleet-web');
    const there = task('Start edge', 'auto_start', 'fleet-web', remoteId, { error: OUTPUT });
    await restartForTheFirstTime();
    expect(alertText(here)).toBe(messages.REMOVED_COMPOSE_MESSAGE);
    expect(there.error()).toBe(OUTPUT);
    expect(db().getDeployment(detached.id, remoteId)?.last_error).toBe(OUTPUT);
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

  it('replaces the other files when one cannot be read, and that one on a later start', async () => {
    gitSource('sencho-self');
    seed('sencho-self');
    write('endpoint-provider/stray', 'not a folder');
    const open = fs.openSync;
    const locked = path.join(dataDir, files[0]);
    const denied = vi.spyOn(fs, 'openSync').mockImplementation(((file: string, ...rest: [number]) => {
      if (file === locked) throw Object.assign(new Error('denied'), { code: 'EACCES' });
      return open(file, ...rest);
    }) as never);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      await restartForTheFirstTime();
    } finally {
      denied.mockRestore();
      warn.mockRestore();
    }
    expect(files.slice(1).map(read).join()).not.toContain(TEXT);
    expect(read(files[0])).toContain(TEXT);
    expect(db().getSystemState(messages.FILES_MARKER)).toBeNull();
    await restart();
    expect(read(files[0])).not.toContain(TEXT);
    expect(db().getSystemState(messages.FILES_MARKER)).not.toBeNull();
  });

  it('replaces the message on a later start when the folder of Sencho itself was missing on the first', async () => {
    seed('sencho-self');
    const folder = path.join(dataDir, 'compose', 'sencho-self');
    write(files[0], { ...operationFor('sencho-self'), composeFilePath: path.join(folder, 'compose.yaml') });
    await restartForTheFirstTime();
    expect(db().getSystemState(messages.FILES_MARKER)).toBeNull();
    write('compose/sencho-self/.blueprint.json', { blueprintId: 4, revision: 2, lastApplied: 1, applicationId: 'app-hub' });
    await restart();
    expect(read(files[0])).not.toContain(TEXT);
    expect(db().getSystemState(messages.FILES_MARKER)).not.toBeNull();
  });

  it('looks again for the files when the compose directory could not be read, whatever path they name', async () => {
    seed('sencho-self');
    const compose = path.join(dataDir, 'compose');
    write('compose/sencho-self/.blueprint.json', { blueprintId: 4, revision: 2, lastApplied: 1, applicationId: 'app-hub' });
    fs.renameSync(compose, `${compose}-hidden`);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await restartForTheFirstTime();
    warn.mockRestore();
    expect(db().getSystemState(messages.FILES_MARKER)).toBeNull();
    fs.rmSync(compose, { recursive: true, force: true });
    fs.renameSync(`${compose}-hidden`, compose);
    await restart();
    expect(files.map(read).join()).not.toContain(TEXT);
    expect(db().getSystemState(messages.FILES_MARKER)).not.toBeNull();
  });

  it('does not go by the time of a file on the first run', async () => {
    gitSource('sencho-self');
    seed('sencho-self');
    const later = new Date(Date.now() + 3_600_000);
    for (const file of files) fs.utimesSync(path.join(dataDir, file), later, later);
    await restartForTheFirstTime();
    expect(files.map(read).join()).not.toContain(TEXT);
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

  /** Open the file with no room to grow, and make every change of an alert need some. */
  function withFullDisk(work: (raw: Database.Database) => void): void {
    sql().exec('CREATE TABLE filler (data BLOB); CREATE TRIGGER grow BEFORE UPDATE ON notification_history BEGIN INSERT INTO filler VALUES (zeroblob(4000000)); END');
    close();
    const raw = new Database(path.join(dataDir, 'sencho.db'));
    try {
      raw.pragma(`max_page_count = ${raw.pragma('page_count', { simple: true })}`);
      work(raw);
    } finally {
      raw.exec('DROP TRIGGER grow; DROP TABLE filler');
      raw.close();
    }
  }

  it('says what it was doing and how much room it needs when the disk is full', () => {
    gitSource('shop');
    const alert = notify('deploy_failure', OUTPUT, 'shop');
    sql().prepare('DELETE FROM system_state WHERE key IN (?, ?)').run(messages.ENTRIES_MARKER, messages.FILES_MARKER);
    withFullDisk((raw) => {
      expect(() => messages.removeStoredGitStackMessages(raw, dataDir))
        .toThrow(/^The disk of .* is full\. Sencho was replacing the stored Docker Compose messages .* needs up to [1-9]\d* MiB of free space there\. Nothing was changed\./);
      expect(raw.prepare('SELECT message FROM notification_history WHERE id = ?').pluck().get(alert)).toBe(OUTPUT);
      expect(raw.prepare('SELECT COUNT(*) FROM system_state WHERE key = ?').pluck().get(messages.ENTRIES_MARKER)).toBe(0);
    });
    expect(alertText(alert)).toBe(messages.REMOVED_COMPOSE_MESSAGE);
  });

  it('starts with a full disk when only a later look is left', async () => {
    const alert = notify('deploy_failure', OUTPUT, 'placed');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await restartForTheFirstTime();
    const folder = path.join(dataDir, 'compose', 'placed');
    fs.mkdirSync(folder);
    fs.writeFileSync(path.join(folder, '.blueprint.json'), JSON.stringify({ blueprintId: 4, revision: 2, lastApplied: 1, applicationId: 'app-hub' }));
    withFullDisk(raw => messages.removeStoredGitStackMessages(raw, dataDir));
    expect(warn.mock.calls.flat().join(' ')).toContain('Could not finish; the next start tries again: SQLITE_FULL');
    warn.mockRestore();
    expect(alertText(alert)).toBe(messages.REMOVED_COMPOSE_MESSAGE);
  });

  it('compacts the file for a Git stack whose entries were already deleted', async () => {
    gitSource('shop');
    for (let i = 0; i < 40; i++) notify('deploy_failure', `${OUTPUT}\n${TEXT.repeat(60)}`, 'shop');
    sql().prepare('DELETE FROM notification_history').run();
    const file = path.join(dataDir, 'sencho.db');
    expect(fs.readFileSync(file).includes(TEXT)).toBe(true);
    await restartForTheFirstTime();
    compaction.compactDatabaseIfRequested(sql());
    expect(fs.readFileSync(file).includes(TEXT)).toBe(false);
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
    compaction.compactDatabaseIfRequested(sql());
    const logged = log.mock.calls.flat().join(' ');
    log.mockRestore();
    close();
    expect(fs.readdirSync(dataDir).filter(name => name.startsWith('sencho.db'))).toEqual(['sencho.db']);
    expect(fs.readFileSync(file).includes(TEXT)).toBe(false);
    expect(logged).toContain('Replaced the Compose message on ');
    expect(logged).not.toContain(TEXT);
  });
});
