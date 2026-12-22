import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import type { ComposeInputEntry } from '../types/gitProjectManifest';
import { buildSopsAgeDotenvDocument } from './helpers/sopsFixtures';
import { setupTestDb, cleanupTestDb } from './helpers/setupTestDb';

// A stack whose `.env` is SOPS-encrypted deploys each generation from a fresh
// decrypt overlay that is removed when the deploy ends, so its containers keep
// recording a working folder that no longer exists. This walks three
// generations through the real overlay and the real project-claim guard. Only
// Docker is faked: it answers with the labels Compose writes for a run from
// the overlay. `working_dir` is the `--project-directory` the product passes
// (the overlay itself when the Git source has no context directory), and the
// config files sit inside the overlay.
describe('encrypted env stack across three generations', () => {
  let dataDir: string;
  let composeDir: string;

  beforeAll(async () => {
    dataDir = await setupTestDb();
    composeDir = process.env.COMPOSE_DIR as string;
  });

  afterAll(() => {
    cleanupTestDb(dataDir);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** Every file under `root` whose bytes contain `needle`. */
  function filesContaining(root: string, needle: string): string[] {
    const hits: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.isFile() && fs.readFileSync(full).includes(needle)) hits.push(full);
      }
    };
    walk(root);
    return hits;
  }

  it.each([
    ['at the repository root', 'shop', null],
    ['with a context directory', 'shop-ctx', 'app'],
  // The up claim runs before each of the three generations, the delete claim
  // once over the last one. Nothing is deployed or deleted here.
  ])('passes the up and delete claims across three generations of a stack %s, leaving no plaintext', async (_label, stack, contextDir) => {
    const age = await import('age-encryption');
    const identity = await age.generateIdentity();
    const recipient = await age.identityToRecipient(identity);
    const { GitOpsDecryptOverlay } = await import('../services/gitops/sops/overlay');
    const { NodeRegistry } = await import('../services/NodeRegistry');
    const { default: DockerController } = await import('../services/DockerController');
    const { CacheService } = await import('../services/CacheService');
    const { DatabaseService } = await import('../services/DatabaseService');
    const { authoredComposeFileArgs } = await import('../utils/authoredComposeArgs');
    const nodeId = NodeRegistry.getInstance().getDefaultNodeId();

    const stackDir = path.join(composeDir, stack);
    fs.mkdirSync(path.join(stackDir, contextDir ?? '.'), { recursive: true });
    DatabaseService.getInstance().upsertGitSource({
      stack_name: stack,
      repo_url: 'https://github.com/example/repo.git',
      branch: 'main',
      compose_path: 'compose.yaml',
      compose_paths: ['compose.yaml'],
      context_dir: contextDir,
      sync_env: false,
      env_path: null,
      auth_type: 'none',
      encrypted_token: null,
      encrypted_deploy_key: null,
      ssh_known_hosts_entry: null,
      ssh_host_key_fingerprint: null,
      encrypted_ca_bundle: null,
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
    DatabaseService.getInstance().setGitSourceAppliedSpec(stack, { files: ['compose.yaml'], contextDir });
    fs.writeFileSync(path.join(stackDir, 'compose.yaml'), 'services:\n  web:\n    image: alpine\n    env_file: .env\n');

    let running: Array<{ Id: string; State: string; Labels: Record<string, string> }> = [];
    vi.spyOn(NodeRegistry.getInstance(), 'getDocker').mockReturnValue({
      listContainers: async () => running,
      listVolumes: async () => ({ Volumes: [] }),
    } as unknown as ReturnType<typeof NodeRegistry.prototype.getDocker>);

    for (const generation of [1, 2, 3]) {
      const secret = `generation-${generation}-secret`;
      fs.writeFileSync(
        path.join(stackDir, '.env'),
        await buildSopsAgeDotenvDocument({ values: { APP_NAME: secret }, identity, recipient }),
      );
      const input: ComposeInputEntry = {
        sourcePath: '.env',
        materializedPath: '.env',
        role: 'env',
        dependencyKind: 'env_file',
        ownership: 'managed',
        provenance: 'fetch',
        sensitivity: 'high',
        contentSha256: null,
        sizeBytes: null,
        state: 'present',
        deletionAuthority: 'sencho',
        note: null,
        encryption: 'sops-age',
        sopsRecipients: [recipient],
      };
      const binding = {
        applicationId: 'app-1',
        commitSha: `commit-${generation}`,
        generationId: `gen-${generation}`,
        operationId: crypto.randomUUID(),
        stackName: stack,
        nodeId,
      };

      const overlayDir = await GitOpsDecryptOverlay.getInstance().buildFromTree({
        sourceRoot: stackDir,
        binding,
        inputs: [input],
        identityByRecipient: new Map([[recipient, identity]]),
      });
      expect(fs.readFileSync(path.join(overlayDir, '.env'), 'utf8')).toContain(secret);

      // The guard the deploy runs before Compose starts sees the previous
      // generation's container, recorded in that generation's removed overlay.
      CacheService.getInstance().flush();
      const claim = await DockerController.getInstance(nodeId).upProjectClaim(stack, stack);
      expect(claim, `generation ${generation}`).toEqual({ safe: true });

      const args = authoredComposeFileArgs(stack, nodeId, overlayDir);
      const projectDirFlag = args.indexOf('--project-directory');
      expect(projectDirFlag >= 0).toBe(contextDir !== null);
      const workingDir = projectDirFlag >= 0 ? args[projectDirFlag + 1] : overlayDir;

      running = [{
        Id: `web-${generation}`,
        State: 'running',
        Labels: {
          'com.docker.compose.project': stack,
          'com.docker.compose.project.working_dir': workingDir,
          'com.docker.compose.project.config_files': path.join(overlayDir, 'compose.yaml'),
        },
      }];

      await GitOpsDecryptOverlay.getInstance().destroy(nodeId, stack, binding.operationId);
      expect(fs.existsSync(overlayDir)).toBe(false);
      expect(filesContaining(dataDir, secret)).toEqual([]);
    }

    // Delete with volumes over the last generation's container.
    CacheService.getInstance().flush();
    expect(await DockerController.getInstance(nodeId)
      .teardownProjectClaim(stack, stack, { requireVolumeAttribution: true })).toEqual({ safe: true });

    // The same container under another stack's name is still refused: the
    // overlay names this stack, so it is no evidence for the copy.
    const copy = `${stack}-copy`;
    fs.mkdirSync(path.join(composeDir, copy));
    fs.writeFileSync(path.join(composeDir, copy, 'compose.yaml'), `name: ${stack}\nservices:\n  web:\n    image: alpine\n`);
    fs.rmSync(stackDir, { recursive: true });
    CacheService.getInstance().flush();
    const foreign = await DockerController.getInstance(nodeId).upProjectClaim(copy, stack);
    expect(foreign.safe).toBe(false);
    expect(foreign.reason).toContain('a running container from a folder that no longer exists');
    fs.rmSync(path.join(composeDir, copy), { recursive: true });
  });
});
