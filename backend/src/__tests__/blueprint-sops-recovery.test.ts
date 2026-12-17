/**
 * Rollback of a Blueprint stack on the hub whose environment file is SOPS
 * ciphertext. The decrypt key is chosen only from hub records: the recovery
 * row's generation, its application, and that application's source stack.
 * The stack's own marker never selects a key, and a stack another Blueprint
 * owns is never decrypted. Uses the repository's test-only age identity.
 */
import fs from 'fs';
import path from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { setupTestDb, cleanupTestDb } from './helpers/setupTestDb';
import { directApplicationFixture } from './helpers/gitopsFixtures';
import type { GitOpsApplicationRow, GitOpsGenerationRow } from '../services/gitops/types';

let tmpDir: string;
let GitOpsStore: typeof import('../services/gitops/store').GitOpsStore;
let DatabaseService: typeof import('../services/DatabaseService').DatabaseService;
let NodeRegistry: typeof import('../services/NodeRegistry').NodeRegistry;
let SopsIdentityStore: typeof import('../services/gitops/sops/identityStore').SopsIdentityStore;
let prepareRecoveryComposeOverlay: typeof import('../services/gitops/sops/prepareOverlay').prepareRecoveryComposeOverlay;
let destroyGitOpsOverlay: typeof import('../services/gitops/sops/prepareOverlay').destroyGitOpsOverlay;

const fixtureDir = path.join(__dirname, 'fixtures', 'sops');
const IDENTITY = fs.readFileSync(path.join(fixtureDir, 'test-only-identity.txt'), 'utf8').trim();
const CIPHERTEXT = fs.readFileSync(path.join(fixtureDir, 'secrets.enc.env'), 'utf8');
const RECIPIENT = /sops_age__list_0__map_recipient=(age1[0-9a-z]+)/.exec(CIPHERTEXT)![1];

beforeAll(async () => {
  tmpDir = await setupTestDb();
  ({ GitOpsStore } = await import('../services/gitops/store'));
  ({ DatabaseService } = await import('../services/DatabaseService'));
  ({ NodeRegistry } = await import('../services/NodeRegistry'));
  ({ SopsIdentityStore } = await import('../services/gitops/sops/identityStore'));
  ({ prepareRecoveryComposeOverlay, destroyGitOpsOverlay } = await import('../services/gitops/sops/prepareOverlay'));
});

afterAll(() => cleanupTestDb(tmpDir));

let counter = 0;

/** A Git-managed Blueprint on the hub, its source stack's key, and a generation recording the encrypted .env. */
async function seedBlueprint(opts: { withSourceKey: boolean }) {
  counter += 1;
  const blueprintName = `bp-sops-${counter}`;
  const sourceStack = `src-sops-${counter}`;
  const blueprintId = DatabaseService.getInstance().createBlueprint({
    name: blueprintName,
    description: null,
    compose_content: 'services:\n  web:\n    image: alpine\n',
    selector: { type: 'nodes', ids: [NodeRegistry.getInstance().getDefaultNodeId()] },
    drift_mode: 'suggest',
    classification: 'stateless',
    classification_reasons: [],
    enabled: true,
    created_by: 'tester',
  }).id;
  const applicationId = `app-bp-sops-${counter}`;
  const app: GitOpsApplicationRow = {
    ...directApplicationFixture(applicationId, sourceStack),
    target_mode: 'blueprint',
    lifecycle_key: `blueprint:${blueprintId}`,
    stack_name: null,
    configured_source_stack_name: sourceStack,
    blueprint_id: blueprintId,
  };
  GitOpsStore.getInstance().insertApplication(app);
  const generationId = `gen-bp-sops-${counter}`;
  GitOpsStore.getInstance().insertGeneration({
    id: generationId,
    application_id: applicationId,
    commit_sha: 'a'.repeat(40),
    repo_url: 'https://github.com/example/repo.git',
    configured_ref: 'main',
    resolved_ref_kind: 'branch',
    repo_identity_json: '{"host":"github.com","pathname":"/example/repo.git"}',
    manifest_version: 1,
    candidate_dir: 'generations/candidate',
    applied_dir: 'generations/applied',
    expected_invocation_json: '{}',
    materialization_fingerprint: 'c'.repeat(64),
    validation_ok: 1,
    plan_blocked: 0,
    change_plan_fingerprint: null,
    operation_id: `op-${generationId}`,
    trigger: 'manual',
    actor: 'tester',
    previous_generation_id: null,
    redacted_limitations_json: '[]',
    portable_manifest_json: null,
    compose_inputs_json: null,
    source_policy_evidence_json: null,
    security_policy_evidence_json: null,
    support_requirements_json: null,
    compatibility_requirements_json: '{}',
    secret_capability_json: JSON.stringify({
      policy: 'allow_plaintext',
      inputs: [{ role: 'env', encryption: 'sops-age', recipientIds: [RECIPIENT], sourcePath: '.env', materializedPath: '.env' }],
      ready: true,
      requiredRecipients: [RECIPIENT],
    }),
    created_at: Date.now(),
  } as GitOpsGenerationRow);
  if (opts.withSourceKey) {
    await SopsIdentityStore.getInstance().importIdentity({ applicationId, stackName: sourceStack, identity: IDENTITY });
  }
  return { blueprintName, sourceStack, applicationId, generationId };
}

function writeStack(stackName: string, files: Record<string, string>): string {
  const dir = path.join(NodeRegistry.getInstance().getComposeDir(NodeRegistry.getInstance().getDefaultNodeId()), stackName);
  fs.mkdirSync(dir, { recursive: true });
  for (const [rel, content] of Object.entries(files)) fs.writeFileSync(path.join(dir, rel), content, { mode: 0o600 });
  return dir;
}

