/**
 * The deploy gate on the image an operation will run, not the one already on the
 * node.
 *
 * The defect these cover: every pulling path claimed a policy check but scanned
 * the installed image, so a floating tag was proven safe and then replaced by
 * whatever the pull found. Each test drives the real evaluator with a stubbed
 * scanner, registry resolver and effective model, and asserts what was evaluated,
 * what was recorded, and what was refused.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { ScanPolicy, VulnerabilityScan } from '../services/DatabaseService';

const INDEX = `sha256:${'1'.repeat(64)}`;
const PLATFORM_DIGEST = `sha256:${'2'.repeat(64)}`;
const OTHER_DIGEST = `sha256:${'3'.repeat(64)}`;

interface TrivyStub {
  isTrivyAvailable: ReturnType<typeof vi.fn>;
  scanImagePreflight: ReturnType<typeof vi.fn>;
}
interface DbStub {
  getMatchingPolicy: ReturnType<typeof vi.fn>;
  insertAuditLog: ReturnType<typeof vi.fn>;
  getGlobalSettings: ReturnType<typeof vi.fn>;
  getAllVulnerabilityDetails: ReturnType<typeof vi.fn>;
  getCveSuppressions: ReturnType<typeof vi.fn>;
  getCveIntel: ReturnType<typeof vi.fn>;
}

const trivyStub: TrivyStub = { isTrivyAvailable: vi.fn(), scanImagePreflight: vi.fn() };
const composeStub = { listStackImages: vi.fn(), projectPlatforms: vi.fn() };
const dbStub: DbStub = {
  getMatchingPolicy: vi.fn(),
  insertAuditLog: vi.fn(),
  getGlobalSettings: vi.fn(),
  getAllVulnerabilityDetails: vi.fn(),
  getCveSuppressions: vi.fn(),
  getCveIntel: vi.fn(),
};
const notificationStub = { dispatchAlert: vi.fn() };

/** Injected resolver behaviour, changed per test. */
const candidates = vi.hoisted(() => ({
  resolve: vi.fn(),
  localImageExists: vi.fn(),
  localImagePlatform: vi.fn(),
  lastTagTime: vi.fn(),
  holdsVariant: vi.fn(),
  platform: { os: 'linux', architecture: 'amd64' } as { os: string; architecture: string } | null,
}));
/** Injected effective model, changed per test. */
const models = vi.hoisted(() => ({
  build: vi.fn(),
}));
const dockerStub = vi.hoisted(() => ({ getDocker: vi.fn(), getImage: vi.fn(), inspect: vi.fn() }));

vi.mock('../services/TrivyService', () => ({ default: { getInstance: () => trivyStub } }));
vi.mock('../services/ComposeService', () => ({ ComposeService: { getInstance: () => composeStub } }));
vi.mock('../services/DatabaseService', () => ({ DatabaseService: { getInstance: () => dbStub } }));
vi.mock('../services/NotificationService', () => ({ NotificationService: { getInstance: () => notificationStub } }));
vi.mock('../services/FleetSyncService', () => ({ FleetSyncService: { getSelfIdentity: () => 'self-node' } }));
vi.mock('../services/effectiveServiceModel', () => ({ buildEffectiveServiceModel: models.build }));
vi.mock('../services/DockerController', () => ({
  default: {
    getInstance: () => ({
      getDocker: () => {
        dockerStub.getDocker();
        return { getImage: (ref: string) => { dockerStub.getImage(ref); return { inspect: dockerStub.inspect }; } };
      },
    }),
  },
}));
vi.mock('../services/candidateImage', async () => {
  const actual = await vi.importActual<typeof import('../services/candidateImage')>('../services/candidateImage');
  return {
    ...actual,
    nodePlatformFor: async () => candidates.platform,
    localImageExists: (nodeId: number, ref: string, platform?: { os: string; architecture: string } | null) =>
      candidates.localImageExists(nodeId, ref, platform),
    localImagePlatform: (nodeId: number, ref: string) =>
      candidates.localImagePlatform(nodeId, ref),
    localImageLastTagTime: (nodeId: number, ref: string) => candidates.lastTagTime(nodeId, ref),
    resolveCandidateImage: (nodeId: number, ref: string, platform: unknown) =>
      candidates.resolve(nodeId, ref, platform),
    holdsVariant: (_nodeId: number, _held: unknown, platform: string | null) => candidates.holdsVariant(platform),
  };
});

import { enforcePolicyForImageRefs, enforcePolicyForUncapturedServices, enforcePolicyPreDeploy, evaluateCandidatePolicy } from '../services/PolicyEnforcement';
import { evaluatedDeployCandidateVerification, PulledCandidateBlockedError } from '../helpers/policyGate';

function mkPolicy(overrides: Partial<ScanPolicy> = {}): ScanPolicy {
  return {
    id: 1,
    name: 'prod-gate',
    node_id: 1,
    stack_pattern: null,
    max_severity: 'HIGH',
    block_on_severity: 1,
    block_on_kev: 0,
    block_on_fixable: 0,
    block_on_deploy: 1,
    enabled: 1,
    created_at: Date.now(),
    fleet_node_id: null,
    ...overrides,
  } as ScanPolicy;
}

function mkScan(overrides: Partial<VulnerabilityScan> = {}): VulnerabilityScan {
  return {
    id: 42,
    node_id: 1,
    image_ref: 'web:latest',
    image_digest: INDEX,
    scanned_at: Date.now(),
    total_vulnerabilities: 0,
    critical_count: 0,
    high_count: 0,
    medium_count: 0,
    low_count: 0,
    unknown_count: 0,
    fixable_count: 0,
    secret_count: 0,
    misconfig_count: 0,
    scanners_used: 'vuln',
    highest_severity: 'LOW',
    os_info: null,
    trivy_version: '0.50.0',
    scan_duration_ms: 12,
    triggered_by: 'deploy-preflight',
    status: 'completed',
    error: null,
    stack_context: 'web',
    policy_evaluation: null,
    vuln_db_updated_at: Date.UTC(2026, 0, 2),
    ...overrides,
  };
}

const CANDIDATE_RESOLUTION = {
  kind: 'candidate' as const,
  ref: 'registry.example.com/web:latest',
  scanRef: `registry.example.com/web@${PLATFORM_DIGEST}`,
  indexDigest: INDEX,
  platformDigest: PLATFORM_DIGEST,
  platform: 'linux/amd64',
  qualification: 'qualified' as const,
};

function modelWith(services: Array<Record<string, unknown>>) {
  models.build.mockResolvedValue({ renderable: true, services, projectName: 'my-stack' });
}

beforeEach(() => {
  vi.clearAllMocks();
  dbStub.getMatchingPolicy.mockReturnValue(mkPolicy());
  dbStub.getGlobalSettings.mockReturnValue({});
  dbStub.getCveIntel.mockReturnValue(new Map());
  dbStub.getCveSuppressions.mockReturnValue([]);
  dbStub.getAllVulnerabilityDetails.mockReturnValue([]);
  trivyStub.isTrivyAvailable.mockReturnValue(true);
  trivyStub.scanImagePreflight.mockResolvedValue(mkScan());
  composeStub.listStackImages.mockResolvedValue(['registry.example.com/web:latest']);
  candidates.platform = { os: 'linux', architecture: 'amd64' };
  candidates.localImageExists.mockResolvedValue(true);
  candidates.localImagePlatform.mockResolvedValue(null);
  candidates.lastTagTime.mockResolvedValue(Date.now());
  candidates.resolve.mockResolvedValue(CANDIDATE_RESOLUTION);
  models.build.mockResolvedValue({
    renderable: true,
    services: [
      { name: 'web', declaredImage: 'registry.example.com/web:latest', hasBuild: false, pullPolicy: null, expectedReplicas: 1, dependsOn: [], hasHealthcheck: false },
    ],
  });
  dockerStub.inspect.mockResolvedValue({ RepoDigests: [`registry.example.com/web@${INDEX}`] });
  composeStub.projectPlatforms.mockImplementation(async () => projectPlatforms(null));
});

/** What Compose answers for the model of this test, with `fallback` as the project's default platform. */
async function projectPlatforms(fallback: string | null) {
  const model = await models.build();
  const services = (model?.renderable ? model.services : []) as Array<{ name: string; declaredImage: string | null; platform?: string | null; hooks?: string[] }>;
  return {
    services: services.map((spec) => ({
      name: spec.name,
      image: spec.declaredImage ?? `${model.projectName ?? 'web'}-${spec.name}`,
      platform: spec.platform || fallback,
      hooks: spec.hooks ?? [],
    })),
    fallback,
  };
}

describe('registry mode (an update that pulls)', () => {
  it('scans the registry image by platform digest and keeps the authored tag on the row', async () => {
    const result = await enforcePolicyPreDeploy('web', 1, {
      bypass: false, actor: 'u', imageSource: 'registry',
    });

    expect(result.ok).toBe(true);
    // The exact manifest, not the tag: a tag would resolve to the index or to the
    // local image, and neither is what this node will run.
    expect(trivyStub.scanImagePreflight).toHaveBeenCalledWith(
      'registry.example.com/web:latest', 1, 'web',
      // A qualified child shares its index digest with the other children, so
      // the gate scans it fresh instead of reusing another child's cached row,
      // and names the platform so the row cannot answer for another child later.
      {
        scanRef: `registry.example.com/web@${PLATFORM_DIGEST}`,
        digest: INDEX,
        platform: 'linux/amd64',
        useCache: false,
      },
    );
    // The installed image is not scanned in addition: it is not what will run.
    expect(trivyStub.scanImagePreflight).toHaveBeenCalledTimes(1);

    const record = result.evidence?.records.find((r) => r.source === 'vulnerability_scan');
    expect(record).toMatchObject({
      subject: 'candidate',
      target: 'registry.example.com/web:latest',
      digest: INDEX,
      platformDigest: PLATFORM_DIGEST,
      platform: 'linux/amd64',
      databaseUpdatedAt: Date.UTC(2026, 0, 2),
    });
    expect(result.evaluatedCandidates).toEqual([
      {
        ref: 'registry.example.com/web:latest',
        indexDigest: INDEX,
        platformDigest: PLATFORM_DIGEST,
        // The deploy boundary pulls exactly this service before `up`.
        services: ['web'],
      },
    ]);
  });

  it('refuses a vulnerable candidate even though the installed image is clean', async () => {
    trivyStub.scanImagePreflight.mockResolvedValue(mkScan({
      highest_severity: 'CRITICAL',
      critical_count: 1,
      total_vulnerabilities: 1,
    }));

    const result = await enforcePolicyPreDeploy('web', 1, {
      bypass: false, actor: 'u', imageSource: 'registry',
    });

    expect(result.ok).toBe(false);
    expect(result.violations[0]).toMatchObject({ imageRef: 'registry.example.com/web:latest', severity: 'CRITICAL' });
    // The clean installed image was never consulted, which is the whole point.
    expect(trivyStub.scanImagePreflight).toHaveBeenCalledTimes(1);
  });

  it('allows a clean candidate even when the installed image would have been vulnerable', async () => {
    // The scanner only ever sees the candidate, so a clean answer is a clean
    // candidate; there is no installed scan to disagree with.
    const result = await enforcePolicyPreDeploy('web', 1, {
      bypass: false, actor: 'u', imageSource: 'registry',
    });
    expect(result.ok).toBe(true);
    expect(trivyStub.scanImagePreflight.mock.calls[0][3]).toMatchObject({ digest: INDEX });
  });

  it('does not pull, tag or inspect any image to evaluate the candidate', async () => {
    await enforcePolicyPreDeploy('web', 1, { bypass: false, actor: 'u', imageSource: 'registry' });
    expect(dockerStub.getDocker).not.toHaveBeenCalled();
    expect(dockerStub.getImage).not.toHaveBeenCalled();
  });

  it('keeps a digest-pinned reference on the installed image, with no registry call', async () => {
    composeStub.listStackImages.mockResolvedValue([`registry.example.com/web@${PLATFORM_DIGEST}`]);
    modelWith([{ name: 'web', declaredImage: `registry.example.com/web@${PLATFORM_DIGEST}`, hasBuild: false, pullPolicy: null, expectedReplicas: 1, dependsOn: [], hasHealthcheck: false }]);
    candidates.resolve.mockResolvedValue({
      kind: 'installed',
      ref: `registry.example.com/web@${PLATFORM_DIGEST}`,
      why: 'digest_pinned',
    });

    const result = await enforcePolicyPreDeploy('web', 1, { bypass: false, actor: 'u', imageSource: 'registry' });

    expect(result.ok).toBe(true);
    expect(trivyStub.scanImagePreflight).toHaveBeenCalledWith(
      `registry.example.com/web@${PLATFORM_DIGEST}`, 1, 'web', { platform: 'linux/amd64' },
    );
    expect(result.evaluatedCandidates).toBeUndefined();
  });

  it('keeps a build-backed service on the installed image, because a registry update builds it first', async () => {
    composeStub.listStackImages.mockResolvedValue(['web:latest']);
    modelWith([{ name: 'web', declaredImage: 'web:latest', hasBuild: true, pullPolicy: 'always', expectedReplicas: 1, dependsOn: [], hasHealthcheck: false }]);

    const result = await enforcePolicyPreDeploy('web', 1, { bypass: false, actor: 'u', imageSource: 'registry' });

    expect(result.ok).toBe(true);
    expect(candidates.resolve).not.toHaveBeenCalled();
    expect(trivyStub.scanImagePreflight).toHaveBeenCalledWith('web:latest', 1, 'web', undefined);
    expect(result.evidence?.records[0]).toMatchObject({ subject: 'installed' });
  });

  it('keeps a pull_policy: never service on the installed image, which its pull never replaces', async () => {
    // No platform override: Compose runs whatever child the daemon holds, so
    // the scanner reads the local image rather than a registry child.
    modelWith([{ name: 'web', declaredImage: 'registry.example.com/web:latest', hasBuild: false, pullPolicy: 'never', expectedReplicas: 1, dependsOn: [], hasHealthcheck: false }]);

    const result = await enforcePolicyPreDeploy('web', 1, { bypass: false, actor: 'u', imageSource: 'registry' });

    expect(result.ok).toBe(true);
    expect(candidates.resolve).not.toHaveBeenCalled();
    expect(trivyStub.scanImagePreflight).toHaveBeenCalledWith(
      'registry.example.com/web:latest', 1, 'web', undefined,
    );
    expect(result.evaluatedCandidates).toBeUndefined();
    expect(result.evidence?.records[0]).toMatchObject({ subject: 'installed' });
  });

  it('keeps a missing pull_policy on the installed image when Compose skips the present non-latest image', async () => {
    modelWith([{ name: 'web', declaredImage: 'registry.example.com/web:1.2', hasBuild: false, pullPolicy: 'missing', expectedReplicas: 1, dependsOn: [], hasHealthcheck: false }]);
    composeStub.listStackImages.mockResolvedValue(['registry.example.com/web:1.2']);
    candidates.localImageExists.mockResolvedValue(true);

    const result = await enforcePolicyPreDeploy('web', 1, { bypass: false, actor: 'u', imageSource: 'registry' });

    expect(result.ok).toBe(true);
    expect(candidates.resolve).not.toHaveBeenCalled();
    expect(result.evaluatedCandidates).toBeUndefined();
  });

  it('treats a present latest tag under missing as a candidate, because an explicit pull refreshes it', async () => {
    modelWith([{ name: 'web', declaredImage: 'registry.example.com/web:latest', hasBuild: false, pullPolicy: 'missing', expectedReplicas: 1, dependsOn: [], hasHealthcheck: false }]);
    candidates.localImageExists.mockResolvedValue(true);

    const result = await enforcePolicyPreDeploy('web', 1, { bypass: false, actor: 'u', imageSource: 'registry' });

    expect(candidates.resolve).toHaveBeenCalledTimes(1);
    expect(result.evaluatedCandidates).toHaveLength(1);
  });

  it('evaluates a missing pull_policy when the image is absent, because the pull fetches it', async () => {
    modelWith([{ name: 'web', declaredImage: 'registry.example.com/web:latest', hasBuild: false, pullPolicy: 'missing', expectedReplicas: 1, dependsOn: [], hasHealthcheck: false }]);
    candidates.localImageExists.mockResolvedValue(false);

    const result = await enforcePolicyPreDeploy('web', 1, { bypass: false, actor: 'u', imageSource: 'registry' });

    expect(candidates.resolve).toHaveBeenCalledTimes(1);
    expect(result.evaluatedCandidates).toHaveLength(1);
  });

  it('applies the same pull-policy decision on the service-scoped path with its rendered model', async () => {
    // A single-service update supplies one ref and the service's own model; it
    // must not treat a pull_policy: never service as a registry candidate.
    const result = await enforcePolicyForImageRefs(
      'web',
      1,
      ['registry.example.com/web:latest'],
      { bypass: false, actor: 'u', imageSource: 'registry' },
      undefined,
      false,
      {
        renderable: true,
        services: [
          { name: 'web', declaredImage: 'registry.example.com/web:latest', hasBuild: false, pullPolicy: 'never', expectedReplicas: 1, dependsOn: [], hasHealthcheck: false },
        ],
      },
    );

    expect(result.ok).toBe(true);
    expect(candidates.resolve).not.toHaveBeenCalled();
    expect(result.evaluatedCandidates).toBeUndefined();
  });

  it('resolves the service platform override for an update that pulls', async () => {
    candidates.platform = { os: 'linux', architecture: 'arm64' };
    candidates.resolve.mockImplementation(async (_nodeId: number, _ref: string, platform: { architecture: string }) => (
      platform.architecture === 'amd64'
        ? { ...CANDIDATE_RESOLUTION, platform: 'linux/amd64', platformDigest: OTHER_DIGEST }
        : CANDIDATE_RESOLUTION
    ));
    modelWith([{ name: 'web', declaredImage: 'registry.example.com/web:latest', hasBuild: false, pullPolicy: null, platform: 'linux/amd64', expectedReplicas: 1, dependsOn: [], hasHealthcheck: false }]);

    const result = await enforcePolicyPreDeploy('web', 1, { bypass: false, actor: 'u', imageSource: 'registry' });

    expect(result.ok).toBe(true);
    expect(candidates.resolve).toHaveBeenCalledWith(
      1, 'registry.example.com/web:latest', { os: 'linux', architecture: 'amd64' },
    );
    expect(result.evaluatedCandidates?.[0]).toMatchObject({
      ref: 'registry.example.com/web:latest',
      platformDigest: OTHER_DIGEST,
    });
  });

  it('keeps resolving references when the model will not render in registry mode', async () => {
    // A registry update's own `compose pull` is what fetches, and an
    // unrenderable model cannot say which reference it skips, so nothing it
    // fetches may run unevaluated.
    models.build.mockResolvedValue({
      renderable: false,
      code: 'effective_model_render_failed',
      error: 'Sencho could not render the effective Compose model.',
    });

    const result = await enforcePolicyPreDeploy('web', 1, { bypass: false, actor: 'u', imageSource: 'registry' });

    expect(result.ok).toBe(true);
    expect(candidates.resolve).toHaveBeenCalledTimes(1);
    expect(result.evaluatedCandidates).toHaveLength(1);
  });
});

