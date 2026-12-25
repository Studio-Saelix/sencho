/**
 * The lookup of the images a project names renders it with Docker Compose. When
 * that fails, the log holds what Compose wrote, except for a project from Git.
 */
import fs from 'fs';
import path from 'path';
import jwt from 'jsonwebtoken';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeRenderProc } from './helpers/mockComposeRender';
import { cleanupTestDb, setupTestDb } from './helpers/setupTestDb';

const { mockSpawn, mockPrepare } = vi.hoisted(() => ({ mockSpawn: vi.fn(), mockPrepare: vi.fn() }));
vi.mock('child_process', () => ({ spawn: mockSpawn, execFile: vi.fn() }));
vi.mock('../helpers/registryDeliveryPrepare', async (original) => ({
  ...(await original<typeof import('../helpers/registryDeliveryPrepare')>()),
  prepareSourceForDiscover: mockPrepare,
}));

import { runAsGitProject } from '../helpers/gitComposeOutput';
import { writeGitCandidatePreparedMeta } from '../helpers/registryDeliveryGitCandidate';
import { hashActionSet, hashDeliverySourceDir, hashProjectSource, hashPullRefList } from '../helpers/registryDeliveryHashes';
import { resolveRegistryAuthAtSeam } from '../helpers/registryDeliverySeam';
import { normalizePullRefList } from '../helpers/registryPullReference';
import { candidateRelPathForSha } from '../services/gitops/createStagingMarker';
import { NodeRegistry } from '../services/NodeRegistry';
import { PreparedSourceStore } from '../services/preparedSourceStore';
import { RegistryDeliveryService } from '../services/RegistryDeliveryService';
import { StackOpLockService } from '../services/StackOpLockService';

const IMAGE = 'ghcr.io/example/app:latest';
const COMPOSE = `services:\n  app:\n    image: ${IMAGE}\n`;
const STAGE = 'stack-deploy';
const SHA = 'd'.repeat(40);
const DISCOVER = { op: STAGE, actionSetHash: '', service: 'app' } as const;

describe('the log of a failed image lookup', () => {
  let tmpDir: string;
  let nodeId: number;
  let warn: ReturnType<typeof vi.spyOn>;
  let counter = 0;

  beforeAll(async () => { tmpDir = await setupTestDb(); });
  afterAll(() => cleanupTestDb(tmpDir));

  beforeEach(() => {
    RegistryDeliveryService.resetForTests();
    StackOpLockService.resetForTests();
    PreparedSourceStore.getInstance().configure(RegistryDeliveryService.getInstance().getDeliverySourceId());
    nodeId = NodeRegistry.getInstance().getDefaultNodeId();
    mockSpawn.mockImplementation(() => makeRenderProc('', 1));
    mockPrepare.mockResolvedValue(null);
    warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => { warn.mockRestore(); });

  function stack(): { stackName: string; dir: string } {
    const stackName = `lookup-${++counter}`;
    const dir = path.join(NodeRegistry.getInstance().getComposeDir(nodeId), stackName);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'compose.yaml'), COMPOSE);
    return { stackName, dir };
  }

  async function prepare(kind: 'git-candidate' | 'request-generated', dir: string) {
    if (kind === 'git-candidate') {
      const candidateRelPath = candidateRelPathForSha(SHA);
      await writeGitCandidatePreparedMeta(dir, {
        version: 1, commitSha: SHA, resolvedRefKind: 'branch', candidateRelPath,
        composeFiles: [{ path: 'compose.yaml', content: COMPOSE }], envContent: null, warnings: [],
        materialization: {
          inventory: { inputs: [], refusals: [], buildContexts: [], dynamic: [], counts: { managed: 0, unmanaged: 0, refused: 0 } },
          contextCopyPlans: [], candidateRelPath, validation: { ok: true },
          secretCapability: { policy: 'allow_plaintext', inputs: [], ready: true, requiredRecipients: [] },
        },
      });
    }
    return PreparedSourceStore.getInstance().prepareFromDirectory(kind, hashDeliverySourceDir(dir), dir);
  }

  /** Whether the one failed render was logged with what Compose wrote. */
  function logsComposeText(): boolean {
    const failures = warn.mock.calls.filter(([text]: unknown[]) => String(text).includes('EFFECTIVE_RENDER_FAILED'));
    expect(failures).toHaveLength(1);
    return 'stderr' in (failures[0][1] as object);
  }

  function resolveAtSeam(stackName: string, sourceHash: string, prepId?: string) {
    const delivery = RegistryDeliveryService.getInstance();
    const attestation = delivery.signAttestation({
      nodeIdClaim: nodeId, stack: stackName, op: STAGE, service: 'app', sourceHash,
      referencedHostsHash: delivery.hashHostList(['ghcr.io']),
      referencedPullRefsHash: hashPullRefList(normalizePullRefList([IMAGE])),
      coveredHostsHash: delivery.hashHostList([]),
      actionSetHash: hashActionSet(['stack:deploy']),
      deliveryContractVersion: 1,
      ...(prepId === undefined ? {} : { prepId }),
    });
    const { jti_t: opId } = jwt.decode(attestation) as jwt.JwtPayload;
    StackOpLockService.getInstance().tryAcquire(nodeId, stackName, 'deploy', 'admin', { opId: String(opId), kind: STAGE });
    return resolveRegistryAuthAtSeam({
      envelope: {
        attestation, auths: [{ host: 'ghcr.io', username: 'user', password: 'pass' }],
        notAfter: Date.now() + 60_000, deliverySourceId: delivery.getDeliverySourceId(),
        ...(prepId === undefined ? {} : { prepId }),
      },
      nodeId, stack: stackName, service: 'app', stage: STAGE,
    });
  }

  it.each([[true], [false]])('for the project in the stack folder, from Git: %s', async (fromGit) => {
    const { stackName, dir } = stack();
    await runAsGitProject(fromGit, stackName, () => RegistryDeliveryService.getInstance()
      .discoverOnTarget({ sourceKind: 'live-project', stack: stackName, ...DISCOVER }));
    expect(logsComposeText()).toBe(!fromGit);

    warn.mockClear();
    await runAsGitProject(fromGit, stackName, () => resolveAtSeam(stackName, hashProjectSource(dir)));
    expect(logsComposeText()).toBe(!fromGit);
  });

  it.each([
    ['git-candidate', false, false],
    ['request-generated', true, false],
    ['request-generated', false, true],
  ] as const)('for a prepared %s of a stack from Git: %s', async (kind, fromGit, shown) => {
    const { stackName, dir } = stack();
    const discovered = await prepare(kind, dir);
    mockPrepare.mockResolvedValue({ prepId: discovered.prepId, sourceHash: discovered.sourceHash });
    await runAsGitProject(fromGit, stackName, () => RegistryDeliveryService.getInstance()
      .discoverOnTarget({ sourceKind: kind, stack: stackName, ...DISCOVER }));
    expect(logsComposeText()).toBe(shown);

    warn.mockClear();
    const claimed = await prepare(kind, stack().dir);
    await runAsGitProject(fromGit, stackName, () => resolveAtSeam(stackName, claimed.sourceHash, claimed.prepId));
    expect(logsComposeText()).toBe(shown);
  });
});
