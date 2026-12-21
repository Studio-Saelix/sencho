/**
 * A node decrypts a Blueprint rollout's SOPS-encrypted .env with its own key.
 *
 * The key decrypts only for the hub and Blueprint it is pinned to, or, when not
 * pinned yet, for the first one it opens files for, after which it is pinned.
 * Only the bytes this apply delivered are decrypted, a Direct key of the same
 * stack name is never used, and each decrypting apply writes an audit row with
 * paths and recipient ids, never values. Uses the repository's test-only key.
 */
import fs from 'fs';
import path from 'path';
import { createHash } from 'crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import { setupTestDb, cleanupTestDb, loginAsTestAdmin, TEST_JWT_SECRET } from './helpers/setupTestDb';

let tmpDir: string;
let app: import('express').Express;
let adminCookie: string;
let DatabaseService: typeof import('../services/DatabaseService').DatabaseService;
let ComposeService: typeof import('../services/ComposeService').ComposeService;
let SopsIdentityStore: typeof import('../services/gitops/sops/identityStore').SopsIdentityStore;
let counter = 0;

const fixtureDir = path.join(__dirname, 'fixtures', 'sops');
const IDENTITY = fs.readFileSync(path.join(fixtureDir, 'test-only-identity.txt'), 'utf8').trim();
const CIPHERTEXT = fs.readFileSync(path.join(fixtureDir, 'secrets.enc.env'), 'utf8');
const RECIPIENT = /sops_age__list_0__map_recipient=(age1[0-9a-z]+)/.exec(CIPHERTEXT)![1];
const HUB = 'hub-instance-test';

beforeAll(async () => {
  tmpDir = await setupTestDb();
  ({ app } = await import('../index'));
  ({ DatabaseService } = await import('../services/DatabaseService'));
  ({ ComposeService } = await import('../services/ComposeService'));
  ({ SopsIdentityStore } = await import('../services/gitops/sops/identityStore'));
  adminCookie = await loginAsTestAdmin(app);
});

afterAll(() => cleanupTestDb(tmpDir));

beforeEach(() => {
  vi.restoreAllMocks();
});

const machineToken = (): string => jwt.sign({ scope: 'node_proxy' }, TEST_JWT_SECRET, { expiresIn: '1m' });
const sha = (value: string): string => createHash('sha256').update(value).digest('hex');

function nextStack(): string {
  counter += 1;
  return `leaf-sops-${counter}`;
}

function applyBody(stackName: string, blueprintId: number, opts: { hubInstanceId?: string; content?: string; encryption?: string } = {}) {
  const content = opts.content ?? CIPHERTEXT;
  return {
    stackName,
    composeContent: 'services:\n  web:\n    image: alpine:3.20\n',
    markerContent: JSON.stringify({
      blueprintId,
      revision: 1,
      lastApplied: Date.now(),
      applicationId: 'hub-app-1',
      generationId: 'gen-1',
      envInputs: [{ path: '.env', sha256: sha(content) }],
    }),
    allowGitManagedContent: true,
    envInputs: {
      contractVersion: 1,
      files: [{ path: '.env', encryption: opts.encryption ?? 'sops-age', contentBase64: Buffer.from(content).toString('base64'), sha256: sha(content) }],
    },
    ...(opts.hubInstanceId === undefined ? { hubInstanceId: HUB } : opts.hubInstanceId === '' ? {} : { hubInstanceId: opts.hubInstanceId }),
  };
}

function captureDeploy() {
  const seen: { env: string | null; ctxSource?: string } = { env: null };
  const spy = vi.spyOn(ComposeService.prototype, 'deployStack').mockImplementation(async (_stack, _ws, _atomic, ctx) => {
    seen.ctxSource = ctx?.source;
    seen.env = ctx?.overlayDir ? fs.readFileSync(path.join(ctx.overlayDir, '.env'), 'utf8') : null;
    return { recoveryId: null, deployedGenerationId: null, gitopsOperationId: null };
  });
  return { seen, spy };
}