describe('compose mode (a plain up)', () => {
  it('evaluates the registry image for a service whose pull policy pulls on up', async () => {
    modelWith([{ name: 'web', declaredImage: 'registry.example.com/web:latest', hasBuild: false, pullPolicy: 'always', expectedReplicas: 1, dependsOn: [], hasHealthcheck: false }]);

    const result = await enforcePolicyPreDeploy('web', 1, { bypass: false, actor: 'u', imageSource: 'compose' });

    expect(result.ok).toBe(true);
    expect(candidates.resolve).toHaveBeenCalledTimes(1);
    expect(trivyStub.scanImagePreflight.mock.calls[0][3]).toMatchObject({ digest: INDEX });
  });

  it('keeps the installed image when the policy is the default and the image is present', async () => {
    // No platform override means the local child is what runs; the scanner
    // reads it instead of the registry's node-platform child.
    modelWith([{ name: 'web', declaredImage: 'registry.example.com/web:latest', hasBuild: false, pullPolicy: null, expectedReplicas: 1, dependsOn: [], hasHealthcheck: false }]);
    candidates.localImageExists.mockResolvedValue(true);

    const result = await enforcePolicyPreDeploy('web', 1, { bypass: false, actor: 'u', imageSource: 'compose' });

    expect(result.ok).toBe(true);
    expect(candidates.resolve).not.toHaveBeenCalled();
    expect(trivyStub.scanImagePreflight).toHaveBeenCalledWith(
      'registry.example.com/web:latest', 1, 'web', undefined,
    );
  });

  it('evaluates the registry image when Compose would pull because the image is missing', async () => {
    modelWith([{ name: 'web', declaredImage: 'registry.example.com/web:latest', hasBuild: false, pullPolicy: 'missing', expectedReplicas: 1, dependsOn: [], hasHealthcheck: false }]);
    candidates.localImageExists.mockResolvedValue(false);

    const result = await enforcePolicyPreDeploy('web', 1, { bypass: false, actor: 'u', imageSource: 'compose' });

    expect(candidates.resolve).toHaveBeenCalledTimes(1);
    expect(result.pullServices).toEqual(['web']);
  });

  it('evaluates the registry image for a build-backed service whose pull policy pulls on up', async () => {
    // `image` + `build` is not build-only: Compose tries the registry image
    // under `always` (or a due interval), and a successful pull runs it instead
    // of building. Skipping it let a blocked registry image deploy.
    modelWith([{ name: 'web', declaredImage: 'registry.example.com/web:latest', hasBuild: true, pullPolicy: 'always', expectedReplicas: 1, dependsOn: [], hasHealthcheck: false }]);

    const result = await enforcePolicyPreDeploy('web', 1, { bypass: false, actor: 'u', imageSource: 'compose' });

    expect(result.ok).toBe(true);
    expect(candidates.resolve).toHaveBeenCalledTimes(1);
    expect(result.evaluatedCandidates?.[0]).toMatchObject({
      ref: 'registry.example.com/web:latest',
      platformDigest: PLATFORM_DIGEST,
      services: ['web'],
    });
    expect(result.pullServices).toEqual(['web']);
  });

  it('refuses a blocked registry image for a build-backed service with pull_policy always', async () => {
    modelWith([{ name: 'web', declaredImage: 'registry.example.com/web:latest', hasBuild: true, pullPolicy: 'always', expectedReplicas: 1, dependsOn: [], hasHealthcheck: false }]);
    trivyStub.scanImagePreflight.mockResolvedValue(mkScan({
      highest_severity: 'CRITICAL',
      critical_count: 1,
      total_vulnerabilities: 1,
    }));

    const result = await enforcePolicyPreDeploy('web', 1, { bypass: false, actor: 'u', imageSource: 'compose' });

    expect(result.ok).toBe(false);
    expect(result.violations[0]).toMatchObject({ imageRef: 'registry.example.com/web:latest', severity: 'CRITICAL' });
    expect(trivyStub.scanImagePreflight).toHaveBeenCalledTimes(1);
  });

  it('evaluates a build-backed default policy only when the image is missing', async () => {
    modelWith([{ name: 'web', declaredImage: 'registry.example.com/web:latest', hasBuild: true, pullPolicy: null, expectedReplicas: 1, dependsOn: [], hasHealthcheck: false }]);

    candidates.localImageExists.mockResolvedValue(true);
    const present = await enforcePolicyPreDeploy('web', 1, { bypass: false, actor: 'u', imageSource: 'compose' });
    expect(present.ok).toBe(true);
    expect(candidates.resolve).not.toHaveBeenCalled();
    expect(present.evidence?.records[0]).toMatchObject({ subject: 'installed' });

    candidates.localImageExists.mockResolvedValue(false);
    const absent = await enforcePolicyPreDeploy('web', 1, { bypass: false, actor: 'u', imageSource: 'compose' });
    expect(absent.ok).toBe(true);
    expect(candidates.resolve).toHaveBeenCalledTimes(1);
    expect(absent.pullServices).toEqual(['web']);
  });

  it('applies interval timing to a build-backed service', async () => {
    modelWith([{ name: 'web', declaredImage: 'registry.example.com/web:latest', hasBuild: true, pullPolicy: 'daily', expectedReplicas: 1, dependsOn: [], hasHealthcheck: false }]);
    candidates.localImageExists.mockResolvedValue(true);

    candidates.lastTagTime.mockResolvedValue(Date.now() - 25 * 60 * 60 * 1000);
    const due = await enforcePolicyPreDeploy('web', 1, { bypass: false, actor: 'u', imageSource: 'compose' });
    expect(due.ok).toBe(true);
    expect(candidates.resolve).toHaveBeenCalledTimes(1);
    expect(due.pullServices).toEqual(['web']);

    candidates.lastTagTime.mockResolvedValue(Date.now());
    const notDue = await enforcePolicyPreDeploy('web', 1, { bypass: false, actor: 'u', imageSource: 'compose' });
    expect(notDue.ok).toBe(true);
    expect(candidates.resolve).toHaveBeenCalledTimes(1);
    expect(notDue.pullServices).toBeUndefined();
    // `up` must not start the refresh if the window elapses before it runs.
    expect(notDue.noPullOnUp).toBe(true);
  });

  it('keeps a build-backed service on its build for pull_policy build and never', async () => {
    for (const pullPolicy of ['build', 'never']) {
      vi.clearAllMocks();
      dbStub.getMatchingPolicy.mockReturnValue(mkPolicy());
      dbStub.getGlobalSettings.mockReturnValue({});
      dbStub.getCveIntel.mockReturnValue(new Map());
      dbStub.getCveSuppressions.mockReturnValue([]);
      dbStub.getAllVulnerabilityDetails.mockReturnValue([]);
      trivyStub.isTrivyAvailable.mockReturnValue(true);
      trivyStub.scanImagePreflight.mockResolvedValue(mkScan());
      composeStub.listStackImages.mockResolvedValue(['registry.example.com/web:latest']);
      candidates.localImageExists.mockResolvedValue(false);
      candidates.resolve.mockResolvedValue(CANDIDATE_RESOLUTION);
      modelWith([{ name: 'web', declaredImage: 'registry.example.com/web:latest', hasBuild: true, pullPolicy, expectedReplicas: 1, dependsOn: [], hasHealthcheck: false }]);

      const result = await enforcePolicyPreDeploy('web', 1, { bypass: false, actor: 'u', imageSource: 'compose' });

      expect(result.ok).toBe(true);
      expect(candidates.resolve).not.toHaveBeenCalled();
      expect(result.evidence?.records[0]).toMatchObject({ subject: 'installed' });
    }
  });

  it('resolves the service platform override, not the node platform, for a plain up', async () => {
    // The node is arm64 and its arm64 child is clean, but the service asks for
    // the amd64 child, which is the image Compose pulls and runs. Evaluating the
    // node's child proved the wrong image.
    candidates.platform = { os: 'linux', architecture: 'arm64' };
    candidates.resolve.mockImplementation(async (_nodeId: number, _ref: string, platform: { architecture: string }) => (
      platform.architecture === 'amd64'
        ? {
            ...CANDIDATE_RESOLUTION,
            scanRef: `registry.example.com/web@${OTHER_DIGEST}`,
            platform: 'linux/amd64',
            platformDigest: OTHER_DIGEST,
          }
        : CANDIDATE_RESOLUTION
    ));
    trivyStub.scanImagePreflight.mockImplementation(async (
      _ref: string,
      _nodeId: number,
      _stack: string,
      opts?: { scanRef?: string },
    ) => (opts?.scanRef?.includes(OTHER_DIGEST)
      ? mkScan({ highest_severity: 'CRITICAL', critical_count: 1, total_vulnerabilities: 1 })
      : mkScan()));
    modelWith([{ name: 'web', declaredImage: 'registry.example.com/web:latest', hasBuild: false, pullPolicy: 'always', platform: 'linux/amd64', expectedReplicas: 1, dependsOn: [], hasHealthcheck: false }]);

    const result = await enforcePolicyPreDeploy('web', 1, { bypass: false, actor: 'u', imageSource: 'compose' });

    expect(candidates.resolve).toHaveBeenCalledWith(
      1, 'registry.example.com/web:latest', { os: 'linux', architecture: 'amd64' },
    );
    expect(trivyStub.scanImagePreflight).toHaveBeenCalledTimes(1);
    expect(trivyStub.scanImagePreflight.mock.calls[0][3]).toMatchObject({
      scanRef: `registry.example.com/web@${OTHER_DIGEST}`,
    });
    expect(result.ok).toBe(false);
    expect(result.violations[0]).toMatchObject({ imageRef: 'registry.example.com/web:latest', severity: 'CRITICAL' });
  });

  it('resolves every platform a shared reference is used at', async () => {
    candidates.platform = { os: 'linux', architecture: 'arm64' };
    candidates.resolve.mockImplementation(async (_nodeId: number, _ref: string, platform: { architecture: string }) => (
      platform.architecture === 'amd64'
        ? {
            ...CANDIDATE_RESOLUTION,
            scanRef: `registry.example.com/web@${OTHER_DIGEST}`,
            platform: 'linux/amd64',
            platformDigest: OTHER_DIGEST,
          }
        : {
            ...CANDIDATE_RESOLUTION,
            scanRef: `registry.example.com/web@${PLATFORM_DIGEST}`,
            platform: 'linux/arm64',
            platformDigest: PLATFORM_DIGEST,
          }
    ));
    modelWith([
      { name: 'web', declaredImage: 'registry.example.com/web:latest', hasBuild: false, pullPolicy: 'always', platform: 'linux/amd64', expectedReplicas: 1, dependsOn: [], hasHealthcheck: false },
      { name: 'tools', declaredImage: 'registry.example.com/web:latest', hasBuild: false, pullPolicy: 'always', platform: 'linux/arm64', expectedReplicas: 1, dependsOn: [], hasHealthcheck: false },
    ]);

    const result = await enforcePolicyPreDeploy('web', 1, { bypass: false, actor: 'u', imageSource: 'compose' });

    expect(result.ok).toBe(true);
    expect(candidates.resolve.mock.calls.map((call) => call[2])).toEqual([
      { os: 'linux', architecture: 'amd64' },
      { os: 'linux', architecture: 'arm64' },
    ]);
    expect(result.evaluatedCandidates?.flatMap((candidate) => ('platformDigest' in candidate ? [candidate.platformDigest] : [])).sort()).toEqual([
      OTHER_DIGEST,
      PLATFORM_DIGEST,
    ].sort());
    expect(result.pullServices).toEqual(['web', 'tools']);
    // `compose pull` fetches the reference once, so each platform is pulled as well, the one of the node first.
    expect(result.evaluatedCandidates?.filter((candidate) => 'pullByReference' in candidate)).toEqual([
      { ref: 'registry.example.com/web:latest', pullByReference: true, platform: 'linux/arm64' },
      { ref: 'registry.example.com/web:latest', pullByReference: true, platform: 'linux/amd64' },
    ]);
  });

  it('evaluates the platform child Compose would fetch when the local copy is another platform', async () => {
    // F5: the ref is on the node as the arm64 child only, and the service asks
    // for amd64. Compose fetches the amd64 child at `up`, so the gate must
    // evaluate that child instead of treating the present arm64 copy as
    // installed and letting the fetch happen behind the gate.
    candidates.platform = { os: 'linux', architecture: 'arm64' };
    candidates.localImageExists.mockImplementation(async (
      _nodeId: number,
      _ref: string,
      platform?: { os: string; architecture: string } | null,
    ) => platform == null || platform?.architecture === 'arm64');
    candidates.resolve.mockImplementation(async (_nodeId: number, _ref: string, platform: { architecture: string }) => (
      platform.architecture === 'amd64'
        ? {
            ...CANDIDATE_RESOLUTION,
            scanRef: `registry.example.com/web@${OTHER_DIGEST}`,
            platform: 'linux/amd64',
            platformDigest: OTHER_DIGEST,
          }
        : {
            ...CANDIDATE_RESOLUTION,
            scanRef: `registry.example.com/web@${PLATFORM_DIGEST}`,
            platform: 'linux/arm64',
            platformDigest: PLATFORM_DIGEST,
          }
    ));
    modelWith([{ name: 'web', declaredImage: 'registry.example.com/web:latest', hasBuild: false, pullPolicy: null, platform: 'linux/amd64', expectedReplicas: 1, dependsOn: [], hasHealthcheck: false }]);

    const result = await enforcePolicyPreDeploy('web', 1, { bypass: false, actor: 'u', imageSource: 'compose' });

    expect(result.ok).toBe(true);
    expect(candidates.resolve).toHaveBeenCalledWith(
      1, 'registry.example.com/web:latest', { os: 'linux', architecture: 'amd64' },
    );
    expect(result.evaluatedCandidates).toEqual([{
      ref: 'registry.example.com/web:latest',
      indexDigest: INDEX,
      platformDigest: OTHER_DIGEST,
      platform: 'linux/amd64',
      services: ['web'],
    }]);
    // The boundary pulls this service before `up --pull never`, so the child
    // the gate scanned is the one that lands.
    expect(result.pullServices).toEqual(['web']);
    expect(trivyStub.scanImagePreflight.mock.calls[0][3]).toMatchObject({
      scanRef: `registry.example.com/web@${OTHER_DIGEST}`,
    });
  });

  it.each([
    ['the default', null],
    ['missing', 'missing'],
    ['a daily interval', 'daily'],
  ] as const)('applies the per-platform presence check to %s pull policy', async (_label, pullPolicy) => {
    candidates.platform = { os: 'linux', architecture: 'arm64' };
    candidates.localImageExists.mockImplementation(async (
      _nodeId: number,
      _ref: string,
      platform?: { os: string; architecture: string } | null,
    ) => platform == null || platform?.architecture === 'arm64');
    candidates.resolve.mockResolvedValue({
      ...CANDIDATE_RESOLUTION,
      scanRef: `registry.example.com/web@${OTHER_DIGEST}`,
      platform: 'linux/amd64',
      platformDigest: OTHER_DIGEST,
    });
    candidates.lastTagTime.mockResolvedValue(Date.now());
    modelWith([{ name: 'web', declaredImage: 'registry.example.com/web:latest', hasBuild: false, pullPolicy, platform: 'linux/amd64', expectedReplicas: 1, dependsOn: [], hasHealthcheck: false }]);

    const result = await enforcePolicyPreDeploy('web', 1, { bypass: false, actor: 'u', imageSource: 'compose' });

    expect(result.evaluatedCandidates).toHaveLength(1);
    expect(result.pullServices).toEqual(['web']);
  });

  it.each([
    ['the default', null],
    ['missing', 'missing'],
    ['a daily interval', 'daily'],
  ] as const)('evaluates each platform of a shared reference when the node lacks one, with %s pull policy', async (_label, pullPolicy) => {
    // The node holds the arm64 child only. Compose then counts the image as
    // absent and fetches it for both services, so the held child is replaced.
    candidates.platform = { os: 'linux', architecture: 'arm64' };
    candidates.localImageExists.mockImplementation(async (
      _nodeId: number,
      _ref: string,
      platform?: { os: string; architecture: string } | null,
    ) => platform == null || platform?.architecture === 'arm64');
    candidates.resolve.mockImplementation(async (_nodeId: number, _ref: string, platform: { architecture: string }) => ({
      ...CANDIDATE_RESOLUTION,
      scanRef: `registry.example.com/web@${OTHER_DIGEST}`,
      platform: `linux/${platform.architecture}`,
      platformDigest: OTHER_DIGEST,
    }));
    modelWith([
      { name: 'web', declaredImage: 'registry.example.com/web:latest', hasBuild: false, pullPolicy: null, platform: 'linux/amd64', expectedReplicas: 1, dependsOn: [], hasHealthcheck: false },
      { name: 'tools', declaredImage: 'registry.example.com/web:latest', hasBuild: false, pullPolicy, platform: 'linux/arm64', expectedReplicas: 1, dependsOn: [], hasHealthcheck: false },
    ]);

    const result = await enforcePolicyPreDeploy('web', 1, { bypass: false, actor: 'u', imageSource: 'compose' });

    const ref = 'registry.example.com/web:latest';
    expect(candidates.resolve.mock.calls).toEqual([
      [1, ref, { os: 'linux', architecture: 'amd64' }], [1, ref, { os: 'linux', architecture: 'arm64' }],
    ]);
    const evaluated = { ref, indexDigest: INDEX, platformDigest: OTHER_DIGEST };
    expect(result.evaluatedCandidates).toEqual([
      { ...evaluated, platform: 'linux/amd64', services: ['web'] },
      { ...evaluated, platform: 'linux/arm64', services: ['tools'] },
      { ref, pullByReference: true, platform: 'linux/arm64' },
      { ref, pullByReference: true, platform: 'linux/amd64' },
    ]);
    expect(result.pullServices).toEqual(['web', 'tools']);
  });

  it.each([
    ['compose', 'never'],
    ['compose', 'build'],
    ['registry', 'never'],
    ['registry', 'missing'],
    ['registry', 'build'],
  ] as const)(
    'evaluates the installed child of a group that does not pull (%s mode, pull_policy %s)',
    async (imageSource, nonPullingPolicy) => {
      // F7: the node holds the arm64 child; `web` asks for amd64 and pulls,
      // while `tools` runs the installed arm64 child because its own policy
      // will not fetch one. Dropping the non-pulling group's installed entry
      // let the arm64 child run without ever being evaluated.
      candidates.platform = { os: 'linux', architecture: 'arm64' };
      candidates.localImageExists.mockImplementation(async (
        _nodeId: number,
        _ref: string,
        platform?: { os: string; architecture: string } | null,
      ) => platform == null || platform.architecture === 'arm64');
      candidates.lastTagTime.mockResolvedValue(Date.now());
      candidates.resolve.mockResolvedValue({
        ...CANDIDATE_RESOLUTION,
        scanRef: `registry.example.com/web@${OTHER_DIGEST}`,
        platform: 'linux/amd64',
        platformDigest: OTHER_DIGEST,
      });
      // `missing` only skips a present non-latest tag; an explicit pull always
      // refreshes `latest`.
      const ref = nonPullingPolicy === 'missing'
        ? 'registry.example.com/web:1.2'
        : 'registry.example.com/web:latest';
      composeStub.listStackImages.mockResolvedValue([ref]);
      trivyStub.scanImagePreflight.mockImplementation(async (
        _ref: string,
        _nodeId: number,
        _stack: string,
        opts?: { scanRef?: string },
      ) => (opts?.scanRef?.includes(OTHER_DIGEST)
        ? mkScan({ id: 21 })
        : mkScan({ id: 22, highest_severity: 'CRITICAL', critical_count: 1, total_vulnerabilities: 1 })));
      modelWith([
        { name: 'web', declaredImage: ref, hasBuild: false, pullPolicy: null, platform: 'linux/amd64', expectedReplicas: 1, dependsOn: [], hasHealthcheck: false },
        { name: 'tools', declaredImage: ref, hasBuild: false, pullPolicy: nonPullingPolicy, platform: 'linux/arm64', expectedReplicas: 1, dependsOn: [], hasHealthcheck: false },
      ]);

      const result = await enforcePolicyPreDeploy('web', 1, { bypass: false, actor: 'u', imageSource });

      // Only the amd64 group pulls; the arm64 group's installed image is
      // scanned as itself, and its CRITICAL finding blocks the deploy.
      expect(candidates.resolve).toHaveBeenCalledTimes(1);
      expect(candidates.resolve).toHaveBeenCalledWith(
        1, ref, { os: 'linux', architecture: 'amd64' },
      );
      expect(trivyStub.scanImagePreflight).toHaveBeenCalledTimes(2);
      expect(trivyStub.scanImagePreflight).toHaveBeenCalledWith(
        ref, 1, 'web',
        expect.objectContaining({
          scanRef: `registry.example.com/web@${OTHER_DIGEST}`,
          platform: 'linux/amd64',
        }),
      );
      // The installed scan is the image already on the node, not a candidate,
      // and it targets the non-pulling group's own platform child.
      expect(trivyStub.scanImagePreflight).toHaveBeenCalledWith(
        ref, 1, 'web', { platform: 'linux/arm64' },
      );
      expect(result.ok).toBe(false);
      expect(result.violations).toHaveLength(1);
      expect(result.violations[0]).toMatchObject({ scanId: 22, criticalCount: 1, severity: 'CRITICAL' });
      // The installed child is labelled with the platform it was scanned for,
      // so the dialog pairs it with the right evidence.
      expect(result.violations[0].platform).toBe('linux/arm64');
      expect(result.evidence?.records.find((record) => record.subject === 'installed'))
        .toMatchObject({ platform: 'linux/arm64' });
      expect(result.evaluatedCandidates).toEqual([{
        ref,
        indexDigest: INDEX,
        platformDigest: OTHER_DIGEST,
        platform: 'linux/amd64',
        services: ['web'],
      }]);
      expect(result.pullServices).toEqual(['web']);
    },
  );

  it('evaluates every non-pulling platform group when a shared ref also pulls', async () => {
    // A multi-platform image store can hold more than one child under one tag.
    // Each non-pulling group must be scanned for its own platform child, not
    // collapsed into one ref-level installed scan.
    candidates.platform = { os: 'linux', architecture: 'arm64' };
    candidates.resolve.mockResolvedValue({
      ...CANDIDATE_RESOLUTION,
      scanRef: `registry.example.com/web@${OTHER_DIGEST}`,
      platform: 'linux/amd64',
      platformDigest: OTHER_DIGEST,
    });
    trivyStub.scanImagePreflight.mockImplementation(async (
      _ref: string,
      _nodeId: number,
      _stack: string,
      opts?: { scanRef?: string },
    ) => (opts?.scanRef?.includes(OTHER_DIGEST)
      ? mkScan({ id: 31 })
      : mkScan({ id: 32, highest_severity: 'CRITICAL', critical_count: 1, total_vulnerabilities: 1 })));
    modelWith([
      { name: 'web', declaredImage: 'registry.example.com/web:latest', hasBuild: false, pullPolicy: 'always', platform: 'linux/amd64', expectedReplicas: 1, dependsOn: [], hasHealthcheck: false },
      { name: 'tools', declaredImage: 'registry.example.com/web:latest', hasBuild: false, pullPolicy: 'never', platform: 'linux/arm64', expectedReplicas: 1, dependsOn: [], hasHealthcheck: false },
      { name: 'util', declaredImage: 'registry.example.com/web:latest', hasBuild: false, pullPolicy: 'never', platform: 'linux/arm/v7', expectedReplicas: 1, dependsOn: [], hasHealthcheck: false },
    ]);

    const result = await enforcePolicyPreDeploy('web', 1, { bypass: false, actor: 'u', imageSource: 'compose' });

    expect(candidates.resolve).toHaveBeenCalledTimes(1);
    expect(trivyStub.scanImagePreflight).toHaveBeenCalledTimes(3);
    const installedPlatforms = trivyStub.scanImagePreflight.mock.calls
      .map((call) => call[3] as { platform?: string; scanRef?: string } | undefined)
      .filter((opts): opts is { platform: string; scanRef?: string } =>
        opts !== undefined && opts.scanRef === undefined && typeof opts.platform === 'string')
      .map((opts) => opts.platform)
      .sort();
    expect(installedPlatforms).toEqual(['linux/arm/v7', 'linux/arm64']);
    expect(result.ok).toBe(false);
    expect(result.violations).toHaveLength(2);
    expect(result.pullServices).toEqual(['web']);
  });

  it('evaluates every non-pulling platform group when no group pulls', async () => {
    // The same gap as the mixed case, with no candidate beside it: two
    // groups, two children, both must be read.
    candidates.platform = { os: 'linux', architecture: 'arm64' };
    trivyStub.scanImagePreflight.mockImplementation(async (
      _ref: string,
      _nodeId: number,
      _stack: string,
      _opts?: { platform?: string },
    ) => mkScan({ id: 41, highest_severity: 'CRITICAL', critical_count: 1, total_vulnerabilities: 1 }));
    modelWith([
      { name: 'tools', declaredImage: 'registry.example.com/web:latest', hasBuild: false, pullPolicy: 'never', platform: 'linux/arm64', expectedReplicas: 1, dependsOn: [], hasHealthcheck: false },
      { name: 'util', declaredImage: 'registry.example.com/web:latest', hasBuild: false, pullPolicy: 'never', platform: 'linux/arm/v7', expectedReplicas: 1, dependsOn: [], hasHealthcheck: false },
    ]);

    const result = await enforcePolicyPreDeploy('web', 1, { bypass: false, actor: 'u', imageSource: 'compose' });

    expect(candidates.resolve).not.toHaveBeenCalled();
    expect(trivyStub.scanImagePreflight).toHaveBeenCalledTimes(2);
    expect(trivyStub.scanImagePreflight.mock.calls.map((call) => call[3])).toEqual([
      { platform: 'linux/arm64' },
      { platform: 'linux/arm/v7' },
    ]);
    expect(result.ok).toBe(false);
    expect(result.violations).toHaveLength(2);
    expect(result.evaluatedCandidates).toBeUndefined();
    expect(result.pullServices).toBeUndefined();
  });

  it('reads the local child when a non-pulling service names no platform', async () => {
    // No `platform:` override: Compose starts whatever child the daemon holds,
    // so the scanner must read the local image, not the registry's node-platform
    // child (which would prove a different image).
    candidates.platform = { os: 'linux', architecture: 'arm64' };
    modelWith([
      { name: 'tools', declaredImage: 'registry.example.com/web:latest', hasBuild: false, pullPolicy: 'never', platform: null, expectedReplicas: 1, dependsOn: [], hasHealthcheck: false },
    ]);

    const result = await enforcePolicyPreDeploy('web', 1, { bypass: false, actor: 'u', imageSource: 'compose' });

    expect(trivyStub.scanImagePreflight).toHaveBeenCalledWith(
      'registry.example.com/web:latest', 1, 'web', undefined,
    );
    expect(result.ok).toBe(true);
    expect(result.evidence?.records[0]?.platform).toBeUndefined();
  });

  it('evaluates both the named and the local child when a non-pulling group mixes them', async () => {
    // The daemon holds another platform's child, so the implicit service runs a
    // different image than the one its sibling declares: both must be read.
    candidates.platform = { os: 'linux', architecture: 'arm64' };
    candidates.localImagePlatform.mockResolvedValue('linux/amd64');
    modelWith([
      { name: 'named', declaredImage: 'registry.example.com/web:latest', hasBuild: false, pullPolicy: 'never', platform: 'linux/arm64', expectedReplicas: 1, dependsOn: [], hasHealthcheck: false },
      { name: 'implicit', declaredImage: 'registry.example.com/web:latest', hasBuild: false, pullPolicy: 'never', platform: null, expectedReplicas: 1, dependsOn: [], hasHealthcheck: false },
    ]);

    await enforcePolicyPreDeploy('web', 1, { bypass: false, actor: 'u', imageSource: 'compose' });

    const options = trivyStub.scanImagePreflight.mock.calls.map((call) => call[3]);
    expect(options).toEqual([{ platform: 'linux/arm64' }, undefined]);
  });

  it('plans one installed entry when the named and implicit children are the same', async () => {
    // F9: the named service and the implicit service both read the daemon's
    // arm64 child. Planning both scanned it twice and the block dialog counted
    // two images; the duplicate collapses to one row.
    candidates.platform = { os: 'linux', architecture: 'arm64' };
    candidates.localImagePlatform.mockResolvedValue('linux/arm64');
    trivyStub.scanImagePreflight.mockResolvedValue(mkScan({
      id: 51,
      highest_severity: 'CRITICAL',
      critical_count: 1,
      total_vulnerabilities: 1,
    }));
    modelWith([
      { name: 'named', declaredImage: 'registry.example.com/web:latest', hasBuild: false, pullPolicy: 'never', platform: 'linux/arm64', expectedReplicas: 1, dependsOn: [], hasHealthcheck: false },
      { name: 'implicit', declaredImage: 'registry.example.com/web:latest', hasBuild: false, pullPolicy: 'never', platform: null, expectedReplicas: 1, dependsOn: [], hasHealthcheck: false },
    ]);

    const result = await enforcePolicyPreDeploy('web', 1, { bypass: false, actor: 'u', imageSource: 'compose' });

    expect(trivyStub.scanImagePreflight).toHaveBeenCalledTimes(1);
    expect(trivyStub.scanImagePreflight).toHaveBeenCalledWith(
      'registry.example.com/web:latest', 1, 'web', { platform: 'linux/arm64' },
    );
    expect(result.violations).toHaveLength(1);
    expect(result.violations[0].platform).toBe('linux/arm64');
    expect(result.evidence?.records.filter((record) => record.subject === 'installed')).toHaveLength(1);
  });

  it('plans one installed entry when services name the default variant and the bare architecture', async () => {
    // linux/arm64/v8 and linux/arm64 are the same child. Grouping by the
    // scanner's cache vocabulary keeps them in one group, so the ref is not
    // planned and scanned twice under two labels.
    candidates.platform = { os: 'linux', architecture: 'arm64' };
    modelWith([
      { name: 'a', declaredImage: 'registry.example.com/web:latest', hasBuild: false, pullPolicy: 'never', platform: 'linux/arm64/v8', expectedReplicas: 1, dependsOn: [], hasHealthcheck: false },
      { name: 'b', declaredImage: 'registry.example.com/web:latest', hasBuild: false, pullPolicy: 'never', platform: 'linux/arm64', expectedReplicas: 1, dependsOn: [], hasHealthcheck: false },
    ]);

    await enforcePolicyPreDeploy('web', 1, { bypass: false, actor: 'u', imageSource: 'compose' });

    expect(trivyStub.scanImagePreflight).toHaveBeenCalledTimes(1);
    expect(trivyStub.scanImagePreflight).toHaveBeenCalledWith(
      'registry.example.com/web:latest', 1, 'web', { platform: 'linux/arm64/v8' },
    );
  });

  it('uses the explicit default variant for presence regardless of service order', async () => {
    // linux/arm64 and linux/arm64/v8 are one child, but an image that reports no
    // variant only proves the bare request. Grouping must therefore let the
    // explicit spelling decide presence, or the pull decision depends on which
    // service Compose lists first.
    candidates.platform = { os: 'linux', architecture: 'arm64' };
    candidates.resolve.mockResolvedValue({
      ...CANDIDATE_RESOLUTION,
      platform: 'linux/arm64',
      platformDigest: PLATFORM_DIGEST,
    });
    candidates.localImageExists.mockImplementation(
      async (_nodeId: number, _ref: string, platform?: { variant?: string }) => platform?.variant === undefined,
    );

    for (const order of [
      ['linux/arm64', 'linux/arm64/v8'],
      ['linux/arm64/v8', 'linux/arm64'],
    ]) {
      candidates.resolve.mockClear();
      candidates.localImageExists.mockClear();
      modelWith(order.map((platform, index) => ({
        name: `svc-${index}`,
        declaredImage: 'registry.example.com/web:latest',
        hasBuild: false,
        pullPolicy: '',
        platform,
        expectedReplicas: 1,
        dependsOn: [],
        hasHealthcheck: false,
      })));

      await enforcePolicyPreDeploy('web', 1, { bypass: false, actor: 'u', imageSource: 'compose' });

      expect(candidates.localImageExists).toHaveBeenCalledWith(
        1,
        'registry.example.com/web:latest',
        { os: 'linux', architecture: 'arm64', variant: 'v8' },
      );
      expect(candidates.resolve).toHaveBeenCalledTimes(1);
    }
  });

  it('evaluates the local child of an implicit non-pulling group beside a platform that pulls', async () => {
    candidates.platform = { os: 'linux', architecture: 'arm64' };
    candidates.resolve.mockResolvedValue(CANDIDATE_RESOLUTION);
    modelWith([
      { name: 'web', declaredImage: 'registry.example.com/web:latest', hasBuild: false, pullPolicy: 'always', platform: 'linux/amd64', expectedReplicas: 1, dependsOn: [], hasHealthcheck: false },
      { name: 'tools', declaredImage: 'registry.example.com/web:latest', hasBuild: false, pullPolicy: 'never', platform: null, expectedReplicas: 1, dependsOn: [], hasHealthcheck: false },
    ]);

    await enforcePolicyPreDeploy('web', 1, { bypass: false, actor: 'u', imageSource: 'compose' });

    expect(trivyStub.scanImagePreflight).toHaveBeenCalledTimes(2);
    const options = trivyStub.scanImagePreflight.mock.calls.map((call) => call[3]) as Array<
      { scanRef?: string; platform?: string } | undefined
    >;
    expect(options[0]).toMatchObject({ scanRef: `registry.example.com/web@${PLATFORM_DIGEST}` });
    expect(options[1]).toBeUndefined();
  });

  it('does not scan an installed child for a service whose platform group pulls', async () => {
    // The pull replaces the shared tag's child on this platform before `up`,
    // so the non-pulling sibling runs the pulled child, not the old local one.
    candidates.platform = { os: 'linux', architecture: 'arm64' };
    candidates.resolve.mockResolvedValue({
      ...CANDIDATE_RESOLUTION,
      platform: 'linux/arm64',
      platformDigest: PLATFORM_DIGEST,
    });
    modelWith([
      { name: 'web', declaredImage: 'registry.example.com/web:latest', hasBuild: false, pullPolicy: 'always', platform: 'linux/arm64', expectedReplicas: 1, dependsOn: [], hasHealthcheck: false },
      { name: 'tools', declaredImage: 'registry.example.com/web:latest', hasBuild: false, pullPolicy: 'never', platform: 'linux/arm64', expectedReplicas: 1, dependsOn: [], hasHealthcheck: false },
    ]);

    await enforcePolicyPreDeploy('web', 1, { bypass: false, actor: 'u', imageSource: 'compose' });

    expect(trivyStub.scanImagePreflight).toHaveBeenCalledTimes(1);
    expect(trivyStub.scanImagePreflight.mock.calls[0][3]).toMatchObject({
      scanRef: `registry.example.com/web@${PLATFORM_DIGEST}`,
    });
  });

  it('evaluates the non-pulling sibling when the group pull cannot be resolved', async () => {
    // The pull never happens when resolution fails, so nothing replaces the
    // shared tag: the sibling's old local child still runs and must be read.
    candidates.platform = { os: 'linux', architecture: 'arm64' };
    candidates.localImageExists.mockResolvedValue(true);
    candidates.lastTagTime.mockResolvedValue(Date.now() - 25 * 60 * 60 * 1000);
    candidates.resolve.mockResolvedValue({
      kind: 'unresolved' as const,
      ref: 'registry.example.com/web:latest',
      state: 'unavailable' as const,
      failureClass: 'registry_unavailable' as const,
      reason: 'Registry error (503)',
    });
    dbStub.getGlobalSettings.mockReturnValue({
      security_scan_failure: 'warn',
      security_candidate_unproven: 'warn',
    });
    modelWith([
      { name: 'web', declaredImage: 'registry.example.com/web:latest', hasBuild: false, pullPolicy: 'daily', platform: 'linux/arm64', expectedReplicas: 1, dependsOn: [], hasHealthcheck: false },
      { name: 'tools', declaredImage: 'registry.example.com/web:latest', hasBuild: false, pullPolicy: 'never', platform: 'linux/arm64', expectedReplicas: 1, dependsOn: [], hasHealthcheck: false },
    ]);

    const result = await enforcePolicyPreDeploy('web', 1, { bypass: false, actor: 'u', imageSource: 'compose' });

    expect(result.noPullOnUp).toBe(true);
    expect(trivyStub.scanImagePreflight).toHaveBeenCalledWith(
      'registry.example.com/web:latest', 1, 'web', { platform: 'linux/arm64' },
    );
  });

  it('fails closed and names the platform when the installed child cannot be read', async () => {
    // The scanner refuses a report that describes another child; the gate must
    // surface that as an unresolved platform, not a clean row for the ref.
    candidates.platform = { os: 'linux', architecture: 'arm64' };
    trivyStub.scanImagePreflight.mockRejectedValue(
      new Error('Trivy scanned linux/arm64 for registry.example.com/web:latest, not linux/amd64'),
    );
    modelWith([
      { name: 'tools', declaredImage: 'registry.example.com/web:latest', hasBuild: false, pullPolicy: 'never', platform: 'linux/amd64', expectedReplicas: 1, dependsOn: [], hasHealthcheck: false },
    ]);

    const result = await enforcePolicyPreDeploy('web', 1, { bypass: false, actor: 'u', imageSource: 'compose' });

    expect(trivyStub.scanImagePreflight).toHaveBeenCalledWith(
      'registry.example.com/web:latest', 1, 'web', { platform: 'linux/amd64' },
    );
    expect(result.ok).toBe(false);
    expect(result.violations[0]).toMatchObject({
      platform: 'linux/amd64',
      error: expect.stringContaining('Pre-flight scan failed'),
    });
    expect(result.evidence?.records[0]).toMatchObject({
      subject: 'installed',
      platform: 'linux/amd64',
      state: 'failed',
    });
    expect(result.evidence?.applications[0]).toMatchObject({ platform: 'linux/amd64' });
  });

  it('names the installed platform when policy evaluation fails', async () => {
    candidates.platform = { os: 'linux', architecture: 'arm64' };
    dbStub.getMatchingPolicy.mockReturnValue(mkPolicy({ block_on_kev: 1, max_severity: 'CRITICAL' }));
    dbStub.getCveIntel.mockImplementation(() => {
      throw new Error('intel read failed');
    });
    trivyStub.scanImagePreflight.mockResolvedValue(mkScan({
      total_vulnerabilities: 0,
      critical_count: 0,
      highest_severity: 'LOW',
    }));
    modelWith([
      { name: 'tools', declaredImage: 'registry.example.com/web:latest', hasBuild: false, pullPolicy: 'never', platform: 'linux/amd64', expectedReplicas: 1, dependsOn: [], hasHealthcheck: false },
    ]);

    const result = await enforcePolicyPreDeploy('web', 1, { bypass: false, actor: 'u', imageSource: 'compose' });

    expect(result.ok).toBe(false);
    expect(result.violations[0]).toMatchObject({
      platform: 'linux/amd64',
      error: expect.stringContaining('Policy evaluation failed'),
    });
    expect(result.evidence?.records.find(
      (record) => record.state === 'failed' && record.reason?.includes('Policy evaluation failed'),
    )).toMatchObject({ platform: 'linux/amd64' });
  });

  it('evaluates a digest-pinned ref for each platform group that uses it', async () => {
    // A digest pin can name a multi-arch index. Each group runs its own child,
    // so the pin keeps the group platform rather than one ref-level scan.
    candidates.platform = { os: 'linux', architecture: 'arm64' };
    const pinned = `registry.example.com/web@${PLATFORM_DIGEST}`;
    composeStub.listStackImages.mockResolvedValue([pinned]);
    candidates.localImageExists.mockResolvedValue(false);
    candidates.resolve.mockResolvedValue({
      kind: 'installed', ref: pinned, why: 'digest_pinned',
    });
    modelWith([
      { name: 'web', declaredImage: pinned, hasBuild: false, pullPolicy: null, platform: 'linux/amd64', expectedReplicas: 1, dependsOn: [], hasHealthcheck: false },
      { name: 'tools', declaredImage: pinned, hasBuild: false, pullPolicy: null, platform: 'linux/arm64', expectedReplicas: 1, dependsOn: [], hasHealthcheck: false },
    ]);

    const result = await enforcePolicyPreDeploy('web', 1, { bypass: false, actor: 'u', imageSource: 'compose' });

    expect(candidates.resolve).toHaveBeenCalledTimes(2);
    expect(result.pullServices).toEqual(['web', 'tools']);
    expect(trivyStub.scanImagePreflight).toHaveBeenCalledTimes(2);
    expect(trivyStub.scanImagePreflight.mock.calls.map((call) => call[3])).toEqual([
      { platform: 'linux/amd64' },
      { platform: 'linux/arm64' },
    ]);
    expect(result.evaluatedCandidates).toBeUndefined();
  });

  it('keeps one violation and one evidence record per platform variant', async () => {
    // F6's backend half: the dialog can only label each row with its own
    // platform when the row and the record carry it.
    candidates.platform = { os: 'linux', architecture: 'arm64' };
    candidates.resolve.mockImplementation(async (_nodeId: number, _ref: string, platform: { architecture: string }) => ({
      ...CANDIDATE_RESOLUTION,
      scanRef: `registry.example.com/web@${platform.architecture === 'amd64' ? OTHER_DIGEST : PLATFORM_DIGEST}`,
      platform: `linux/${platform.architecture}`,
      platformDigest: platform.architecture === 'amd64' ? OTHER_DIGEST : PLATFORM_DIGEST,
    }));
    trivyStub.scanImagePreflight.mockImplementation(async (
      _ref: string,
      _nodeId: number,
      _stack: string,
      opts?: { scanRef?: string },
    ) => (opts?.scanRef?.includes(OTHER_DIGEST)
      ? mkScan({ id: 11, highest_severity: 'CRITICAL', critical_count: 1, total_vulnerabilities: 1 })
      : mkScan({ id: 12, highest_severity: 'CRITICAL', critical_count: 1, total_vulnerabilities: 1 })));
    modelWith([
      { name: 'web', declaredImage: 'registry.example.com/web:latest', hasBuild: false, pullPolicy: 'always', platform: 'linux/amd64', expectedReplicas: 1, dependsOn: [], hasHealthcheck: false },
      { name: 'tools', declaredImage: 'registry.example.com/web:latest', hasBuild: false, pullPolicy: 'always', platform: 'linux/arm64', expectedReplicas: 1, dependsOn: [], hasHealthcheck: false },
    ]);

    const result = await enforcePolicyPreDeploy('web', 1, { bypass: false, actor: 'u', imageSource: 'compose' });

    expect(result.ok).toBe(false);
    expect(result.violations.map((v) => v.platform).sort()).toEqual(['linux/amd64', 'linux/arm64']);
    const candidateRecords = (result.evidence?.records ?? []).filter((r) => r.subject === 'candidate');
    expect(candidateRecords.map((r) => r.platform).sort()).toEqual(['linux/amd64', 'linux/arm64']);
    expect(candidateRecords.map((r) => r.platformDigest).sort()).toEqual([OTHER_DIGEST, PLATFORM_DIGEST].sort());
    // The scan cache is keyed by the persisted digest, which is the shared
    // index for both children. Reuse would answer the second child with the
    // first child's findings.
    expect(trivyStub.scanImagePreflight.mock.calls.map((call) => call[3])).toEqual([
      expect.objectContaining({ useCache: false }),
      expect.objectContaining({ useCache: false }),
    ]);
  });

  it('distinguishes variants of one architecture when checking the local copy', async () => {
    // linux/arm/v6 and linux/arm/v7 are different children of one index. A
    // presence check on OS and architecture alone reads the v6 child as
    // installed for a v7 service, and Compose fetches v7 behind the gate.
    candidates.platform = { os: 'linux', architecture: 'arm64' };
    candidates.localImageExists.mockImplementation(async (
      _nodeId: number,
      _ref: string,
      platform?: { os: string; architecture: string; variant?: string } | null,
    ) => platform == null
      || (platform.architecture === 'arm' && platform.variant === 'v6'));
    candidates.resolve.mockResolvedValue({
      ...CANDIDATE_RESOLUTION,
      scanRef: `registry.example.com/web@${OTHER_DIGEST}`,
      platform: 'linux/arm',
      platformDigest: OTHER_DIGEST,
    });
    modelWith([{ name: 'web', declaredImage: 'registry.example.com/web:latest', hasBuild: false, pullPolicy: null, platform: 'linux/arm/v7', expectedReplicas: 1, dependsOn: [], hasHealthcheck: false }]);

    const result = await enforcePolicyPreDeploy('web', 1, { bypass: false, actor: 'u', imageSource: 'compose' });

    expect(candidates.resolve).toHaveBeenCalledWith(
      1, 'registry.example.com/web:latest', { os: 'linux', architecture: 'arm', variant: 'v7' },
    );
    expect(result.evaluatedCandidates).toHaveLength(1);
    expect(result.pullServices).toEqual(['web']);
  });

  it('checks presence per platform on a registry update with a missing policy', async () => {
    // The update's own `compose pull` fetches the service's platform child, so
    // a ref present only as another child is still a candidate. A non-latest
    // tag is used because an explicit pull always refreshes `latest`.
    candidates.platform = { os: 'linux', architecture: 'arm64' };
    candidates.localImageExists.mockImplementation(async (
      _nodeId: number,
      _ref: string,
      platform?: { os: string; architecture: string } | null,
    ) => platform == null || platform.architecture === 'arm64');
    candidates.resolve.mockResolvedValue({
      ...CANDIDATE_RESOLUTION,
      ref: 'registry.example.com/web:1.2',
      scanRef: `registry.example.com/web@${OTHER_DIGEST}`,
      platform: 'linux/amd64',
      platformDigest: OTHER_DIGEST,
    });
    composeStub.listStackImages.mockResolvedValue(['registry.example.com/web:1.2']);
    modelWith([{ name: 'web', declaredImage: 'registry.example.com/web:1.2', hasBuild: false, pullPolicy: 'missing', platform: 'linux/amd64', expectedReplicas: 1, dependsOn: [], hasHealthcheck: false }]);

    const result = await enforcePolicyPreDeploy('web', 1, { bypass: false, actor: 'u', imageSource: 'registry' });

    expect(candidates.localImageExists).toHaveBeenCalledWith(
      1, 'registry.example.com/web:1.2', { os: 'linux', architecture: 'amd64' },
    );
    expect(candidates.resolve).toHaveBeenCalledWith(
      1, 'registry.example.com/web:1.2', { os: 'linux', architecture: 'amd64' },
    );
    expect(result.evaluatedCandidates).toHaveLength(1);
  });

  it('keeps a missing-policy service installed when the local child matches its platform', async () => {
    candidates.platform = { os: 'linux', architecture: 'arm64' };
    candidates.localImageExists.mockImplementation(async (
      _nodeId: number,
      _ref: string,
      platform?: { os: string; architecture: string } | null,
    ) => platform == null || platform.architecture === 'arm64');
    modelWith([{ name: 'web', declaredImage: 'registry.example.com/web:latest', hasBuild: false, pullPolicy: 'missing', platform: 'linux/arm64', expectedReplicas: 1, dependsOn: [], hasHealthcheck: false }]);

    const result = await enforcePolicyPreDeploy('web', 1, { bypass: false, actor: 'u', imageSource: 'compose' });

    expect(candidates.resolve).not.toHaveBeenCalled();
    expect(result.evaluatedCandidates).toBeUndefined();
    expect(result.evidence?.records[0]).toMatchObject({ subject: 'installed' });
  });

  it('treats an invalid override as unresolved under the default policy', async () => {
    // The presence guard must not read an unreadable override as installed just
    // because a local copy of the ref exists.
    candidates.localImageExists.mockResolvedValue(true);
    modelWith([{ name: 'web', declaredImage: 'registry.example.com/web:latest', hasBuild: false, pullPolicy: null, platform: 'linux/amd64/arm/v7/extra', expectedReplicas: 1, dependsOn: [], hasHealthcheck: false }]);

    const result = await enforcePolicyPreDeploy('web', 1, { bypass: false, actor: 'u', imageSource: 'compose' });

    expect(candidates.resolve).not.toHaveBeenCalled();
    expect(result.ok).toBe(false);
    expect(result.violations[0]).toMatchObject({
      imageRef: 'registry.example.com/web:latest',
      error: expect.stringContaining('platform'),
    });
    expect(result.violations[0].platform).toBeUndefined();
    expect(result.evidence?.records[0]).toMatchObject({ subject: 'candidate', state: 'unknown' });
    expect(result.evidence?.records[0].platform).toBeUndefined();
  });

  it('carries the platform on a resolution failure for a known variant', async () => {
    candidates.platform = { os: 'linux', architecture: 'arm64' };
    candidates.resolve.mockImplementation(async (_nodeId: number, _ref: string, platform: { architecture: string }) => (
      platform.architecture === 'amd64'
        ? { ...CANDIDATE_RESOLUTION, platform: 'linux/amd64', platformDigest: OTHER_DIGEST }
        : {
            kind: 'unresolved' as const,
            ref: 'registry.example.com/web:latest',
            state: 'unavailable' as const,
            failureClass: 'registry_unavailable' as const,
            reason: 'Registry error (503)',
          }
    ));
    trivyStub.scanImagePreflight.mockResolvedValue(mkScan());
    modelWith([
      { name: 'web', declaredImage: 'registry.example.com/web:latest', hasBuild: false, pullPolicy: 'always', platform: 'linux/amd64', expectedReplicas: 1, dependsOn: [], hasHealthcheck: false },
      { name: 'tools', declaredImage: 'registry.example.com/web:latest', hasBuild: false, pullPolicy: 'always', platform: 'linux/arm64', expectedReplicas: 1, dependsOn: [], hasHealthcheck: false },
    ]);

    const result = await enforcePolicyPreDeploy('web', 1, { bypass: false, actor: 'u', imageSource: 'compose' });

    const unresolved = result.violations.find((v) => v.error);
    expect(unresolved).toMatchObject({ platform: 'linux/arm64' });
    expect(result.evidence?.records.find((r) => r.state === 'unavailable')).toMatchObject({
      subject: 'candidate',
      platform: 'linux/arm64',
    });
    expect(result.evidence?.applications.find((a) => a.state === 'unavailable')).toMatchObject({
      platform: 'linux/arm64',
    });
  });

  it('carries the platform on a scan failure for a known variant', async () => {
    candidates.platform = { os: 'linux', architecture: 'arm64' };
    candidates.resolve.mockImplementation(async (_nodeId: number, _ref: string, platform: { architecture: string }) => ({
      ...CANDIDATE_RESOLUTION,
      scanRef: `registry.example.com/web@${platform.architecture === 'amd64' ? OTHER_DIGEST : PLATFORM_DIGEST}`,
      platform: `linux/${platform.architecture}`,
      platformDigest: platform.architecture === 'amd64' ? OTHER_DIGEST : PLATFORM_DIGEST,
    }));
    trivyStub.scanImagePreflight.mockImplementation(async (
      _ref: string,
      _nodeId: number,
      _stack: string,
      opts?: { scanRef?: string },
    ) => {
      if (opts?.scanRef?.includes(OTHER_DIGEST)) throw new Error('trivy crashed');
      return mkScan();
    });
    modelWith([
      { name: 'web', declaredImage: 'registry.example.com/web:latest', hasBuild: false, pullPolicy: 'always', platform: 'linux/amd64', expectedReplicas: 1, dependsOn: [], hasHealthcheck: false },
      { name: 'tools', declaredImage: 'registry.example.com/web:latest', hasBuild: false, pullPolicy: 'always', platform: 'linux/arm64', expectedReplicas: 1, dependsOn: [], hasHealthcheck: false },
    ]);

    const result = await enforcePolicyPreDeploy('web', 1, { bypass: false, actor: 'u', imageSource: 'compose' });

    const failed = result.violations.find((v) => v.error);
    expect(failed).toMatchObject({ platform: 'linux/amd64' });
    expect(result.evidence?.records.find((r) => r.state === 'failed')).toMatchObject({
      subject: 'candidate',
      platform: 'linux/amd64',
    });
    expect(result.evidence?.applications.find((a) => a.state === 'failed')).toMatchObject({
      platform: 'linux/amd64',
    });
  });

  it('keeps cache reuse for an exact single-manifest candidate', async () => {
    candidates.resolve.mockResolvedValue({
      ...CANDIDATE_RESOLUTION,
      indexDigest: PLATFORM_DIGEST,
      platformDigest: PLATFORM_DIGEST,
      scanRef: `registry.example.com/web@${PLATFORM_DIGEST}`,
      qualification: 'exact',
    });
    modelWith([{ name: 'web', declaredImage: 'registry.example.com/web:latest', hasBuild: false, pullPolicy: 'always', expectedReplicas: 1, dependsOn: [], hasHealthcheck: false }]);

    await enforcePolicyPreDeploy('web', 1, { bypass: false, actor: 'u', imageSource: 'compose' });

    // An exact manifest is its own digest, so the cached row cannot belong to
    // another platform child.
    expect(trivyStub.scanImagePreflight.mock.calls[0][3]).not.toHaveProperty('useCache');
  });

  it('fails closed when the node platform is unknown and a local copy exists', async () => {
    // The ref exists locally, but with no node platform the gate cannot prove
    // the local child is the one Compose runs.
    candidates.platform = null;
    candidates.localImageExists.mockResolvedValue(true);
    candidates.resolve.mockResolvedValue({
      kind: 'unresolved',
      ref: 'registry.example.com/web:latest',
      state: 'unknown',
      failureClass: 'platform_ambiguity',
      reason: 'This node did not report its platform',
    });
    modelWith([{ name: 'web', declaredImage: 'registry.example.com/web:latest', hasBuild: false, pullPolicy: null, expectedReplicas: 1, dependsOn: [], hasHealthcheck: false }]);

    const result = await enforcePolicyPreDeploy('web', 1, { bypass: false, actor: 'u', imageSource: 'compose' });

    expect(candidates.resolve).toHaveBeenCalledWith(1, 'registry.example.com/web:latest', null);
    expect(result.ok).toBe(false);
    expect(result.evidence?.records[0]).toMatchObject({ subject: 'candidate', state: 'unknown' });
  });

  it('carries the platform on an evaluation failure for a known variant', async () => {
    dbStub.getMatchingPolicy.mockReturnValue(mkPolicy({ block_on_kev: 1 }));
    candidates.platform = { os: 'linux', architecture: 'arm64' };
    candidates.resolve.mockImplementation(async (_nodeId: number, _ref: string, platform: { architecture: string }) => ({
      ...CANDIDATE_RESOLUTION,
      scanRef: `registry.example.com/web@${platform.architecture === 'amd64' ? OTHER_DIGEST : PLATFORM_DIGEST}`,
      platform: `linux/${platform.architecture}`,
      platformDigest: platform.architecture === 'amd64' ? OTHER_DIGEST : PLATFORM_DIGEST,
    }));
    trivyStub.scanImagePreflight.mockImplementation(async (
      _ref: string,
      _nodeId: number,
      _stack: string,
      opts?: { scanRef?: string },
    ) => (opts?.scanRef?.includes(OTHER_DIGEST) ? mkScan({ id: 11 }) : mkScan({ id: 12 })));
    dbStub.getCveIntel
      .mockImplementationOnce(() => { throw new Error('boom'); })
      .mockReturnValue(new Map());
    modelWith([
      { name: 'web', declaredImage: 'registry.example.com/web:latest', hasBuild: false, pullPolicy: 'always', platform: 'linux/amd64', expectedReplicas: 1, dependsOn: [], hasHealthcheck: false },
      { name: 'tools', declaredImage: 'registry.example.com/web:latest', hasBuild: false, pullPolicy: 'always', platform: 'linux/arm64', expectedReplicas: 1, dependsOn: [], hasHealthcheck: false },
    ]);

    const result = await enforcePolicyPreDeploy('web', 1, { bypass: false, actor: 'u', imageSource: 'compose' });

    const failed = result.violations.find((v) => v.error);
    expect(failed).toMatchObject({
      platform: 'linux/amd64',
      error: expect.stringContaining('boom'),
    });
  });

  it('refuses a service platform override it cannot read instead of scanning the node child', async () => {
    modelWith([{ name: 'web', declaredImage: 'registry.example.com/web:latest', hasBuild: false, pullPolicy: 'always', platform: 'linux/amd64/arm/v7/extra', expectedReplicas: 1, dependsOn: [], hasHealthcheck: false }]);

    const result = await enforcePolicyPreDeploy('web', 1, { bypass: false, actor: 'u', imageSource: 'compose' });

    expect(candidates.resolve).not.toHaveBeenCalled();
    expect(result.ok).toBe(false);
    expect(result.violations[0]).toMatchObject({
      imageRef: 'registry.example.com/web:latest',
      error: expect.stringContaining('platform'),
    });
    expect(result.evidence?.records[0]).toMatchObject({
      subject: 'candidate',
      state: 'unknown',
    });
  });

  it('keeps a build-only service on the image Compose generates, not a registry candidate', async () => {
    composeStub.listStackImages.mockResolvedValue(['registry.example.com/web:latest', 'my-stack-built']);
    modelWith([
      { name: 'web', declaredImage: 'registry.example.com/web:latest', hasBuild: false, pullPolicy: null, expectedReplicas: 1, dependsOn: [], hasHealthcheck: false },
      { name: 'built', declaredImage: null, hasBuild: true, pullPolicy: null, expectedReplicas: 1, dependsOn: [], hasHealthcheck: false },
    ]);

    const result = await enforcePolicyPreDeploy('web', 1, { bypass: false, actor: 'u', imageSource: 'compose' });

    // `config --images` names the generated image, but no service declares it,
    // and it does not exist until the build.
    expect(candidates.resolve).not.toHaveBeenCalled();
    expect(result.evaluatedCandidates).toBeUndefined();
    expect(result.pullServices).toBeUndefined();
    expect(trivyStub.scanImagePreflight).toHaveBeenCalledWith(
      'my-stack-built', 1, 'web', undefined,
    );
  });

  it('recognizes a generated build image when the rendered model names no project', async () => {
    // Compose omits `name` only in unusual renders, but the generated image is
    // still a bare repository ending in `-<service>`. A registry-qualified
    // reference ending the same way, and a digest pin, are not generated names.
    composeStub.listStackImages.mockResolvedValue([
      'my-stack-built',
      'registry.example.com/acme/x-built:latest',
      `my-stack-built@${PLATFORM_DIGEST}`,
    ]);
    models.build.mockResolvedValue({
      renderable: true,
      projectName: null,
      services: [
        { name: 'built', declaredImage: null, hasBuild: true, pullPolicy: null, expectedReplicas: 1, dependsOn: [], hasHealthcheck: false },
      ],
    });

    const result = await enforcePolicyPreDeploy('web', 1, { bypass: false, actor: 'u', imageSource: 'compose' });

    expect(result.ok).toBe(true);
    expect(candidates.resolve.mock.calls.map((call) => call[1])).toEqual([
      'registry.example.com/acme/x-built:latest',
      `my-stack-built@${PLATFORM_DIGEST}`,
    ]);
    expect(result.evaluatedCandidates).toHaveLength(2);
    expect(trivyStub.scanImagePreflight).toHaveBeenCalledWith('my-stack-built', 1, 'web', undefined);
  });

  it('recognizes a tagged generated build image when the project name is known', async () => {
    composeStub.listStackImages.mockResolvedValue(['my-stack-built:latest']);
    modelWith([
      { name: 'built', declaredImage: null, hasBuild: true, pullPolicy: null, expectedReplicas: 1, dependsOn: [], hasHealthcheck: false },
    ]);

    const result = await enforcePolicyPreDeploy('web', 1, { bypass: false, actor: 'u', imageSource: 'compose' });

    expect(result.ok).toBe(true);
    expect(candidates.resolve).not.toHaveBeenCalled();
    expect(result.evaluatedCandidates).toBeUndefined();
    expect(result.pullServices).toBeUndefined();
  });

  it('does not pull any reference by name when the model will not render', async () => {
    // The model failed, so no reference can be attributed to the service that
    // owns it, and `config --images` still lists the image Compose generates for
    // a build-only service next to ordinary registry images. Pulling any of them
    // by reference would be a fetch the gate could not attribute, so the
    // boundary keeps `up --pull never` and the gate evaluates the installed
    // image for every reference.
    composeStub.listStackImages.mockResolvedValue(['my-stack-built', 'registry.example.com/web:latest']);
    models.build.mockResolvedValue({
      renderable: false,
      code: 'effective_model_render_failed',
      error: 'Sencho could not render the effective Compose model.',
    });

    const result = await enforcePolicyPreDeploy('web', 1, { bypass: false, actor: 'u', imageSource: 'compose' });

    expect(result.ok).toBe(true);
    expect(candidates.resolve).not.toHaveBeenCalled();
    expect(result.evaluatedCandidates).toBeUndefined();
    expect(result.pullServices).toBeUndefined();
    expect(result.noPullOnUp).toBe(true);
    expect(trivyStub.scanImagePreflight).toHaveBeenCalledTimes(2);
    expect(trivyStub.scanImagePreflight).toHaveBeenCalledWith('my-stack-built', 1, 'web', undefined);
    expect(trivyStub.scanImagePreflight).toHaveBeenCalledWith('registry.example.com/web:latest', 1, 'web', undefined);
  });

  it('still resolves references supplied without a model', async () => {
    // Blueprint preflight and GitOps acceptance hand the gate their own
    // references and no model. They are not a plain `up` of a rendered stack, so
    // the no-model case keeps the candidate reading instead of applying the
    // generated-name heuristic to a bare name.
    const result = await enforcePolicyForImageRefs(
      'web',
      1,
      ['my-stack-built'],
      { bypass: false, actor: 'u', imageSource: 'compose' },
    );

    expect(result.ok).toBe(true);
    expect(candidates.resolve).toHaveBeenCalledTimes(1);
    expect(result.evaluatedCandidates).toHaveLength(1);
  });

  it('leaves a daily policy on the installed image while its window has not elapsed', async () => {
    modelWith([{ name: 'web', declaredImage: 'registry.example.com/web:latest', hasBuild: false, pullPolicy: 'daily', expectedReplicas: 1, dependsOn: [], hasHealthcheck: false }]);
    candidates.localImageExists.mockResolvedValue(true);
    candidates.lastTagTime.mockResolvedValue(Date.now() - 60 * 60 * 1000);

    const result = await enforcePolicyPreDeploy('web', 1, { bypass: false, actor: 'u', imageSource: 'compose' });

    expect(candidates.resolve).not.toHaveBeenCalled();
    expect(result.evaluatedCandidates).toBeUndefined();
    // The deploy boundary must not force the refresh `up` would skip, but `up`
    // must not be free to start one if the window elapses before it runs.
    expect(result.pullServices).toBeUndefined();
    expect(result.noPullOnUp).toBe(true);
  });

  it('evaluates a daily policy once its window has elapsed', async () => {
    modelWith([{ name: 'web', declaredImage: 'registry.example.com/web:latest', hasBuild: false, pullPolicy: 'daily', expectedReplicas: 1, dependsOn: [], hasHealthcheck: false }]);
    candidates.localImageExists.mockResolvedValue(true);
    candidates.lastTagTime.mockResolvedValue(Date.now() - 25 * 60 * 60 * 1000);

    const result = await enforcePolicyPreDeploy('web', 1, { bypass: false, actor: 'u', imageSource: 'compose' });

    expect(candidates.resolve).toHaveBeenCalledTimes(1);
    expect(result.pullServices).toEqual(['web']);
  });

  it('does not fetch a service Compose skips, and does name a digest pin it must fetch', async () => {
    const pinned = `registry.example.com/web@${PLATFORM_DIGEST}`;
    composeStub.listStackImages.mockResolvedValue(['registry.example.com/web:latest', pinned]);
    modelWith([
      { name: 'web', declaredImage: 'registry.example.com/web:latest', hasBuild: false, pullPolicy: null, expectedReplicas: 1, dependsOn: [], hasHealthcheck: false },
      { name: 'pinned', declaredImage: pinned, hasBuild: false, pullPolicy: null, expectedReplicas: 1, dependsOn: [], hasHealthcheck: false },
    ]);
    candidates.localImageExists.mockImplementation(async (_nodeId: number, ref: string) => ref !== pinned);
    candidates.resolve.mockResolvedValue({
      kind: 'installed', ref: pinned, why: 'digest_pinned',
    });

    const result = await enforcePolicyPreDeploy('web', 1, { bypass: false, actor: 'u', imageSource: 'compose' });

    // The ordinary present image is not fetched (`up` would skip it), while the
    // absent digest pin is, so the boundary pulls only what `up` would have.
    expect(result.pullServices).toEqual(['pinned']);
    expect(result.evaluatedCandidates).toBeUndefined();
  });
});

