/**
 * A Git-managed Blueprint rollout to the hub's own node with a SOPS-encrypted
 * .env: the ciphertext is written to the stack directory, and the deploy runs
 * through a short-lived decrypt overlay opened with the source stack's key.
 * The key and the files come from what the dispatcher resolved from hub
 * records; nothing on disk chooses them. Uses the repository's test-only key.
 */
import fs from 'fs';
import path from 'path';
import { createHash } from 'crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { setupTestDb, cleanupTestDb } from './helpers/setupTestDb';
import { directApplicationFixture } from './helpers/gitopsFixtures';
import type { GitOpsApplicationRow, GitOpsGenerationRow } from '../services/gitops/types';

let tmpDir: string;
let DatabaseService: typeof import('../services/DatabaseService').DatabaseService;
let BlueprintService: typeof import('../services/BlueprintService').BlueprintService;
let ComposeService: typeof import('../services/ComposeService').ComposeService;
let NodeRegistry: typeof import('../services/NodeRegistry').NodeRegistry;
let SopsIdentityStore: typeof import('../services/gitops/sops/identityStore').SopsIdentityStore;

const fixtureDir = path.join(__dirname, 'fixtures', 'sops');
const IDENTITY = fs.readFileSync(path.join(fixtureDir, 'test-only-identity.txt'), 'utf8').trim();
const CIPHERTEXT = fs.readFileSync(path.join(fixtureDir, 'secrets.enc.env'), 'utf8');
const RECIPIENT = /sops_age__list_0__map_recipient=(age1[0-9a-z]+)/.exec(CIPHERTEXT)![1];

beforeAll(async () => {
  tmpDir = await setupTestDb();
  ({ DatabaseService } = await import('../services/DatabaseService'));
  ({ BlueprintService } = await import('../services/BlueprintService'));
  ({ ComposeService } = await import('../services/ComposeService'));
  ({ NodeRegistry } = await import('../services/NodeRegistry'));
  ({ SopsIdentityStore } = await import('../services/gitops/sops/identityStore'));
});

afterAll(() => cleanupTestDb(tmpDir));

beforeEach(() => {
  vi.restoreAllMocks();
});

let counter = 0;

async function seed(opts: { withSourceKey: boolean }) {
  counter += 1;
  const db = DatabaseService.getInstance();
  const nodeId = NodeRegistry.getInstance().getDefaultNodeId();
  const sourceStack = `src-hub-${counter}`;
  const bp = db.createBlueprint({
    name: `bp-hub-${counter}`,
    description: null,
    compose_content: 'services:\n  web:\n    image: alpine\n',
    selector: { type: 'nodes', ids: [nodeId] },
    drift_mode: 'suggest',
    classification: 'stateless',
    classification_reasons: [],
    enabled: true,
    created_by: 'tester',
  });
  const application: GitOpsApplicationRow = {
    ...directApplicationFixture(`app-hub-${counter}`, sourceStack),
    target_mode: 'blueprint',
    stack_name: null,
    configured_source_stack_name: sourceStack,
    blueprint_id: bp.id,
  };
  const generation = {
    id: `gen-hub-${counter}`,
    application_id: application.id,
    commit_sha: 'b'.repeat(40),
  } as GitOpsGenerationRow;
  if (opts.withSourceKey) {
    await SopsIdentityStore.getInstance().importIdentity({ applicationId: application.id, stackName: sourceStack, identity: IDENTITY });
  }
  return { blueprint: db.getBlueprint(bp.id)!, node: db.getNode(nodeId)!, application, generation };
}

function deploy(seeded: Awaited<ReturnType<typeof seed>>, withBinding = true) {
  return BlueprintService.getInstance().deployAuthorizedMaterialization({
    blueprint: seeded.blueprint,
    node: seeded.node,
    composeContent: 'services:\n  web:\n    image: alpine:3.20\n',
    marker: { blueprintId: seeded.blueprint.id, revision: seeded.blueprint.revision, lastApplied: Date.now(), applicationId: seeded.application.id },
    auditPath: '/test',
    envInputs: [{
      path: '.env',
      encryption: 'sops-age',
      recipients: [RECIPIENT],
      contentBase64: Buffer.from(CIPHERTEXT).toString('base64'),
      sha256: createHash('sha256').update(CIPHERTEXT).digest('hex'),
    }],
    ...(withBinding ? { hubDecrypt: { application: seeded.application, generation: seeded.generation } } : {}),
  });
}

