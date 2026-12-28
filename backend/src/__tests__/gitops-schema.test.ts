import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { setupTestDb, cleanupTestDb } from './helpers/setupTestDb';
import { isHubOnlyPath } from '../helpers/proxyExemptPaths';
import { APPLICATIONS_DUE_FOR_RETRY_SQL, GitOpsStore, emptyTargetRow, SOURCES_DUE_FOR_POLL_SQL, SOURCE_APPLICATION_MODE_SQL } from '../services/gitops/store';
import { encodeArtifactEvidenceJson } from '../services/gitops/json';
import type { GitOpsApplicationRow, GitOpsGenerationRow } from '../services/gitops/types';
import { DEFAULT_PLACEMENT_POLICY, DEFAULT_ROLLOUT_AUTHORIZATION_POLICY } from '../services/gitops/policyComposition';

describe('gitops schema', () => {
  let tmpDir: string;

  beforeAll(async () => {
    tmpDir = await setupTestDb();
    GitOpsStore.resetForTests();
  });

  afterAll(() => {
    cleanupTestDb(tmpDir);
  });

  it('creates gitops tables, recovery columns, and the schema version', async () => {
    const { DatabaseService } = await import('../services/DatabaseService');
    const db = DatabaseService.getInstance().getDb();
    const tables = db.prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'gitops_%' ORDER BY name",
    ).all() as Array<{ name: string }>;
    expect(tables.map((row) => row.name)).toEqual([
      'gitops_applications',
      'gitops_approvals',
      'gitops_artifact_sets',
      'gitops_create_checkpoints',
      'gitops_generations',
      'gitops_history',
      'gitops_intent_revisions',
      'gitops_migration_checkpoints',
      'gitops_rollout_candidates',
      'gitops_rollout_generations',
      'gitops_settled_outbox',
      'gitops_sops_identities',
      'gitops_target_current',
    ]);
    const version = db.prepare(
      "SELECT value FROM global_settings WHERE key = 'gitops_schema_version'",
    ).get() as { value: string };
    expect(version.value).toBe('2');
    const recoveryCols = new Set(
      (db.pragma('table_info(stack_update_recovery_generations)') as Array<{ name: string }>).map((c) => c.name),
    );
    expect(recoveryCols.has('gitops_generation_id')).toBe(true);
    expect(recoveryCols.has('gitops_artifact_set_id')).toBe(true);
    expect(recoveryCols.has('gitops_source_acceptance_ref')).toBe(true);
    expect(recoveryCols.has('from_git')).toBe(true);
    expect(recoveryCols.has('desired_target_generation_id')).toBe(false);
    const appCols = new Set(
      (db.pragma('table_info(gitops_applications)') as Array<{ name: string }>).map((c) => c.name),
    );
    expect(appCols.has('desired_target_generation_id')).toBe(false);
    expect(appCols.has('desired_commit_sha')).toBe(true);
    const targetCols = new Set(
      (db.pragma('table_info(gitops_target_current)') as Array<{ name: string }>).map((c) => c.name),
    );
    expect(targetCols.has('desired_generation_id')).toBe(true);
    expect(targetCols.has('candidate_generation_id')).toBe(true);
    expect(targetCols.has('lkg_artifact_set_id')).toBe(true);
    expect(targetCols.has('lkg_unavailable_at')).toBe(true);
    expect(targetCols.has('lkg_unavailable_reason')).toBe(true);
    const candidateCols = new Set(
      (db.pragma('table_info(gitops_rollout_candidates)') as Array<{ name: string }>).map((c) => c.name),
    );
    expect(candidateCols.has('source_acceptance_ref')).toBe(false);
    expect(candidateCols.has('placement_approval_ref')).toBe(false);
    expect(candidateCols.has('preflight_fingerprint')).toBe(false);
    const generationCols = new Set(
      (db.pragma('table_info(gitops_rollout_generations)') as Array<{ name: string }>).map((c) => c.name),
    );
    expect(generationCols.has('id')).toBe(true);
    expect(generationCols.has('application_id')).toBe(true);
    expect(generationCols.has('required_targets_json')).toBe(true);
    expect(generationCols.has('provenance')).toBe(true);
    expect(generationCols.has('supersedes_generation_id')).toBe(true);
  });

  it('retains a source stack reference when an application targets a Blueprint', async () => {
    const { DatabaseService } = await import('../services/DatabaseService');
    const db = DatabaseService.getInstance().getDb();
    const columns = db.pragma('table_info(gitops_applications)') as Array<{ name: string }>;
    expect(columns.map(column => column.name)).toContain('configured_source_stack_name');
    const store = GitOpsStore.getInstance();
    store.insertApplication(directApp('source-reference', 'source-web'));
    expect(db.prepare('SELECT configured_source_stack_name FROM gitops_applications WHERE id = ?')
      .get('source-reference')).toEqual({ configured_source_stack_name: null });
    db.prepare(`UPDATE gitops_applications SET target_mode = 'blueprint', blueprint_id = 90,
      configured_source_stack_name = stack_name, stack_name = NULL WHERE id = ?`).run('source-reference');
    expect(db.prepare('SELECT stack_name, configured_source_stack_name FROM gitops_applications WHERE id = ?')
      .get('source-reference')).toEqual({ stack_name: null, configured_source_stack_name: 'source-web' });
  });

  it('accepts recovery health triggers and keeps deployed_generation_id', async () => {
    const { DatabaseService } = await import('../services/DatabaseService');
    const db = DatabaseService.getInstance();
    db.insertHealthGateRun({
      id: 'rec-1',
      node_id: 1,
      stack_name: 'web',
      trigger_action: 'recovery',
      status: 'observing',
      reason: null,
      window_seconds: 90,
      containers_json: '[]',
      started_at: 1,
      ended_at: null,
      created_by: 'tester',
      target_scope: 'stack',
      service_name: null,
      failure_source: null,
      deployed_generation_id: 'gen-a',
    });
    const row = db.getHealthGateRun(1, 'web', 'rec-1');
    expect(row?.trigger_action).toBe('recovery');
    expect(row?.deployed_generation_id).toBe('gen-a');
  });

  it('rejects invalid target recovery phases and LKG mismatches', async () => {
    const { DatabaseService } = await import('../services/DatabaseService');
    const db = DatabaseService.getInstance().getDb();
    const store = GitOpsStore.getInstance();
    store.insertApplication(directApp('app-lkg', 'lkg-web'));
    store.upsertTarget(emptyTargetRow('app-lkg', 1, 1));
    expect(() => {
      db.prepare("UPDATE gitops_target_current SET recovery_phase = 'armed' WHERE application_id = 'app-lkg'").run();
    }).toThrow();
    expect(() => {
      store.upsertTarget({
        ...emptyTargetRow('app-lkg', 1, 2),
        lkg_generation_id: 'gen-missing',
        lkg_artifact_set_id: 'art-missing',
      });
    }).toThrow(/lkg_artifact_set_id/);
  });

  it('enforces one live Blueprint application across both Blueprint modes', async () => {
    const store = GitOpsStore.getInstance();
    store.insertApplication(inlineApp('bp-inline', 7));
    expect(store.assertNoLiveBlueprintApplication(7).ok).toBe(false);
    expect(() => store.insertApplication(blueprintApp('bp-git', 7))).toThrow();
    const { DatabaseService } = await import('../services/DatabaseService');
    DatabaseService.getInstance().getDb().prepare(
      "UPDATE gitops_applications SET lifecycle_status = 'detached' WHERE id = 'bp-inline'",
    ).run();
    store.insertApplication(blueprintApp('bp-git', 7));
    expect(store.getApplication('bp-git')?.target_mode).toBe('blueprint');
  });

  it('round-trips recovery GitOps columns as null on legacy-shaped inserts', async () => {
    const { DatabaseService } = await import('../services/DatabaseService');
    const db = DatabaseService.getInstance();
    db.insertStackUpdateRecoveryGeneration({
      id: 'recov-1',
      node_id: 1,
      stack_name: 'web',
      status: 'candidate',
      phase: 'captured',
      is_current: 1,
      backup_slot_id: null,
      content_path: null,
      operation_kind: null,
      override_path: null,
      services_json: '[]',
      health_gate_id: null,
      gate_retain_until: null,
      artifact_expires_at: null,
      operation_lease_expires_at: null,
      created_at: 1,
      updated_at: 1,
      created_by: 'tester',
      artifacts_retired: 0,
      released_at: null,
      released_by: null,
    });
    const row = db.getStackUpdateRecoveryGeneration('recov-1');
    expect(row?.gitops_generation_id ?? null).toBeNull();
    expect(row?.gitops_artifact_set_id ?? null).toBeNull();
    expect(row?.gitops_source_acceptance_ref ?? null).toBeNull();
    db.insertStackUpdateRecoveryGeneration({
      id: 'recov-2',
      node_id: 1,
      stack_name: 'web',
      status: 'candidate',
      phase: 'captured',
      is_current: 0,
      backup_slot_id: null,
      content_path: null,
      operation_kind: null,
      override_path: null,
      services_json: '[]',
      health_gate_id: null,
      gate_retain_until: null,
      artifact_expires_at: null,
      operation_lease_expires_at: null,
      created_at: 2,
      updated_at: 2,
      created_by: 'tester',
      artifacts_retired: 0,
      released_at: null,
      released_by: null,
      gitops_generation_id: 'gen-a',
      gitops_artifact_set_id: 'art-a',
      gitops_source_acceptance_ref: 'acc-a',
    });
    const bound = db.getStackUpdateRecoveryGeneration('recov-2');
    expect(bound?.gitops_generation_id).toBe('gen-a');
    expect(bound?.gitops_artifact_set_id).toBe('art-a');
    expect(bound?.gitops_source_acceptance_ref).toBe('acc-a');
  });

  it('enforces one live Direct application per stack and frees the name on tombstone', async () => {
    const store = GitOpsStore.getInstance();
    store.insertApplication(directApp('dup-first', 'dup-web'));
    expect(() => store.insertApplication(directApp('dup-second', 'dup-web'))).toThrow();
    const { DatabaseService } = await import('../services/DatabaseService');
    DatabaseService.getInstance().getDb().prepare(
      "UPDATE gitops_applications SET lifecycle_status = 'deleted' WHERE id = 'dup-first'",
    ).run();
    store.insertApplication(directApp('dup-second', 'dup-web'));
    expect(store.getApplication('dup-second')?.stack_name).toBe('dup-web');
  });

  it('declares due-query SQL whose static terms all appear in the partial due indexes', async () => {
    const { DatabaseService } = await import('../services/DatabaseService');
    const db = DatabaseService.getInstance().getDb();

    // The planner only prefers a partial index once table statistics exist
    // (without ANALYZE it picked the plain lifecycle_status index on a tiny
    // table), so instead of asserting a plan, pin the contract: every static
    // WHERE term of the exported due scans must also appear in the matching
    // index WHERE. A term added to one side without the other would silently
    // stop the index from serving the scan, which is exactly what this
    // catches. The SQL constants are the real strings the store runs.
    const indexes = db.prepare(
      "SELECT name, sql FROM sqlite_master WHERE type = 'index' AND name IN ('idx_gitops_app_poll_due','idx_gitops_app_retry_due')",
    ).all() as Array<{ name: string; sql: string }>;
    const sqlOf = (name: string) => indexes.find((i) => i.name === name)?.sql ?? '';

    const staticTerms = (sql: string): string[] =>
      sql.split('\n').map((line) => line.trim().replace(/^(WHERE|AND)\s+/i, '').trim()).filter((line) => line.length > 0);

    const pollTerms = staticTerms(SOURCES_DUE_FOR_POLL_SQL).filter((t) =>
      t.startsWith(SOURCE_APPLICATION_MODE_SQL) || t.startsWith("lifecycle_status = 'active'") || t.startsWith('suspended_at IS NULL') || t.startsWith('active_operation_stage IS NULL') || t.startsWith('next_poll_at IS NOT NULL') || t.startsWith('retry_at IS NULL'));
    for (const term of pollTerms) {
      expect(sqlOf('idx_gitops_app_poll_due')).toContain(term);
    }
    expect(pollTerms).toEqual([
      SOURCE_APPLICATION_MODE_SQL,
      "lifecycle_status = 'active'",
      'suspended_at IS NULL',
      'active_operation_stage IS NULL',
      'next_poll_at IS NOT NULL',
      'retry_at IS NULL',
    ]);

    const retryTerms = staticTerms(APPLICATIONS_DUE_FOR_RETRY_SQL).filter((t) =>
      t.startsWith('retry_at IS NOT NULL') || t.startsWith(SOURCE_APPLICATION_MODE_SQL) || t.startsWith("lifecycle_status = 'active'") || t.startsWith('suspended_at IS NULL') || t.startsWith('active_operation_stage IS NULL'));
    for (const term of retryTerms) {
      expect(sqlOf('idx_gitops_app_retry_due')).toContain(term);
    }
    expect(retryTerms).toEqual([
      'retry_at IS NOT NULL',
      SOURCE_APPLICATION_MODE_SQL,
      "lifecycle_status = 'active'",
      'suspended_at IS NULL',
      'active_operation_stage IS NULL',
    ]);
  });

  it('keeps blueprints and node-labels hub-only and git-sources proxyable', () => {
    expect(isHubOnlyPath('/api/blueprints')).toBe(true);
    expect(isHubOnlyPath('/api/blueprints/1')).toBe(true);
    expect(isHubOnlyPath('/api/node-labels')).toBe(true);
    expect(isHubOnlyPath('/api/node-labels/1')).toBe(true);
    expect(isHubOnlyPath('/api/git-sources')).toBe(false);
    expect(isHubOnlyPath('/api/gitops/history')).toBe(false);
  });

  it('inserts unresolved artifact evidence without advancing authority', () => {
    const store = GitOpsStore.getInstance();
    store.insertApplication(directApp('app-art', 'art-web'));
    store.insertGeneration(generation('gen-art', 'app-art'));
    store.insertArtifactSet({
      id: 'art-1',
      generation_id: 'gen-art',
      evidence_version: 1,
      authoritative: 0,
      qualification: 'unresolved',
      evidence_json: encodeArtifactEvidenceJson({ kind: 'unresolved' }),
      created_at: 1,
    });
    expect(store.getArtifactSet('art-1')?.qualification).toBe('unresolved');
  });

  it('round-trips resolved_ref_kind for a tag-resolved generation', async () => {
    const store = GitOpsStore.getInstance();
    store.insertApplication(directApp('app-tag', 'tag-web'));
    const { DatabaseService } = await import('../services/DatabaseService');
    const raw = DatabaseService.getInstance().getDb();
    raw.prepare("UPDATE gitops_applications SET configured_ref = 'v1' WHERE id = 'app-tag'").run();
    store.insertGeneration({
      ...generation('gen-tag', 'app-tag'),
      commit_sha: 'abc123',
      configured_ref: 'v1',
      resolved_ref_kind: 'tag',
    });
    const row = store.getGeneration('gen-tag');
    expect(row?.resolved_ref_kind).toBe('tag');
    expect(row?.configured_ref).toBe('v1');
  });

  it('round-trips the portable generation contract fields, defaulting to null for legacy rows', async () => {
    const store = GitOpsStore.getInstance();
    store.insertApplication(directApp('app-portable', 'portable-web'));
    store.insertGeneration({
      ...generation('gen-portable-legacy', 'app-portable'),
    });
    const legacy = store.getGeneration('gen-portable-legacy');
    expect(legacy?.portable_manifest_json).toBeNull();
    expect(legacy?.compose_inputs_json).toBeNull();
    expect(legacy?.source_policy_evidence_json).toBeNull();
    expect(legacy?.security_policy_evidence_json).toBeNull();
    expect(legacy?.support_requirements_json).toBeNull();
    expect(legacy?.compatibility_requirements_json).toBeNull();

    store.insertGeneration({
      ...generation('gen-portable-new', 'app-portable'),
      portable_manifest_json: '{"files":[]}',
      compose_inputs_json: '{"composeFileOrder":["compose.yaml"]}',
      source_policy_evidence_json: '{"policy":"manual"}',
      security_policy_evidence_json: '{"status":"allowed"}',
      support_requirements_json: '{}',
      compatibility_requirements_json: '{}',
      secret_capability_json: null,
    });
    const populated = store.getGeneration('gen-portable-new');
    expect(populated?.portable_manifest_json).toBe('{"files":[]}');
    expect(populated?.compose_inputs_json).toBe('{"composeFileOrder":["compose.yaml"]}');
    expect(populated?.source_policy_evidence_json).toBe('{"policy":"manual"}');
  });

  describe('migrateGitOpsSourcePolicy', () => {
    // The migration is private like its siblings; tests reach it through the
    // same cast the git-source migrations use.
    let db: import('../services/DatabaseService').DatabaseService;
    let store: import('../services/gitops/store').GitOpsStore;
    let migrate: () => void;

    beforeAll(async () => {
      const { DatabaseService } = await import('../services/DatabaseService');
      db = DatabaseService.getInstance();
    });

    const forcePolicy = (id: string, policy: string): void => {
      db.getDb().prepare(
        "UPDATE gitops_applications SET source_policy = ? WHERE id = ?",
      ).run(policy, id);
    };

    beforeAll(async () => {
      const { GitOpsStore } = await import('../services/gitops/store');
      store = GitOpsStore.getInstance();
      migrate = (db as unknown as { migrateGitOpsSourcePolicy: () => void }).migrateGitOpsSourcePolicy.bind(db);
      // Two sources: one with the legacy boolean off, one with it on. Each gets
      // a live direct application whose policy is forced to 'manual' before the
      // migration runs, proving the migration only touches rows with a matching
      // git source (rows without one must keep their policy).
      db.upsertGitSource({
        stack_name: 'mig-off',
        repo_url: 'https://github.com/example/repo.git',
        branch: 'main',
        compose_path: 'compose.yaml',
        compose_paths: ['compose.yaml'],
        context_dir: null,
        sync_env: false,
        env_path: null,
        auth_type: 'none',
        encrypted_token: null, encrypted_deploy_key: null, ssh_known_hosts_entry: null,
        ssh_host_key_fingerprint: null, encrypted_ca_bundle: null,
        auto_apply_on_webhook: false,
        auto_deploy_on_apply: false,
        last_applied_commit_sha: null,
        last_applied_content_hash: null,
        pending_commit_sha: null,
        pending_compose_content: null,
        pending_env_content: null,
        pending_fetched_at: null,
        last_debounce_at: null,
      });
      db.upsertGitSource({
        stack_name: 'mig-on',
        repo_url: 'https://github.com/example/repo.git',
        branch: 'main',
        compose_path: 'compose.yaml',
        compose_paths: ['compose.yaml'],
        context_dir: null,
        sync_env: false,
        env_path: null,
        auth_type: 'none',
        encrypted_token: null, encrypted_deploy_key: null, ssh_known_hosts_entry: null,
        ssh_host_key_fingerprint: null, encrypted_ca_bundle: null,
        auto_apply_on_webhook: true,
        auto_deploy_on_apply: false,
        last_applied_commit_sha: null,
        last_applied_content_hash: null,
        pending_commit_sha: null,
        pending_compose_content: null,
        pending_env_content: null,
        pending_fetched_at: null,
        last_debounce_at: null,
      });
      store.insertApplication(directApp('app-mig-off', 'mig-off'));
      store.insertApplication(directApp('app-mig-on', 'mig-on'));
      store.insertApplication(directApp('app-mig-orphan', 'mig-orphan'));
      forcePolicy('app-mig-off', 'manual');
      forcePolicy('app-mig-on', 'manual');
      forcePolicy('app-mig-orphan', 'manual');
      // The constructor migration ran while the test DB was provisioned, so
      // reset to the pre-migration state this describe block simulates.
      db.updateGlobalSetting('gitops_schema_version', '1');
    });

    it('converts auto_apply_on_webhook 0 to review and 1 to automatic', () => {
      migrate();
      expect(store.getApplication('app-mig-off')?.source_policy).toBe('review');
      expect(store.getApplication('app-mig-on')?.source_policy).toBe('automatic');
    });

    it('leaves rows without a matching git source untouched', () => {
      migrate();
      expect(store.getApplication('app-mig-orphan')?.source_policy).toBe('manual');
    });

    it('is idempotent', () => {
      migrate();
      migrate();
      expect(store.getApplication('app-mig-off')?.source_policy).toBe('review');
      expect(store.getApplication('app-mig-on')?.source_policy).toBe('automatic');
    });

    it('does not run when gitops_schema_version is already 2', () => {
      db.updateGlobalSetting('gitops_schema_version', '2');
      forcePolicy('app-mig-on', 'manual');
      migrate();
      expect(store.getApplication('app-mig-on')?.source_policy).toBe('manual');
    });

    it('seeds gitops_poll_interval_mins to 0', () => {
      expect(db.getGitOpsPollIntervalMins()).toBe(0);
    });

    it('falls back to 0 and warns on an invalid stored value', () => {
      db.updateGlobalSetting('gitops_poll_interval_mins', 'not-a-number');
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        expect(db.getGitOpsPollIntervalMins()).toBe(0);
        expect(console.warn).toHaveBeenCalled();
      } finally {
        vi.restoreAllMocks();
        db.updateGlobalSetting('gitops_poll_interval_mins', '0');
      }
    });
  });

  it('defaults controller-owned columns to manual, off, and zero on a fresh application', async () => {
    const store = GitOpsStore.getInstance();
    store.insertApplication(directApp('app-ctrl', 'ctrl-web'));
    const app = store.getApplication('app-ctrl');
    expect(app?.source_policy).toBe('manual');
    expect(app?.poll_interval_secs).toBeNull();
    expect(app?.next_poll_at).toBeNull();
    expect(app?.attempt_seq).toBe(0);
  });

  it('round-trips a configured poll interval and policy', async () => {
    const store = GitOpsStore.getInstance();
    store.insertApplication({
      ...directApp('app-ctrl2', 'ctrl2-web'),
      source_policy: 'automatic',
      placement_policy: DEFAULT_PLACEMENT_POLICY,
      rollout_authorization_policy: DEFAULT_ROLLOUT_AUTHORIZATION_POLICY,
        placement_policy_refusal_reason: null,
        placement_policy_refused_at: null,
      poll_interval_secs: 120,
      next_poll_at: 5000,
      attempt_seq: 3,
    });
    const app = store.getApplication('app-ctrl2');
    expect(app?.source_policy).toBe('automatic');
    expect(app?.poll_interval_secs).toBe(120);
    expect(app?.next_poll_at).toBe(5000);
    expect(app?.attempt_seq).toBe(3);
  });

  it('round-trips fetched_resolved_ref_kind on application fetch transitions', async () => {
    const store = GitOpsStore.getInstance();
    store.insertApplication(directApp('app-fetch-kind', 'fetch-web'));
    const { GitOpsTransitions } = await import('../services/gitops/transitions');
    const tx = GitOpsTransitions.getInstance();
    const env = { operationId: 'op-fetch-kind', actor: 'tester', trigger: 'manual', at: Date.now() };
    tx.fetchStarted('app-fetch-kind', env);
    tx.fetched('app-fetch-kind', 'abc123', env, 'tag');
    const app = store.getApplication('app-fetch-kind');
    expect(app?.fetched_commit_sha).toBe('abc123');
    expect(app?.fetched_resolved_ref_kind).toBe('tag');
  });
});

