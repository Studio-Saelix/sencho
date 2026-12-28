/**
 * A node can hold only a variant of an image that is not for its own platform.
 * The daemon cannot export such an image as a whole, so the scanner cannot read
 * it by its reference. The scan reads an export of the variant the node holds.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { Readable } from 'stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const DIGEST = `sha256:${'1'.repeat(64)}`;
const REF = 'registry.example.com/web:1';
const INDEX = 'application/vnd.oci.image.index.v1+json';

const state = vi.hoisted(() => ({
  image: {} as Record<string, unknown>,
  /** What each scan was pointed at: a reference, or `archive`. */
  scanned: [] as string[],
  dialed: [] as Array<{ path: string; options?: { platform?: unknown } }>,
  exportError: null as Error | null,
  /** The export ends before it is complete. */
  cutShort: false,
  /** The architecture the export holds, when it is not the one asked for. */
  exportedArchitecture: null as string | null,
  /** The layers the scanner reports for the export. */
  exportedLayers: ['sha256:held'] as string[] | undefined,
  /** The API version the engine reports. One variant can be exported from 1.48 on. */
  apiVersion: '1.52' as string | undefined,
  /** The scanner still has the layers of the image, so it asks for no export. */
  layersCached: false,
  /** The variants the engine lists for the image, held or only named by it. Older engines list none. */
  listed: undefined as Array<{ Available: boolean; Kind: string; architecture: string }> | undefined,
  listError: null as Error | null,
}));

vi.mock('child_process', () => {
  const execFile = () => undefined;
  (execFile as unknown as Record<symbol, unknown>)[Symbol.for('nodejs.util.promisify.custom')] =
    async (_file: string, args: string[]) => {
      const { readFileSync } = await import('fs');
      const input = args.indexOf('--input');
      state.scanned.push(input >= 0 ? 'archive' : args[args.length - 1]);
      // The daemon exports a whole image for its own platform, amd64 here.
      if (input < 0 && !state.layersCached && state.image.Architecture !== 'amd64' && state.image.Descriptor) {
        throw new Error('unable to create manifests file: content digest not found');
      }
      const architecture = input >= 0 ? readFileSync(args[input + 1], 'utf8') : state.exportedArchitecture ?? state.image.Architecture;
      return {
        stdout: JSON.stringify({
          Metadata: { ImageConfig: { os: 'linux', architecture }, DiffIDs: state.exportedLayers },
          Results: [{ Target: 'web', Class: 'os-pkgs', Vulnerabilities: [
            { VulnerabilityID: `CVE-${architecture}`, PkgName: 'a', InstalledVersion: '1', Severity: 'CRITICAL' },
          ] }],
        }),
        stderr: '',
      };
    };
  return { execFile };
});

vi.mock('../services/DockerController', () => ({
  default: {
    getInstance: () => ({
      getDocker: () => ({
        version: async () => ({ ApiVersion: state.apiVersion }),
        info: async () => ({ OSType: 'linux', Architecture: 'x86_64' }),
        listImages: async () => {
          if (state.listError) throw state.listError;
          return [{ Id: 'sha256:another' }, {
            Id: state.image.Id,
            Manifests: state.listed?.map(({ architecture, ...entry }) => ({ ...entry, Descriptor: { platform: { os: 'linux', architecture } } })),
          }];
        },
        getImage: (name: string) => ({
          inspect: async () => {
            if (name !== 'registry.example.com/web:1' && name !== state.image.Id) throw new Error('No such image');
            return state.image;
          },
        }),
        modem: {
          dial: (
            request: { path: string; options?: { platform?: { architecture?: string } } },
            done: (error: Error | null, data?: unknown) => void,
          ) => {
            state.dialed.push(request);
            if (state.exportError) return done(state.exportError);
            const body = state.exportedArchitecture ?? request.options?.platform?.architecture ?? '';
            done(null, state.cutShort
              ? new Readable({ read() { this.push(body); this.destroy(new Error('aborted')); } })
              : Readable.from([Buffer.from(body)]));
          },
        },
      }),
    }),
  },
}));