describe('hub-local decrypt for a Blueprint rollout', () => {
  it('deploys through an overlay holding the decrypted .env and keeps ciphertext on disk', async () => {
    const seeded = await seed({ withSourceKey: true });
    let overlayEnv: string | null = null;
    let overlayDir: string | undefined;
    vi.spyOn(ComposeService.prototype, 'deployStack').mockImplementation(async (_stack, _ws, _atomic, ctx) => {
      overlayDir = ctx?.overlayDir;
      overlayEnv = overlayDir ? fs.readFileSync(path.join(overlayDir, '.env'), 'utf8') : null;
      expect(ctx?.source).toBe('blueprint');
      expect(ctx?.overlayBinding?.applicationId).toBe(seeded.application.id);
      return { recoveryId: null, deployedGenerationId: null, gitopsOperationId: null };
    });

    const result = await deploy(seeded);

    expect(result.status).toBe('active');
    expect(overlayEnv).toContain('DB_PASSWORD=hunter2');
    const stackEnv = fs.readFileSync(path.join(process.env.COMPOSE_DIR!, seeded.blueprint.name, '.env'), 'utf8');
    expect(stackEnv).toBe(CIPHERTEXT);
    expect(overlayDir && fs.existsSync(overlayDir)).toBe(false);
  });

  it('refuses before Compose when the hub holds no key that opens the file', async () => {
    const seeded = await seed({ withSourceKey: false });
    const deployStack = vi.spyOn(ComposeService.prototype, 'deployStack');

    const result = await deploy(seeded);

    expect(result.status).toBe('failed');
    expect(result.error).toMatch(/age/i);
    expect(deployStack).not.toHaveBeenCalled();
  });

  it('refuses a binding whose generation belongs to another application, before Compose', async () => {
    const seeded = await seed({ withSourceKey: true });
    const deployStack = vi.spyOn(ComposeService.prototype, 'deployStack');
    seeded.generation = { ...seeded.generation, application_id: 'another-app' };

    const result = await deploy(seeded);

    expect(result.status).toBe('failed');
    expect(result.error).toMatch(/does not name a Git-managed Blueprint generation/);
    expect(deployStack).not.toHaveBeenCalled();
  });

  it('decrypts only the bytes this apply delivered, refusing a file changed on disk', async () => {
    const seeded = await seed({ withSourceKey: true });
    const { openHubBlueprintOverlay } = await import('../services/gitops/hubBlueprintDecrypt');
    const stackDir = path.join(process.env.COMPOSE_DIR!, `changed-${counter}`);
    fs.mkdirSync(stackDir, { recursive: true });
    fs.writeFileSync(path.join(stackDir, '.env'), CIPHERTEXT.replace('sops_version', 'sops_version_edited'));

    await expect(openHubBlueprintOverlay({
      stackName: `changed-${counter}`,
      nodeId: seeded.node.id,
      stackDir,
      files: [{
        path: '.env',
        encryption: 'sops-age',
        content: Buffer.from(CIPHERTEXT),
        sha256: createHash('sha256').update(CIPHERTEXT).digest('hex'),
      }],
      binding: { application: seeded.application, generation: seeded.generation },
    })).rejects.toThrow(/changed on disk/);
  });

  it('refuses ciphertext when the caller supplies no hub binding', async () => {
    const seeded = await seed({ withSourceKey: true });
    const deployStack = vi.spyOn(ComposeService.prototype, 'deployStack');

    const result = await deploy(seeded, false);

    expect(result.status).toBe('failed');
    expect(deployStack).not.toHaveBeenCalled();
  });
});
