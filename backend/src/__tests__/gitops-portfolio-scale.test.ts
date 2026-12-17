/**
 * Scale coverage for the GitOps portfolio aggregate. Seeds a Blueprint fleet
 * (5 targets each) and a Direct fleet (1 target each) against the real
 * in-process SQLite layer, with deliberately uneven data (ties, newer
 * service-scoped runs, a failed run, targets without a run, applications
 * without an accepted generation), then:
 *
 *  - guards that a portfolio request issues none of the per-row point reads
 *    the preload replaces, and a bounded number of statements overall, and
 *  - pins that the batched projection equals the per-application one.
 *
 * Set PORTFOLIO_BENCH=1 (and PORTFOLIO_BENCH_OUT=<file>) to also time the
 * service call and the HTTP route at 50, 100 and 200 applications, and
 * PORTFOLIO_KIND=direct for a Direct fleet instead of a Blueprint one. Run the
 * bench alone (`-t measures`) so it starts from an empty fleet.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { appendFileSync } from 'fs';
import type { Request } from 'express';
import { setupTestDb, cleanupTestDb, loginAsTestAdmin } from './helpers/setupTestDb';
import { DatabaseService } from '../services/DatabaseService';
import { FileSystemService } from '../services/FileSystemService';
import { CacheService } from '../services/CacheService';
import { GitOpsStore, emptyTargetRow, runWithGitOpsReadBatch } from '../services/gitops/store';
import { buildGitOpsReadBatch } from '../services/gitops/readBatch';
import { projectApplication } from '../services/gitops/derive';
import { GitOpsTransitions } from '../services/gitops/transitions';
import { aggregateGitOpsPortfolio, resetReachabilityProbesForTests } from '../services/gitops/portfolioAggregator';
import { blueprintApplicationFixture, directApplicationFixture } from './helpers/gitopsFixtures';
import { encodeGitOpsRequiredTargetsJson } from '../services/gitops/json';
import type { GitOpsGenerationRow, GitOpsIntentRevisionRow, GitOpsRolloutCandidateRow } from '../services/gitops/types';

let tmpDir: string;
let app: import('express').Express;
let cookie: string;
const BENCH = process.env.PORTFOLIO_BENCH === '1';
const BENCH_KIND = process.env.PORTFOLIO_KIND === 'direct' ? 'direct' : 'blueprint';
type Kind = 'blueprint' | 'direct';

function adminReq(nodeId: number): Request {
  return { user: { userId: 1, username: 'admin', role: 'admin' }, nodeId, headers: {}, query: {}, params: {} } as unknown as Request;
}

function gen(id: string, applicationId: string): GitOpsGenerationRow {
  return {
    id, application_id: applicationId, commit_sha: 'abc123', repo_url: 'https://github.com/org/repo.git',
    resolved_ref_kind: 'branch', configured_ref: 'main',
    repo_identity_json: '{"host":"github.com","pathname":"/org/repo.git"}', manifest_version: 0,
    candidate_dir: `generations/candidate-${id}`, applied_dir: `generations/applied-${id}-0`,
    expected_invocation_json: '{"composeFileOrder":[],"projectName":null,"projectDirectory":null,"envFileOrder":[]}',
    materialization_fingerprint: 'a'.repeat(64), validation_ok: 1, plan_blocked: 0, change_plan_fingerprint: null,
    operation_id: `op-${id}`, trigger: 'manual', actor: 'tester', previous_generation_id: null,
    redacted_limitations_json: '[]', portable_manifest_json: null, compose_inputs_json: null,
    source_policy_evidence_json: null, security_policy_evidence_json: null, support_requirements_json: null,
    compatibility_requirements_json: null, secret_capability_json: null, created_at: 1,
  };
}

function intent(id: string, applicationId: string, blueprintId: number, stack: string): GitOpsIntentRevisionRow {
  return {
    id, application_id: applicationId, blueprint_id: blueprintId, compose_content_sha256: 'b'.repeat(64),
    blueprint_revision: 1, deploy_stack_name: stack, selector_json: '{"labels":{}}', pinned_node_id: null,
    cordon_implications_json: '{"pinnedOverridesCordon":false}',
    rollout_strategy_json: '{"driftMode":"observe","enabled":true}', runtime_drift_policy: 'observe',
    stateful_policy_json: null, health_failure_rollback_policy_json: null,
    operation_id: `op-${id}`, actor: 'tester', created_at: 1,
  };
}

function candidate(id: string, applicationId: string, intentId: string, nodeIds: number[]): GitOpsRolloutCandidateRow {
  return {
    id, application_id: applicationId, intent_revision_id: intentId, compose_content_sha256: 'b'.repeat(64),
    accepted_generation_id: null, artifact_set_id: null, required_targets_json: encodeGitOpsRequiredTargetsJson(nodeIds),
    authoritative: 1, provenance: 'roster_change', operation_id: `op-${id}`, created_at: 1,
  };
}

let nodeIds: number[] = [];
const seededCount: Record<Kind, number> = { blueprint: 0, direct: 0 };
const LEGACY_STACK = 'scale-legacy-only';

const sourceInput = (stack: string) => ({
  stack_name: stack, repo_url: 'https://github.com/org/repo.git', branch: 'main', compose_path: 'compose.yaml',
  compose_paths: ['compose.yaml'], context_dir: null, sync_env: false, env_path: null, auth_type: 'none',
  encrypted_token: null, encrypted_deploy_key: null, ssh_known_hosts_entry: null, ssh_host_key_fingerprint: null,
  encrypted_ca_bundle: null, auto_apply_on_webhook: false, auto_deploy_on_apply: false,
}) as never;

function healthRun(
  id: string, nodeId: number, stack: string, genId: string,
  over: Partial<Parameters<DatabaseService['insertHealthGateRun']>[0]> = {},
): Parameters<DatabaseService['insertHealthGateRun']>[0] {
  return {
    id, node_id: nodeId, stack_name: stack, trigger_action: 'deploy', status: 'passed', reason: null,
    window_seconds: 30, containers_json: '[]', started_at: 10, ended_at: 20, created_by: 'tester',
    target_scope: 'stack', service_name: null, failure_source: null, deployed_generation_id: genId, ...over,
  };
}

/** Grow one fleet kind to `count` applications. Uneven on purpose, keyed off the index. */
function seedFleet(kind: Kind, count: number): void {
  const db = DatabaseService.getInstance();
  const store = GitOpsStore.getInstance();
  const ids = nodeIds.slice(0, kind === 'direct' ? 1 : 5);
  const prefix = kind === 'direct' ? 'scale-dr' : 'scale-bp';
  db.getDb().transaction(() => {
    for (; seededCount[kind] < count; seededCount[kind] += 1) {
      const i = seededCount[kind];
      const id = `${prefix}-app-${i}`;
      const stack = `${prefix}-stack-${i}`;
      const altStack = `${stack}-alt`;
      const intentId = `${id}-intent`;
      const altIntentId = `${id}-intent-alt`;
      const candId = `${id}-cand`;
      const genId = `${id}-gen`;
      // Every fourth application has no accepted generation yet.
      const accepted = i % 4 === 0 ? null : genId;
      // Odd Direct applications carry a managed-project manifest, so a Git source
      // whose applied commit differs produces managed-project drift.
      store.insertGeneration({ ...gen(genId, id), manifest_version: kind === 'direct' && i % 2 === 1 ? 1 : 0 });
      if (kind === 'direct') {
        store.insertApplication({
          ...directApplicationFixture(id, stack),
          accepted_generation_id: accepted,
          desired_commit_sha: 'abc123',
        });
        // Every sixth Direct application has no Git source at all.
        if (i % 6 !== 5) {
          db.upsertGitSource(sourceInput(stack));
          if (i % 2 === 1 && i % 3 === 0) {
            db.getDb().prepare('UPDATE stack_git_sources SET last_applied_commit_sha = ? WHERE stack_name = ?').run('deadbeef', stack);
          }
        }
      } else {
        const blueprint = db.createBlueprint({
          name: `${prefix}-${i}`, description: null, compose_content: 'services:\n  app:\n    image: nginx\n',
          selector: { type: 'nodes', ids: [] }, drift_mode: 'observe', classification: 'stateless',
          classification_reasons: [], enabled: true, created_by: 'tester',
        });
        store.insertIntentRevision(intent(intentId, id, blueprint.id, stack));
        // A second intent a target can acknowledge, naming a different stack.
        store.insertIntentRevision(intent(altIntentId, id, blueprint.id, altStack));
        store.insertRolloutCandidate(candidate(candId, id, intentId, ids));
        store.insertApplication({
          ...blueprintApplicationFixture(id, blueprint.id),
          target_mode: 'blueprint',
          configured_repo_url: 'https://github.com/org/repo.git',
          intent_revision_id: intentId,
          rollout_candidate_id: candId,
          accepted_generation_id: accepted,
          desired_commit_sha: 'abc123',
        });
      }
      ids.forEach((nodeId, index) => {
        const alt = kind === 'blueprint' && index === 2;
        const runStack = alt ? altStack : stack;
        store.upsertTarget({
          ...emptyTargetRow(id, nodeId, 1),
          desired_generation_id: genId, applied_generation_id: genId, deployed_generation_id: genId,
          healthy_generation_id: genId,
          intent_revision_id: kind === 'direct' ? null : (alt ? altIntentId : intentId),
          rollout_candidate_id: kind === 'direct' ? null : candId,
          last_health_status: 'passed', last_health_generation_id: genId,
        });
        // The last node has no run at all, so a known-absent lookup is exercised.
        if (index === 4) return;
        if (index === 0 && i % 5 === 0) {
          // A tie on started_at: only the id decides, and the higher id goes in
          // first so insertion order alone would pick the wrong run.
          db.insertHealthGateRun(healthRun(`${id}-run-${nodeId}-tie`, nodeId, runStack, genId, { status: 'failed' }));
        }
        db.insertHealthGateRun(healthRun(`${id}-run-${nodeId}`, nodeId, runStack, genId));
        if (index === 0 && i % 3 === 0) {
          db.insertHealthGateRun(healthRun(`${id}-run-${nodeId}-failed`, nodeId, runStack, genId, {
            status: 'failed', reason: 'container exited', started_at: 100, ended_at: 110,
          }));
        }
        if (index === 0 && i % 7 === 0) {
          // A newer service-scoped run must not shadow the stack-scoped one.
          db.insertHealthGateRun(healthRun(`${id}-run-${nodeId}-svc`, nodeId, runStack, genId, {
            target_scope: 'service', service_name: 'web', status: 'failed', started_at: 500, ended_at: 510,
          }));
        }
      });
    }
  })();
}

