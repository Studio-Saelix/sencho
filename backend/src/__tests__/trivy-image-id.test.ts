/**
 * A scan of an image named by its ID must have read the image Docker runs for it.
 *
 * A tag on the node can carry the text of an image ID. Docker then runs the image
 * with that ID while the scanner reads the tag, so the scan compares the image the
 * report names with the one Docker gives, and a stored scan answers for an ID only
 * when it recorded that image. The scanner here is a script that prints a report.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import fs from 'fs';
import path from 'path';
import { setupTestDb, cleanupTestDb } from './helpers/setupTestDb';
import { DatabaseService } from '../services/DatabaseService';
import DockerController from '../services/DockerController';

const HEX = 'ab12'.repeat(16);
const ID = `sha256:${HEX}`;
const OTHER = `sha256:${'c'.repeat(64)}`;
const TAG = 'registry.example.com/web:1';
const DB_BUILD = Date.now() - 60_000;

let tmpDir: string;
let TrivyService: typeof import('../services/TrivyService').default;
let report: string;
let ran: string;

const svc = () => TrivyService.getInstance();
const db = () => DatabaseService.getInstance();
const runs = () => (fs.existsSync(ran) ? fs.readFileSync(ran, 'utf8').trim().split('\n') : []);

/** What the scanner says it read. */
function reads(imageId: string | null, architecture = 'amd64') {
  fs.writeFileSync(report, JSON.stringify({
    Metadata: { ...(imageId ? { ImageID: imageId } : {}), ImageConfig: { os: 'linux', architecture } }, Results: [],
  }));
}

/** What Docker says the reference is. */
function holds(id: string | null, statusCode?: number) {
  const inspect = async () => {
    if (!id) throw Object.assign(new Error('the daemon gives no image'), { statusCode });
    return { Id: id, RepoDigests: [`registry.example.com/web@${ID}`], Os: 'linux', Architecture: 'amd64' };
  };
  vi.spyOn(DockerController, 'getInstance').mockReturnValue({
    getDocker: () => ({ getImage: () => ({ inspect }) }),
  } as unknown as DockerController);
}

const scan = (ref: string, opts: { platform?: string; shownAs?: string } = {}) => svc().scanImagePreflight(ref, 1, 'web', opts);

function stored(imageRef: string, scannedImageId: string | null): number {
  const id = svc().beginScan(imageRef, 1, 'deploy-preflight', 'web', ['vuln']);
  db().updateVulnerabilityScan(id, {
    status: 'completed', image_digest: ID, platform: 'linux/amd64', scanned_at: Date.now(),
    vuln_db_updated_at: DB_BUILD, scanned_image_id: scannedImageId,
  });
  return id;
}

beforeAll(async () => {
  tmpDir = await setupTestDb();
  TrivyService = (await import('../services/TrivyService')).default;
  report = path.join(tmpDir, 'report.json');
  ran = path.join(tmpDir, 'ran');
  const binary = path.join(tmpDir, 'trivy');
  fs.writeFileSync(binary, `#!/bin/sh\nfor last; do :; done\necho "$last" >> '${ran}'\ncat '${report}'\n`, { mode: 0o755 });
  (svc() as unknown as { binaryPath: string }).binaryPath = binary;
});
afterAll(() => cleanupTestDb(tmpDir));

beforeEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(ran, { force: true });
  for (const { id } of db().getVulnerabilityScans(1, { limit: 100 }).items) db().deleteVulnerabilityScan(id);
  vi.spyOn(svc(), 'getVulnerabilityDbInfo').mockResolvedValue({
    updatedAt: DB_BUILD, nextUpdate: Date.now() + 3_600_000, readAt: Date.now(),
  });
  holds(ID);
  reads(ID);
});