vi.mock('../services/DatabaseService', () => ({
  DatabaseService: { getInstance: () => ({ getRegistries: () => [], getLatestScanByDigestForNode: () => null }) },
}));

import TrivyService from '../services/TrivyService';

let service: TrivyService;
let temporary: string;

beforeEach(() => {
  temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'held-variant-'));
  vi.spyOn(os, 'tmpdir').mockReturnValue(temporary);
  service = new TrivyService();
  Object.assign(service as unknown as Record<string, unknown>, { binaryPath: '/fake/trivy', version: '0.77.0', source: 'managed' });
  Object.assign(state, {
    image: { Id: DIGEST, RepoDigests: [`registry.example.com/web@${DIGEST}`], Os: 'linux', Architecture: '386', Descriptor: { mediaType: INDEX, digest: DIGEST }, RootFS: { Layers: ['sha256:held'] } },
    scanned: [], dialed: [], exportError: null, cutShort: false, exportedArchitecture: null, exportedLayers: ['sha256:held'],
    apiVersion: '1.52', layersCached: false, listed: undefined, listError: null,
  });
});

afterEach(() => {
  // No scan may leave its export behind, whatever its outcome.
  const left = fs.readdirSync(temporary);
  vi.restoreAllMocks();
  fs.rmSync(temporary, { recursive: true, force: true });
  expect(left).toEqual([]);
});

describe('a scan of the only variant a node holds, for another platform', () => {
  it.each([
    ['the platform is named', REF, { platform: 'linux/386' }],
    ['no platform is named', REF, {}],
    ['the image is named by its ID', DIGEST, {}],
  ])('reads that variant when %s', async (_name, ref, options) => {
    const result = await service.scanImage(ref, 1, options);

    expect(result).toMatchObject({ imageDigest: DIGEST, platform: 'linux/386', criticalCount: 1 });
    expect(result.vulnerabilities.map((v) => v.vulnerabilityId)).toEqual(['CVE-386']);
    expect(state.scanned).toEqual(['archive']);
    expect(state.dialed).toEqual([expect.objectContaining({
      path: `/images/${DIGEST}/get?`, options: { platform: { os: 'linux', architecture: '386' } },
    })]);
  });

  it('asks for the exact variant of an architecture that has several', async () => {
    Object.assign(state.image, { Architecture: 'arm', Variant: 'v6' });
    const result = await service.scanImage(REF, 1, { platform: 'linux/arm/v6' });
    expect(result.platform).toBe('linux/arm/v6');
    expect(state.dialed[0].options).toEqual({ platform: { os: 'linux', architecture: 'arm', variant: 'v6' } });
  });

  it('fails when the daemon does not export the variant', async () => {
    state.exportError = new Error('server error');
    await expect(service.scanImage(REF, 1, { platform: 'linux/386' })).rejects.toThrow('server error');
    expect(state.scanned).toEqual([]);
  });

  it('fails when the export ends early', async () => {
    state.cutShort = true;
    await expect(service.scanImage(REF, 1, { platform: 'linux/386' })).rejects.toThrow('aborted');
    expect(state.scanned).toEqual([]);
  });

  it.each([{ platform: 'linux/386' }, {}])('refuses an export that holds another variant (%o)', async (options) => {
    state.exportedArchitecture = 'amd64';
    await expect(service.scanImage(REF, 1, options)).rejects.toThrow(/Trivy scanned linux\/amd64/);
  });
});

describe('a node that holds two variants whose image does not say which one it is', () => {
  it.each([{ platform: 'linux/arm' }, {}])('fails when the export is not the variant Docker starts (%o)', async (options) => {
    Object.assign(state.image, { Architecture: 'arm', RootFS: { Layers: ['sha256:v6'] } });
    state.exportedLayers = ['sha256:v7'];
    await expect(service.scanImage(REF, 1, options)).rejects.toThrow(/not of the variant Docker starts/);
  });

  it.each([
    ['the scanner', () => { state.exportedLayers = undefined; }],
    ['Docker', () => { state.image.RootFS = undefined; }],
    ['either of them', () => { state.exportedLayers = undefined; state.image.RootFS = undefined; }],
  ])('fails when the layers are not reported by %s', async (_name, omit) => {
    omit();
    await expect(service.scanImage(REF, 1)).rejects.toThrow(/not of the variant Docker starts/);
  });
});