async function importKey(stackName: string, pin?: { hubInstanceId: string; blueprintId: number }) {
  return SopsIdentityStore.getInstance().importBlueprintTarget({ stackName, identity: IDENTITY, pin });
}

describe('node-side decrypt of a Blueprint .env', () => {
  it('decrypts with an unpinned key, pins it to this hub and Blueprint, and audits without values', async () => {
    const stackName = nextStack();
    const key = await importKey(stackName);
    const { seen } = captureDeploy();

    const res = await request(app)
      .post('/api/blueprints/apply-local')
      .set('Authorization', `Bearer ${machineToken()}`)
      .send(applyBody(stackName, 41));

    expect(res.status).toBe(200);
    expect(seen.env).toContain('DB_PASSWORD=hunter2');
    expect(seen.ctxSource).toBe('blueprint');
    expect(fs.readFileSync(path.join(process.env.COMPOSE_DIR!, stackName, '.env'), 'utf8')).toBe(CIPHERTEXT);
    const pinned = SopsIdentityStore.getInstance().listBlueprintTarget(stackName).find((k) => k.id === key.id);
    expect(pinned?.pin).toEqual({ hubInstanceId: HUB, blueprintId: 41 });
    const audit = DatabaseService.getInstance().getAuditLogs({ limit: 50 }).entries
      .find((entry) => entry.summary.includes(`Blueprint 41`) && entry.summary.includes('Decrypted'));
    expect(audit?.summary).toContain(RECIPIENT);
    expect(audit?.summary).toContain('.env');
    expect(audit?.summary).not.toContain('hunter2');
  });

  it('keeps a successful apply when the pin or the audit row cannot be written, and still removes the overlay', async () => {
    const stackName = nextStack();
    await importKey(stackName);
    const overlayDirs: string[] = [];
    vi.spyOn(ComposeService.prototype, 'deployStack').mockImplementation(async (_stack, _ws, _atomic, ctx) => {
      if (ctx?.overlayDir) overlayDirs.push(ctx.overlayDir);
      return { recoveryId: null, deployedGenerationId: null, gitopsOperationId: null };
    });
    vi.spyOn(SopsIdentityStore.prototype, 'pinBlueprintTargets').mockImplementation(() => {
      throw new Error('database is locked');
    });
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const res = await request(app)
      .post('/api/blueprints/apply-local')
      .set('Authorization', `Bearer ${machineToken()}`)
      .send(applyBody(stackName, 43));

    expect(res.status).toBe(200);
    expect(overlayDirs).toHaveLength(1);
    expect(fs.existsSync(overlayDirs[0])).toBe(false);
    expect(logged.mock.calls.some((call) => String(call[0]).includes('key pin or decrypt audit'))).toBe(true);
  });

  it('leaves no decrypted overlay behind when the key list cannot be read', async () => {
    const stackName = nextStack();
    await importKey(stackName);
    const deploy = captureDeploy();
    const { GitOpsDecryptOverlay } = await import('../services/gitops/sops/overlay');
    const overlay = GitOpsDecryptOverlay.getInstance();
    const realBuild = overlay.buildFromTree.bind(overlay);
    const built: string[] = [];
    vi.spyOn(overlay, 'buildFromTree').mockImplementation(async (args) => {
      const dir = await realBuild(args);
      built.push(dir);
      return dir;
    });
    vi.spyOn(SopsIdentityStore.prototype, 'listBlueprintTarget').mockImplementation(() => {
      throw new Error('database is locked');
    });
    vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const res = await request(app)
      .post('/api/blueprints/apply-local')
      .set('Authorization', `Bearer ${machineToken()}`)
      .send(applyBody(stackName, 45));

    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(deploy.spy).not.toHaveBeenCalled();
    for (const dir of built) expect(fs.existsSync(dir)).toBe(false);
  });

  it('keeps a successful apply when the decrypt overlay cannot be removed, and logs it', async () => {
    const stackName = nextStack();
    await importKey(stackName);
    captureDeploy();
    const { GitOpsDecryptOverlay } = await import('../services/gitops/sops/overlay');
    const overlay = GitOpsDecryptOverlay.getInstance();
    const realDestroy = overlay.destroy.bind(overlay);
    let removedOverlay: string | null = null;
    // Opening the overlay clears any stale one first; only the cleanup after the deploy fails.
    vi.spyOn(overlay, 'destroy').mockImplementationOnce(realDestroy).mockImplementation(async (...args) => {
      removedOverlay = args[2];
      throw new Error('device busy');
    });
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const res = await request(app)
      .post('/api/blueprints/apply-local')
      .set('Authorization', `Bearer ${machineToken()}`)
      .send(applyBody(stackName, 44));

    expect(res.status).toBe(200);
    expect(removedOverlay).not.toBeNull();
    expect(logged.mock.calls.some((call) => String(call[0]).includes('Could not remove the decrypt overlay'))).toBe(true);
  });

  it('does not decrypt for Blueprint B with a key pinned to Blueprint A, and refuses before Compose', async () => {
    const stackName = nextStack();
    await importKey(stackName, { hubInstanceId: HUB, blueprintId: 7 });
    const { spy } = captureDeploy();

    const res = await request(app)
      .post('/api/blueprints/apply-local')
      .set('Authorization', `Bearer ${machineToken()}`)
      .send(applyBody(stackName, 8));

    expect(res.status).toBe(422);
    expect(res.body.code).toBe('missing_key');
    expect(spy).not.toHaveBeenCalled();
  });

  it('refuses, naming the file, when the entry for this node\'s recipient wraps a different file key', async () => {
    // What readiness cannot see: the file lists this node's recipient, so the
    // recipient check passes, but the entry was made for another file.
    const age = await import('age-encryption');
    const encrypter = new age.Encrypter();
    encrypter.addRecipient(RECIPIENT);
    const otherKey = await encrypter.encrypt(crypto.getRandomValues(new Uint8Array(32)));
    const armored = age.armor.encode(otherKey).trim().replace(/\r?\n/g, '\\n');
    const corrupt = CIPHERTEXT.replace(/^sops_age__list_0__map_enc=.*$/m, () => `sops_age__list_0__map_enc=${armored}\\n`);
    expect(corrupt).not.toBe(CIPHERTEXT);
    const stackName = nextStack();
    await importKey(stackName);
    const { spy } = captureDeploy();

    const res = await request(app)
      .post('/api/blueprints/apply-local')
      .set('Authorization', `Bearer ${machineToken()}`)
      .send(applyBody(stackName, 43, { content: corrupt }));

    expect(res.status).toBe(500);
    expect(res.body.error).toMatch(/^"\.env" names a recipient this node holds a key for, but that key does not decrypt it/);
    // The advice that fixes this case, checked with sops 3.13.3: `sops rotate -i`
    // with a key that still opens the file; `sops updatekeys` finds nothing
    // to change because the recipients already match.
    expect(res.body.error).toMatch(/When what the file holds for this node was made for another file, run sops rotate -i on the file with a key that still opens it/);
    expect(res.body.error).toMatch(/sops updatekeys does not, because the recipients already match/);
    expect(res.body.error).toMatch(/When no key opens it, for example because it was changed after it was encrypted, encrypt it again from its plaintext values\./);
    expect(res.body.error).not.toMatch(/authentication failed/i);
    expect(spy).not.toHaveBeenCalled();
    // The key never opened this Blueprint's files, so it is not pinned to it.
    expect(SopsIdentityStore.getInstance().listBlueprintTarget(stackName).every((k) => k.pin === null)).toBe(true);
  });

  it('refuses with the same advice when the entry for this node\'s recipient is not an age file at all', async () => {
    const corrupt = CIPHERTEXT.replace(/^sops_age__list_0__map_enc=.*$/m, () => 'sops_age__list_0__map_enc=-----BEGIN AGE ENCRYPTED FILE-----\\nbm90IGFuIGFnZSBmaWxl\\n-----END AGE ENCRYPTED FILE-----\\n');
    expect(corrupt).not.toBe(CIPHERTEXT);
    const stackName = nextStack();
    await importKey(stackName);
    const { spy } = captureDeploy();

    const res = await request(app)
      .post('/api/blueprints/apply-local')
      .set('Authorization', `Bearer ${machineToken()}`)
      .send(applyBody(stackName, 44, { content: corrupt }));

    expect(res.status).toBe(500);
    expect(res.body.error).toMatch(/^"\.env" names a recipient this node holds a key for, but that key does not decrypt it\./);
    expect(spy).not.toHaveBeenCalled();
  });

  it('does not decrypt for another hub', async () => {
    const stackName = nextStack();
    await importKey(stackName, { hubInstanceId: HUB, blueprintId: 7 });
    const { spy } = captureDeploy();

    const res = await request(app)
      .post('/api/blueprints/apply-local')
      .set('Authorization', `Bearer ${machineToken()}`)
      .send(applyBody(stackName, 7, { hubInstanceId: 'some-other-hub' }));

    expect(res.status).toBe(422);
    expect(res.body.code).toBe('missing_key');
    expect(spy).not.toHaveBeenCalled();
  });

  it('never uses a Direct key left under the same stack name', async () => {
    const stackName = nextStack();
    await SopsIdentityStore.getInstance().importIdentity({ applicationId: stackName, stackName, identity: IDENTITY });
    const { spy } = captureDeploy();

    const res = await request(app)
      .post('/api/blueprints/apply-local')
      .set('Authorization', `Bearer ${machineToken()}`)
      .send(applyBody(stackName, 9));

    expect(res.status).toBe(422);
    expect(res.body.code).toBe('missing_key');
    expect(spy).not.toHaveBeenCalled();
  });

  it('refuses encrypted files that arrive without the hub identity', async () => {
    const stackName = nextStack();
    await importKey(stackName);
    const { spy } = captureDeploy();

    const res = await request(app)
      .post('/api/blueprints/apply-local')
      .set('Authorization', `Bearer ${machineToken()}`)
      .send(applyBody(stackName, 9, { hubInstanceId: '' }));

    expect(res.status).toBe(400);
    expect(spy).not.toHaveBeenCalled();
  });

  it('refuses a file the hub calls encrypted when its bytes are not an age document', async () => {
    const stackName = nextStack();
    await importKey(stackName);
    const { spy } = captureDeploy();

    const res = await request(app)
      .post('/api/blueprints/apply-local')
      .set('Authorization', `Bearer ${machineToken()}`)
      .send(applyBody(stackName, 9, { content: 'A=plain\n' }));

    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(spy).not.toHaveBeenCalled();
  });
});

