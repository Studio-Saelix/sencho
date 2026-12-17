/**
 * Scale coverage for the GitOps portfolio aggregate. Seeds N applications with
 * T targets each against the real in-process SQLite layer, then:
 *
 *  - guards that a portfolio request costs a bounded number of statements per
 *    application rather than one per intent, generation, Git source and
 *    health run it reads, and
 *  - pins that the batched projection equals the per-application one.
 *
 * Set PORTFOLIO_BENCH=1 (and PORTFOLIO_BENCH_OUT=<file>) to also time the
 * service call and the HTTP route at 50, 100 and 200 applications, and
 * PORTFOLIO_KIND=direct for a Direct fleet instead of a Blueprint one.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { appendFileSync } from 'fs';
import type { Request } from 'express';
import { setupTestDb, cleanupTestDb, loginAsTestAdmin } from './helpers/setupTestDb';
import { DatabaseService } from '../services/DatabaseService';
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
const KIND = process.env.PORTFOLIO_KIND === 'direct' ? 'direct' : 'blueprint';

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
let seeded = 0;

/** Grow the seeded fleet to `count` applications, each on the first `targets` nodes. */
function seedTo(count: number, targets: number): void {
  const db = DatabaseService.getInstance();
  const store = GitOpsStore.getInstance();
  const ids = nodeIds.slice(0, targets);
  db.getDb().transaction(() => {
    for (; seeded < count; seeded += 1) {
      const i = seeded;
      const id = `scale-app-${i}`;
      const stack = `scale-stack-${i}`;
      const intentId = `${id}-intent`;
      const candId = `${id}-cand`;
      const genId = `${id}-gen`;
      store.insertGeneration(gen(genId, id));
      if (KIND === 'direct') {
        store.insertApplication({
          ...directApplicationFixture(id, stack),
          accepted_generation_id: genId,
          desired_commit_sha: 'abc123',
        });
        db.upsertGitSource({
          stack_name: stack, repo_url: 'https://github.com/org/repo.git', branch: 'main', compose_path: 'compose.yaml',
          compose_paths: ['compose.yaml'], context_dir: null, sync_env: false, env_path: null, auth_type: 'none',
          encrypted_token: null, encrypted_deploy_key: null, ssh_known_hosts_entry: null, ssh_host_key_fingerprint: null,
          encrypted_ca_bundle: null, auto_apply_on_webhook: false, auto_deploy_on_apply: false,
        } as never);
      } else {
        const blueprint = db.createBlueprint({
          name: `scale-bp-${i}`, description: null, compose_content: 'services:\n  app:\n    image: nginx\n',
          selector: { type: 'nodes', ids: [] }, drift_mode: 'observe', classification: 'stateless',
          classification_reasons: [], enabled: true, created_by: 'tester',
        });
        store.insertIntentRevision(intent(intentId, id, blueprint.id, stack));
        store.insertRolloutCandidate(candidate(candId, id, intentId, ids));
        store.insertApplication({
          ...blueprintApplicationFixture(id, blueprint.id),
          target_mode: 'blueprint',
          configured_repo_url: 'https://github.com/org/repo.git',
          intent_revision_id: intentId,
          rollout_candidate_id: candId,
          accepted_generation_id: genId,
          desired_commit_sha: 'abc123',
        });
      }
      for (const nodeId of ids) {
        store.upsertTarget({
          ...emptyTargetRow(id, nodeId, 1),
          desired_generation_id: genId, applied_generation_id: genId, deployed_generation_id: genId,
          healthy_generation_id: genId, intent_revision_id: KIND === 'direct' ? null : intentId,
          rollout_candidate_id: KIND === 'direct' ? null : candId,
          last_health_status: 'passed', last_health_generation_id: genId,
        });
        db.insertHealthGateRun({
          id: `${id}-run-${nodeId}`, node_id: nodeId, stack_name: stack, trigger_action: 'deploy', status: 'passed',
          reason: null, window_seconds: 30, containers_json: '[]', started_at: 10, ended_at: 20, created_by: 'tester',
          target_scope: 'stack', service_name: null, failure_source: null, deployed_generation_id: genId,
        });
      }
    }
  })();
}