describe('a candidate that cannot be resolved', () => {
  const UNRESOLVED = {
    kind: 'unresolved' as const,
    ref: 'registry.example.com/web:latest',
    state: 'unavailable' as const,
    failureClass: 'registry_unavailable' as const,
    reason: 'The registry image could not be resolved: Registry error (503)',
  };

  beforeEach(() => {
    candidates.resolve.mockResolvedValue(UNRESOLVED);
  });

  it('blocks a manual update under the Scan failed rule and never scans the installed image', async () => {
    const result = await enforcePolicyPreDeploy('web', 1, { bypass: false, actor: 'u', imageSource: 'registry' });

    expect(result.ok).toBe(false);
    expect(trivyStub.scanImagePreflight).not.toHaveBeenCalled();
    expect(result.violations[0].error).toContain('could not be resolved');
    const application = result.evidence?.applications.find((a) => a.target === 'registry.example.com/web:latest');
    expect(application?.rule).toBe('security_scan_failure=block');
    expect(result.evidence?.records[0]).toMatchObject({ subject: 'candidate', state: 'unavailable' });
  });

  it('holds an unattended update under Candidate not evaluated even when Scan failed is set to allow', async () => {
    dbStub.getGlobalSettings.mockReturnValue({
      security_scan_failure: 'allow',
      security_scanner_unavailable: 'allow',
      security_candidate_unproven: 'block',
    });

    const result = await enforcePolicyPreDeploy('web', 1, {
      bypass: false, actor: 'system:scheduler', imageSource: 'registry', unattended: true,
    });

    expect(result.ok).toBe(false);
    expect(result.evidence?.applications[0].rule).toBe('security_candidate_unproven=block');
  });

  it('allows an unattended update when Candidate not evaluated is set to allow', async () => {
    dbStub.getGlobalSettings.mockReturnValue({
      security_scan_failure: 'block',
      security_scanner_unavailable: 'allow',
      security_candidate_unproven: 'allow',
    });

    const result = await enforcePolicyPreDeploy('web', 1, {
      bypass: false, actor: 'system:webhook', imageSource: 'registry', unattended: true,
    });

    expect(result.ok).toBe(true);
    expect(trivyStub.scanImagePreflight).not.toHaveBeenCalled();
  });
});