function seedLegacyOnlySource(): void {
  // A Git source no application owns: the legacy pass must still report it.
  DatabaseService.getInstance().upsertGitSource(sourceInput(LEGACY_STACK));
}

type Counted<T> = { result: T; queries: number; sql: string[] };

function countStatements<T>(fn: () => Promise<T>): Promise<Counted<T>> {
  const raw = DatabaseService.getInstance().getDb() as unknown as { prepare: (sql: string) => Record<string, unknown> };
  const original = raw.prepare;
  const sql: string[] = [];
  raw.prepare = function patched(this: unknown, text: string) {
    const stmt = original.call(this, text);
    return new Proxy(stmt, {
      get(target, prop, receiver) {
        const value = Reflect.get(target, prop, receiver);
        if (typeof value !== 'function') return value;
        if (prop === 'get' || prop === 'all' || prop === 'run' || prop === 'iterate') {
          return (...args: unknown[]) => { sql.push(text.replace(/\s+/g, ' ')); return (value as (...a: unknown[]) => unknown).apply(target, args); };
        }
        return value.bind(target);
      },
    });
  };
  return fn().then(
    (result) => { raw.prepare = original; return { result, queries: sql.length, sql }; },
    (err) => { raw.prepare = original; throw err; },
  );
}

function pct(sorted: number[], p: number): number {
  return sorted[Math.min(sorted.length - 1, Math.ceil(p * sorted.length) - 1)]!;
}