function countStatements<T>(fn: () => Promise<T>): Promise<{ result: T; queries: number }> {
  const raw = DatabaseService.getInstance().getDb() as unknown as { prepare: (sql: string) => Record<string, unknown> };
  const original = raw.prepare;
  let queries = 0;
  raw.prepare = function patched(this: unknown, sql: string) {
    const stmt = original.call(this, sql);
    return new Proxy(stmt, {
      get(target, prop, receiver) {
        const value = Reflect.get(target, prop, receiver);
        if (typeof value !== 'function') return value;
        if (prop === 'get' || prop === 'all' || prop === 'run' || prop === 'iterate') {
          return (...args: unknown[]) => { queries += 1; return (value as (...a: unknown[]) => unknown).apply(target, args); };
        }
        return value.bind(target);
      },
    });
  };
  return fn().then(
    (result) => { raw.prepare = original; return { result, queries }; },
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
  const localReq = () => adminReq(nodeIds[0]!);
  const run = async () => {
    CacheService.getInstance().flush();
    resetReachabilityProbesForTests();
    return aggregateGitOpsPortfolio(localReq(), { fetchRows });
  };

  it('answers a portfolio request in a bounded number of statements per application', async () => {
    const size = 40;
    seedTo(size, KIND === 'direct' ? 1 : 5);
    await run();
    const { result, queries } = await countStatements(run);
    expect(result.rows.length).toBe(size);
    // Unbatched, this shape cost about 25 statements per application (one per
    // intent, generation, Git source and health run read). The batched read
    // path holds it to a few per application plus a fixed handful.
    expect(queries).toBeLessThanOrEqual(5 * size + 40);
  });

  it('projects each application the same with and without the preload', () => {
    const store = GitOpsStore.getInstance();
    const apps = KIND === 'direct' ? store.listActiveDirectApplications() : store.listLiveBlueprintApplications();
    const db = DatabaseService.getInstance();
    // One failed health run and one missing intent, so the preload's known-absent
    // and found paths both differ from a plain "everything present" fixture.
    const failing = apps[0]!;
    const failingTargets = store.listTargets(failing.id);
    const stack = failing.stack_name ?? `scale-stack-${failing.id.replace('scale-app-', '')}`;
    db.insertHealthGateRun({
      id: `${failing.id}-run-failed`, node_id: failingTargets[0]!.node_id, stack_name: stack, trigger_action: 'deploy',
      status: 'failed', reason: 'container exited', window_seconds: 30, containers_json: '[]', started_at: 100,
      ended_at: 110, created_by: 'tester', target_scope: 'stack', service_name: null, failure_source: null,
      deployed_generation_id: `${failing.id}-gen`,
    });
    const plain = apps.map((application) => projectApplication(application.id, false));
    const batched = runWithGitOpsReadBatch(
      buildGitOpsReadBatch(apps, db.getGitSources()),
      () => apps.map((application) => projectApplication(application.id, false)),
    );
    expect(batched).toEqual(plain);
  });

  it('refuses a batch that spans an await', () => {
    const empty = buildGitOpsReadBatch([], []);
    expect(() => runWithGitOpsReadBatch(empty, () => Promise.resolve() as never)).toThrow(/await/);
    // The refusal released the batch, so a later read is not served from it.
    expect(() => runWithGitOpsReadBatch(empty, () => 1)).not.toThrow();
  });

  it.runIf(BENCH)('measures the aggregate at growing fleet sizes', async () => {
    for (const size of [50, 100, 200]) {
      seedTo(size, KIND === 'direct' ? 1 : 5);
      expect((await run()).rows.length).toBe(size);
      await measure(`${KIND} service ${size}`, run, 40, 8);
      const route = async () => {
        CacheService.getInstance().flush();
        resetReachabilityProbesForTests();
        const res = await request(app).get('/api/gitops/applications').set('Cookie', cookie);
        expect(res.status).toBe(200);
      };
      await measure(`${KIND} route ${size}`, route, 40, 8);
    }
  }, 600_000);
});