describe('a failed node apply restores with the same keys', () => {
  it('passes the hub pin to the compensation, so restored ciphertext can be decrypted', async () => {
    const stackName = nextStack();
    await importKey(stackName);
    captureDeploy();
    await request(app).post('/api/blueprints/apply-local').set('Authorization', `Bearer ${machineToken()}`)
      .send(applyBody(stackName, 52)).expect(200);
    vi.restoreAllMocks();

    const { StackUpdateRecoveryService } = await import('../services/StackUpdateRecoveryService');
    const recovery = StackUpdateRecoveryService.getInstance();
    vi.spyOn(recovery, 'captureCandidate').mockResolvedValue({ id: 'rec-pin' } as never);
    vi.spyOn(recovery, 'markAcquired').mockReturnValue(true);
    vi.spyOn(recovery, 'handoff').mockReturnValue(true);
    vi.spyOn(recovery, 'markReconciling').mockReturnValue(true);
    const compensate = vi.spyOn(recovery, 'compensateWithCandidate').mockResolvedValue(true);
    vi.spyOn(ComposeService.prototype, 'deployStack').mockRejectedValue(new Error('compose up failed'));

    const res = await request(app).post('/api/blueprints/apply-local').set('Authorization', `Bearer ${machineToken()}`)
      .send({ ...applyBody(stackName, 52), captureRecovery: true });

    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(compensate).toHaveBeenCalledWith('rec-pin', expect.any(Function), undefined, { blueprintKeyPin: { hubInstanceId: HUB, blueprintId: 52 } });
  });
});