async function measure(label: string, run: () => Promise<unknown>, runs: number, warmup: number) {
  for (let i = 0; i < warmup; i += 1) await run();
  const times: number[] = [];
  for (let i = 0; i < runs; i += 1) {
    const t0 = performance.now();
    await run();
    times.push(performance.now() - t0);
  }
  times.sort((a, b) => a - b);
  const { queries } = await countStatements(run);
  const out = { label, p50: pct(times, 0.5), p95: pct(times, 0.95), max: times[times.length - 1]!, queries };
  if (BENCH) appendFileSync(process.env.PORTFOLIO_BENCH_OUT ?? '/dev/null', `${JSON.stringify(out)}\n`);
  return out;
}

const fetchRows = async () => [];

beforeAll(async () => {
  tmpDir = await setupTestDb();
  ({ app } = await import('../index'));
  cookie = await loginAsTestAdmin(app);
  GitOpsStore.resetForTests();
  GitOpsTransitions.resetForTests();
  const db = DatabaseService.getInstance();
  nodeIds = [db.getNodes()[0]!.id];
  for (let n = 1; n < 5; n += 1) {
    nodeIds.push(db.addNode({
      name: `scale-node-${n}`, type: 'remote', api_url: `http://127.0.0.1:${29900 + n}`, api_token: 'tok',
      compose_dir: '/app/compose', is_default: false,
    }));
  }
}, 120_000);

