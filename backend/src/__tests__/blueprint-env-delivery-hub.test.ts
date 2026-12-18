/**
 * The hub side of environment-file delivery for a Git-managed Blueprint
 * rollout to a remote node (proxy or Pilot). The hub sends the files only to a
 * node that advertises the contract and over a hop the transport policy allows,
 * and it counts the apply as delivered only when the node's echo names exactly
 * the files that were sent.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import axios from 'axios';
import { createHash } from 'crypto';
import type { RemoteMetaProbe } from '../services/CapabilityRegistry';

let tmpDir: string;
let DatabaseService: typeof import('../services/DatabaseService').DatabaseService;
let BlueprintService: typeof import('../services/BlueprintService').BlueprintService;
let NodeRegistry: typeof import('../services/NodeRegistry').NodeRegistry;
let PilotTunnelManager: typeof import('../services/PilotTunnelManager').PilotTunnelManager;
let envInputsDigest: typeof import('../services/gitops/blueprintEnvInputs').envInputsDigest;
let cleanupTestDb: typeof import('./helpers/setupTestDb').cleanupTestDb;
let counter = 0;

const sha256 = (value: string): string => createHash('sha256').update(value).digest('hex');

beforeAll(async () => {
  const helpers = await import('./helpers/setupTestDb');
  cleanupTestDb = helpers.cleanupTestDb;
  tmpDir = await helpers.setupTestDb();
  ({ DatabaseService } = await import('../services/DatabaseService'));
  ({ BlueprintService } = await import('../services/BlueprintService'));
  ({ NodeRegistry } = await import('../services/NodeRegistry'));
  ({ PilotTunnelManager } = await import('../services/PilotTunnelManager'));
  ({ envInputsDigest } = await import('../services/gitops/blueprintEnvInputs'));
});

afterAll(() => cleanupTestDb(tmpDir));

beforeEach(() => {
  vi.restoreAllMocks();
});

afterEach(() => vi.restoreAllMocks());

interface Setup {
  capabilities?: string[] | null;
  target?: import('../services/NodeRegistry').ProxyTarget;
  tunnelConfidential?: boolean;
  echo?: unknown;
}

async function setup(opts: Setup = {}) {
  counter += 1;
  const db = DatabaseService.getInstance();
  const nodeId = db.getDb().prepare(
    `INSERT INTO nodes (name, type, mode, compose_dir, is_default, status, api_url, api_token, created_at)
     VALUES (?, 'remote', 'proxy', '/app/compose', 0, 'online', 'https://remote.example.com:1852', 'tok', ?)`,
  ).run(`env-remote-${counter}`, Date.now()).lastInsertRowid as number;
  const bp = db.createBlueprint({
    name: `env-bp-${counter}`,
    description: null,
    compose_content: 'services:\n  web:\n    image: nginx\n',
    selector: { type: 'nodes', ids: [nodeId] },
    drift_mode: 'suggest',
    classification: 'stateless',
    classification_reasons: [],
    enabled: true,
    created_by: 'admin',
  });
  vi.spyOn(NodeRegistry.getInstance(), 'getProxyTarget').mockReturnValue(
    opts.target ?? { apiUrl: 'https://remote.example.com:1852', apiToken: 'remote-tok', trustedLoopback: false },
  );
  vi.spyOn(PilotTunnelManager.getInstance(), 'isTunnelConfidential').mockReturnValue(opts.tunnelConfidential ?? true);
  const { OFFLINE_META } = await import('../services/CapabilityRegistry');
  const capabilities = opts.capabilities === undefined ? ['blueprint-env-inputs-v1'] : opts.capabilities;
  const probe: RemoteMetaProbe = capabilities === null
    ? { kind: 'transport_failure', detail: 'timeout' }
    : { kind: 'ok', meta: { ...OFFLINE_META, online: true, capabilities } };
  vi.spyOn(NodeRegistry.getInstance(), 'probeRemoteMeta').mockResolvedValue(probe);
  vi.spyOn(axios, 'get').mockResolvedValue({ status: 200, data: [] });
  const postSpy = vi.spyOn(axios, 'post').mockImplementation(async (_url, body) => {
    if (opts.echo !== undefined) return { status: 200, data: { deployed: true, envInputs: opts.echo } };
    const files = ((body as { envInputs?: { files: Array<{ path: string; sha256: string }> } }).envInputs?.files) ?? [];
    return {
      status: 200,
      data: {
        deployed: true,
        envInputs: { contractVersion: 1, written: files.map((f) => ({ path: f.path, sha256: f.sha256 })), removed: [], kept: [] },
      },
    };
  });
  const blueprint = db.getBlueprint(bp.id)!;
  const node = db.getNode(nodeId)!;
  const deploy = (envInputs: Array<{ path: string; encryption: 'none' | 'sops-age'; content: string }>) =>
    BlueprintService.getInstance().deployAuthorizedMaterialization({
      blueprint,
      node,
      composeContent: 'services:\n  web:\n    image: alpine\n',
      marker: { blueprintId: blueprint.id, revision: blueprint.revision, lastApplied: Date.now(), applicationId: 'app-1' },
      auditPath: `/api/blueprints/${blueprint.id}/rollout/app-1`,
      envInputs: envInputs.map((input) => ({
        path: input.path,
        encryption: input.encryption,
        recipients: [],
        contentBase64: Buffer.from(input.content).toString('base64'),
        sha256: sha256(input.content),
      })),
    });
  return { db, blueprint, node, postSpy, deploy };
}

describe('Blueprint env delivery to a remote node', () => {
  it('sends the files, records the marker list, and reports the delivered digest', async () => {
    const { postSpy, deploy } = await setup();
    const result = await deploy([{ path: '.env', encryption: 'none', content: 'A=1\n' }]);

    expect(result.status).toBe('active');
    const body = postSpy.mock.calls[0][1] as {
      envInputs: { contractVersion: number; files: Array<Record<string, unknown>> };
      markerContent: string;
    };
    expect(body.envInputs.contractVersion).toBe(1);
    expect(body.envInputs.files).toEqual([{
      path: '.env',
      encryption: 'none',
      contentBase64: Buffer.from('A=1\n').toString('base64'),
      sha256: sha256('A=1\n'),
    }]);
    expect(JSON.parse(body.markerContent).envInputs).toEqual([{ path: '.env', sha256: sha256('A=1\n') }]);
    expect(result.envDelivery).toEqual({
      digest: envInputsDigest([{ path: '.env', sha256: sha256('A=1\n') }]),
      kept: [],
    });
  });

  it('refuses and never posts when the node does not advertise the contract', async () => {
    const { postSpy, deploy, db, blueprint, node } = await setup({ capabilities: [] });
    const result = await deploy([{ path: '.env', encryption: 'none', content: 'A=1\n' }]);

    expect(result.status).toBe('failed');
    expect(result.error).toMatch(/cannot receive environment files.*Upgrade/i);
    expect(postSpy).not.toHaveBeenCalled();
    expect(db.getDeployment(blueprint.id, node.id)?.status).toBe('failed');
  });

  it('refuses and never posts when the capability probe cannot reach the node', async () => {
    const { postSpy, deploy } = await setup({ capabilities: null });
    const result = await deploy([{ path: '.env', encryption: 'none', content: 'A=1\n' }]);

    expect(result.status).toBe('failed');
    expect(postSpy).not.toHaveBeenCalled();
  });

  it('refuses a plaintext file over a plain HTTP node URL', async () => {
    const { postSpy, deploy } = await setup({
      target: { apiUrl: 'http://remote.example.com:1852', apiToken: 'tok', trustedLoopback: false },
    });
    const result = await deploy([{ path: '.env', encryption: 'none', content: 'A=1\n' }]);

    expect(result.status).toBe('failed');
    expect(result.error).toMatch(/plain HTTP/i);
    expect(postSpy).not.toHaveBeenCalled();
  });

  it('delivers plaintext over plain HTTP to a node an admin marked as on a trusted network', async () => {
    const { postSpy, deploy, node, db } = await setup({
      target: { apiUrl: 'http://remote.example.com:1852', apiToken: 'tok', trustedLoopback: false },
    });
    db.setNodeEnvTrustedNetwork(node.id, true);
    node.env_trusted_network = true;
    const result = await deploy([{ path: '.env', encryption: 'none', content: 'A=1\n' }]);

    expect(result.status).toBe('active');
    expect(postSpy).toHaveBeenCalledTimes(1);
  });

  it('reads the trusted network mark as it stands at the transport check, not as the deploy was handed it', async () => {
    const { postSpy, deploy, node, db } = await setup({
      target: { apiUrl: 'http://remote.example.com:1852', apiToken: 'tok', trustedLoopback: false },
    });
    db.setNodeEnvTrustedNetwork(node.id, true);
    node.env_trusted_network = true;
    // The node's address changes while the deploy awaits its checks, which
    // clears the mark on the row; the node object the deploy holds still has it.
    const probe = vi.mocked(NodeRegistry.getInstance().probeRemoteMeta);
    const answer = await probe.getMockImplementation()!(node.id);
    probe.mockImplementation(async () => {
      db.setNodeEnvTrustedNetwork(node.id, false);
      return answer;
    });
    const result = await deploy([{ path: '.env', encryption: 'none', content: 'A=1\n' }]);

    expect(result.status).toBe('failed');
    expect(result.error).toMatch(/plain HTTP/i);
    expect(postSpy).not.toHaveBeenCalled();
  });

  it('sends a repair\'s required files only to a node that rechecks them under its stack lease', async () => {
    const repair = (blueprint: import('../services/DatabaseService').Blueprint, node: import('../services/DatabaseService').Node) =>
      BlueprintService.getInstance().deployAuthorizedMaterialization({
        blueprint,
        node,
        composeContent: 'services:\n  web:\n    image: alpine\n',
        marker: { blueprintId: blueprint.id, revision: blueprint.revision, lastApplied: Date.now(), applicationId: 'app-1' },
        auditPath: `/api/blueprints/${blueprint.id}/enforce-reapply`,
        requireEnvInputs: ['.env', 'conf/app.env'],
      });

    const able = await setup({ capabilities: ['blueprint-env-inputs-v1', 'blueprint-repair-env-check-v1'] });
    const sent = await repair(able.blueprint, able.node);
    expect(sent.status).toBe('active');
    const body = able.postSpy.mock.calls[0][1] as { requireEnvInputs?: unknown; envInputs?: unknown };
    expect(body.requireEnvInputs).toEqual(['.env', 'conf/app.env']);
    expect(body.envInputs).toBeUndefined();
    vi.restoreAllMocks();

    // The node's lease check refuses because a file went after the hub's check.
    const raced = await setup({ capabilities: ['blueprint-env-inputs-v1', 'blueprint-repair-env-check-v1'] });
    raced.postSpy.mockResolvedValue({ status: 409, data: { error: '".env" is not in the stack on this node', code: 'env_inputs_absent' } });
    const held = await repair(raced.blueprint, raced.node);
    expect(held.status).toBe('repair_held');
    expect(held.holdReason).toBe('env_inputs_absent');
    expect(raced.db.getDeployment(raced.blueprint.id, raced.node.id)?.status).toBe('drifted');
    vi.restoreAllMocks();

    const older = await setup({ capabilities: ['blueprint-env-inputs-v1'] });
    const refused = await repair(older.blueprint, older.node);
    expect(refused.status).toBe('failed');
    expect(refused.error).toMatch(/cannot check the environment files a repair needs/);
    expect(older.postSpy).not.toHaveBeenCalled();
    vi.restoreAllMocks();

    const unreachable = await setup({ capabilities: null });
    const unsent = await repair(unreachable.blueprint, unreachable.node);
    expect(unsent.status).toBe('failed');
    expect(unsent.error).toMatch(/Could not confirm .* can check the environment files .* Check that node is online/);
    expect(unsent.error).not.toMatch(/Upgrade/);
    expect(unreachable.postSpy).not.toHaveBeenCalled();
  });

  it('checks the trusted network mark again with nothing awaited before the send', async () => {
    const { postSpy, deploy, node, db } = await setup({
      target: { apiUrl: 'http://remote.example.com:1852', apiToken: 'tok', trustedLoopback: false },
    });
    db.setNodeEnvTrustedNetwork(node.id, true);
    // The mark is cleared while the registry delivery step is awaited, after
    // every earlier transport check has passed.
    const outbound = await import('../helpers/registryDeliveryOutbound');
    const real = outbound.prepareOutboundRegistryDeliveryBody;
    vi.spyOn(outbound, 'prepareOutboundRegistryDeliveryBody').mockImplementation(async (args) => {
      db.setNodeEnvTrustedNetwork(node.id, false);
      return real(args);
    });
    const result = await deploy([{ path: '.env', encryption: 'none', content: 'A=1\n' }]);

    expect(result.status).toBe('failed');
    expect(result.error).toMatch(/plain HTTP/i);
    expect(postSpy).not.toHaveBeenCalled();
  });

  it('delivers over a confidential Pilot tunnel', async () => {
    const { postSpy, deploy } = await setup({
      target: { apiUrl: 'http://127.0.0.1:40001', apiToken: '', trustedLoopback: true },
      tunnelConfidential: true,
    });
    const result = await deploy([{ path: '.env', encryption: 'none', content: 'A=1\n' }]);

    expect(result.status).toBe('active');
    expect(postSpy).toHaveBeenCalledTimes(1);
  });

  it('refuses a Pilot tunnel that is not confidential', async () => {
    const { postSpy, deploy } = await setup({
      target: { apiUrl: 'http://127.0.0.1:40001', apiToken: '', trustedLoopback: true },
      tunnelConfidential: false,
    });
    const result = await deploy([{ path: '.env', encryption: 'none', content: 'A=1\n' }]);

    expect(result.status).toBe('failed');
    expect(postSpy).not.toHaveBeenCalled();
  });

  it('fails the apply when the node answers without an echo', async () => {
    const { deploy } = await setup({ echo: null });
    const result = await deploy([{ path: '.env', encryption: 'none', content: 'A=1\n' }]);

    expect(result.status).toBe('failed');
    expect(result.error).toMatch(/did not confirm/i);
  });

  it('fails the apply when the echo names different bytes', async () => {
    const { deploy } = await setup({
      echo: { contractVersion: 1, written: [{ path: '.env', sha256: 'f'.repeat(64) }], removed: [], kept: [] },
    });
    const result = await deploy([{ path: '.env', encryption: 'none', content: 'A=1\n' }]);

    expect(result.status).toBe('failed');
  });

  it('refuses SOPS ciphertext to a node that cannot decrypt it', async () => {
    const { postSpy, deploy } = await setup();
    const result = await deploy([{ path: '.env', encryption: 'sops-age', content: 'A=ENC[x]\n' }]);

    expect(result.status).toBe('failed');
    expect(postSpy).not.toHaveBeenCalled();
  });

  it('sends ciphertext and the hub identity to a node that decrypts with its own keys, over any hop', async () => {
    const { postSpy, deploy } = await setup({
      capabilities: ['blueprint-env-inputs-v1', 'blueprint-sops-target-v1'],
      target: { apiUrl: 'http://remote.example.com:1852', apiToken: 'tok', trustedLoopback: false },
    });
    const result = await deploy([{ path: '.env', encryption: 'sops-age', content: 'A=ENC[x]\n' }]);

    expect(result.status).toBe('active');
    const body = postSpy.mock.calls[0][1] as { hubInstanceId?: string; envInputs: { files: Array<{ encryption: string }> } };
    expect(body.envInputs.files[0].encryption).toBe('sops-age');
    expect(typeof body.hubInstanceId).toBe('string');
    expect(body.hubInstanceId!.length).toBeGreaterThan(0);
  });

  it('sends an empty list to a node without the contract, so a later node can drop old files', async () => {
    const { postSpy, deploy } = await setup({ capabilities: [], echo: null });
    const result = await deploy([]);

    expect(result.status).toBe('active');
    const body = postSpy.mock.calls[0][1] as { envInputs?: { files: unknown[] } };
    expect(body.envInputs?.files).toEqual([]);
    expect(result.envDelivery).toEqual({ digest: null, kept: [] });
  });

  it('carries the kept files the node reports', async () => {
    const { deploy } = await setup({
      echo: {
        contractVersion: 1,
        written: [{ path: '.env', sha256: sha256('A=1\n') }],
        removed: [],
        kept: [{ path: 'old.env', reason: 'modified' }],
      },
    });
    const result = await deploy([{ path: '.env', encryption: 'none', content: 'A=1\n' }]);

    expect(result.status).toBe('active');
    expect(result.envDelivery?.kept).toEqual([{ path: 'old.env', reason: 'modified' }]);
  });
});