describe('hub-local Blueprint SOPS recovery', () => {
  it('decrypts the restored .env with the source stack key, resolved from hub records', async () => {
    const seeded = await seedBlueprint({ withSourceKey: true });
    writeStack(seeded.blueprintName, { 'compose.yaml': 'services:\n  web:\n    image: alpine\n', '.env': CIPHERTEXT });

    const prep = await prepareRecoveryComposeOverlay({
      stackName: seeded.blueprintName,
      nodeId: NodeRegistry.getInstance().getDefaultNodeId(),
      gitopsGenerationId: seeded.generationId,
    });

    expect(prep && 'overlayDir' in prep).toBe(true);
    if (prep && 'overlayDir' in prep) {
      expect(fs.readFileSync(path.join(prep.overlayDir, '.env'), 'utf8')).toContain('DB_PASSWORD=hunter2');
      expect(prep.binding.applicationId).toBe(seeded.applicationId);
      await destroyGitOpsOverlay(prep.binding);
    }
  });

  it('refuses with missing_key when the hub no longer holds the source key', async () => {
    const seeded = await seedBlueprint({ withSourceKey: false });
    writeStack(seeded.blueprintName, { 'compose.yaml': 'services:\n  web:\n    image: alpine\n', '.env': CIPHERTEXT });

    const prep = await prepareRecoveryComposeOverlay({
      stackName: seeded.blueprintName,
      nodeId: NodeRegistry.getInstance().getDefaultNodeId(),
      gitopsGenerationId: seeded.generationId,
    });

    expect(prep).toMatchObject({ failureClass: 'missing_key' });
  });

  it('does not decrypt a stack another Blueprint owns, whatever its marker says', async () => {
    const owner = await seedBlueprint({ withSourceKey: true });
    // A different stack holding the owner's ciphertext, with a marker naming
    // the owner's application. The recovery row's generation belongs to an
    // application whose Blueprint is not this stack.
    const foreign = `foreign-${counter}`;
    writeStack(foreign, {
      'compose.yaml': 'services:\n  web:\n    image: alpine\n',
      '.env': CIPHERTEXT,
      '.blueprint.json': JSON.stringify({ blueprintId: 999, revision: 1, lastApplied: 1, applicationId: owner.applicationId }),
    });

    const prep = await prepareRecoveryComposeOverlay({
      stackName: foreign,
      nodeId: NodeRegistry.getInstance().getDefaultNodeId(),
      gitopsGenerationId: owner.generationId,
    });

    expect(prep).toBeNull();
  });
});

describe('node-side Blueprint SOPS recovery', () => {
  const HUB = 'hub-rollback-test';

  function leafStack(blueprintId: number): string {
    counter += 1;
    const stackName = `leaf-rb-${counter}`;
    writeStack(stackName, {
      'compose.yaml': 'services:\n  web:\n    image: alpine\n',
      '.env': CIPHERTEXT,
      '.blueprint.json': JSON.stringify({ blueprintId, revision: 1, lastApplied: 1, applicationId: 'hub-app', generationId: 'gen-prev' }),
    });
    return stackName;
  }

  it('decrypts restored ciphertext with the node key pinned to this hub and Blueprint', async () => {
    const stackName = leafStack(12);
    await SopsIdentityStore.getInstance().importBlueprintTarget({ stackName, identity: IDENTITY, pin: { hubInstanceId: HUB, blueprintId: 12 } });

    const prep = await prepareRecoveryComposeOverlay({
      stackName,
      nodeId: NodeRegistry.getInstance().getDefaultNodeId(),
      gitopsGenerationId: 'gen-prev',
      blueprintKeyPin: { hubInstanceId: HUB, blueprintId: 12 },
    });

    expect(prep && 'overlayDir' in prep).toBe(true);
    if (prep && 'overlayDir' in prep) {
      expect(fs.readFileSync(path.join(prep.overlayDir, '.env'), 'utf8')).toContain('DB_PASSWORD=hunter2');
      await destroyGitOpsOverlay(prep.binding);
    }
  });

  it('refuses with missing_key when only an unpinned key is held', async () => {
    const stackName = leafStack(13);
    await SopsIdentityStore.getInstance().importBlueprintTarget({ stackName, identity: IDENTITY });

    const prep = await prepareRecoveryComposeOverlay({
      stackName,
      nodeId: NodeRegistry.getInstance().getDefaultNodeId(),
      gitopsGenerationId: 'gen-prev',
      blueprintKeyPin: { hubInstanceId: HUB, blueprintId: 13 },
    });

    expect(prep).toMatchObject({ failureClass: 'missing_key' });
  });

  it('does not decrypt when the stack belongs to another Blueprint', async () => {
    const stackName = leafStack(14);
    await SopsIdentityStore.getInstance().importBlueprintTarget({ stackName, identity: IDENTITY, pin: { hubInstanceId: HUB, blueprintId: 15 } });

    const prep = await prepareRecoveryComposeOverlay({
      stackName,
      nodeId: NodeRegistry.getInstance().getDefaultNodeId(),
      gitopsGenerationId: 'gen-prev',
      blueprintKeyPin: { hubInstanceId: HUB, blueprintId: 15 },
    });

    expect(prep).toBeNull();
  });

  it('decides nothing without a pin from the hub', async () => {
    const stackName = leafStack(16);
    await SopsIdentityStore.getInstance().importBlueprintTarget({ stackName, identity: IDENTITY, pin: { hubInstanceId: HUB, blueprintId: 16 } });

    const prep = await prepareRecoveryComposeOverlay({
      stackName,
      nodeId: NodeRegistry.getInstance().getDefaultNodeId(),
      gitopsGenerationId: 'gen-prev',
    });

    expect(prep).toBeNull();
  });
});
