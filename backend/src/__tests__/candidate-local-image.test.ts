/**
 * Local presence is per platform.
 *
 * The defect these cover: `localImageExists` asked only whether the reference
 * was in the local store. A ref present as another platform's child made the
 * gate treat the service as installed, while Compose fetched the requested
 * child at `up` and ran an image nothing had scanned.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const dockerStub = vi.hoisted(() => ({ inspect: vi.fn(), getImage: vi.fn(), dial: vi.fn(), auth: vi.fn() }));

vi.mock('../services/DockerController', () => ({
  default: {
    getInstance: () => ({
      getDocker: () => ({
        getImage: (ref: string) => {
          dockerStub.getImage(ref);
          return { inspect: dockerStub.inspect };
        },
        modem: { dial: dockerStub.dial },
      }),
    }),
  },
}));

vi.mock('../services/RegistryService', () => ({
  RegistryService: { getInstance: () => ({ getAuthForRegistry: dockerStub.auth }) },
}));

import { daemonTagDigest, heldImage, holdsVariant, localImageExists, startedVariant } from '../services/candidateImage';

const ARM64 = { os: 'linux', architecture: 'arm64' };
const AMD64 = { os: 'linux', architecture: 'amd64' };

beforeEach(() => {
  vi.clearAllMocks();
  dockerStub.dial.mockImplementation((_options: unknown, done: (error: unknown) => void) => done(new Error('not served')));
});

describe('localImageExists', () => {
  it('is false when the ref exists only as another platform child', async () => {
    dockerStub.inspect.mockResolvedValue({ Os: 'linux', Architecture: 'arm64' });

    expect(await localImageExists(1, 'alpine:3.20', AMD64)).toBe(false);
    expect(await localImageExists(1, 'alpine:3.20', ARM64)).toBe(true);
    expect(dockerStub.getImage).toHaveBeenCalledWith('alpine:3.20');
  });

  it('compares canonical platform names', async () => {
    dockerStub.inspect.mockResolvedValue({ Os: 'linux', Architecture: 'aarch64' });

    expect(await localImageExists(1, 'alpine:3.20', ARM64)).toBe(true);
  });

  it('treats an unreadable local platform as absent, the fail-closed reading', async () => {
    dockerStub.inspect.mockResolvedValue({ Os: '', Architecture: '' });

    expect(await localImageExists(1, 'alpine:3.20', AMD64)).toBe(false);
  });

  it('distinguishes variants of the same OS and architecture', async () => {
    dockerStub.inspect.mockResolvedValue({ Os: 'linux', Architecture: 'arm', Variant: 'v6' });
    const v6 = { os: 'linux', architecture: 'arm', variant: 'v6' };
    const v7 = { os: 'linux', architecture: 'arm', variant: 'v7' };

    expect(await localImageExists(1, 'alpine:3.20', v7)).toBe(false);
    expect(await localImageExists(1, 'alpine:3.20', v6)).toBe(true);
  });

  it('treats a variant-bearing request as absent when the local image reports none', async () => {
    dockerStub.inspect.mockResolvedValue({ Os: 'linux', Architecture: 'arm' });

    expect(await localImageExists(1, 'alpine:3.20', { os: 'linux', architecture: 'arm', variant: 'v7' })).toBe(false);
  });

  it('compares a bare architecture against the default variant Compose selects', async () => {
    // `platform: arm` is the default arm variant (v7), so a local v6 child is
    // not the image the operation will run.
    dockerStub.inspect.mockResolvedValue({ Os: 'linux', Architecture: 'arm', Variant: 'v6' });
    expect(await localImageExists(1, 'alpine:3.20', { os: 'linux', architecture: 'arm' })).toBe(false);

    dockerStub.inspect.mockResolvedValue({ Os: 'linux', Architecture: 'arm', Variant: 'v7' });
    expect(await localImageExists(1, 'alpine:3.20', { os: 'linux', architecture: 'arm' })).toBe(true);
  });

  it('keeps the ref-level answer when no platform is asked for', async () => {
    dockerStub.inspect.mockResolvedValue({ Os: 'linux', Architecture: 'arm64' });

    expect(await localImageExists(1, 'alpine:3.20')).toBe(true);
  });

  it('is false when the image is absent', async () => {
    dockerStub.inspect.mockRejectedValue(new Error('no such image'));

    expect(await localImageExists(1, 'alpine:3.20', AMD64)).toBe(false);
  });
});

// What `docker create --platform` accepts from the classic image store of Docker 29.
describe('startedVariant', () => {
  const ASKED = ['386', 'amd64', 'amd64/v2', 'amd64/v3', 'arm/v5', 'arm/v6', 'arm/v7', 'arm', 'arm64', 'arm64/v8'];
  it.each([
    ['386', ['amd64', 'amd64/v2', 'amd64/v3']],
    ['amd64', ['amd64/v2', 'amd64/v3']],
    ['amd64/v2', ['amd64/v3']],
    ['amd64/v3', []],
    ['arm/v5', ['arm/v6', 'arm/v7', 'arm', 'arm64', 'arm64/v8']],
    ['arm/v6', ['arm/v7', 'arm', 'arm64', 'arm64/v8']],
    ['arm', ['arm64', 'arm64/v8']],
    ['arm64', []],
    ['s390x', []],
  ])('is a held %s image for the higher platforms of its family', (there, higher) => {
    const held = { id: null, platform: `linux/${there}`, digests: [], severalVariants: false };
    expect(ASKED.filter((asked) => startedVariant(held, `linux/${asked}`) !== `linux/${asked}`).sort()).toEqual([...higher].sort());
    expect(ASKED.every((asked) => startedVariant({ ...held, severalVariants: true }, `linux/${asked}`) === `linux/${asked}`)).toBe(true);
    expect(startedVariant(held, 'windows/amd64')).toBe('windows/amd64');
  });
});

describe('holdsVariant', () => {
  const INDEX = `sha256:${'a'.repeat(64)}`;
  const holds = async (info: object, platform: string) => {
    dockerStub.inspect.mockResolvedValue({ Id: INDEX, Os: 'linux', Architecture: 'amd64', ...info });
    return holdsVariant(1, await heldImage(1, 'alpine:3.20'), platform);
  };

  // The stubbed daemon lists no variants, as an older one does.
  it.each([
    ['an index descriptor', { Descriptor: { mediaType: 'application/vnd.oci.image.index.v1+json' } }],
    ['a digest that is its ID', { RepoDigests: [`alpine@${INDEX}`] }],
  ])('cannot rule out another variant of an image with %s', async (_name, info) => {
    expect(await holds(info, 'linux/arm64')).toBeNull();
    expect(await holds(info, 'linux/amd64')).toBe(true);
  });

  it('rules out another variant when the ID names one image', async () => {
    expect(await holds({ RepoDigests: [`alpine@sha256:${'b'.repeat(64)}`] }, 'linux/arm64')).toBe(false);
  });

  it('cannot tell when the daemon does not answer, and holds nothing when the image is absent', async () => {
    dockerStub.inspect.mockRejectedValue(new Error('no answer'));
    expect(await holdsVariant(1, await heldImage(1, 'alpine:3.20'), 'linux/amd64')).toBeNull();
    dockerStub.inspect.mockRejectedValue(Object.assign(new Error('no such image'), { statusCode: 404 }));
    expect(await holdsVariant(1, await heldImage(1, 'alpine:3.20'), 'linux/amd64')).toBe(false);
  });
});

describe('daemonTagDigest', () => {
  const DIGEST = `sha256:${'c'.repeat(64)}`;
  type Answer = (error: unknown, data?: unknown) => void;
  const daemon = (error: unknown, data?: unknown) => dockerStub.dial.mockImplementation((_options: unknown, done: Answer) => done(error, data));

  it('asks the daemon with the credentials of the registry, and with a time limit', async () => {
    daemon(null, { Descriptor: { digest: DIGEST } });
    dockerStub.auth.mockResolvedValue({ username: 'u', password: 'p' });

    expect(await daemonTagDigest(1, 'registry.example.com:5000/team/tool:1')).toBe(DIGEST);
    expect(dockerStub.auth).toHaveBeenCalledWith('registry.example.com:5000');
    expect(dockerStub.dial.mock.calls[0][0]).toMatchObject({
      path: '/distribution/registry.example.com:5000/team/tool:1/json', method: 'GET',
      authconfig: { username: 'u', password: 'p' }, abortSignal: expect.any(AbortSignal),
    });
  });

  it.each([
    ['refuses the call', { statusCode: 403 }, undefined],
    ['gets no answer', new Error('timeout for registry.example.com/hidden-name:1'), undefined],
    ['answers without a digest', null, {}],
  ])('has no digest when the daemon %s, and does not log the image', async (_name, error, data) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    dockerStub.auth.mockResolvedValue(null);
    daemon(error, data);

    expect(await daemonTagDigest(1, 'registry.example.com/hidden-name:1')).toBeNull();
    expect(JSON.stringify(warn.mock.calls)).not.toContain('hidden-name');
  });

  it.each(['../containers', 'tool:1?x=y', `sha256:${'d'.repeat(64)}`])('does not ask for %s, which names no tag', async (ref) => {
    expect(await daemonTagDigest(1, ref)).toBeNull();
    expect(dockerStub.dial).not.toHaveBeenCalled();
  });
});
