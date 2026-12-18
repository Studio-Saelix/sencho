/**
 * Preflight readiness for a Git-managed Blueprint rollout's environment files:
 * per required target, whether the files can be delivered there, decided
 * before anything is authorized or changed. Also pins the fingerprint encoding
 * so an application with no environment files keeps its fingerprint exactly.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { setupTestDb, cleanupTestDb } from './helpers/setupTestDb';
import type { DeliveryBundle, DeliveryEnvInput } from '../services/gitops/blueprintEnvInputs';

let tmpDir: string;
let readiness: typeof import('../services/gitops/envInputReadiness');
let preflight: typeof import('../services/gitops/preflight');
let DatabaseService: typeof import('../services/DatabaseService').DatabaseService;
let localNodeId: number;
let remoteNodeId: number;

beforeAll(async () => {
  tmpDir = await setupTestDb();
  readiness = await import('../services/gitops/envInputReadiness');
  preflight = await import('../services/gitops/preflight');
  ({ DatabaseService } = await import('../services/DatabaseService'));
  const db = DatabaseService.getInstance().getDb();
  localNodeId = (db.prepare('SELECT id FROM nodes WHERE is_default = 1').get() as { id: number }).id;
  remoteNodeId = db.prepare(
    `INSERT INTO nodes (name, type, mode, compose_dir, is_default, status, api_url, api_token, created_at)
     VALUES ('readiness-remote', 'remote', 'proxy', '/app/compose', 0, 'online', 'https://remote.example.com', 'tok', ?)`,
  ).run(Date.now()).lastInsertRowid as number;
});

afterAll(() => cleanupTestDb(tmpDir));

const RECIPIENT = 'age1qyqszqgpqyqszqgpqyqszqgpqyqszqgpqyqszqgpqyqszqgpqyqs3290gq';

function input(overrides: Partial<DeliveryEnvInput> = {}): DeliveryEnvInput {
  return { path: '.env', encryption: 'none', recipients: [], contentBase64: 'QT0xCg==', sha256: 'a'.repeat(64), ...overrides };
}

function bundle(envInputs: DeliveryEnvInput[], problems: DeliveryBundle['problems'] = []): DeliveryBundle {
  return { composeContent: 'services: {}\n', envInputs, otherInputs: [], otherInputsTruncated: false, problems };
}

function deps(overrides: Partial<import('../services/gitops/envInputReadiness').EnvInputReadinessDeps> = {}) {
  return {
    probeCapability: async () => 'supported' as const,
    transportConfidential: () => true,
    hubIdentityRecipients: () => new Set<string>(),
    probeHeldRecipients: async () => null,
    ...overrides,
  };
}

const TARGET = { stackName: 'bp-app', blueprintId: 4, hubInstanceId: 'hub-1' };

describe('evaluateEnvInputReadiness', () => {
  it('returns nothing for a generation with no environment files', async () => {
    const result = await readiness.evaluateEnvInputReadiness(
      { bundle: bundle([]), requiredNodeIds: [localNodeId, remoteNodeId] },
      deps(),
    );
    expect(result).toBeNull();
  });

  it('is ready for a plaintext .env on the hub and on a confidential remote', async () => {
    const result = await readiness.evaluateEnvInputReadiness(
      { bundle: bundle([input()]), requiredNodeIds: [remoteNodeId, localNodeId] },
      deps(),
    );
    expect(result?.secretReadiness).toBe('ready');
    expect(result?.secretTargets.map((t) => [t.nodeId, t.readiness])).toEqual([
      [localNodeId, 'ready'],
      [remoteNodeId, 'ready'],
    ]);
  });

  it('blocks a remote that does not advertise the contract', async () => {
    const result = await readiness.evaluateEnvInputReadiness(
      { bundle: bundle([input()]), requiredNodeIds: [remoteNodeId] },
      deps({ probeCapability: async () => 'unsupported' }),
    );
    expect(result?.secretReadiness).toBe('blocked');
    expect(result?.secretTargets[0].readiness).toBe('capability_unsupported');
    const body = preflight.buildPreflightEvidence({ secretReadiness: result!.secretReadiness, secretTargets: result!.secretTargets });
    expect(preflight.preflightBlockReason(body, readiness.nodeNameFromRecords)).toMatch(/cannot take this rollout's environment files: it cannot receive them/);
  });

  it('blocks a remote whose capability probe fails', async () => {
    const result = await readiness.evaluateEnvInputReadiness(
      { bundle: bundle([input()]), requiredNodeIds: [remoteNodeId] },
      deps({ probeCapability: async () => 'unreachable' }),
    );
    expect(result?.secretTargets[0].readiness).toBe('unreachable');
  });

  it('blocks plaintext over a hop the transport policy refuses', async () => {
    const result = await readiness.evaluateEnvInputReadiness(
      { bundle: bundle([input()]), requiredNodeIds: [remoteNodeId] },
      deps({ transportConfidential: () => false }),
    );
    expect(result?.secretTargets[0].readiness).toBe('transport_not_confidential');
  });

  it('reads the trusted network mark after the awaited probes, so a mark cleared meanwhile is not reported', async () => {
    const db = DatabaseService.getInstance();
    db.setNodeEnvTrustedNetwork(remoteNodeId, true);
    try {
      const result = await readiness.evaluateEnvInputReadiness(
        { bundle: bundle([input()]), requiredNodeIds: [remoteNodeId] },
        deps({
          transportConfidential: () => false,
          // The node's address changes while the capability probe is awaited.
          probeCapability: async () => {
            db.setNodeEnvTrustedNetwork(remoteNodeId, false);
            return 'supported';
          },
        }),
      );
      expect(result?.secretTargets[0].readiness).toBe('transport_not_confidential');
    } finally {
      db.setNodeEnvTrustedNetwork(remoteNodeId, false);
    }
  });

  it('asks a node about many encrypted files in batches its probe accepts', async () => {
    const { KEY_PROBE_BATCH } = await import('../services/gitops/blueprintEnvInputs');
    const { NodeRegistry } = await import('../services/NodeRegistry');
    const axios = (await import('axios')).default;
    vi.spyOn(NodeRegistry.getInstance(), 'getProxyTarget').mockReturnValue({ apiUrl: 'https://remote.example.com', apiToken: 'tok', trustedLoopback: false });
    const sizes: number[] = [];
    vi.spyOn(axios, 'post').mockImplementation(async (_url: string, body: unknown) => {
      const files = (body as { files: Array<{ path: string; recipients: string[] }> }).files;
      sizes.push(files.length);
      return { status: 200, data: { contractVersion: 1, files: files.map((f) => ({ path: f.path, held: f.recipients })) } };
    });
    const deps = readiness.defaultEnvInputReadinessDeps({ id: 'app-x', configured_source_stack_name: null });
    const files = Array.from({ length: KEY_PROBE_BATCH + 36 }, (_, i) => ({ path: `f${i}.env`, recipients: [RECIPIENT] }));
    try {
      const answer = await deps.probeHeldRecipients(remoteNodeId, { target: TARGET, files });
      expect(sizes).toEqual([KEY_PROBE_BATCH, 36]);
      expect(answer).toHaveLength(KEY_PROBE_BATCH + 36);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('decrypts on the hub only when a hub identity opens the file', async () => {
    const encrypted = input({ encryption: 'sops-age', recipients: [RECIPIENT] });
    const missing = await readiness.evaluateEnvInputReadiness(
      { bundle: bundle([encrypted]), requiredNodeIds: [localNodeId] },
      deps(),
    );
    expect(missing?.secretTargets[0]).toMatchObject({ readiness: 'identity_missing', missingRecipients: [RECIPIENT] });

    const held = await readiness.evaluateEnvInputReadiness(
      { bundle: bundle([encrypted]), requiredNodeIds: [localNodeId] },
      deps({ hubIdentityRecipients: () => new Set([RECIPIENT]) }),
    );
    expect(held?.secretTargets[0].readiness).toBe('ready');
  });

  it('blocks a remote that cannot hold its own keys yet', async () => {
    const result = await readiness.evaluateEnvInputReadiness(
      { bundle: bundle([input({ encryption: 'sops-age', recipients: [RECIPIENT] })]), requiredNodeIds: [remoteNodeId], target: TARGET },
      deps({ probeCapability: async (_node, capability) => (capability === 'blueprint-sops-target-v1' ? 'unsupported' : 'supported') }),
    );
    expect(result?.secretTargets[0].readiness).toBe('capability_unsupported');
    const body = preflight.buildPreflightEvidence({ secretReadiness: result!.secretReadiness, secretTargets: result!.secretTargets });
    expect(preflight.preflightBlockReason(body, readiness.nodeNameFromRecords))
      .toMatch(/cannot receive them, or cannot decrypt an encrypted one with its own key\. Upgrade it, then retry\.$/);
  });

  it('blocks a remote that holds no key for an encrypted file, and passes one that does', async () => {
    const encrypted = input({ encryption: 'sops-age', recipients: [RECIPIENT] });
    const none = await readiness.evaluateEnvInputReadiness(
      { bundle: bundle([encrypted]), requiredNodeIds: [remoteNodeId], target: TARGET },
      deps({ probeHeldRecipients: async () => [{ path: '.env', held: [] }] }),
    );
    expect(none?.secretTargets[0]).toMatchObject({ readiness: 'identity_not_on_target', missingRecipients: [RECIPIENT] });

    const held = await readiness.evaluateEnvInputReadiness(
      { bundle: bundle([encrypted]), requiredNodeIds: [remoteNodeId], target: TARGET },
      deps({ probeHeldRecipients: async () => [{ path: '.env', held: [RECIPIENT] }] }),
    );
    expect(held?.secretTargets[0].readiness).toBe('ready');
  });

  it('fails closed when the key probe cannot be answered', async () => {
    const result = await readiness.evaluateEnvInputReadiness(
      { bundle: bundle([input({ encryption: 'sops-age', recipients: [RECIPIENT] })]), requiredNodeIds: [remoteNodeId], target: TARGET },
      deps({ probeHeldRecipients: async () => null }),
    );
    expect(result?.secretTargets[0].readiness).toBe('unreachable');
  });

  it('refuses an unsupported SOPS backend everywhere', async () => {
    const result = await readiness.evaluateEnvInputReadiness(
      { bundle: bundle([input({ encryption: 'sops-unsupported' })]), requiredNodeIds: [localNodeId] },
      deps(),
    );
    expect(result?.secretTargets[0].readiness).toBe('encryption_unsupported');
  });

  it('blocks every target on a generation-level problem', async () => {
    const result = await readiness.evaluateEnvInputReadiness(
      { bundle: bundle([], [{ path: 'app.env', kind: 'input_missing' }]), requiredNodeIds: [localNodeId, remoteNodeId] },
      deps(),
    );
    expect(result?.secretTargets.map((t) => t.readiness)).toEqual(['input_missing', 'input_missing']);
  });

  it('names the node, file and remedy in the block reason, never a value', async () => {
    const result = await readiness.evaluateEnvInputReadiness(
      { bundle: bundle([input()]), requiredNodeIds: [remoteNodeId] },
      deps({ transportConfidential: () => false }),
    );
    const body = preflight.buildPreflightEvidence({ secretReadiness: result!.secretReadiness, secretTargets: result!.secretTargets });
    const reason = preflight.preflightBlockReason(body, readiness.nodeNameFromRecords);
    expect(reason).toMatch(/readiness-remote/);
    expect(reason).toMatch(/\.env/);
    expect(reason).toMatch(/HTTPS or a Pilot tunnel/);
    expect(reason).not.toMatch(/QT0x/);
  });
});

describe('generation-level problems name the file and the remedy', () => {
  const cases: Array<[DeliveryBundle['problems'][number]['kind'], RegExp]> = [
    ['input_missing', /commit it to the repository|required: false/i],
    ['input_too_large', /make it smaller/i],
    ['invalid_path', /replace it with a regular file/i],
  ];
  for (const [kind, remedy] of cases) {
    it(`gives the same remedy at preflight and at dispatch for ${kind}`, async () => {
      const { bundleProblemReason } = await import('../services/gitops/blueprintEnvInputs');
      const problems = [{ path: 'app.env', kind }];
      const result = await readiness.evaluateEnvInputReadiness(
        { bundle: bundle([], problems), requiredNodeIds: [remoteNodeId] },
        deps(),
      );
      const body = preflight.buildPreflightEvidence({ secretReadiness: result!.secretReadiness, secretTargets: result!.secretTargets });
      const atPreflight = preflight.preflightBlockReason(body, readiness.nodeNameFromRecords);
      expect(atPreflight).toMatch(/app\.env/);
      expect(atPreflight).toMatch(remedy);
      expect(atPreflight).toMatch(/then retry/);
      expect(bundleProblemReason(problems)).toBe(atPreflight);
    });
  }
});

describe('the key probe', () => {
  it('logs the status of a node that answers without a file list, and reads that as unanswered', async () => {
    const axios = (await import('axios')).default;
    const { NodeRegistry } = await import('../services/NodeRegistry');
    vi.spyOn(NodeRegistry.getInstance(), 'getProxyTarget').mockReturnValue({ apiUrl: 'https://remote.example.com', apiToken: 'tok', trustedLoopback: false });
    vi.spyOn(axios, 'post').mockResolvedValue({ status: 503, data: { error: 'busy' } });
    const warned = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const probe = readiness.defaultEnvInputReadinessDeps({ id: 'app-probe', configured_source_stack_name: 'src' }).probeHeldRecipients;

    const answer = await probe(remoteNodeId, { target: { hubInstanceId: 'hub-1', blueprintId: 1, stackName: 'web' }, files: [{ path: '.env', recipients: [RECIPIENT] }] });

    expect(answer).toBeNull();
    expect(warned.mock.calls.some((call) => String(call[0]).includes('answered') && call.includes(503))).toBe(true);
    vi.restoreAllMocks();
  });
});

describe('preflight evidence encoding', () => {
  it('keeps the encoding byte-identical for an application with no environment files', () => {
    const body = preflight.buildPreflightEvidence({ artifactSetId: 'art-1', targets: [] });
    expect(preflight.encodePreflightEvidenceJson(body)).toBe(
      '{"artifactSetId":"art-1","capability":"unknown","connectivity":"unknown","registryReadiness":"unknown","secretReadiness":"unknown","targets":[]}',
    );
  });

  it('round-trips per-target environment readiness and blocks on it', () => {
    const body = preflight.buildPreflightEvidence({
      artifactSetId: 'art-1',
      registryReadiness: 'not_required',
      secretReadiness: 'blocked',
      secretTargets: [{
        nodeId: 2,
        readiness: 'identity_missing',
        inputs: [{ path: '.env', encryption: 'sops-age' }],
        missingRecipients: [RECIPIENT],
      }],
    });
    const decoded = preflight.decodePreflightEvidenceJson(preflight.encodePreflightEvidenceJson(body));
    expect(decoded.secretTargets).toEqual(body.secretTargets);
    expect(preflight.isPreflightBlocked(decoded)).toBe(true);
    expect(preflight.fingerprintPreflightEvidence(decoded)).toBe(preflight.fingerprintPreflightEvidence(body));
  });
});