describe('an engine that cannot export one variant', () => {
  beforeEach(() => Object.assign(state, { apiVersion: '1.47', layersCached: true }));

  it.each([{ platform: 'linux/386' }, {}])('reads the image by its reference (%o)', async (options) => {
    const result = await service.scanImage(REF, 1, options);
    expect(result).toMatchObject({ imageDigest: DIGEST, platform: 'linux/386', criticalCount: 1 });
    expect(state.scanned).toEqual([REF]);
    expect(state.dialed).toEqual([]);
  });

  it('fails when the scanner cannot read the image that way', async () => {
    state.layersCached = false;
    await expect(service.scanImage(REF, 1)).rejects.toThrow('content digest not found');
  });

  it.each([{ platform: 'linux/386' }, {}])('refuses a report about another platform (%o)', async (options) => {
    state.exportedArchitecture = 'amd64';
    await expect(service.scanImage(REF, 1, options)).rejects.toThrow(/Trivy scanned linux\/amd64/);
  });

  it('refuses a report about another variant than the one Docker starts', async () => {
    state.exportedLayers = ['sha256:other'];
    await expect(service.scanImage(REF, 1)).rejects.toThrow(/not of the variant Docker starts/);
  });
});

describe('an engine that cannot export one variant, and an image that does not say which one it is', () => {
  const arm = (Available: boolean) => ({ Available, Kind: 'image', architecture: 'arm' });
  beforeEach(() => {
    Object.assign(state, { apiVersion: '1.47', layersCached: true });
    Object.assign(state.image, { Architecture: 'arm' });
  });

  it.each([{ platform: 'linux/arm' }, { platform: 'linux/arm/v7' }, {}])('fails when the node holds two variants (%o)', async (options) => {
    state.listed = [arm(true), arm(true)];
    await expect(service.scanImage(REF, 1, options)).rejects.toThrow(/several variants/);
    expect(state.scanned).toEqual([]);
  });

  it('reads the only variant the node holds', async () => {
    state.listed = [arm(false), arm(true), { Available: true, Kind: 'image', architecture: 'arm64' }, { ...arm(true), Kind: 'attestation' }];
    await expect(service.scanImage(REF, 1, { platform: 'linux/arm' })).resolves.toMatchObject({ criticalCount: 1 });
  });

  it('reads one of two variants when the image names its own', async () => {
    state.listed = [arm(true), arm(true)];
    state.image.Variant = 'v6';
    await expect(service.scanImage(REF, 1, { platform: 'linux/arm/v6' })).resolves.toMatchObject({ platform: 'linux/arm/v6' });
  });

  it('fails when the engine does not list the variants it holds', async () => {
    await expect(service.scanImage(REF, 1, { platform: 'linux/arm' })).rejects.toThrow(/several variants/);
  });

  it('fails when the list cannot be read', async () => {
    state.listError = new Error('list failed');
    await expect(service.scanImage(REF, 1, { platform: 'linux/arm' })).rejects.toThrow('list failed');
  });
});

describe('an engine that can export one variant, or does not say', () => {
  it.each(['1.48', '1.100', '2.0', undefined, 'unknown'])('does not fall back to the reference when the export fails (API %s)', async (apiVersion) => {
    Object.assign(state, { apiVersion, layersCached: true, exportError: new Error('unable to create manifests file') });
    await expect(service.scanImage(REF, 1)).rejects.toThrow('unable to create manifests file');
    expect(state.scanned).toEqual([]);
  });
});

describe('a scan the daemon can answer by reference', () => {
  it.each([
    ['the variant of its own platform', { Architecture: 'amd64' }],
    ['one variant per image', { Descriptor: undefined, Id: `sha256:${'5'.repeat(64)}` }],
  ])('makes no export on a node that holds %s', async (_name, image) => {
    Object.assign(state.image, image);
    await service.scanImage(REF, 1);
    expect(state.scanned).toEqual([REF]);
    expect(state.dialed).toEqual([]);
  });
});