describe('unattended vocabulary', () => {
  it('applies Candidate not evaluated to a failed candidate scan, not Scan failed', async () => {
    trivyStub.scanImagePreflight.mockRejectedValue(new Error('trivy process crashed'));

    const result = await enforcePolicyPreDeploy('web', 1, {
      bypass: false, actor: 'system:image-update', imageSource: 'registry', unattended: true,
    });

    expect(result.ok).toBe(false);
    expect(result.evidence?.applications[0].rule).toBe('security_candidate_unproven=block');
  });

  it('applies Candidate not evaluated to a missing scanner on an unattended pulling path', async () => {
    trivyStub.isTrivyAvailable.mockReturnValue(false);

    const result = await enforcePolicyPreDeploy('web', 1, {
      bypass: false, actor: 'system:scheduler', imageSource: 'compose', unattended: true,
    });

    expect(result.ok).toBe(false);
    expect(result.evidence?.applications[0].rule).toBe('security_candidate_unproven=block');
  });

  it('keeps Scan failed for an unattended operation that runs the installed image', async () => {
    trivyStub.scanImagePreflight.mockRejectedValue(new Error('trivy process crashed'));

    const result = await enforcePolicyPreDeploy('web', 1, {
      bypass: false, actor: 'system:recovery', imageSource: 'installed', unattended: true,
    });

    expect(result.ok).toBe(false);
    expect(result.evidence?.applications[0].rule).toBe('security_scan_failure=block');
  });
});