afterAll(() => cleanupTestDb(tmpDir));

describe('GitOps portfolio scale', () => {
  const SIZE = 40;
  const localReq = () => adminReq(nodeIds[0]!);
  const run = async () => {
    CacheService.getInstance().flush();
    resetReachabilityProbesForTests();
    return aggregateGitOpsPortfolio(localReq(), { fetchRows });
  };

  // The point reads the preload replaces. Any of these appearing during a
  // portfolio request means a read was mis-keyed or fell through to the database.
  const PRELOADED_POINT_READS = [
    'FROM gitops_intent_revisions WHERE id = ?',
    'FROM gitops_generations WHERE id = ?',
    'FROM gitops_rollout_candidates WHERE id = ?',
    'FROM stack_git_sources WHERE stack_name = ?',
    'FROM health_gate_runs WHERE node_id = ? AND stack_name = ?',
    'FROM gitops_target_current WHERE application_id = ?',
    'FROM gitops_applications WHERE id = ?',
  ];

  it('answers a portfolio request without the per-row point reads', async () => {
    seedFleet('blueprint', SIZE);
    seedFleet('direct', SIZE);
    seedLegacyOnlySource();
    await run();
    const { result, queries, sql } = await countStatements(run);
    // 40 Blueprint rows, 40 Direct rows, and the one legacy-only Git source.
    expect(result.rows.length).toBe(2 * SIZE + 1);
    for (const pattern of PRELOADED_POINT_READS) {
      expect(sql.filter((text) => text.includes(pattern)), pattern).toEqual([]);
    }
    // What remains is a fixed handful plus the Blueprint row lookups the batch does not cover.
    expect(queries).toBeLessThanOrEqual(3 * SIZE + 20);
  });

  it('reads Direct applications after the stack listing, so a row removed meanwhile is not served', async () => {
    const store = GitOpsStore.getInstance();
    const victim = 'scale-dr-app-1';
    const setStatus = (status: string) => DatabaseService.getInstance().getDb()
      .prepare('UPDATE gitops_applications SET lifecycle_status = ? WHERE id = ?').run(status, victim);
    const spy = vi.spyOn(FileSystemService.prototype, 'getStacksStrict').mockImplementation(async () => {
      // The application is retired while the stack listing is in flight.
      setStatus('deleted');
      return [];
    });
    try {
      const { rows } = await run();
      expect(rows.some((row) => row.id.endsWith(`:${victim}`))).toBe(false);
    } finally {
      spy.mockRestore();
      setStatus('active');
    }
    expect(store.getApplication(victim)?.lifecycle_status).toBe('active');
  });

  it('reports each Direct stack once and still reports a source no application owns', async () => {
    const { rows } = await run();
    const directStacks = rows.filter((row) => row.stackName?.startsWith('scale-dr-stack-')).map((row) => row.stackName);
    expect(directStacks.length).toBe(SIZE);
    expect(new Set(directStacks).size).toBe(SIZE);
    expect(rows.filter((row) => row.stackName === LEGACY_STACK)).toHaveLength(1);
  });

  it('projects each application the same with and without the preload', () => {
    const store = GitOpsStore.getInstance();
    const apps = [...store.listActiveDirectApplications(), ...store.listLiveBlueprintApplications()];
    expect(apps.length).toBe(2 * SIZE);
    const plain = apps.map((application) => projectApplication(application.id, false));
    const batched = runWithGitOpsReadBatch(
      buildGitOpsReadBatch(apps, DatabaseService.getInstance().getGitSources()),
      () => apps.map((application) => projectApplication(application.id, false)),
    );
    expect(batched).toEqual(plain);
    // The fixture must actually reach the drift path the preload feeds.
    const healthDrift = batched.filter((projection) => projection.targetMode !== 'not_applicable'
      && projection.drift.some((item) => item.class === 'health'));
    expect(healthDrift.length).toBeGreaterThan(0);
    const managedDrift = batched.filter((projection) => projection.targetMode !== 'not_applicable'
      && projection.drift.some((item) => item.class === 'managed_project'));
    expect(managedDrift.length).toBeGreaterThan(0);
  });

  it('picks the same latest stack run as the single read, across ties, scopes and chunk boundaries', () => {
    const db = DatabaseService.getInstance();
    const nodeId = nodeIds[0]!;
    // More pairs than one chunk, so the multi-chunk path runs.
    db.getDb().transaction(() => {
      for (let i = 0; i < 450; i += 1) {
        // Same started_at; the higher id is inserted first, so only `id DESC` picks it.
        db.insertHealthGateRun(healthRun(`chunk-${i}-b`, nodeId, `chunk-stack-${i}`, 'g', { status: 'failed' }));
        db.insertHealthGateRun(healthRun(`chunk-${i}-a`, nodeId, `chunk-stack-${i}`, 'g'));
      }
    })();
    const pairs = [
      ...Array.from({ length: 450 }, (_, i) => ({ nodeId, stackName: `chunk-stack-${i}` })),
      ...Array.from({ length: SIZE }, (_, i) => ({ nodeId, stackName: `scale-bp-stack-${i}` })),
      { nodeId, stackName: 'no-such-stack' },
    ];
    const batched = new Map(db.getLatestStackHealthGateRuns(pairs).map((row) => [`${row.node_id}/${row.stack_name}`, row.id]));
    for (const pair of pairs) {
      const single = db.getLatestStackHealthGateRun(pair.nodeId, pair.stackName);
      expect(batched.get(`${pair.nodeId}/${pair.stackName}`)).toBe(single?.id);
    }
    expect(batched.has(`${nodeId}/no-such-stack`)).toBe(false);
    // The expected winner is the higher id, not merely whatever the single read returns.
    expect(batched.get(`${nodeId}/chunk-stack-0`)).toBe('chunk-0-b');
    expect(batched.get(`${nodeId}/chunk-stack-449`)).toBe('chunk-449-b');
  });

  it('releases the batch after a throw and after a refused await, and refuses nesting', () => {
    const empty = buildGitOpsReadBatch([], []);
    expect(() => runWithGitOpsReadBatch(empty, () => { throw new Error('boom'); })).toThrow('boom');
    expect(() => runWithGitOpsReadBatch(empty, () => Promise.resolve() as never)).toThrow(/await/);
    expect(() => runWithGitOpsReadBatch(empty, () => ({ then: () => undefined }) as never)).toThrow(/await/);
    expect(() => runWithGitOpsReadBatch(empty, () => runWithGitOpsReadBatch(empty, () => 1))).toThrow(/already active/);
    // Every refusal released the batch, so a later run starts clean.
    expect(runWithGitOpsReadBatch(empty, () => 1)).toBe(1);
  });

  it.runIf(BENCH)('measures the aggregate at growing fleet sizes', async () => {
    for (const size of [50, 100, 200]) {
      seedFleet(BENCH_KIND, size);
      await measure(`${BENCH_KIND} service ${size}`, run, 40, 8);
      const route = async () => {
        CacheService.getInstance().flush();
        resetReachabilityProbesForTests();
        const res = await request(app).get('/api/gitops/applications').set('Cookie', cookie);
        expect(res.status).toBe(200);
      };
      await measure(`${BENCH_KIND} route ${size}`, route, 40, 8);
    }
  }, 600_000);
});
