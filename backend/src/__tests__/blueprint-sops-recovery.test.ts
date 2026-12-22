/**
 * Rollback of a Blueprint stack on the hub whose environment file is SOPS
 * ciphertext. The decrypt key is chosen only from hub records: the recovery
 * row's generation, its application, and that application's source stack.
 * The stack's own marker never selects a key, and a stack another Blueprint
 * owns is never decrypted. Uses the repository's test-only age identity.
 */
import fs from 'fs';
import { execFileSync } from 'child_process';
import path from 'path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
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
async function seedBlueprint(opts: {
  withSourceKey: boolean;
  extraInputs?: Array<Record<string, unknown>>;
  /** Replaces the generation's managed, encrypted .env entry. */
  envInput?: Record<string, unknown>;
  requiredRecipients?: string[];
}) {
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
      inputs: [
        opts.envInput ?? { role: 'env', encryption: 'sops-age', recipientIds: [RECIPIENT], sourcePath: '.env', materializedPath: '.env' },
        ...(opts.extraInputs ?? []),
      ],
      ready: true,
      requiredRecipients: opts.requiredRecipients ?? (opts.envInput ? [] : [RECIPIENT]),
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
  it('reads the operator\'s own env files, which the rollout never wrote, as recovery always has', async () => {
    // A repository with no .env and an optional local.env it does not hold:
    // discovery records both unmanaged, with no materialized path.
    const seeded = await seedBlueprint({
      withSourceKey: true,
      envInput: { role: 'env', encryption: 'none', recipientIds: [], sourcePath: '.env', materializedPath: null },
      extraInputs: [{ role: 'env', encryption: 'none', recipientIds: [], sourcePath: 'local.env', materializedPath: null }],
    });
    const dir = writeStack(seeded.blueprintName, {
      'compose.yaml': 'services:\n  web:\n    image: alpine\n',
      '.env': `A=${'x'.repeat(70 * 1024)}\n`,
    });
    const outside = fs.mkdtempSync(path.join(tmpDir, 'operator-host-'));
    fs.writeFileSync(path.join(outside, 'local.env'), 'B=2\n');
    fs.symlinkSync(path.join(outside, 'local.env'), path.join(dir, 'local.env'));

    await expect(prepareRecoveryComposeOverlay({
      stackName: seeded.blueprintName,
      nodeId: NodeRegistry.getInstance().getDefaultNodeId(),
      gitopsGenerationId: seeded.generationId,
    })).resolves.toBeNull();
  });

  it('reads a Blueprint generation\'s inputs that are not env files as recovery always has', async () => {
    const seeded = await seedBlueprint({
      withSourceKey: true,
      extraInputs: [
        { role: 'secret', encryption: 'none', recipientIds: [], sourcePath: 'secrets/keystore.p12', materializedPath: 'secrets/keystore.p12' },
        { role: 'config', encryption: 'none', recipientIds: [], sourcePath: 'config/ca.pem', materializedPath: 'config/ca.pem' },
      ],
    });
    const dir = writeStack(seeded.blueprintName, { 'compose.yaml': 'services:\n  web:\n    image: alpine\n', '.env': CIPHERTEXT });
    fs.mkdirSync(path.join(dir, 'secrets'));
    fs.writeFileSync(path.join(dir, 'secrets/keystore.p12'), Buffer.alloc(100 * 1024, 7));
    const outside = fs.mkdtempSync(path.join(tmpDir, 'outside-ca-'));
    fs.writeFileSync(path.join(outside, 'ca.pem'), `-----BEGIN CERTIFICATE-----\n${'A'.repeat(200 * 1024)}\n`);
    fs.mkdirSync(path.join(dir, 'config'));
    fs.symlinkSync(path.join(outside, 'ca.pem'), path.join(dir, 'config/ca.pem'));

    const prep = await prepareRecoveryComposeOverlay({
      stackName: seeded.blueprintName,
      nodeId: NodeRegistry.getInstance().getDefaultNodeId(),
      gitopsGenerationId: seeded.generationId,
    });

    expect(prep && 'overlayDir' in prep).toBe(true);
    if (prep && 'overlayDir' in prep) await destroyGitOpsOverlay(prep.binding);
  });

  it('refuses a .env the generation records when it is a link out of the stack', async () => {
    const seeded = await seedBlueprint({ withSourceKey: true });
    const dir = writeStack(seeded.blueprintName, { 'compose.yaml': 'services:\n  web:\n    image: alpine\n' });
    const outside = fs.mkdtempSync(path.join(tmpDir, 'outside-gen-'));
    fs.writeFileSync(path.join(outside, 'secret.env'), CIPHERTEXT);
    fs.symlinkSync(path.join(outside, 'secret.env'), path.join(dir, '.env'));

    await expect(prepareRecoveryComposeOverlay({
      stackName: seeded.blueprintName,
      nodeId: NodeRegistry.getInstance().getDefaultNodeId(),
      gitopsGenerationId: seeded.generationId,
    })).rejects.toThrow(/"\.env".*no longer a regular file/);
  });

  it('reads an env file discovery recorded with a trailing slash as the delivered file it is', async () => {
    const seeded = await seedBlueprint({
      withSourceKey: true,
      envInput: { role: 'env', encryption: 'none', recipientIds: [], sourcePath: 'app.env/', materializedPath: 'app.env/' },
    });
    const dir = writeStack(seeded.blueprintName, { 'compose.yaml': 'services:\n  web:\n    image: alpine\n' });
    const outside = fs.mkdtempSync(path.join(tmpDir, 'outside-slash-'));
    fs.writeFileSync(path.join(outside, 'app.env'), CIPHERTEXT);
    fs.symlinkSync(path.join(outside, 'app.env'), path.join(dir, 'app.env'));

    await expect(prepareRecoveryComposeOverlay({
      stackName: seeded.blueprintName,
      nodeId: NodeRegistry.getInstance().getDefaultNodeId(),
      gitopsGenerationId: seeded.generationId,
    })).rejects.toThrow(/"app\.env".*no longer a regular file/);
  });

  it('decrypts an encrypted env file recorded with a trailing slash once, as one file', async () => {
    const seeded = await seedBlueprint({
      withSourceKey: true,
      envInput: { role: 'env', encryption: 'sops-age', recipientIds: [RECIPIENT], sourcePath: 'app.env/', materializedPath: 'app.env/' },
      requiredRecipients: [RECIPIENT],
    });
    writeStack(seeded.blueprintName, { 'compose.yaml': 'services:\n  web:\n    image: alpine\n', 'app.env': CIPHERTEXT });
    const prep = await prepareRecoveryComposeOverlay({
      stackName: seeded.blueprintName,
      nodeId: NodeRegistry.getInstance().getDefaultNodeId(),
      gitopsGenerationId: seeded.generationId,
    });

    expect(prep && 'overlayDir' in prep, JSON.stringify(prep)).toBe(true);
    if (prep && 'overlayDir' in prep) await destroyGitOpsOverlay(prep.binding);
  });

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

  it('does not ask for an encrypted file, or its key, that the rollout left out', async () => {
    const seeded = await seedBlueprint({
      withSourceKey: true,
      extraInputs: [{
        role: 'env', encryption: 'sops-age', recipientIds: ['age1notheld'],
        sourcePath: 'deploy/.env', materializedPath: 'deploy/.env', missedOnNode: { declaredPaths: [], projectEnv: true },
      }],
      requiredRecipients: [RECIPIENT, 'age1notheld'],
    });
    writeStack(seeded.blueprintName, { 'compose.yaml': 'services:\n  web:\n    image: alpine\n', '.env': CIPHERTEXT });

    const prep = await prepareRecoveryComposeOverlay({
      stackName: seeded.blueprintName,
      nodeId: NodeRegistry.getInstance().getDefaultNodeId(),
      gitopsGenerationId: seeded.generationId,
    });

    expect(prep && 'overlayDir' in prep, JSON.stringify(prep)).toBe(true);
    if (prep && 'overlayDir' in prep) await destroyGitOpsOverlay(prep.binding);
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

  describe('reads the env files a marker lists without following, blocking on or over-reading them', () => {
    function markedStack(blueprintId: number, files: Record<string, string> = {}): { stackName: string; dir: string } {
      counter += 1;
      const stackName = `leaf-rd-${counter}`;
      const dir = writeStack(stackName, {
        'compose.yaml': 'services:\n  web:\n    image: alpine\n',
        '.blueprint.json': JSON.stringify({
          blueprintId, revision: 1, lastApplied: 1, applicationId: 'hub-app', generationId: 'gen-prev',
          envInputs: [{ path: 'conf/app.env', sha256: 'a'.repeat(64) }],
        }),
        ...files,
      });
      fs.mkdirSync(path.join(dir, 'conf'), { recursive: true });
      return { stackName, dir };
    }

    async function prepare(stackName: string, blueprintId: number) {
      await SopsIdentityStore.getInstance().importBlueprintTarget({ stackName, identity: IDENTITY, pin: { hubInstanceId: HUB, blueprintId } });
      return prepareRecoveryComposeOverlay({
        stackName,
        nodeId: NodeRegistry.getInstance().getDefaultNodeId(),
        gitopsGenerationId: 'gen-prev',
        blueprintKeyPin: { hubInstanceId: HUB, blueprintId },
      });
    }

    it('refuses a listed path that is a link out of the stack, without reading through it', async () => {
      const { stackName, dir } = markedStack(31);
      const outside = fs.mkdtempSync(path.join(tmpDir, 'outside-'));
      fs.writeFileSync(path.join(outside, 'app.env'), CIPHERTEXT);
      fs.symlinkSync(path.join(outside, 'app.env'), path.join(dir, 'conf/app.env'));

      await expect(prepare(stackName, 31)).rejects.toThrow(/conf\/app\.env.*no longer a regular file/);
    });

    it('refuses a listed path that is a FIFO at once, instead of waiting for a writer', async () => {
      const { stackName, dir } = markedStack(32);
      execFileSync('mkfifo', [path.join(dir, 'conf/app.env')]);

      await expect(prepare(stackName, 32)).rejects.toThrow(/no longer a regular file/);
    }, 5_000);

    it('refuses a listed file larger than a rollout delivers', async () => {
      const { stackName, dir } = markedStack(33);
      fs.writeFileSync(path.join(dir, 'conf/app.env'), `A=${'x'.repeat(64 * 1024)}\n`);

      await expect(prepare(stackName, 33)).rejects.toThrow(/larger than the 64 KiB a rollout delivers/);
    });

    it('still decrypts a listed file that is a regular file in the stack', async () => {
      const { stackName, dir } = markedStack(34);
      fs.writeFileSync(path.join(dir, 'conf/app.env'), CIPHERTEXT);

      const prep = await prepare(stackName, 34);
      expect(prep && 'overlayDir' in prep).toBe(true);
      if (prep && 'overlayDir' in prep) await destroyGitOpsOverlay(prep.binding);
    });

    it('skips a FIFO at an unlisted stack-root .env at once instead of waiting, and treats a FIFO marker as none', async () => {
      const { stackName, dir } = markedStack(35);
      execFileSync('mkfifo', [path.join(dir, '.env')]);
      expect(await prepare(stackName, 35)).toBeNull();

      const second = markedStack(36);
      fs.rmSync(path.join(second.dir, '.blueprint.json'));
      execFileSync('mkfifo', [path.join(second.dir, '.blueprint.json')]);
      fs.writeFileSync(path.join(second.dir, '.env'), CIPHERTEXT);
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      try {
        expect(await prepare(second.stackName, 36)).toBeNull();
        expect(warn.mock.calls.map((call) => String(call[0]))).toContain(
          '[GitOps] Rollback found the Blueprint marker of a stack is not a regular file; it is treated as no marker',
        );
      } finally {
        warn.mockRestore();
      }
    }, 5_000);
  });
  describe('reads every env file a record lists the same strict way, the stack-root .env included', () => {
    function stackListing(blueprintId: number, listed: string[], files: Record<string, string> = {}): { stackName: string; dir: string } {
      counter += 1;
      const stackName = `leaf-ls-${counter}`;
      const dir = writeStack(stackName, {
        'compose.yaml': 'services:\n  web:\n    image: alpine\n',
        '.blueprint.json': JSON.stringify({
          blueprintId, revision: 1, lastApplied: 1, applicationId: 'hub-app', generationId: 'gen-prev',
          envInputs: listed.map((rel) => ({ path: rel, sha256: 'a'.repeat(64) })),
        }),
        ...files,
      });
      return { stackName, dir };
    }

    async function prepareFor(stackName: string, blueprintId: number) {
      await SopsIdentityStore.getInstance().importBlueprintTarget({ stackName, identity: IDENTITY, pin: { hubInstanceId: HUB, blueprintId } });
      return prepareRecoveryComposeOverlay({
        stackName,
        nodeId: NodeRegistry.getInstance().getDefaultNodeId(),
        gitopsGenerationId: 'gen-prev',
        blueprintKeyPin: { hubInstanceId: HUB, blueprintId },
      });
    }

    it('refuses a listed .env that is a link out of the stack', async () => {
      const { stackName, dir } = stackListing(41, ['.env']);
      const outside = fs.mkdtempSync(path.join(tmpDir, 'outside-'));
      fs.writeFileSync(path.join(outside, 'secret.env'), CIPHERTEXT);
      fs.symlinkSync(path.join(outside, 'secret.env'), path.join(dir, '.env'));

      await expect(prepareFor(stackName, 41)).rejects.toThrow(/"\.env".*no longer a regular file/);
    });

    it('refuses a listed .env larger than a rollout delivers, without reading it whole', async () => {
      const { stackName } = stackListing(42, ['.env'], { '.env': `A=${'x'.repeat(200 * 1024)}\n` });

      await expect(prepareFor(stackName, 42)).rejects.toThrow(/"\.env".*larger than the 64 KiB/);
    });

    it('refuses a listed .env that is a FIFO at once', async () => {
      const { stackName, dir } = stackListing(43, ['.env']);
      execFileSync('mkfifo', [path.join(dir, '.env')]);

      await expect(prepareFor(stackName, 43)).rejects.toThrow(/"\.env".*no longer a regular file/);
    }, 5_000);

    it('refuses a listed file whose directory is a link, even to a regular file', async () => {
      const { stackName, dir } = stackListing(44, ['conf/app.env']);
      const outside = fs.mkdtempSync(path.join(tmpDir, 'outside-dir-'));
      fs.writeFileSync(path.join(outside, 'app.env'), CIPHERTEXT);
      fs.symlinkSync(outside, path.join(dir, 'conf'));

      await expect(prepareFor(stackName, 44)).rejects.toThrow(/"conf\/app\.env".*a directory on its path is a link/);
    });

    it('still decrypts a listed .env and conf/app.env that are regular files in the stack', async () => {
      const { stackName, dir } = stackListing(45, ['.env', 'conf/app.env'], { '.env': CIPHERTEXT });
      fs.mkdirSync(path.join(dir, 'conf'));
      fs.writeFileSync(path.join(dir, 'conf/app.env'), CIPHERTEXT);

      const prep = await prepareFor(stackName, 45);
      expect(prep && 'overlayDir' in prep).toBe(true);
      if (prep && 'overlayDir' in prep) {
        expect(fs.readFileSync(path.join(prep.overlayDir, '.env'), 'utf8')).toContain('DB_PASSWORD=hunter2');
        await destroyGitOpsOverlay(prep.binding);
      }
    });

    it('refuses a delivered .env that is a link to /dev/null, naming why', async () => {
      const { stackName, dir } = stackListing(48, ['.env']);
      fs.symlinkSync('/dev/null', path.join(dir, '.env'));

      await expect(prepareFor(stackName, 48)).rejects.toThrow(/"\.env".*no longer a regular file/);
    });

    it('refuses a delivered file whose directory, near or far, became a file, naming why', async () => {
      const near = stackListing(49, ['conf/app.env']);
      fs.writeFileSync(path.join(near.dir, 'conf'), 'not a directory\n');
      await expect(prepareFor(near.stackName, 49)).rejects.toThrow(/"conf\/app\.env".*no longer a directory/);

      const far = stackListing(50, ['conf/deep/app.env']);
      fs.writeFileSync(path.join(far.dir, 'conf'), 'not a directory\n');
      await expect(prepareFor(far.stackName, 50)).rejects.toThrow(/"conf\/deep\/app\.env".*no longer a directory/);
    });

    it('reads a large but valid plaintext .env under the cap and proceeds', async () => {
      const { stackName } = stackListing(46, ['.env'], { '.env': `A=${'x'.repeat(60 * 1024)}\n` });

      await expect(prepareFor(stackName, 46)).resolves.toBeNull();
    });

    it('reads a configured project env file no rollout delivered as recovery always has, through a link and past the cap', async () => {
      const { stackName, dir } = stackListing(47, []);
      const outside = fs.mkdtempSync(path.join(tmpDir, 'outside-db-'));
      fs.writeFileSync(path.join(outside, 'shared.env'), `A=${'x'.repeat(70 * 1024)}\n`);
      fs.symlinkSync(path.join(outside, 'shared.env'), path.join(dir, 'shared.env'));
      DatabaseService.getInstance().setStackProjectEnvFiles(NodeRegistry.getInstance().getDefaultNodeId(), stackName, ['shared.env']);

      await expect(prepareFor(stackName, 47)).resolves.toBeNull();
    });
  });
});
