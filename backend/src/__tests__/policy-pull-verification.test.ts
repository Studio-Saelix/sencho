/**
 * Post-pull verification: the image that landed must be the image that was
 * proven.
 *
 * A tag can move between the gate and the pull. The pulled image is local by
 * then and not yet running, so it is re-evaluated as an installed image, and a
 * refusal stops the update with the previous containers intact.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const INDEX = `sha256:${'a'.repeat(64)}`;
const PLATFORM_DIGEST = `sha256:${'b'.repeat(64)}`;
const MOVED = `sha256:${'c'.repeat(64)}`;

const enforcement = vi.hoisted(() => ({
  enforcePolicyForImageRefs: vi.fn(),
  enforcePolicyPreDeploy: vi.fn(),
  evaluateRemoteCandidateSupport: vi.fn(),
}));
const docker = vi.hoisted(() => ({ id: undefined as string | undefined, repoDigests: [] as string[], architecture: 'amd64', absent: false }));
const db = vi.hoisted(() => ({ getMatchingPolicy: vi.fn(), insertAuditLog: vi.fn(), getGlobalSettings: vi.fn(), getSystemState: () => null }));

vi.mock('../services/PolicyEnforcement', async () => {
  const actual = await vi.importActual<typeof import('../services/PolicyEnforcement')>('../services/PolicyEnforcement');
  return { ...actual, ...enforcement };
});
vi.mock('../services/DockerController', () => ({
  default: {
    getInstance: () => ({
      getDocker: () => ({
        getImage: () => ({
          inspect: async () => {
            if (docker.absent) throw Object.assign(new Error('no such image'), { statusCode: 404 });
            return { Id: docker.id, RepoDigests: docker.repoDigests, Os: 'linux', Architecture: docker.architecture };
          },
        }),
      }),
    }),
  },
}));
vi.mock('../services/DatabaseService', () => ({
  DatabaseService: {
    getInstance: () => db,
  },
}));

import {
  evaluatedDeployCandidateVerification,
  PulledCandidateBlockedError,
  verifyPulledCandidates,
} from '../helpers/policyGate';
import type { EvaluatedCandidate } from '../services/PolicyEnforcement';

const CANDIDATES = [{
  ref: 'registry.example.com/web:latest',
  indexDigest: INDEX,
  platformDigest: PLATFORM_DIGEST,
}];
const OPTIONS = { bypass: false, actor: 'u' };

beforeEach(() => {
  vi.clearAllMocks();
  docker.repoDigests = [`registry.example.com/web@${INDEX}`];
  docker.architecture = 'amd64';
  docker.id = undefined;
  docker.absent = false;
});

describe('verifyPulledCandidates', () => {
  it('accepts the pulled image when it matches the evaluated digest', async () => {
    await verifyPulledCandidates('web', 1, CANDIDATES, OPTIONS);
    expect(enforcement.enforcePolicyForImageRefs).not.toHaveBeenCalled();
  });

  it('accepts the platform child as a match too, because that is the manifest that ran', async () => {
    docker.repoDigests = [`registry.example.com/web@${PLATFORM_DIGEST}`];
    await verifyPulledCandidates('web', 1, CANDIDATES, OPTIONS);
    expect(enforcement.enforcePolicyForImageRefs).not.toHaveBeenCalled();
  });

  it('re-evaluates the pulled image when the tag moved, and stops on a block', async () => {
    docker.repoDigests = [`registry.example.com/web@${MOVED}`];
    enforcement.enforcePolicyForImageRefs.mockResolvedValue({
      ok: false,
      bypassed: false,
      policy: { name: 'prod-gate' },
      violations: [{ imageRef: 'registry.example.com/web:latest', severity: 'CRITICAL', criticalCount: 1, highCount: 0, kevCount: 0, fixableCount: 0, reasons: ['severity'], scanId: 9 }],
      evidence: { outcome: 'block', records: [], applications: [], summary: 'Proven by severity' },
    });

    await expect(verifyPulledCandidates('web', 1, CANDIDATES, OPTIONS))
      .rejects.toBeInstanceOf(PulledCandidateBlockedError);
    expect(enforcement.enforcePolicyForImageRefs).toHaveBeenCalledWith(
      'web', 1, ['registry.example.com/web:latest'],
      // The pulled image is installed by then, so it is evaluated as one.
      expect.objectContaining({ imageSource: 'installed' }),
    );
  });

  it('re-evaluates the moved image of a service when only a job names it as well', async () => {
    docker.repoDigests = [`registry.example.com/web@${MOVED}`];
    enforcement.enforcePolicyForImageRefs.mockResolvedValue({ ok: true, bypassed: false, violations: [] });
    const job = { image: CANDIDATES[0].ref, platform: null, ownPlatform: false, pullPolicy: 'never' };
    await verifyPulledCandidates('web', 1, [...CANDIDATES, { ref: CANDIDATES[0].ref, variants: [], decided: [{ digests: [MOVED], platform: 'linux/amd64' }], jobs: [job] }], OPTIONS);
    expect(enforcement.enforcePolicyForImageRefs).toHaveBeenCalledWith('web', 1, [CANDIDATES[0].ref], expect.objectContaining({ imageSource: 'installed' }));
  });

  // The classic image store keeps one variant per tag, and the digest stays with the variant pulled first.
  it.each([
    ['386', 'linux/amd64', 'linux/386'], ['arm', 'linux/arm64', 'linux/arm'],
    ['amd64', 'linux/386', 'linux/386'], ['amd64', 'linux/arm64', 'linux/arm64'], ['arm64', 'linux/arm/v7', 'linux/arm/v7'],
  ])('evaluates the variant Docker starts when the node holds %s and the service names %s', async (architecture, platform, evaluated) => {
    docker.repoDigests = [];
    docker.architecture = architecture;
    enforcement.enforcePolicyForImageRefs.mockResolvedValue({ ok: true, bypassed: false, violations: [] });
    await verifyPulledCandidates('web', 1, [{ ...CANDIDATES[0], platform }], OPTIONS);
    const { projectPlatforms } = enforcement.enforcePolicyForImageRefs.mock.calls[0][3];
    expect((await projectPlatforms()).services).toEqual([expect.objectContaining({ platform: evaluated })]);
  });

  it('evaluates the variant a service names when the image store can hold several', async () => {
    docker.id = MOVED;
    docker.repoDigests = [`registry.example.com/web@${MOVED}`];
    docker.architecture = '386';
    enforcement.enforcePolicyForImageRefs.mockResolvedValue({ ok: true, bypassed: false, violations: [] });
    await verifyPulledCandidates('web', 1, [{ ...CANDIDATES[0], platform: 'linux/amd64' }], OPTIONS);
    const { projectPlatforms } = enforcement.enforcePolicyForImageRefs.mock.calls[0][3];
    expect((await projectPlatforms()).services).toEqual([expect.objectContaining({ platform: 'linux/amd64' })]);
  });

  it('refuses the variant Docker starts instead when it is blocked', async () => {
    docker.repoDigests = [];
    docker.architecture = '386';
    enforcement.enforcePolicyForImageRefs.mockResolvedValue({
      ok: false, bypassed: false, policy: { name: 'prod-gate' }, violations: [], evidence: { outcome: 'block', records: [], applications: [], summary: '' },
    });
    await expect(verifyPulledCandidates('web', 1, [{ ...CANDIDATES[0], platform: 'linux/amd64' }], OPTIONS))
      .rejects.toBeInstanceOf(PulledCandidateBlockedError);
  });

  it('lets the re-gate through when an admin bypass is in play', async () => {
    docker.repoDigests = [`registry.example.com/web@${MOVED}`];
    enforcement.enforcePolicyForImageRefs.mockResolvedValue({
      ok: true, bypassed: true, violations: [], policy: { name: 'prod-gate' },
    });
    await expect(verifyPulledCandidates('web', 1, CANDIDATES, { ...OPTIONS, bypass: true }))
      .resolves.toBeUndefined();
  });

  it('keeps candidate semantics on an unattended re-gate', async () => {
    docker.repoDigests = [`registry.example.com/web@${MOVED}`];
    enforcement.enforcePolicyForImageRefs.mockResolvedValue({ ok: true, bypassed: false, violations: [] });

    await verifyPulledCandidates('web', 1, CANDIDATES, { ...OPTIONS, unattended: true, imageSource: 'registry' });

    expect(enforcement.enforcePolicyForImageRefs).toHaveBeenCalledWith(
      'web', 1, ['registry.example.com/web:latest'],
      expect.objectContaining({
        unattended: true,
        imageSource: 'installed',
        // Without this the unattended rule would be swapped for the attended one
        // and a scanner outage could let the moved image through.
        pulledCandidate: true,
      }),
    );
  });

  it('re-evaluates a moved image as the variant it was evaluated as', async () => {
    docker.repoDigests = [`registry.example.com/web@${MOVED}`];
    enforcement.enforcePolicyForImageRefs.mockResolvedValue({ ok: true, bypassed: false, violations: [] });

    await verifyPulledCandidates('web', 1, [
      { ...CANDIDATES[0], platform: 'linux/arm64' }, { ...CANDIDATES[0], platform: 'linux/386' },
    ], OPTIONS);

    const [, , refs, options] = enforcement.enforcePolicyForImageRefs.mock.calls[0];
    expect(refs).toEqual(['registry.example.com/web:latest']);
    expect((await options.projectPlatforms()).services.map((service: { platform: string }) => service.platform))
      .toEqual(['linux/arm64', 'linux/386']);
  });

  it.each([
    ['an image of a service', CANDIDATES[0]],
    ['an image of a hook', { ref: CANDIDATES[0].ref, variants: [null], decided: [], jobs: [] }],
  ])('keeps the name %s is shown under', async (_name, candidate) => {
    docker.repoDigests = [`registry.example.com/web@${MOVED}`];
    enforcement.enforcePolicyForImageRefs.mockResolvedValue({ ok: true, bypassed: false, violations: [] });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    await verifyPulledCandidates('web', 1, [{ ...candidate, shownAs: '(image of service web)' }], OPTIONS);

    const [, , refs, options] = enforcement.enforcePolicyForImageRefs.mock.calls[0];
    expect(refs).toEqual([CANDIDATES[0].ref]);
    expect(options.imageNames.get(CANDIDATES[0].ref)).toBe('(image of service web)');
    const logged = warn.mock.calls.flat().join(' ');
    warn.mockRestore();
    expect(logged).toContain('(image of service web)');
    expect(logged).not.toContain(CANDIDATES[0].ref);
  });

  it('treats an image that is not on the node after the pull as moved', async () => {
    docker.repoDigests = [];
    enforcement.enforcePolicyForImageRefs.mockResolvedValue({
      ok: true, bypassed: false, violations: [],
    });
    await verifyPulledCandidates('web', 1, CANDIDATES, OPTIONS);
    expect(enforcement.enforcePolicyForImageRefs).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['nothing when the node starts the variant that was evaluated', INDEX, 'arm64', ['linux/arm64', null], []],
    ['the variant the node starts when it is another', INDEX, 'amd64', ['linux/arm64', null], [null]],
    ['the variant of the service and the one the node starts when the tag moved', MOVED, 'amd64', ['linux/arm64', null], ['linux/arm64', null]],
    ['a moved image once when both are the same variant', MOVED, 'arm64', ['linux/arm64', null], ['linux/arm64']],
    ['only the variant the node starts when no service runs the image', MOVED, 'amd64', [null], [null]],
  ])('evaluates for a hook %s', async (_name, digest, architecture, variants, platforms) => {
    docker.repoDigests = [`registry.example.com/web@${digest}`];
    docker.architecture = architecture;
    enforcement.enforcePolicyForImageRefs.mockResolvedValue({ ok: true, bypassed: false, violations: [] });

    await verifyPulledCandidates('web', 1, [
      { ref: CANDIDATES[0].ref, variants, jobs: [], decided: [{ digests: [INDEX], platform: 'linux/arm64' }] },
      { ...CANDIDATES[0], platform: 'linux/arm64' },
    ], OPTIONS);

    const read = enforcement.enforcePolicyForImageRefs.mock.calls[0]?.[3].projectPlatforms;
    expect(((await read?.())?.services ?? []).map((service: { platform: string | null }) => service.platform)).toEqual(platforms);
  });

  it('does nothing when the gate evaluated no candidate', async () => {
    await verifyPulledCandidates('web', 1, undefined, OPTIONS);
    expect(enforcement.enforcePolicyForImageRefs).not.toHaveBeenCalled();
  });
});

describe('an image given by its ID, after the pull', () => {
  const SHORT = `sha256:${'d'.repeat(12)}`;
  const HELD = `sha256:${'d'.repeat(64)}`;
  const judged = [{ ref: SHORT, heldAs: { id: HELD, platform: 'linux/amd64' } }];
  const verify = (options = OPTIONS, candidates: EvaluatedCandidate[] = judged) => verifyPulledCandidates('web', 1, candidates, options, 'deploy');

  beforeEach(() => {
    db.getMatchingPolicy.mockReturnValue({ id: 1, name: 'prod-gate', enabled: 1, block_on_deploy: 1 });
    docker.id = HELD;
    docker.repoDigests = [];
  });

  it('passes without another scan while Docker finds the image that was evaluated', async () => {
    await verify();
    expect(enforcement.enforcePolicyForImageRefs).not.toHaveBeenCalled();
  });

  it.each<[string, () => void, string]>([
    ['another image', () => { docker.id = MOVED; }, 'Give a tag or a digest instead, or remove that tag with "docker rmi docker.io/library/sha256:<hex>"'],
    ['another variant', () => { docker.architecture = 'arm64'; }, 'Try again'],
    ['nothing', () => { docker.absent = true; }, 'Try again'],
  ])('refuses, with what to do, when Docker finds %s', async (_name, change, advice) => {
    change();
    const refusal = await verify().catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(PulledCandidateBlockedError);
    expect((refusal as PulledCandidateBlockedError).message).toContain(advice);
    expect((refusal as PulledCandidateBlockedError).gate.violations).toEqual([expect.objectContaining({ imageRef: SHORT })]);
    // The image that landed is not the one the project names, so a clean scan of it would not help.
    expect(enforcement.enforcePolicyForImageRefs).not.toHaveBeenCalled();
  });

  it('refuses an image that a pull brought for an ID the node did not hold', async () => {
    const absent = [{ ref: SHORT, heldAs: { id: null, platform: null } }];
    await expect(verify(OPTIONS, absent)).rejects.toBeInstanceOf(PulledCandidateBlockedError);
    docker.absent = true;
    await verify(OPTIONS, absent);
  });

  it('names an image from an encrypted value by its service', async () => {
    docker.id = MOVED;
    const refusal = await verify(OPTIONS, [{ ...judged[0], shownAs: '(image of service web)' }]).catch((error: Error) => error.message);
    expect(refusal).toContain('(image of service web)');
    expect(refusal).not.toContain(SHORT);
  });

  it('lets an authorized bypass through and records it, and says nothing without a blocking policy', async () => {
    docker.id = MOVED;
    await verify({ bypass: true, actor: 'admin' });
    expect(db.insertAuditLog).toHaveBeenCalledTimes(1);
    db.getMatchingPolicy.mockReturnValue({ id: 1, name: 'alert-only', enabled: 1, block_on_deploy: 0 });
    await verify();
    expect(db.insertAuditLog).toHaveBeenCalledTimes(1);
  });

  it('is confirmed after everything a deploy fetches and builds', () => {
    expect(evaluatedDeployCandidateVerification('web', 1, judged, OPTIONS, undefined, true))
      .toEqual({ pullServices: [], pullRefs: [], imagesFirst: 'build', verifyPulled: expect.any(Function) });
  });

  it('leaves the pulls of the other services to up', () => {
    expect(evaluatedDeployCandidateVerification('web', 1, [{ ...judged[0], keptBy: ['web'] }], OPTIONS))
      .toEqual({ pullServices: [], pullRefs: [], imagesFirst: 'pull', keepImages: ['web'], verifyPulled: expect.any(Function) });
  });
});

describe('evaluatedDeployCandidateVerification', () => {
  it('names the services a plain up must pull before it can be verified', () => {
    const verification = evaluatedDeployCandidateVerification('web', 1, [
      { ...CANDIDATES[0], services: ['web', 'worker'] },
      { ...CANDIDATES[0], ref: 'registry.example.com/worker:latest', services: ['worker'] },
    ], OPTIONS);
    expect(verification?.pullServices).toEqual(['web', 'worker']);
    expect(verification?.pullRefs).toEqual([]);
    expect(verification?.verifyPulled).toBeTypeOf('function');
  });

  it('keeps the boundary when the gate named no service, pulling the candidate by its reference', () => {
    // A candidate no service could be named for still must be fetched before
    // `up`. The deploy pulls that reference; it never falls back to an
    // unverified ordinary `up`.
    const verification = evaluatedDeployCandidateVerification('web', 1, [CANDIDATES[0]], OPTIONS);
    expect(verification?.pullServices).toEqual([]);
    expect(verification?.pullRefs).toEqual([{ ref: 'registry.example.com/web:latest' }]);
    expect(verification?.verifyPulled).toBeTypeOf('function');
  });

  it('pulls one reference for each platform the services ask for', () => {
    const pin = { ref: `registry.example.com/web@sha256:${'e'.repeat(64)}`, pullByReference: true as const };
    const verification = evaluatedDeployCandidateVerification('web', 1, [
      { ...pin, platform: 'linux/amd64' }, { ...pin, platform: 'linux/arm64' }, { ...pin, platform: 'linux/arm64' },
    ], OPTIONS, undefined, true);
    expect(verification?.pullRefs).toEqual([{ ref: pin.ref, platform: 'linux/amd64' }, { ref: pin.ref, platform: 'linux/arm64' }]);
  });

  describe('with the image of a hook', () => {
    const hook = { ref: 'registry.example.com/tool:1', variants: [null], jobs: [], decided: [] };
    const localId = { ...hook, ref: `sha256:${'d'.repeat(64)}`, unpullable: true as const };
    const web = { ...CANDIDATES[0], services: ['web'] };

    it('leaves the pulls to up when the gate evaluated no registry image', () => {
      expect(evaluatedDeployCandidateVerification('web', 1, [hook], OPTIONS, ['web']))
        .toEqual({ pullServices: [], pullRefs: [], imagesFirst: 'pull', verifyPulled: expect.any(Function) });
    });

    it('keeps up from fetching over an evaluated registry image', () => {
      expect(evaluatedDeployCandidateVerification('web', 1, [hook, web], OPTIONS))
        .toEqual({ pullServices: ['web'], pullRefs: [], imagesFirst: 'build', verifyPulled: expect.any(Function) });
      expect(evaluatedDeployCandidateVerification('web', 1, [hook], OPTIONS, undefined, true))
        .toEqual({ pullServices: [], pullRefs: [], imagesFirst: 'build', verifyPulled: expect.any(Function) });
    });

    it('lets up fetch the other images of a service with a hook that names a local ID', () => {
      expect(evaluatedDeployCandidateVerification('web', 1, [localId, web], OPTIONS)?.imagesFirst).toBe('pull');
      expect(evaluatedDeployCandidateVerification('web', 1, [localId, web], OPTIONS, undefined, true)?.imagesFirst).toBe('build');
    });
  });

  it('does not open a pull boundary when nothing was evaluated', () => {
    expect(evaluatedDeployCandidateVerification('web', 1, undefined, OPTIONS)).toBeUndefined();
  });

  it('opens a no-pull boundary without verifying when an interval policy is not due', () => {
    // The gate evaluated the installed image, so there is no candidate to
    // verify; `up` still must not fetch if the interval expires before it runs.
    const verification = evaluatedDeployCandidateVerification(
      'web', 1, undefined, OPTIONS, undefined, true,
    );
    expect(verification).toEqual({ pullServices: [], pullRefs: [] });
  });
});