describe('the default platform of the project', () => {
  const REF = 'registry.example.com/web:latest';
  const ARM = { os: 'linux', architecture: 'arm64' };
  const service = (name: string, more: Record<string, unknown> = {}) => ({
    name, declaredImage: REF, hasBuild: false, pullPolicy: null, expectedReplicas: 1, dependsOn: [], hasHealthcheck: false, ...more,
  });
  const gate = (imageSource: 'installed' | 'registry' | 'compose', more: Record<string, unknown> = {}) =>
    enforcePolicyPreDeploy('web', 1, { bypass: false, actor: 'u', imageSource, ...more });

  beforeEach(() => {
    composeStub.projectPlatforms.mockImplementation(async () => projectPlatforms('linux/arm64'));
    candidates.resolve.mockImplementation(async (_nodeId: number, ref: string, platform: { architecture: string }) => ({
      ...CANDIDATE_RESOLUTION, ref, platform: `linux/${platform.architecture}`,
    }));
  });

  it('is the variant an update resolves, and the variant its pull is checked against', async () => {
    const result = await gate('registry');

    expect(candidates.resolve.mock.calls).toEqual([[1, REF, ARM]]);
    expect(result.evaluatedCandidates).toEqual([expect.objectContaining({ platform: 'linux/arm64', services: ['web'] })]);
  });

  it('is the variant a plain up is checked for, when the node holds another one', async () => {
    candidates.localImageExists.mockImplementation(async (_nodeId: number, _ref: string, platform: { architecture: string }) =>
      platform.architecture === 'amd64');

    const result = await gate('compose');

    expect(candidates.resolve.mock.calls).toEqual([[1, REF, ARM]]);
    expect(result.pullServices).toEqual(['web']);
  });

  it.each(['compose', 'installed'] as const)('is the installed variant that is scanned (%s)', async (imageSource) => {
    await gate(imageSource);

    expect(candidates.resolve).not.toHaveBeenCalled();
    expect(trivyStub.scanImagePreflight.mock.calls).toEqual([[REF, 1, 'web', { platform: 'linux/arm64' }]]);
  });

  it.each(['registry', 'installed'] as const)('gives way to the platform of a service (%s)', async (imageSource) => {
    modelWith([service('web', { platform: 'linux/amd64' }), service('worker')]);

    await gate(imageSource);

    const judged = imageSource === 'registry'
      ? candidates.resolve.mock.calls.map(([, , platform]) => `linux/${platform.architecture}`)
      : trivyStub.scanImagePreflight.mock.calls.map(([, , , options]) => options.platform);
    expect(judged.sort()).toEqual(['linux/amd64', 'linux/arm64']);
  });

  it.each([
    ['a declared image', { hasBuild: true }, REF, 'registry'],
    ['the name Compose gives it', { hasBuild: true, declaredImage: null }, 'my-stack-web', 'registry'],
    ['the name Compose gives it', { hasBuild: true, declaredImage: null }, 'my-stack-web', 'compose'],
  ] as const)('is the variant scanned for a build with %s', async (_name, spec, ref, imageSource) => {
    composeStub.listStackImages.mockResolvedValue([ref]);
    modelWith([service('web', spec)]);
    candidates.holdsVariant.mockResolvedValue(true);

    await gate(imageSource);

    expect(trivyStub.scanImagePreflight.mock.calls).toEqual([[ref, 1, 'web', { platform: 'linux/arm64' }]]);

    // The build replaces the held image, so a variant the node lacks is not asked for.
    trivyStub.scanImagePreflight.mockClear();
    candidates.holdsVariant.mockResolvedValue(false);

    await gate(imageSource);

    expect(trivyStub.scanImagePreflight.mock.calls).toEqual([[ref, 1, 'web', undefined]]);
  });

  it('is the variant the pull of an image no service declares asks for', async () => {
    composeStub.listStackImages.mockResolvedValue(['registry.example.com/hook:1']);

    const result = await gate('compose');

    expect(candidates.resolve.mock.calls).toEqual([[1, 'registry.example.com/hook:1', ARM]]);
    expect(evaluatedDeployCandidateVerification('web', 1, result.evaluatedCandidates, { bypass: false, actor: 'u' })?.pullRefs)
      .toEqual([{ ref: 'registry.example.com/hook:1', platform: 'linux/arm64' }]);
  });

  it.each(['registry', 'compose'] as const)('covers every image when no service can be told apart (%s)', async (imageSource) => {
    models.build.mockResolvedValue({ renderable: false, code: 'effective_model_render_failed', error: 'x' });

    await gate(imageSource);

    const judged = imageSource === 'registry' ? candidates.resolve.mock.calls[0][2] : trivyStub.scanImagePreflight.mock.calls[0][3];
    expect(judged).toEqual(imageSource === 'registry' ? ARM : { platform: 'linux/arm64' });
  });

  it('is read from the project the operation names, for references supplied without a model', async () => {
    const own = vi.fn(async () => ({ services: [{ name: 'web', image: REF, platform: 'linux/386', hooks: [] }], fallback: null }));

    await enforcePolicyForImageRefs('web', 1, [REF], { bypass: false, actor: 'u', imageSource: 'compose', projectPlatforms: own });
    await evaluateCandidatePolicy('web', 1, [REF], { bypass: false, actor: 'u', projectPlatforms: own });

    expect(composeStub.projectPlatforms).not.toHaveBeenCalled();
    expect(candidates.resolve.mock.calls.map(([, , platform]) => platform.architecture)).toEqual(['386', '386']);
  });

  it('is not read when no policy can block', async () => {
    dbStub.getMatchingPolicy.mockReturnValue(null);
    expect((await gate('compose')).ok).toBe(true);
    expect(composeStub.projectPlatforms).not.toHaveBeenCalled();
  });

  describe('that cannot be established', () => {
    const UNREADABLE = () => Promise.reject(new Error('Sencho could not render the Compose files'));

    it.each(['registry', 'compose', 'installed'] as const)('counts as a failed scan (%s)', async (imageSource) => {
      composeStub.projectPlatforms.mockImplementation(UNREADABLE);

      const result = await gate(imageSource);

      expect(result.ok).toBe(false);
      expect(result.violations).toEqual([expect.objectContaining({
        imageRef: REF, error: expect.stringContaining('could not be established: Sencho could not render the Compose files'),
      })]);
      expect(result.evidence?.applications[0].rule).toBe('security_scan_failure=block');
      expect(candidates.resolve).not.toHaveBeenCalled();
      expect(trivyStub.scanImagePreflight).not.toHaveBeenCalled();
    });

    it('is held by Candidate not evaluated when nobody can be asked', async () => {
      composeStub.projectPlatforms.mockImplementation(UNREADABLE);
      const result = await gate('compose', { unattended: true });
      expect(result.ok).toBe(false);
      expect(result.evidence?.applications[0].rule).toBe('security_candidate_unproven=block');
    });

    it('goes ahead under Scan failed set to allow, and up fetches nothing on its own', async () => {
      composeStub.projectPlatforms.mockImplementation(UNREADABLE);
      dbStub.getGlobalSettings.mockReturnValue({ security_scan_failure: 'allow' });
      expect(await gate('compose')).toMatchObject({ ok: true, noPullOnUp: true });
    });

    it('covers a service the second reading does not have', async () => {
      composeStub.projectPlatforms.mockResolvedValue({ services: [], fallback: null });
      const result = await gate('registry');
      expect(result.violations[0].error).toContain('changed while they were read');
    });

    it.each([
      ['registry', null], ['compose', null], ['compose', 'never'], ['installed', null],
    ] as const)('covers a value Sencho cannot read (%s, pull_policy %s)', async (imageSource, pullPolicy) => {
      composeStub.projectPlatforms.mockImplementation(async () => projectPlatforms('linux/amd64/v2/extra'));
      modelWith([service('web', { pullPolicy })]);

      const result = await gate(imageSource);

      expect(result.ok).toBe(false);
      expect(result.violations).toHaveLength(1);
      expect(result.violations[0].error).toContain('is not a valid os/architecture label');
      expect(trivyStub.scanImagePreflight).not.toHaveBeenCalled();
    });
  });
});

