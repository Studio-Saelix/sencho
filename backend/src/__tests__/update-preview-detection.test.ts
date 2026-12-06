/**
 * The live update preview under the update detection labels: per-service
 * skips on a shared image, checks-off services shown as not checked (and never
 * probed), the candidate digest a skip entry names, and the changelog link on
 * a pending update only.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SenchoServiceLabels } from '../helpers/senchoLabels';

const DIGEST_LOCAL = `sha256:${'1'.repeat(64)}`;
const DIGEST_REMOTE = `sha256:${'a'.repeat(64)}`;

const mocks = vi.hoisted(() => ({
    images: vi.fn(),
    legacyImages: vi.fn(),
    builds: vi.fn(),
    labels: vi.fn(),
    compare: vi.fn(),
    inspect: vi.fn(),
    tags: vi.fn(),
}));

vi.mock('../services/NodeRegistry', () => ({
    NodeRegistry: { getInstance: () => ({ getNode: () => ({ id: 1, type: 'local' }) }) },
}));
vi.mock('../services/ImageUpdateService', () => ({
    loadEffectiveServiceImages: mocks.legacyImages,
    loadStackBuildServices: vi.fn().mockResolvedValue([]),
    loadDotEnv: vi.fn(),
    extractServiceImagesFromCompose: vi.fn(),
}));
vi.mock('../services/effectiveServiceModel', () => ({
    // One effective render supplies the image roster, the build services and
    // the labels, exactly as the production preview reads them.
    readEffectiveStackFacts: async () => {
        const images = (await mocks.images()) as Array<{ service: string; image: string }>;
        const builds = (await mocks.builds()) as string[];
        return {
            model: {
                renderable: true,
                services: images.map(({ service, image }) => ({
                    name: service, declaredImage: image, hasBuild: builds.includes(service),
                    expectedReplicas: 1, dependsOn: [], hasHealthcheck: false,
                })),
            },
            labels: await mocks.labels(),
        };
    },
}));
vi.mock('../services/RegistryService', () => ({
    RegistryService: { getInstance: () => ({ getAuthForRegistry: vi.fn().mockResolvedValue(null) }) },
}));
vi.mock('../services/FileSystemService', () => ({ FileSystemService: { getInstance: () => ({ refuseIfComposeFenced: async () => undefined }) } }));
vi.mock('../services/DockerController', () => ({
    default: { getInstance: () => ({ getDocker: () => ({ getImage: (ref: string) => ({ inspect: () => mocks.inspect(ref) }) }) }) },
}));
vi.mock('../services/registry-api', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../services/registry-api')>();
    return {
        ...actual,
        compareLocalToRemoteTagDetailed: mocks.compare,
        listRegistryTagsResult: mocks.tags,
        selectLocalRepoDigests: () => [DIGEST_LOCAL],
        configIdForLocalBuild: () => null,
    };
});

import { isAuthoritativeNegativePreview, UpdatePreviewService } from '../services/UpdatePreviewService';

function labelsFor(services: Record<string, Partial<SenchoServiceLabels>>) {
    const out: Record<string, SenchoServiceLabels> = {};
    for (const [name, overrides] of Object.entries(services)) {
        out[name] = {
            links: [], order: null, hidden: false, update: null, notifyRoute: null,
            updateCheck: true, updateIgnore: [], updateChangelog: null, ...overrides,
        };
    }
    return { renderable: true as const, services: out, entries: [] };
}

beforeEach(() => {
    vi.clearAllMocks();
    mocks.inspect.mockResolvedValue({ RepoDigests: [`shared@${DIGEST_LOCAL}`], Os: 'linux', Architecture: 'amd64' });
    mocks.compare.mockResolvedValue({ kind: 'update', primaryDigest: DIGEST_REMOTE });
    mocks.tags.mockResolvedValue({ ok: true, tags: [] });
    mocks.images.mockResolvedValue([
        { service: 'web', image: 'shared:latest' },
        { service: 'worker', image: 'shared:latest' },
    ]);
    // A root-file fallback roster that disagrees with the effective model, so a
    // test can prove the preview reads the model rather than the old loader.
    mocks.legacyImages.mockResolvedValue([]);
    mocks.builds.mockResolvedValue([]);
    mocks.labels.mockResolvedValue(null);
});

describe('UpdatePreviewService.getPreview with detection labels', () => {
    it('reports the candidate digest of a rebuild and stays as before without labels', async () => {
        const preview = await UpdatePreviewService.getInstance().getPreview(1, 'stack');
        expect(preview.images.map(i => [i.service, i.has_update, i.candidate_digest, i.detection, i.changelog_url]))
            .toEqual([['web', true, DIGEST_REMOTE, undefined, undefined], ['worker', true, DIGEST_REMOTE, undefined, undefined]]);
        expect(mocks.compare).toHaveBeenCalledTimes(1);
    });

    it('applies each service directive to a shared image: one skips, the other reports with its changelog', async () => {
        mocks.labels.mockResolvedValue(labelsFor({
            web: { updateIgnore: [{ kind: 'digest', digest: DIGEST_REMOTE }], updateChangelog: 'https://example.com/web' },
            worker: { updateChangelog: 'https://example.com/worker' },
        }));
        const preview = await UpdatePreviewService.getInstance().getPreview(1, 'stack');
        const web = preview.images.find(i => i.service === 'web')!;
        const worker = preview.images.find(i => i.service === 'worker')!;
        expect(web).toMatchObject({ has_update: false, digest_update: false, detection: 'ignored', check_status: 'ok' });
        expect(web.changelog_url).toBeUndefined();
        expect(worker).toMatchObject({
            has_update: true, candidate_digest: DIGEST_REMOTE, changelog_url: 'https://example.com/worker',
        });
        expect(preview.summary.has_update).toBe(true);
        expect(mocks.compare).toHaveBeenCalledTimes(1);
    });

    it('verifies an image only checks-off services use without reporting its update', async () => {
        mocks.labels.mockResolvedValue(labelsFor({ web: { updateCheck: false }, worker: { updateCheck: false } }));
        const preview = await UpdatePreviewService.getInstance().getPreview(1, 'stack');
        // A whole-stack apply still pulls the image, so the pre-flight probes it.
        expect(mocks.compare).toHaveBeenCalledTimes(1);
        expect(mocks.inspect).toHaveBeenCalledTimes(1);
        for (const image of preview.images) {
            expect(image).toMatchObject({ has_update: false, check_status: 'ok', detection: 'off', current_tag: 'latest' });
        }
        expect(preview.summary.has_update).toBe(false);
        expect(isAuthoritativeNegativePreview(preview)).toBe(false);
    });

    it('keeps a checks-off service off when it shares an image with a service that checks', async () => {
        mocks.labels.mockResolvedValue(labelsFor({ web: {}, worker: { updateCheck: false } }));
        const preview = await UpdatePreviewService.getInstance().getPreview(1, 'stack');
        expect(preview.images.find(i => i.service === 'web')).toMatchObject({ has_update: true });
        expect(preview.images.find(i => i.service === 'worker')).toMatchObject({ has_update: false, detection: 'off' });
        expect(mocks.compare).toHaveBeenCalledTimes(1);
    });

    it('carries the saved ignore entries so a copy can keep them', async () => {
        const saved = `sha256:${'f'.repeat(64)}`;
        mocks.labels.mockResolvedValue(labelsFor({ web: { updateIgnore: [{ kind: 'digest', digest: saved }] } }));
        const preview = await UpdatePreviewService.getInstance().getPreview(1, 'stack');
        expect(preview.images[0]).toMatchObject({ has_update: true, ignore_entries: [saved] });
    });

    it('uses the effective model as one roster, including an included sidecar the root file omits', async () => {
        mocks.labels.mockResolvedValue(labelsFor({ sidecar: { updateCheck: false } }));
        mocks.images.mockResolvedValue([
            { service: 'web', image: 'web:latest' },
            { service: 'sidecar', image: 'sidecar:latest' },
        ]);
        // The old root-file loader sees only web; reading it would lose sidecar.
        mocks.legacyImages.mockResolvedValue([{ service: 'web', image: 'web:latest' }]);
        const preview = await UpdatePreviewService.getInstance().getPreview(1, 'stack');
        expect(preview.images.map(i => i.service)).toEqual(['web', 'sidecar']);
        expect(preview.images.find(i => i.service === 'sidecar')).toMatchObject({
            has_update: false, detection: 'off', check_status: 'ok',
        });
        expect(mocks.compare).toHaveBeenCalledTimes(2);
    });

    it('keeps a build-backed service out of the registry preview but reports the rebuild', async () => {
        mocks.images.mockResolvedValue([
            { service: 'web', image: 'web:latest' },
            { service: 'builder', image: 'builder:latest' },
        ]);
        mocks.builds.mockResolvedValue(['builder']);
        const preview = await UpdatePreviewService.getInstance().getPreview(1, 'stack');
        expect(preview.images.map(i => i.service)).toEqual(['web']);
        expect(preview.build_services).toEqual(['builder']);
        expect(preview.summary.rebuild_available).toBe(true);
        expect(mocks.compare).toHaveBeenCalledTimes(1);
    });

    it('keeps a checks-off sibling\'s failed digest lookup as raw pull evidence', async () => {
        mocks.labels.mockResolvedValue(labelsFor({ web: {}, cache: { updateCheck: false } }));
        mocks.images.mockResolvedValue([
            { service: 'web', image: 'web:latest' },
            { service: 'cache', image: 'cache:latest' },
        ]);
        mocks.inspect.mockImplementation(async (ref: string) => {
            if (ref === 'cache:latest') throw new Error('inspect failed');
            return { RepoDigests: [`web@${DIGEST_LOCAL}`], Os: 'linux', Architecture: 'amd64' };
        });
        const preview = await UpdatePreviewService.getInstance().getPreview(1, 'stack');
        expect(preview.images.find(i => i.service === 'web')).toMatchObject({ has_update: true, check_status: 'ok' });
        expect(preview.images.find(i => i.service === 'cache')).toMatchObject({
            has_update: false, detection: 'off', check_status: 'failed', digest_error: 'Failed to inspect local image',
        });
        expect(preview.summary.check_status).toBe('partial');
    });

    it('never yields an authoritative negative while a checks-off image is present', async () => {
        mocks.compare.mockResolvedValue({ kind: 'match', primaryDigest: DIGEST_LOCAL });
        mocks.labels.mockResolvedValue(labelsFor({ web: {}, worker: { updateCheck: false } }));
        mocks.images.mockResolvedValue([
            { service: 'web', image: 'web:latest' },
            { service: 'worker', image: 'worker:latest' },
        ]);
        const preview = await UpdatePreviewService.getInstance().getPreview(1, 'stack');
        expect(preview.summary.has_update).toBe(false);
        expect(isAuthoritativeNegativePreview(preview)).toBe(false);
    });
});

describe('UpdatePreviewService.getPreview image redaction', () => {
    function capturePreviewWarnings() {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const loggedArgs = () => warn.mock.calls.flatMap(args => args.map(arg => String(arg)));
        const logged = () => loggedArgs().join('\n');
        const previewWarn = () => warn.mock.calls.find(args => String(args[0]).includes('[UpdatePreview]'));
        return { logged, loggedArgs, previewWarn, restore: () => warn.mockRestore() };
    }

    function stringsDeep(value: unknown): string[] {
        if (typeof value === 'string') return [value];
        if (Array.isArray(value)) return value.flatMap(stringsDeep);
        if (value !== null && typeof value === 'object') {
            return Object.values(value as Record<string, unknown>).flatMap(stringsDeep);
        }
        return [];
    }

    it('redacts the authored credential from the inspect warning and every preview field', async () => {
        const image = 'user:pw@registry.example.com/app:latest';
        mocks.images.mockResolvedValue([{ service: 'web', image }]);
        mocks.inspect.mockRejectedValue(new Error(
            '(HTTP code 400) unexpected - invalid reference format: repository name (pw) must be lowercase ',
        ));
        const logs = capturePreviewWarnings();
        try {
            const preview = await UpdatePreviewService.getInstance().getPreview(1, 'stack');
            const warning = logs.previewWarn();
            expect(warning).toBeDefined();
            expect(warning?.[1]).toBe('[redacted]@registry.example.com/app:latest');
            expect(String(warning?.[2])).not.toContain('pw@registry');
            expect(String(warning?.[2])).not.toContain('(pw)');
            expect(String(warning?.[2])).toContain('must be lowercase');
            expect(logs.logged()).not.toContain(image);
            expect(logs.logged()).not.toContain('user:pw');

            expect(preview.images[0].image).toBe('[redacted]@registry.example.com/app:latest');
            expect(preview.summary.primary_image).toBe('[redacted]@registry.example.com/app:latest');
            expect(preview.rollback_target).toBe('registry.example.com/app:latest');
            // The authored credential must not survive as a parsed tag either.
            expect(preview.images[0].current_tag).toBe('latest');
            expect(preview.summary.current_tag).toBe('latest');
            expect(JSON.stringify(preview)).not.toContain('user:pw');
            // The failure reason survives the redaction.
            expect(preview.images[0].check_error).toBe('Failed to inspect local image');
            expect(preview.images[0].digest_error).toBe('Failed to inspect local image');
        } finally {
            logs.restore();
        }
    });

    it.each([
        {
            name: 'a query token with an at-sign',
            image: 'registry.example.com/app:latest?token=prefix@SYNTHETIC_SUFFIX_VALUE',
            forbidden: ['SYNTHETIC_SUFFIX_VALUE', 'token=prefix'],
        },
        {
            name: 'a fragment token',
            image: 'registry.example.com/app:latest#SYNTHETIC_SUFFIX_VALUE',
            forbidden: ['SYNTHETIC_SUFFIX_VALUE'],
        },
        {
            name: 'userinfo plus a query token with an at-sign',
            image: 'user:pw@registry.example.com/app:latest?token=prefix@SYNTHETIC_SUFFIX_VALUE',
            forbidden: ['SYNTHETIC_SUFFIX_VALUE', 'pw@registry', 'user:pw'],
        },
        {
            name: 'an encoded query delimiter plus an encoded at-sign',
            image: 'registry.example.com/app:latest%3Ftoken=prefix%40synthetic_suffix_value',
            forbidden: ['synthetic_suffix_value', '%3F', '%40', 'token='],
        },
        {
            name: 'an encoded fragment',
            image: 'registry.example.com/app:latest%23synthetic_suffix_value',
            forbidden: ['synthetic_suffix_value', '%23'],
        },
        {
            name: 'an encoded whitespace token assignment',
            image: 'registry.example.com/app:latest%20token=prefix%40synthetic_suffix_value',
            forbidden: ['synthetic_suffix_value', '%20', 'token='],
        },
        {
            name: 'userinfo plus an encoded query delimiter and at-sign',
            image: 'user:pw@registry.example.com/app:latest%3Ftoken=prefix%40synthetic_suffix_value',
            forbidden: ['synthetic_suffix_value', 'pw@registry', 'user:pw', '%3F'],
        },
        {
            name: 'an encoded at-sign in the reference path',
            image: 'registry.example.com/app%40synthetic_suffix_value',
            forbidden: ['synthetic_suffix_value', '%40'],
        },
        {
            name: 'an encoded colon in the reference path',
            image: 'registry.example.com/app%3A1.2.3',
            forbidden: ['%3A', '1.2.3'],
        },
        {
            name: 'an encoded hash in the reference path',
            image: 'registry.example.com/app%23synthetic_suffix_value',
            forbidden: ['synthetic_suffix_value', '%23'],
        },
        {
            name: 'userinfo plus an encoded delimiter in the reference path',
            image: 'user:pw@registry.example.com/app%40synthetic_suffix_value',
            forbidden: ['synthetic_suffix_value', 'pw@registry', 'user:pw', '%40'],
        },
        {
            name: 'a non-digit registry port',
            image: 'registry.example.com:notaport/app:1.2.3',
            forbidden: ['notaport'],
        },
        {
            name: 'a whitespace-separated token assignment',
            image: 'registry.example.com/app:latest token=SYNTHETIC_SUFFIX_VALUE',
            forbidden: ['SYNTHETIC_SUFFIX_VALUE', 'token='],
        },
        {
            name: 'a plain query-only token',
            image: 'registry.example.com/app:latest?token=FAKE_QG_DELTA_TOKEN',
            forbidden: ['FAKE_QG_DELTA_TOKEN'],
        },
        {
            name: 'a fragment-only value whose caught error would echo the reference',
            image: 'registry.example.com/app:latest#SYNTHETIC_SUFFIX_VALUE',
            forbidden: ['SYNTHETIC_SUFFIX_VALUE'],
            echo: true,
        },
    ])('rejects $name to the fixed sentinel', async ({ image, forbidden, echo }) => {
        mocks.images.mockResolvedValue([{ service: 'web', image }]);
        if (echo) mocks.inspect.mockRejectedValue(new Error(`No such image: ${image}`));
        const logs = capturePreviewWarnings();
        try {
            const preview = await UpdatePreviewService.getInstance().getPreview(1, 'stack');
            // A malformed value never reaches Docker, so no caught error can
            // echo the suffix and the warning carries no authored reference.
            expect(mocks.inspect).not.toHaveBeenCalled();
            expect(logs.loggedArgs()).toEqual([
                '[UpdatePreview] local image inspect failed: image reference is not valid',
            ]);
            for (const arg of logs.loggedArgs()) {
                for (const fragment of forbidden) expect(arg).not.toContain(fragment);
            }

            expect(preview.images[0].image).toBe('[invalid image reference]');
            expect(preview.summary.primary_image).toBe('[invalid image reference]');
            expect(preview.images[0].current_tag).toBe('unknown');
            expect(preview.summary.current_tag).toBe('unknown');
            expect(preview.rollback_target).toBeNull();
            expect(preview.images[0].check_status).toBe('not_checkable');
            for (const text of stringsDeep(preview)) {
                for (const fragment of forbidden) expect(text).not.toContain(fragment);
            }
        } finally {
            logs.restore();
        }
    });

    it.each([
        {
            name: 'a percent-encoded credential',
            image: 'user:Ab%2fSuperSecret:x@registry.example.com/app:latest',
            error: 'invalid reference format: repository name (SuperSecret) must be lowercase',
            secret: 'SuperSecret',
            forbidden: ['SuperSecret', '%2f'],
            imageField: '[redacted]@registry.example.com/app:latest',
            rollback: 'registry.example.com/app:latest',
        },
        {
            name: 'a Docker Hub normalized credential',
            image: 'user:Ab%2fPass:x@docker.io/library/app:latest',
            error: 'invalid reference format: repository name (library/Pass) must be lowercase',
            secret: 'Pass',
            forbidden: ['Pass', '%2f'],
            imageField: '[redacted]@docker.io/library/app:latest',
            rollback: 'app:latest',
        },
        {
            name: 'a repository name quoted by the daemon',
            image: 'user:Ab/cD+eF9xyz=:x@registry.example.com/app:latest',
            error: '(HTTP code 400) unexpected - invalid reference format: repository name (cD+eF9xyz=) must be lowercase ',
            secret: 'cD+eF9xyz=',
            forbidden: ['cD+eF9xyz=', 'eF9xyz'],
            imageField: '[redacted]@registry.example.com/app:latest',
            rollback: 'registry.example.com/app:latest',
        },
    ])('redacts Docker\'s rewritten spelling for $name', async ({ image, error, secret, forbidden, imageField, rollback }) => {
        mocks.images.mockResolvedValue([{ service: 'web', image }]);
        mocks.inspect.mockRejectedValue(new Error(error));
        const logs = capturePreviewWarnings();
        try {
            const preview = await UpdatePreviewService.getInstance().getPreview(1, 'stack');
            const warning = logs.previewWarn();
            expect(warning).toBeDefined();
            for (const text of [logs.logged(), String(warning?.[1]), String(warning?.[2])]) {
                expect(text).not.toContain(secret);
                for (const fragment of forbidden) expect(text).not.toContain(fragment);
            }
            expect(String(warning?.[1])).toContain(imageField);
            expect(String(warning?.[2])).toContain('must be lowercase');
            expect(preview.images[0].image).toBe(imageField);
            expect(preview.summary.primary_image).toBe(imageField);
            expect(preview.rollback_target).toBe(rollback);
            expect(preview.images[0].check_error).toBe('Failed to inspect local image');
        } finally {
            logs.restore();
        }
    });

    it('leaves a credential-free reference intact', async () => {
        const image = 'registry.example.com/team/app:1.2.3';
        mocks.images.mockResolvedValue([{ service: 'web', image }]);
        const preview = await UpdatePreviewService.getInstance().getPreview(1, 'stack');
        expect(preview.images[0].image).toBe(image);
        expect(preview.summary.primary_image).toBe(image);
        expect(preview.rollback_target).toBe(image);
    });

    it('leaves a digest-pinned reference intact', async () => {
        const image = `ghcr.io/team/app:1.2.3@sha256:${'a'.repeat(64)}`;
        mocks.images.mockResolvedValue([{ service: 'web', image }]);
        const preview = await UpdatePreviewService.getInstance().getPreview(1, 'stack');
        expect(preview.images[0].image).toBe(image);
        expect(preview.summary.primary_image).toBe(image);
    });

    // The free-text scrubber reads "secret:1.2.3" as a keyword secret, so a
    // repository with that name must never reach it on the parsing or response
    // path.
    it.each([
        ['secret', 'registry.example.com/team/secret:1.2.3'],
        ['password', 'registry.example.com/team/password:1.2.3'],
        ['token', 'registry.example.com/team/token:1.2.3'],
    ])('keeps a keyword-named %s repository intact and detects the higher tag', async (_name, image) => {
        mocks.images.mockResolvedValue([{ service: 'web', image }]);
        mocks.compare.mockResolvedValue({ kind: 'match' });
        mocks.tags.mockResolvedValue({ ok: true, tags: ['1.2.3', '1.2.4'] });
        const preview = await UpdatePreviewService.getInstance().getPreview(1, 'stack');
        expect(preview.images[0].image).toBe(image);
        expect(preview.summary.primary_image).toBe(image);
        expect(preview.rollback_target).toBe(image);
        expect(preview.images[0].current_tag).toBe('1.2.3');
        expect(preview.images[0].next_tag).toBe('1.2.4');
        expect(preview.images[0].has_update).toBe(true);
        expect(preview.summary.has_update).toBe(true);
        expect(preview.summary.next_tag).toBe('1.2.4');
    });

    it('keeps a digest-pinned keyword-named reference intact', async () => {
        const image = `registry.example.com/team/token:1.2.3@sha256:${'b'.repeat(64)}`;
        mocks.images.mockResolvedValue([{ service: 'web', image }]);
        mocks.compare.mockResolvedValue({ kind: 'match' });
        mocks.tags.mockResolvedValue({ ok: true, tags: ['1.2.3', '1.2.4'] });
        const preview = await UpdatePreviewService.getInstance().getPreview(1, 'stack');
        expect(preview.images[0].image).toBe(image);
        expect(preview.summary.primary_image).toBe(image);
    });

    // A single dotted or `localhost` component is a Docker Hub repository
    // name, not a registry; only a following path makes it a registry.
    it.each([
        ['a dotted short name', 'my.app:1.2.3'],
        ['an underscored short name', 'my.app_name:1.2.3'],
        ['bare localhost', 'localhost:1.2.3'],
        ['localhost as a registry path', 'localhost/app:1.2.3'],
    ])('keeps %s intact and detects the higher tag', async (_name, image) => {
        mocks.images.mockResolvedValue([{ service: 'web', image }]);
        mocks.compare.mockResolvedValue({ kind: 'match' });
        mocks.tags.mockResolvedValue({ ok: true, tags: ['1.2.3', '1.2.4'] });
        const preview = await UpdatePreviewService.getInstance().getPreview(1, 'stack');
        expect(preview.images[0].image).toBe(image);
        expect(preview.summary.primary_image).toBe(image);
        expect(preview.rollback_target).toBe(image);
        expect(preview.images[0].current_tag).toBe('1.2.3');
        expect(preview.images[0].next_tag).toBe('1.2.4');
        expect(preview.images[0].has_update).toBe(true);
        expect(preview.summary.has_update).toBe(true);
        expect(preview.summary.next_tag).toBe('1.2.4');
    });

    it('keeps a digest-pinned short name intact', async () => {
        const image = `my.app:1.2.3@sha256:${'c'.repeat(64)}`;
        mocks.images.mockResolvedValue([{ service: 'web', image }]);
        mocks.compare.mockResolvedValue({ kind: 'match' });
        mocks.tags.mockResolvedValue({ ok: true, tags: ['1.2.3', '1.2.4'] });
        const preview = await UpdatePreviewService.getInstance().getPreview(1, 'stack');
        expect(preview.images[0].image).toBe(image);
        expect(preview.summary.primary_image).toBe(image);
    });

    it.each([
        ['localhost', 'localhost:005000/app:1.2.3'],
        ['a domain', 'registry.example.com:0005000/team/app:1.2.3'],
        ['an IPv6 host', '[::1]:0005000/app:1.2.3'],
    ])('keeps a padded-port registry %s intact and detects the higher tag', async (_name, image) => {
        mocks.images.mockResolvedValue([{ service: 'web', image }]);
        mocks.compare.mockResolvedValue({ kind: 'match' });
        mocks.tags.mockResolvedValue({ ok: true, tags: ['1.2.3', '1.2.4'] });
        const preview = await UpdatePreviewService.getInstance().getPreview(1, 'stack');
        expect(preview.images[0].image).toBe(image);
        expect(preview.summary.primary_image).toBe(image);
        expect(preview.rollback_target).toBe(image);
        expect(preview.images[0].current_tag).toBe('1.2.3');
        expect(preview.images[0].next_tag).toBe('1.2.4');
        expect(preview.images[0].has_update).toBe(true);
        expect(preview.summary.has_update).toBe(true);
        expect(preview.summary.next_tag).toBe('1.2.4');
    });

    it('keeps a digest-pinned padded-port reference intact and detects the higher tag', async () => {
        const image = `[::1]:0005000/app:1.2.3@sha256:${'d'.repeat(64)}`;
        mocks.images.mockResolvedValue([{ service: 'web', image }]);
        mocks.compare.mockResolvedValue({ kind: 'match' });
        mocks.tags.mockResolvedValue({ ok: true, tags: ['1.2.3', '1.2.4'] });
        const preview = await UpdatePreviewService.getInstance().getPreview(1, 'stack');
        expect(preview.images[0].image).toBe(image);
        expect(preview.summary.primary_image).toBe(image);
        expect(preview.rollback_target).toBe('[::1]:0005000/app:1.2.3');
        expect(preview.images[0].current_tag).toBe('1.2.3');
        expect(preview.images[0].next_tag).toBe('1.2.4');
        expect(preview.images[0].has_update).toBe(true);
        expect(preview.summary.has_update).toBe(true);
    });

    it('removes only the userinfo when the password carries an encoded at-sign', async () => {
        const image = 'user:pw%40x@registry.example.com/app:1.2.3';
        mocks.images.mockResolvedValue([{ service: 'web', image }]);
        mocks.compare.mockResolvedValue({ kind: 'match' });
        mocks.tags.mockResolvedValue({ ok: true, tags: ['1.2.3', '1.2.4'] });
        const preview = await UpdatePreviewService.getInstance().getPreview(1, 'stack');
        expect(preview.images[0].image).toBe('[redacted]@registry.example.com/app:1.2.3');
        expect(preview.summary.primary_image).toBe('[redacted]@registry.example.com/app:1.2.3');
        expect(preview.images[0].current_tag).toBe('1.2.3');
        expect(preview.images[0].next_tag).toBe('1.2.4');
        expect(preview.rollback_target).toBe('registry.example.com/app:1.2.3');
        for (const text of stringsDeep(preview)) {
            expect(text).not.toContain('pw%40x');
            expect(text).not.toContain('pw@x');
        }
    });
});