function directApp(id: string, stackName: string): GitOpsApplicationRow {
  return {
    id,
    lifecycle_key: `direct:${stackName}`,
    lifecycle_status: 'active',
    target_mode: 'direct',
    stack_name: stackName,
    configured_source_stack_name: null,
    blueprint_id: null,
    configured_repo_url: 'https://github.com/org/repo.git',
    repo_identity_json: '{"host":"github.com","pathname":"/org/repo.git"}',
    configured_ref: 'main',
    compose_paths_json: '["compose.yml"]',
    context_dir: null,
    sync_env: 0,
    env_path: null,
    materialization_fingerprint: 'a'.repeat(64),
    desired_commit_sha: null,
    fetched_commit_sha: null,
    fetched_resolved_ref_kind: null,
    candidate_generation_id: null,
    accepted_generation_id: null,
    candidate_plan_blocked: 0,
    review_required: 0,
    review_block_reason: null,
    artifact_set_id: null,
    latest_artifact_set_id: null,
    intent_revision_id: null,
    rollout_candidate_id: null,
    rollout_generation_id: null,
    source_acceptance_ref: null,
    placement_approval_ref: null,
    rollout_authorization_ref: null,
    legacy_combined_approval_ref: null,
    preflight_fingerprint: null,
    latest_preflight_evidence_json: null,
    latest_operation_id: null,
    active_operation_id: null,
    active_operation_stage: null,
    active_operation_at: null,
    active_generation_id: null,
    pause_at: null,
    pause_reason: null,
    pause_origin: 'operator',
    source_suspended_reason: null,
    source_policy: 'manual',
    placement_policy: DEFAULT_PLACEMENT_POLICY,
    rollout_authorization_policy: DEFAULT_ROLLOUT_AUTHORIZATION_POLICY,
        placement_policy_refusal_reason: null,
        placement_policy_refused_at: null,
    poll_interval_secs: null,
    next_poll_at: null,
    attempt_seq: 0,
    partial_json: null,
    failure_stage: null,
    failure_class: null,
    failure_at: null,
    retry_at: null,
    retry_count: 0,
    suspended_at: null,
    recovery_ref: null,
    recovery_phase: null,
    interruption_stage: null,
    interruption_at: null,
    interruption_operation_id: null,
    interruption_generation_id: null,
    evidence_fresh_at: null,
    evidence_limitations_json: null,
    created_at: 1,
    updated_at: 1,
  };
}