/**
 * Compose creates the container of a `pre_start` hook without a platform, so
 * Docker starts the variant it picks among those the node holds. Here the node
 * is amd64 and its variant is the one the policy refuses.
 */
describe('the image of a hook', () => {
  const REF = 'registry.example.com/web:latest';
  const HOOK = 'registry.example.com/hook:1';
  const NODE = 'linux/amd64';
  const ARM = 'linux/arm64';
  /** What the node holds under each reference: the variants, and the digest of their index. */
  let node: Map<string, { variants: string[]; index: string }>;
  let refused: string;
  /** Whether the image store keeps a variant when another one of the same image is pulled. */
  let keepsVariants: boolean;

  /** Docker starts the variant of the node when it holds it, else the one it holds. */
  const started = (ref: string) => {
    const variants = node.get(ref)?.variants ?? [];
    return variants.includes(NODE) ? NODE : variants[0];
  };
  const scan = async (ref: string, _nodeId: number, _stack: string, options?: { platform?: string }) =>
    mkScan((options?.platform ?? started(ref)) === refused ? { highest_severity: 'CRITICAL', critical_count: 1 } : {});
  const spec = (name: string, image: string, more: { hooks?: string[]; platform?: string } = {}) => ({
    name, declaredImage: image, hasBuild: false, pullPolicy: null, expectedReplicas: 1, dependsOn: [], hasHealthcheck: false,
    hookImages: more.hooks?.filter((hook) => hook !== image), ...more,
  });
  const project = (services: Array<ReturnType<typeof spec>>, fallback: string | null, refs: string[]) => {
    modelWith(services);
    composeStub.projectPlatforms.mockImplementation(async () => projectPlatforms(fallback));
    composeStub.listStackImages.mockResolvedValue(refs);
  };
  /** The gate, then the pull, then the check of what the pull left. */
  const operation = async (
    imageSource: 'registry' | 'compose' | 'installed',
    pull: () => void = () => undefined,
  ): Promise<string> => {
    const options = { bypass: false, actor: 'u' };
    const result = await enforcePolicyPreDeploy('web', 1, { ...options, imageSource });
    if (!result.ok) return 'refused before the pull';
    pull();
    try {
      await evaluatedDeployCandidateVerification('web', 1, result.evaluatedCandidates, options)?.verifyPulled?.();
      return 'started';
    } catch (error) {
      if (!(error instanceof PulledCandidateBlockedError)) throw error;
      return 'refused after the pull';
    }
  };

  beforeEach(() => {
    node = new Map();
    refused = NODE;
    keepsVariants = true;
    dockerStub.inspect.mockImplementation(async () => {
      const ref: string = dockerStub.getImage.mock.lastCall?.[0];
      const held = node.get(ref);
      if (!held) throw Object.assign(new Error('no such image'), { statusCode: 404 });
      const [Os, Architecture] = started(ref).split('/');
      return { Id: held.index, Os, Architecture, ...(keepsVariants ? { Descriptor: { digest: held.index } } : {}), RepoDigests: [`${ref.replace(/[:@].*$/, '')}@${held.index}`] };
    });
    candidates.localImageExists.mockImplementation(async (_nodeId: number, ref: string, platform?: { os: string; architecture: string } | null) =>
      (platform ? node.get(ref)?.variants.includes(`${platform.os}/${platform.architecture}`) ?? false : node.has(ref)));
    candidates.localImagePlatform.mockImplementation(async (_nodeId: number, ref: string) => started(ref) ?? null);
    candidates.resolve.mockImplementation(async (_nodeId: number, ref: string, platform: { os: string; architecture: string }) =>
      (ref.includes('@')
        ? { kind: 'installed', ref, why: 'digest_pinned' }
        : { ...CANDIDATE_RESOLUTION, ref, platform: `${platform.os}/${platform.architecture}` }));
    trivyStub.scanImagePreflight.mockImplementation(scan);
  });

  describe('that no service runs, in a project with a default platform', () => {
    const NEW_INDEX = OTHER_DIGEST;
    const holds = (...variants: string[]) => ({ variants, index: INDEX });

    beforeEach(() => {
      project([spec('web', REF, { hooks: [HOOK] })], ARM, [REF, HOOK]);
      node.set(REF, holds(ARM));
      trivyStub.scanImagePreflight.mockImplementation(async (ref: string, ...rest: [number, string]) =>
        (ref === REF ? mkScan() : scan(ref, ...rest)));
    });

    it.each([
      ['installed', 'both variants', holds(NODE, ARM), 'refused before the pull'],
      ['installed', 'only the default variant', holds(ARM), 'started'],
      ['compose', 'only the variant of the node', holds(NODE), 'refused before the pull'],
      ['compose', 'only the default variant', holds(ARM), 'refused before the pull'],
      ['registry', 'only the default variant', holds(ARM), 'refused before the pull'],
    ] as const)('is judged as the variant the node holds, or as the one the registry has for the node (%s, %s)', async (imageSource, _name, held, outcome) => {
      node.set(HOOK, { ...held });
      expect(await operation(imageSource)).toBe(outcome);
    });

    it.each([
      ['compose', null, [ARM], 'refused after the pull'],
      ['compose', null, [NODE, ARM], 'started'],
      ['registry', null, [ARM], 'refused after the pull'],
      ['registry', null, [NODE, ARM], 'started'],
      ['registry', NODE, [ARM], 'refused after the pull'],
      ['registry', NODE, [NODE, ARM], 'started'],
    ] as const)('is judged again as the variant the pull leaves (%s, held %s, then %s)', async (imageSource, held, left, outcome) => {
      refused = ARM;
      if (held) node.set(HOOK, { variants: [held], index: NEW_INDEX });
      expect(await operation(imageSource, () => node.set(HOOK, holds(...left)))).toBe(outcome);
    });

    it('is judged as the variant an update puts in the place of the held one', async () => {
      keepsVariants = false;
      refused = ARM;
      node.set(HOOK, holds(NODE));
      expect(await operation('registry', () => node.set(HOOK, holds(ARM)))).toBe('refused after the pull');
      node.set(HOOK, holds(NODE));
      expect(await operation('registry')).toBe('started');
    });

    it('is judged as the default variant when the registry has none for the node', async () => {
      const resolve = candidates.resolve.getMockImplementation();
      candidates.resolve.mockImplementation(async (nodeId: number, ref: string, platform: { architecture: string }) => (ref === HOOK && platform.architecture === 'amd64'
        ? { kind: 'unresolved', ref, state: 'unavailable', failureClass: 'platform_ambiguity', reason: 'no such variant' }
        : resolve?.(nodeId, ref, platform)));
      const brings = () => { node.set(HOOK, holds(ARM)); };
      expect(await operation('compose', brings)).toBe('started');
      const { evaluatedCandidates } = await enforcePolicyPreDeploy('web', 1, { bypass: false, actor: 'u', imageSource: 'compose' });
      expect(evaluatedDeployCandidateVerification('web', 1, evaluatedCandidates, { bypass: false, actor: 'u' })?.pullRefs)
        .toContainEqual({ ref: HOOK, platform: ARM });
      refused = ARM;
      expect(await operation('compose', brings)).toBe('refused before the pull');
    });

    it('is judged the same when it is named by digest', async () => {
      const pinned = `registry.example.com/hook@${INDEX}`;
      project([spec('web', REF, { hooks: [pinned] })], ARM, [pinned]);
      node.set(pinned, holds(NODE));
      expect(await operation('registry')).toBe('refused before the pull');
      expect(await operation('compose')).toBe('refused before the pull');
      // An update pulls the default variant, and only a store that keeps the held one still starts that.
      refused = ARM;
      expect(await operation('registry', () => node.set(pinned, holds(NODE, ARM)))).toBe('started');
      expect(await operation('registry', () => node.set(pinned, holds(ARM)))).toBe('refused after the pull');
    });

    it('is still judged after the pull when a scan that failed before it is accepted', async () => {
      refused = ARM;
      dbStub.getGlobalSettings.mockReturnValue({ security_scan_failure: 'allow' });
      trivyStub.scanImagePreflight.mockImplementation(async (ref: string, nodeId: number, stack: string, options?: { scanRef?: string; platform?: string }) => {
        if (options?.scanRef) throw new Error('scanner stopped');
        return scan(ref, nodeId, stack, options);
      });
      expect(await operation('registry', () => node.set(HOOK, holds(ARM)))).toBe('refused after the pull');
    });

    it('is judged for references supplied without a model', async () => {
      node.set(HOOK, holds(NODE));
      const read = async () => projectPlatforms(ARM);
      const result = await enforcePolicyForImageRefs('web', 1, [HOOK], {
        bypass: false, actor: 'u', imageSource: 'compose', projectPlatforms: read,
      });
      expect(result.ok).toBe(false);
      expect(await evaluateCandidatePolicy('web', 1, [HOOK], { bypass: false, actor: 'u', projectPlatforms: read }))
        .toMatchObject({ status: 'blocked' });
    });
  });

  describe.each([
    ['the platform of the service', ARM, null],
    ['the default platform of the project', undefined, ARM],
  ])('that a service runs too, with %s', (_name, platform, fallback) => {
    const arrangements = {
      'its own service': () => project([spec('web', REF, { platform, hooks: [REF] })], fallback, [REF]),
      'another service': () => project([spec('web', REF, { platform }), spec('api', HOOK, { platform, hooks: [REF] })], fallback, [REF, HOOK]),
    };

    describe.each(Object.entries(arrangements))('(%s)', (_which, arrange) => {
      beforeEach(() => {
        arrange();
        node.set(HOOK, { variants: [ARM], index: INDEX });
      });

      it.each(['compose', 'installed'] as const)('is judged as the variant the node holds as well (%s)', async (imageSource) => {
        node.set(REF, { variants: [NODE, ARM], index: INDEX });
        // Only what nothing can pull over is judged at once.
        expect(await operation(imageSource)).toBe(imageSource === 'installed' ? 'refused before the pull' : 'refused after the pull');
        node.set(REF, { variants: [ARM], index: INDEX });
        expect(await operation(imageSource)).toBe('started');
      });

      it.each(['compose', 'registry'] as const)('is judged as the variant the pull leaves as well (%s)', async (imageSource) => {
        expect(await operation(imageSource, () => node.set(REF, { variants: [NODE, ARM], index: INDEX }))).toBe('refused after the pull');
        node.delete(REF);
        expect(await operation(imageSource, () => node.set(REF, { variants: [ARM], index: INDEX }))).toBe('started');
      });

      it.each(['compose', 'registry', 'installed'] as const)('is refused for the variant of the service too (%s)', async (imageSource) => {
        refused = ARM;
        node.set(REF, { variants: [NODE, ARM], index: INDEX });
        expect(await operation(imageSource)).toBe('refused before the pull');
      });
    });
  });

  it('is evaluated once when the service and the hook run the same variant', async () => {
    refused = 'none';
    project([spec('web', REF, { hooks: [REF] })], null, [REF]);
    node.set(REF, { variants: [NODE], index: INDEX });
    for (const imageSource of ['compose', 'installed', 'registry'] as const) {
      trivyStub.scanImagePreflight.mockClear();
      expect(await operation(imageSource)).toBe('started');
      expect(trivyStub.scanImagePreflight).toHaveBeenCalledTimes(1);
    }
  });
});