describe('a scan of an image named by its ID', () => {
  const FORMS: Array<[string, string]> = [
    ['whole', ID], ['shortened', ID.slice(0, 19)], ['whole without its prefix', HEX], ['shortened without its prefix', HEX.slice(0, 12)],
  ];

  it.each(FORMS)('fails when the scanner read another image (%s)', async (_name, ref) => {
    reads(OTHER);
    await expect(scan(ref)).rejects.toThrow('did not read the image this ID names');
    expect(db().getVulnerabilityScans(1, { imageRef: ref }).items).toMatchObject([{ status: 'failed' }]);
  });

  it.each(FORMS)('is stored with the image it read, and answers the next request (%s)', async (_name, ref) => {
    const first = await scan(ref);
    expect(first).toMatchObject({ status: 'completed', scanned_image_id: ID });
    expect((await scan(ref)).id).toBe(first.id);
    expect(runs()).toEqual([ref]);
  });

  it('fails when the report names no image', async () => {
    reads(null);
    await expect(scan(ID)).rejects.toThrow('did not read the image this ID names');
  });

  it.each(FORMS)('fails when Docker does not say which image it is (%s)', async (_name, ref) => {
    holds(null);
    await expect(scan(ref)).rejects.toThrow('did not read the image this ID names');
  });

  it.each([['whole', ID], ['shortened', ID.slice(0, 19)]])('fails when Docker and the scanner both find another image by a tag with its text (%s)', async (_name, ref) => {
    stored(ref, OTHER);
    holds(OTHER);
    reads(OTHER);
    await expect(scan(ref)).rejects.toThrow('did not read the image this ID names');
  });

  it('is not what a name of hex digits is, when the node holds no such image', async () => {
    holds(null, 404);
    await expect(scan('cafe')).resolves.toMatchObject({ status: 'completed' });
    await expect(scan(ID)).rejects.toThrow('did not read the image this ID names');
  });

  it('compares nothing for a platform child read from the registry by digest', async () => {
    reads(OTHER, 'arm64');
    vi.spyOn(svc(), 'getRepoDigestRef').mockResolvedValue(`registry.example.com/web@${ID}`);
    await expect(scan(ID, { platform: 'linux/arm64' })).resolves.toMatchObject({ status: 'completed' });
  });

  it('keeps the image out of a row that is stored under a service name', async () => {
    expect(await scan(ID, { shownAs: '(image of service web)' })).toMatchObject({ status: 'completed', scanned_image_id: null });
  });
});

describe('a stored scan', () => {
  it.each<[string, string, string | null]>([
    ['read another image', ID, OTHER],
    ['was made for a tag that now names another image', TAG, OTHER],
    ['was made for the ID and does not say what it read', ID, null],
    ['was made for a tag and does not say what it read', TAG, null],
  ])('does not answer for an ID when it %s', async (_name, ref, imageId) => {
    const old = stored(ref, imageId);
    expect((await scan(ID)).id).not.toBe(old);
    expect(runs()).toEqual([ID]);
  });

  it('does not answer for a tag when it was made for an ID and does not say what it read', async () => {
    const old = [stored(ID, null), stored(HEX, null)];
    expect(old).not.toContain((await scan(TAG)).id);
    expect(runs()).toEqual([TAG]);
  });

  it('answers for a tag as before, whatever the report called the image', async () => {
    const old = stored(TAG, null);
    expect((await scan(TAG)).id).toBe(old);
    expect(runs()).toEqual([]);
  });

  it('lets a tag be scanned when the scanner calls the image by another ID', async () => {
    reads(OTHER);
    await expect(scan(TAG)).resolves.toMatchObject({ status: 'completed', scanned_image_id: OTHER });
  });
});

describe('the scan after a deploy', () => {
  const SHORT = ID.slice(0, 'sha256:'.length + 12);
  const deployed = async (runs = ID) => {
    const docker = {
      listContainers: async () => [{ Image: SHORT, ImageID: runs }],
      getImage: () => ({ inspect: async () => ({ Id: runs, RepoDigests: [], Os: 'linux', Architecture: 'amd64' }) }),
    };
    vi.spyOn(DockerController, 'getInstance').mockReturnValue({ getDocker: () => docker } as unknown as DockerController);
    vi.spyOn(svc(), 'isTrivyAvailable').mockReturnValue(true);
    const { triggerPostDeployScan } = await import('../helpers/policyGate');
    await triggerPostDeployScan('web', 1);
    return db().getStackScanAttempt(1, 'web');
  };

  it('covers an image given by its ID, once', async () => {
    reads(ID);
    expect(await deployed()).toMatchObject({ status: 'ok' });
    expect(db().getVulnerabilityScans(1, { limit: 10 }).items).toEqual([expect.objectContaining({ image_ref: SHORT, triggered_by: 'deploy' })]);
    expect(await deployed()).toMatchObject({ status: 'ok' });
    expect(runs()).toHaveLength(1);
  });

  it('covers the image that runs when a tag with the text of the ID names another one', async () => {
    reads(OTHER);
    expect(await deployed(OTHER)).toMatchObject({ status: 'ok' });
    expect(runs()).toEqual([OTHER]);
    expect(db().getVulnerabilityScans(1, { limit: 10 }).items).toEqual([expect.objectContaining({ image_ref: OTHER, status: 'completed' })]);
  });

  it('does not take a stored scan that read another image', async () => {
    stored(SHORT, OTHER);
    reads(OTHER);
    expect(await deployed()).toMatchObject({ status: 'failed' });
    expect(runs()).toHaveLength(1);
  });
});