describe("the node's rollback route", () => {
  it("hands the hub's pin to the restore, and a user's request names none", async () => {
    const stackName = nextStack();
    await importKey(stackName);
    captureDeploy();
    await request(app).post('/api/blueprints/apply-local').set('Authorization', `Bearer ${machineToken()}`)
      .send(applyBody(stackName, 61)).expect(200);
    vi.restoreAllMocks();

    const { StackUpdateRecoveryService } = await import('../services/StackUpdateRecoveryService');
    const { PROXY_ROLE_HEADER } = await import('../services/license-headers');
    const { BLUEPRINT_KEY_PIN_HEADER, formatBlueprintKeyPinHeader } = await import('../helpers/blueprintKeyPin');
    const recovery = StackUpdateRecoveryService.getInstance();
    vi.spyOn(recovery, 'getCurrent').mockReturnValue({ id: 'rec-route', gitops_generation_id: null } as never);
    const compensate = vi.spyOn(recovery, 'compensateWithCandidateOutcome')
      .mockRejectedValue(new Error('restore stubbed'));
    const pinHeader = formatBlueprintKeyPinHeader({ hubInstanceId: HUB, blueprintId: 61 });

    await request(app).post(`/api/stacks/${stackName}/rollback`)
      .set('Authorization', `Bearer ${machineToken()}`)
      .set(PROXY_ROLE_HEADER, 'admin')
      .set(BLUEPRINT_KEY_PIN_HEADER, pinHeader);
    await request(app).post(`/api/stacks/${stackName}/rollback`)
      .set('Cookie', adminCookie)
      .set(BLUEPRINT_KEY_PIN_HEADER, pinHeader);

    expect(compensate).toHaveBeenCalledTimes(2);
    expect(compensate.mock.calls[0][3]).toEqual({ blueprintKeyPin: { hubInstanceId: HUB, blueprintId: 61 } });
    expect(compensate.mock.calls[1][3]).toEqual({ blueprintKeyPin: undefined });
  });
});

describe('key readiness probe', () => {
  it('answers only the held subset of the recipients asked about, on the hub hop only', async () => {
    const stackName = nextStack();
    await importKey(stackName, { hubInstanceId: HUB, blueprintId: 5 });
    const body = {
      stackName,
      blueprintId: 5,
      hubInstanceId: HUB,
      files: [{ path: '.env', recipients: [RECIPIENT, 'age1notheldnotheldnotheldnotheldnotheldnotheldnotheldnothe'] }],
    };

    const fromHub = await request(app).post('/api/blueprints/sops-readiness').set('Authorization', `Bearer ${machineToken()}`).send(body);
    expect(fromHub.status).toBe(200);
    expect(fromHub.body).toEqual({ contractVersion: 1, files: [{ path: '.env', held: [RECIPIENT] }] });

    const otherBlueprint = await request(app).post('/api/blueprints/sops-readiness')
      .set('Authorization', `Bearer ${machineToken()}`).send({ ...body, blueprintId: 6 });
    expect(otherBlueprint.body.files[0].held).toEqual([]);

    const fromBrowser = await request(app).post('/api/blueprints/sops-readiness').set('Cookie', adminCookie).send(body);
    expect(fromBrowser.status).toBe(403);
  });
});