function inlineApp(id: string, blueprintId: number): GitOpsApplicationRow {
  return {
    ...directApp(id, 'unused'),
    lifecycle_key: `blueprint:${blueprintId}`,
    target_mode: 'inline_blueprint',
    stack_name: null,
    blueprint_id: blueprintId,
    configured_repo_url: null,
    repo_identity_json: null,
    configured_ref: null,
    compose_paths_json: null,
    materialization_fingerprint: null,
  };
}

function blueprintApp(id: string, blueprintId: number): GitOpsApplicationRow {
  return {
    ...directApp(id, 'unused'),
    lifecycle_key: `blueprint:${blueprintId}`,
    target_mode: 'blueprint',
    stack_name: null,
    blueprint_id: blueprintId,
    configured_repo_url: 'https://github.com/org/repo.git',
  };
}

function generation(id: string, applicationId: string): GitOpsGenerationRow {
  return {
    id,
    application_id: applicationId,
    commit_sha: 'abc123',
    repo_url: 'https://github.com/org/repo.git',
    resolved_ref_kind: 'branch',
    configured_ref: 'main',
    repo_identity_json: '{"host":"github.com","pathname":"/org/repo.git"}',
    manifest_version: 0,
    candidate_dir: 'generations/candidate-abc123',
    applied_dir: 'generations/applied-abc123-0',
    expected_invocation_json: '{"composeFileOrder":["compose.yml"],"projectName":null,"projectDirectory":null,"envFileOrder":[]}',
    materialization_fingerprint: 'a'.repeat(64),
    validation_ok: 1,
    plan_blocked: 0,
    change_plan_fingerprint: null,
    operation_id: 'op-1',
    trigger: 'manual',
    actor: 'tester',
    previous_generation_id: null,
    redacted_limitations_json: '[]',
    portable_manifest_json: null,
    compose_inputs_json: null,
    source_policy_evidence_json: null,
    security_policy_evidence_json: null,
    support_requirements_json: null,
    compatibility_requirements_json: null,
    secret_capability_json: null,
    created_at: 1,
  };
}