describe('an image given by its ID', () => {
  const ID = `sha256:${'d'.repeat(64)}`;
  const OPTIONS = { bypass: false, actor: 'u' };
  const spec = (more: Record<string, unknown> = {}) => ({
    name: 'web', declaredImage: ID, hasBuild: false, pullPolicy: null, expectedReplicas: 1, dependsOn: [], hasHealthcheck: false, ...more,
  });
  const project = (services: Array<Record<string, unknown>>, refs: string[], fallback: string | null = null) => {
    modelWith(services);
    composeStub.listStackImages.mockResolvedValue(refs);
    composeStub.projectPlatforms.mockImplementation(async () => projectPlatforms(fallback));
  };
  const scanned = () => trivyStub.scanImagePreflight.mock.calls.map(([ref, , , options]) => [ref, options?.platform ?? null]);

  beforeEach(() => {
    project([spec()], [ID]);
    candidates.resolve.mockImplementation(async (_nodeId: number, ref: string) => ({
      kind: 'unresolved', ref, state: 'unsupported', failureClass: 'unsupported_registry', reason: 'no registry holds an image ID',
    }));
    candidates.localImageExists.mockResolvedValue(false);
    dockerStub.inspect.mockResolvedValue({ Id: ID, Os: 'linux', Architecture: 'amd64', RepoDigests: [] });
  });

  it.each(['compose', 'registry', 'installed'] as const)('is judged as the image the node holds (%s)', async (imageSource) => {
    const clean = await enforcePolicyPreDeploy('web', 1, { ...OPTIONS, imageSource });
    expect(clean).toMatchObject({ ok: true, violations: [], evidence: { records: [{ target: ID, state: 'current', subject: 'installed' }] } });
    expect(clean.pullServices).toBeUndefined();
    // A pull can change what the ID names, so the image is confirmed after it, and a deploy pulls nothing for its service.
    expect(clean.evaluatedCandidates).toEqual(imageSource === 'installed' ? undefined : [
      { ref: ID, heldAs: { id: ID, platform: 'linux/amd64' }, ...(imageSource === 'compose' ? { keptBy: ['web'] } : {}) },
    ]);
    expect(clean.noPullOnUp).toBeUndefined();

    trivyStub.scanImagePreflight.mockResolvedValue(mkScan({ highest_severity: 'CRITICAL', critical_count: 1 }));
    const refused = await enforcePolicyPreDeploy('web', 1, { ...OPTIONS, imageSource });
    expect(refused.ok).toBe(false);
    expect(refused.violations).toEqual([expect.objectContaining({ imageRef: ID, reasons: ['severity'] })]);
    expect(scanned()).toEqual([[ID, null], [ID, null]]);
    expect(candidates.resolve).not.toHaveBeenCalled();
  });

  it('keeps a deploy from pulling only for services that need nothing but the ID', async () => {
    project([spec(), spec({ name: 'api' }), spec({ name: 'built', hasBuild: true }), spec({ name: 'hooked', hookImages: ['tool:1'] })], [ID]);
    const result = await enforcePolicyPreDeploy('web', 1, { ...OPTIONS, imageSource: 'compose' });
    expect(result.evaluatedCandidates).toContainEqual(expect.objectContaining({ ref: ID, keptBy: ['web', 'api'] }));
  });

  describe('when Docker finds another image for it, by a tag with its text', () => {
    const SHORT = ID.slice(0, 'sha256:'.length + 12);
    const LENIENT = ['allow', 'warn'].map((rule) => ({ security_scan_failure: rule, security_candidate_unproven: rule }));
    const refusal = [expect.objectContaining({ imageRef: SHORT, error: expect.stringContaining('docker rmi docker.io/library/sha256:<hex>') })];
    beforeEach(() => {
      project([spec({ declaredImage: SHORT })], [SHORT]);
      dockerStub.inspect.mockResolvedValue({ Id: `sha256:${'e'.repeat(64)}`, Os: 'linux', Architecture: 'amd64', RepoDigests: [] });
    });

    it.each(['compose', 'registry', 'installed'] as const)('is refused without a scan, whatever the evidence settings say (%s)', async (imageSource) => {
      for (const settings of [{}, ...LENIENT]) {
        dbStub.getGlobalSettings.mockReturnValue(settings);
        expect(await enforcePolicyPreDeploy('web', 1, { ...OPTIONS, imageSource })).toMatchObject({ ok: false, violations: refusal });
      }
      composeStub.projectPlatforms.mockRejectedValue(new Error('no answer'));
      expect(await enforcePolicyPreDeploy('web', 1, { ...OPTIONS, imageSource })).toMatchObject({ ok: false, violations: refusal });
      expect(trivyStub.scanImagePreflight).not.toHaveBeenCalled();
    });

    it('is let through by an authorized bypass, which is recorded', async () => {
      expect(await enforcePolicyPreDeploy('web', 1, { bypass: true, actor: 'admin', imageSource: 'compose' })).toMatchObject({ ok: true, bypassed: true });
      expect(dbStub.insertAuditLog).toHaveBeenCalledTimes(1);
    });

    it('holds a source accepted without a person, whatever the evidence settings say', async () => {
      for (const settings of [{}, ...LENIENT]) {
        dbStub.getGlobalSettings.mockReturnValue(settings);
        expect(await evaluateCandidatePolicy('web', 1, [SHORT], { ...OPTIONS, projectPlatforms: async () => projectPlatforms(null) }))
          .toMatchObject({ status: 'unavailable', reason: expect.stringContaining('docker rmi') });
      }
    });
  });

  it('is judged whatever the pull policy of its service', async () => {
    trivyStub.scanImagePreflight.mockResolvedValue(mkScan({ highest_severity: 'CRITICAL', critical_count: 1 }));
    for (const pullPolicy of ['always', 'never', 'missing', 'daily']) {
      project([spec({ pullPolicy })], [ID]);
      for (const imageSource of ['compose', 'registry'] as const) {
        expect((await enforcePolicyPreDeploy('web', 1, { ...OPTIONS, imageSource })).violations).toHaveLength(1);
      }
    }
    expect(candidates.resolve).not.toHaveBeenCalled();
  });

  it('is judged for references supplied without a model, and for a source accepted without a person', async () => {
    const read = { projectPlatforms: async () => projectPlatforms(null) };
    expect(await enforcePolicyForImageRefs('web', 1, [ID], { ...OPTIONS, ...read, imageSource: 'compose', unattended: true }, undefined, true))
      .toMatchObject({ ok: true });
    expect(await evaluateCandidatePolicy('web', 1, [ID], { ...OPTIONS, ...read })).toMatchObject({ status: 'allowed' });
    trivyStub.scanImagePreflight.mockResolvedValue(mkScan({ highest_severity: 'CRITICAL', critical_count: 1 }));
    expect(await enforcePolicyForImageRefs('web', 1, [ID], { ...OPTIONS, ...read, imageSource: 'compose', unattended: true }, undefined, true))
      .toMatchObject({ ok: false, violations: [{ imageRef: ID }] });
    expect(await evaluateCandidatePolicy('web', 1, [ID], { ...OPTIONS, ...read })).toMatchObject({ status: 'blocked', violations: [{ imageRef: ID }] });
  });

  it.each(['compose', 'registry', 'installed'] as const)('is refused with what to do when the node does not hold it (%s)', async (imageSource) => {
    dockerStub.inspect.mockRejectedValue(Object.assign(new Error('no such image'), { statusCode: 404 }));
    const result = await enforcePolicyPreDeploy('web', 1, { ...OPTIONS, imageSource });
    expect(result.ok).toBe(false);
    expect(result.violations).toEqual([expect.objectContaining({ imageRef: ID, error: expect.stringContaining('Load the image on the node') })]);
    expect(trivyStub.scanImagePreflight).not.toHaveBeenCalled();
  });

  it('is judged as the platform its service names when the node starts that one', async () => {
    project([spec({ platform: 'linux/amd64' })], [ID]);
    expect((await enforcePolicyPreDeploy('web', 1, { ...OPTIONS, imageSource: 'compose' })).ok).toBe(true);
    expect(scanned()).toEqual([[ID, null]]);
  });

  it('is evaluated once when one service names the platform of the node and another names none', async () => {
    project([spec(), spec({ name: 'api', platform: 'linux/amd64' })], [ID]);
    const result = await enforcePolicyPreDeploy('web', 1, { ...OPTIONS, imageSource: 'compose' });
    expect(result).toMatchObject({ ok: true, evidence: { records: [{ target: ID, state: 'current' }] } });
    expect(result.evidence?.records).toHaveLength(1);
    expect(scanned()).toEqual([[ID, null]]);
  });

  it.each<[string, Record<string, unknown>, boolean]>([
    ['never pulls', { pullPolicy: 'never' }, true],
    ['pulls what is missing', { pullPolicy: null }, true],
    ['always pulls', { pullPolicy: 'always' }, false],
    ['pulls when its interval is due', { pullPolicy: 'daily' }, false],
    ['names a platform the node does not hold', { platform: 'linux/arm64', ownPlatform: true, pullPolicy: null }, false],
  ])('is judged for a job that %s, and refused when the job pulls after the check', async (_name, job, ok) => {
    project([], [ID]);
    composeStub.projectPlatforms.mockImplementation(async () => ({
      ...await projectPlatforms(null), jobs: [{ image: ID, platform: null, ownPlatform: false, pullPolicy: null, ...job }],
    }));
    candidates.localImageExists.mockResolvedValue(false);
    const result = await enforcePolicyPreDeploy('web', 1, { ...OPTIONS, imageSource: 'compose' });
    expect(result.ok).toBe(ok);
    expect(result.violations).toEqual(ok ? [] : [expect.objectContaining({ error: expect.stringContaining('pull_policy: never') })]);
    expect(scanned()).toEqual([[ID, null]]);
  });

  it('is refused with what to do when its service names a platform the ID does not say', async () => {
    project([spec({ platform: 'linux/arm64' })], [ID]);
    const result = await enforcePolicyPreDeploy('web', 1, { ...OPTIONS, imageSource: 'compose' });
    expect(result.violations).toEqual([expect.objectContaining({ platform: 'linux/arm64', error: expect.stringContaining('Name the image by tag or digest') })]);
    expect(trivyStub.scanImagePreflight).not.toHaveBeenCalled();
  });

  it.each(['compose', 'registry', 'installed'] as const)('is judged as the variant the node starts for a hook, whatever the platform of the project (%s)', async (imageSource) => {
    project([spec({ declaredImage: 'registry.example.com/web:latest', hasBuild: true, platform: 'linux/amd64', hooks: [ID] })], [ID], 'linux/arm64');
    expect((await enforcePolicyPreDeploy('web', 1, { ...OPTIONS, imageSource })).ok).toBe(true);
    expect(scanned()).toEqual([[ID, null]]);
  });

  it.each(['compose', 'registry'] as const)('is judged and never pulled for a hook, whatever its service pulls (%s)', async (imageSource) => {
    const WEB = 'registry.example.com/web:1';
    project([spec({ declaredImage: WEB, pullPolicy: 'always', hooks: [ID], hookImages: [ID] })], [WEB, ID]);
    candidates.resolve.mockResolvedValue({ ...CANDIDATE_RESOLUTION, ref: WEB });
    trivyStub.scanImagePreflight.mockImplementation(async (ref: string) =>
      mkScan(ref === ID ? { highest_severity: 'CRITICAL', critical_count: 1 } : {}));
    expect((await enforcePolicyPreDeploy('web', 1, { ...OPTIONS, imageSource })).violations).toEqual([
      expect.objectContaining({ imageRef: ID, reasons: ['severity'] }),
    ]);
    trivyStub.scanImagePreflight.mockResolvedValue(mkScan());
    const clean = await enforcePolicyPreDeploy('web', 1, { ...OPTIONS, imageSource });
    expect(clean.ok).toBe(true);
    expect(clean.evaluatedCandidates?.filter(({ ref }) => ref === ID)).toEqual([{ ref: ID, heldAs: { id: ID, platform: 'linux/amd64' } }]);
    expect(candidates.resolve.mock.calls.map(([, ref]) => ref)).not.toContain(ID);
  });

  it.each([
    ['names no platform', null, [[ID, null]]],
    ['names the platform of the image', 'linux/amd64', [[ID, null]]],
    ['names another platform', 'linux/arm64', [[ID, null]]],
  ])('is judged as what the hook starts when its service runs it too and %s', async (_case, platform, scans) => {
    dbStub.getGlobalSettings.mockReturnValue({ security_scan_failure: 'allow', security_candidate_unproven: 'allow' });
    trivyStub.scanImagePreflight.mockResolvedValue(mkScan({ highest_severity: 'CRITICAL', critical_count: 1 }));
    project([spec({ platform, hooks: [ID] })], [ID]);
    const result = await enforcePolicyPreDeploy('web', 1, { ...OPTIONS, imageSource: 'compose' });
    expect(result.ok).toBe(false);
    expect(result.violations).toContainEqual(expect.objectContaining({ imageRef: ID, reasons: ['severity'] }));
    expect(scanned()).toEqual(scans);
  });

  it('is judged for a further service that a rollback starts', async () => {
    const read = async () => ({
      services: [{ name: 'web', image: 'web:1', platform: null, hooks: [] }, { name: 'worker', image: ID, platform: null, hooks: [] }],
      fallback: null,
    });
    const rollback = () => enforcePolicyForUncapturedServices('web', 1, new Set(['web']), read, { ...OPTIONS, imageSource: 'installed' });
    expect(await rollback()).toMatchObject({ ok: true });
    trivyStub.scanImagePreflight.mockResolvedValue(mkScan({ highest_severity: 'CRITICAL', critical_count: 1 }));
    expect(await rollback()).toMatchObject({ ok: false, violations: [{ reasons: ['severity'] }] });
    expect(trivyStub.scanImagePreflight.mock.calls.map(([ref]) => ref)).toEqual([ID, ID]);
  });

  it('honors an accepted finding limited to the ID, and not one limited to a name the image also has', async () => {
    const finding = { vulnerability_id: 'CVE-2099-0001', pkg_name: 'openssl', severity: 'CRITICAL', fixed_version: null };
    const accepted = (image_pattern: string) => dbStub.getCveSuppressions.mockReturnValue([
      { id: 1, cve_id: finding.vulnerability_id, pkg_name: null, image_pattern, expires_at: null, status: 'accepted' },
    ]);
    dbStub.getGlobalSettings.mockReturnValue({ deploy_block_honor_suppressions: '1' });
    dbStub.getAllVulnerabilityDetails.mockReturnValue([finding]);
    dockerStub.inspect.mockResolvedValue({ Id: ID, Os: 'linux', Architecture: 'amd64', RepoTags: ['web:1'], RepoDigests: [] });
    trivyStub.scanImagePreflight.mockResolvedValue(mkScan({ highest_severity: 'CRITICAL', critical_count: 1, total_vulnerabilities: 1 }));
    accepted('web:1');
    expect((await enforcePolicyPreDeploy('web', 1, { ...OPTIONS, imageSource: 'compose' })).ok).toBe(false);
    accepted(ID);
    expect((await enforcePolicyPreDeploy('web', 1, { ...OPTIONS, imageSource: 'compose' })).ok).toBe(true);
  });

  it('is not read without a blocking policy or a scanner', async () => {
    trivyStub.isTrivyAvailable.mockReturnValue(false);
    expect(await enforcePolicyPreDeploy('web', 1, { ...OPTIONS, imageSource: 'compose' })).toMatchObject({ ok: true, trivyMissing: true });
    trivyStub.isTrivyAvailable.mockReturnValue(true);
    dbStub.getMatchingPolicy.mockReturnValue(mkPolicy({ block_on_deploy: 0 }));
    expect((await enforcePolicyPreDeploy('web', 1, { ...OPTIONS, imageSource: 'compose' })).ok).toBe(true);
    expect(composeStub.listStackImages).not.toHaveBeenCalled();
    expect(dockerStub.inspect).not.toHaveBeenCalled();
    expect(trivyStub.scanImagePreflight).not.toHaveBeenCalled();
  });
});

describe('installed mode is unchanged', () => {
  it('scans the installed tag with no candidate options and no registry call', async () => {
    const result = await enforcePolicyPreDeploy('web', 1, { bypass: false, actor: 'u' });

    expect(result.ok).toBe(true);
    expect(candidates.resolve).not.toHaveBeenCalled();
    expect(trivyStub.scanImagePreflight).toHaveBeenCalledWith(
      'registry.example.com/web:latest', 1, 'web', undefined,
    );
    expect(result.evaluatedCandidates).toBeUndefined();
  });

  it('reports a candidate digest only when one was actually evaluated', async () => {
    // A different candidate on the same tag is a different decision; the pair is
    // carried so the pull can prove it installed that one.
    trivyStub.scanImagePreflight.mockResolvedValue(mkScan({ image_digest: OTHER_DIGEST }));
    const result = await enforcePolicyPreDeploy('web', 1, { bypass: false, actor: 'u', imageSource: 'registry' });
    expect(result.evaluatedCandidates?.[0]).toMatchObject({ indexDigest: INDEX });
  });
});
