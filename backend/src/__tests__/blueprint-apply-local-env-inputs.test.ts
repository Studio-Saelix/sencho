/**
 * The node side of a Git-managed Blueprint rollout: `apply-local` writes the
 * environment files the hub sends, removes only files it delivered earlier and
 * that nobody edited since, and echoes exactly what it did, so the hub never
 * counts a target as deployed on inputs that did not arrive.
 *
 * Runs the real route and `applyLocalUnderLock`; only the Compose run is
 * stubbed. Values and keys are synthetic.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import { createHash } from 'crypto';
import fs, { promises as fsPromises } from 'fs';
import path from 'path';
import { execFileSync } from 'child_process';
import { setupTestDb, cleanupTestDb, loginAsTestAdmin, TEST_JWT_SECRET } from './helpers/setupTestDb';
import { directApplicationFixture } from './helpers/gitopsFixtures';

let tmpDir: string;
let app: import('express').Express;
let adminCookie: string;
let DatabaseService: typeof import('../services/DatabaseService').DatabaseService;
let ComposeService: typeof import('../services/ComposeService').ComposeService;
let GitOpsStore: typeof import('../services/gitops/store').GitOpsStore;
let GitOpsTransitions: typeof import('../services/gitops/transitions').GitOpsTransitions;
let GitOpsBindingService: typeof import('../services/gitops/binding').GitOpsBindingService;
let commitBlueprintCreate: typeof import('../services/gitops/blueprintProducers').commitBlueprintCreate;
let counter = 0;

beforeAll(async () => {
  tmpDir = await setupTestDb();
  ({ app } = await import('../index'));
  ({ DatabaseService } = await import('../services/DatabaseService'));
  ({ ComposeService } = await import('../services/ComposeService'));
  ({ GitOpsStore } = await import('../services/gitops/store'));
  ({ GitOpsTransitions } = await import('../services/gitops/transitions'));
  ({ GitOpsBindingService } = await import('../services/gitops/binding'));
  ({ commitBlueprintCreate } = await import('../services/gitops/blueprintProducers'));
  adminCookie = await loginAsTestAdmin(app);
});

afterAll(() => cleanupTestDb(tmpDir));

beforeEach(() => {
  vi.restoreAllMocks();
  GitOpsStore.resetForTests();
  GitOpsTransitions.resetForTests();
  GitOpsBindingService.resetForTests();
});

const sha256 = (value: string | Buffer): string => createHash('sha256').update(value).digest('hex');
const machineToken = (): string => jwt.sign({ scope: 'node_proxy' }, TEST_JWT_SECRET, { expiresIn: '1m' });
const composeDir = (): string => process.env.COMPOSE_DIR as string;

function converted(): { blueprint: import('../services/DatabaseService').Blueprint; applicationId: string } {
  counter += 1;
  const nodeId = DatabaseService.getInstance().getDb().prepare(
    `INSERT INTO nodes (name, type, mode, compose_dir, is_default, status, created_at)
     VALUES (?, 'local', 'proxy', '/tmp/compose', 0, 'online', ?)`,
  ).run(`bp-env-${counter}`, Date.now()).lastInsertRowid as number;
  const blueprint = commitBlueprintCreate({
    name: `bp-env-${counter}`,
    description: null,
    compose_content: 'services:\n  web:\n    image: nginx:1.27\n',
    selector: { type: 'nodes', ids: [nodeId] },
    drift_mode: 'suggest',
    classification: 'stateless',
    classification_reasons: [],
    enabled: true,
    created_by: 'tester',
  }, () => [nodeId]);
  const stackName = `env-src-${counter}`;
  const application = {
    ...directApplicationFixture(`app-${stackName}`, stackName),
    configured_repo_url: `https://github.com/example/${stackName}.git`,
  };
  GitOpsTransitions.getInstance().activateDirect({
    application,
    nodeId,
    envelope: { operationId: `op-${stackName}`, actor: 'tester', trigger: 'manual', at: Date.now() },
  });
  GitOpsBindingService.getInstance().convertInlineToGit({
    blueprintId: blueprint.id,
    applicationId: application.id,
    actor: 'tester',
  });
  return { blueprint: DatabaseService.getInstance().getBlueprint(blueprint.id)!, applicationId: application.id };
}

function envFile(rel: string, content: string, encryption = 'none') {
  return { path: rel, encryption, contentBase64: Buffer.from(content).toString('base64'), sha256: sha256(content) };
}

function marker(
  blueprint: import('../services/DatabaseService').Blueprint,
  applicationId: string,
  envInputs?: Array<{ path: string; sha256: string }>,
): string {
  return JSON.stringify({
    blueprintId: blueprint.id,
    revision: blueprint.revision,
    lastApplied: Date.now(),
    applicationId,
    ...(envInputs ? { envInputs } : {}),
  });
}

function stubDeploy() {
  return vi.spyOn(ComposeService.prototype, 'deployStack').mockResolvedValue({
    recoveryId: null,
    deployedGenerationId: null,
    gitopsOperationId: null,
  });
}

function applyBody(
  blueprint: import('../services/DatabaseService').Blueprint,
  applicationId: string,
  files: ReturnType<typeof envFile>[],
) {
  return {
    stackName: blueprint.name,
    composeContent: 'services:\n  web:\n    image: alpine:3.20\n',
    markerContent: marker(blueprint, applicationId, files.map((file) => ({ path: file.path, sha256: file.sha256 }))),
    allowGitManagedContent: true,
    envInputs: { contractVersion: 1, files },
  };
}

describe('apply-local environment inputs', () => {
  it('writes a plaintext .env owner-only and echoes what it wrote', async () => {
    const { blueprint, applicationId } = converted();
    const deploy = stubDeploy();
    const file = envFile('.env', 'DUMMY_DB_PASSWORD=dummy-db-pass\n');

    const res = await request(app)
      .post('/api/blueprints/apply-local')
      .set('Authorization', `Bearer ${machineToken()}`)
      .send(applyBody(blueprint, applicationId, [file]));

    expect(res.status).toBe(200);
    expect(res.body.envInputs).toEqual({
      contractVersion: 1,
      written: [{ path: '.env', sha256: file.sha256 }],
      removed: [],
      kept: [],
    });
    const abs = path.join(composeDir(), blueprint.name, '.env');
    expect(await fsPromises.readFile(abs, 'utf8')).toBe('DUMMY_DB_PASSWORD=dummy-db-pass\n');
    expect((await fsPromises.stat(abs)).mode & 0o777).toBe(0o600);
    expect(deploy).toHaveBeenCalled();
  });

  it('writes the env file before Compose runs', async () => {
    const { blueprint, applicationId } = converted();
    let seenAtDeploy: string | null = null;
    vi.spyOn(ComposeService.prototype, 'deployStack').mockImplementation(async () => {
      seenAtDeploy = await fsPromises.readFile(path.join(composeDir(), blueprint.name, 'nested', 'app.env'), 'utf8');
      return { recoveryId: null, deployedGenerationId: null, gitopsOperationId: null };
    });

    const res = await request(app)
      .post('/api/blueprints/apply-local')
      .set('Authorization', `Bearer ${machineToken()}`)
      .send(applyBody(blueprint, applicationId, [envFile('nested/app.env', 'A=1\n')]));

    expect(res.status).toBe(200);
    expect(seenAtDeploy).toBe('A=1\n');
  });

  it('accepts a full compose file plus capped env files, over the default body limit', async () => {
    const { blueprint, applicationId } = converted();
    stubDeploy();
    const body = applyBody(blueprint, applicationId, [
      envFile('a.env', `A=${'x'.repeat(60 * 1024)}\n`),
      envFile('b.env', `B=${'y'.repeat(60 * 1024)}\n`),
    ]);
    body.composeContent = `services:\n  web:\n    image: alpine:3.20\n# ${'z'.repeat(90 * 1024)}\n`;

    const res = await request(app)
      .post('/api/blueprints/apply-local')
      .set('Authorization', `Bearer ${machineToken()}`)
      .send(body);

    expect(res.status).toBe(200);
  });

  it('keeps the default limit on the neighbouring Blueprint routes', async () => {
    const big = { files: [], padding: 'x'.repeat(200 * 1024) };
    for (const route of ['/api/blueprints/apply-local/', '/api/blueprints/sops-readiness', '/api/blueprints']) {
      const res = await request(app)
        .post(route)
        .set('Authorization', `Bearer ${machineToken()}`)
        .send(big);
      expect(res.status, route).toBe(413);
    }
  });

  it('still refuses a body past the route limit', async () => {
    const { blueprint, applicationId } = converted();
    const body = applyBody(blueprint, applicationId, []);
    body.composeContent = 'x'.repeat(600 * 1024);

    const res = await request(app)
      .post('/api/blueprints/apply-local')
      .set('Authorization', `Bearer ${machineToken()}`)
      .send(body);

    expect(res.status).toBe(413);
  });

  it('refuses a SOPS backend the node cannot decrypt before writing anything or running Compose', async () => {
    const { blueprint, applicationId } = converted();
    const deploy = stubDeploy();

    const res = await request(app)
      .post('/api/blueprints/apply-local')
      .set('Authorization', `Bearer ${machineToken()}`)
      .send({ ...applyBody(blueprint, applicationId, [envFile('.env', 'A=ENC[AES256_GCM,data:x]\n', 'sops-unsupported')]), hubInstanceId: 'hub-1' });

    expect(res.status).toBe(422);
    expect(res.body.code).toBe('env_input_encrypted_unsupported');
    expect(deploy).not.toHaveBeenCalled();
    await expect(fsPromises.access(path.join(composeDir(), blueprint.name, '.env'))).rejects.toBeTruthy();
  });

  it('refuses env inputs from a browser session instead of ignoring them', async () => {
    const { blueprint, applicationId } = converted();
    const deploy = stubDeploy();

    const res = await request(app)
      .post('/api/blueprints/apply-local')
      .set('Cookie', adminCookie)
      .send(applyBody(blueprint, applicationId, [envFile('.env', 'A=1\n')]));

    expect(res.status).toBe(400);
    expect(deploy).not.toHaveBeenCalled();
  });

  it('refuses a body whose sha256 does not match the bytes', async () => {
    const { blueprint, applicationId } = converted();
    const deploy = stubDeploy();
    const file = { ...envFile('.env', 'A=1\n'), sha256: 'f'.repeat(64) };

    const res = await request(app)
      .post('/api/blueprints/apply-local')
      .set('Authorization', `Bearer ${machineToken()}`)
      .send(applyBody(blueprint, applicationId, [file]));

    expect(res.status).toBe(400);
    expect(deploy).not.toHaveBeenCalled();
  });

  it('refuses a marker that records different env inputs than the body carries', async () => {
    const { blueprint, applicationId } = converted();
    const deploy = stubDeploy();
    const body = applyBody(blueprint, applicationId, [envFile('.env', 'A=1\n')]);
    body.markerContent = marker(blueprint, applicationId, [{ path: '.env', sha256: 'e'.repeat(64) }]);

    const res = await request(app)
      .post('/api/blueprints/apply-local')
      .set('Authorization', `Bearer ${machineToken()}`)
      .send(body);

    expect(res.status).toBe(400);
    expect(deploy).not.toHaveBeenCalled();
  });

  it('removes a file it delivered earlier that is unchanged, and keeps an edited one', async () => {
    const { blueprint, applicationId } = converted();
    stubDeploy();
    const first = [envFile('.env', 'A=1\n'), envFile('old.env', 'B=2\n')];
    const firstRes = await request(app)
      .post('/api/blueprints/apply-local')
      .set('Authorization', `Bearer ${machineToken()}`)
      .send(applyBody(blueprint, applicationId, first));
    expect(firstRes.status).toBe(200);
    // The operator edits the delivered .env between rollouts.
    await fsPromises.writeFile(path.join(composeDir(), blueprint.name, '.env'), 'A=edited\n');

    const second = await request(app)
      .post('/api/blueprints/apply-local')
      .set('Authorization', `Bearer ${machineToken()}`)
      .send(applyBody(blueprint, applicationId, []));

    expect(second.status).toBe(200);
    expect(second.body.envInputs.removed).toEqual(['old.env']);
    expect(second.body.envInputs.kept).toEqual([{ path: '.env', reason: 'modified' }]);
    await expect(fsPromises.access(path.join(composeDir(), blueprint.name, 'old.env'))).rejects.toBeTruthy();
    expect(await fsPromises.readFile(path.join(composeDir(), blueprint.name, '.env'), 'utf8')).toBe('A=edited\n');
  });

  it('keeps a delivered path that is now a symlink rather than deleting through it', async () => {
    const { blueprint, applicationId } = converted();
    stubDeploy();
    const first = [envFile('old.env', 'B=2\n')];
    await request(app)
      .post('/api/blueprints/apply-local')
      .set('Authorization', `Bearer ${machineToken()}`)
      .send(applyBody(blueprint, applicationId, first))
      .expect(200);
    const stackDir = path.join(composeDir(), blueprint.name);
    await fsPromises.writeFile(path.join(stackDir, 'target.env'), 'B=2\n');
    await fsPromises.rm(path.join(stackDir, 'old.env'));
    await fsPromises.symlink(path.join(stackDir, 'target.env'), path.join(stackDir, 'old.env'));

    const second = await request(app)
      .post('/api/blueprints/apply-local')
      .set('Authorization', `Bearer ${machineToken()}`)
      .send(applyBody(blueprint, applicationId, []));

    expect(second.status).toBe(200);
    expect(second.body.envInputs.kept).toEqual([{ path: 'old.env', reason: 'not_regular' }]);
    expect(await fsPromises.readFile(path.join(stackDir, 'target.env'), 'utf8')).toBe('B=2\n');
  });

  it('keeps a link at a delivered path even when it points at the delivered bytes', async () => {
    const { blueprint, applicationId } = converted();
    stubDeploy();
    await applyWith(blueprint, applicationId, [envFile('.env', 'A=1\n')]).expect(200);
    const stackDir = path.join(composeDir(), blueprint.name);
    fs.writeFileSync(path.join(stackDir, 'same.env'), 'A=1\n');
    fs.rmSync(path.join(stackDir, '.env'));
    fs.symlinkSync('same.env', path.join(stackDir, '.env'));

    const res = await applyWith(blueprint, applicationId, []);

    expect(res.status).toBe(200);
    expect(res.body.envInputs.kept).toEqual([{ path: '.env', reason: 'not_regular' }]);
    expect(fs.lstatSync(path.join(stackDir, '.env')).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(path.join(stackDir, 'same.env'), 'utf8')).toBe('A=1\n');
  });

  it('never removes a file the Blueprint did not deliver', async () => {
    const { blueprint, applicationId } = converted();
    stubDeploy();
    await request(app)
      .post('/api/blueprints/apply-local')
      .set('Authorization', `Bearer ${machineToken()}`)
      .send(applyBody(blueprint, applicationId, []))
      .expect(200);
    const operatorFile = path.join(composeDir(), blueprint.name, 'operator.env');
    await fsPromises.writeFile(operatorFile, 'C=3\n');

    const res = await request(app)
      .post('/api/blueprints/apply-local')
      .set('Authorization', `Bearer ${machineToken()}`)
      .send(applyBody(blueprint, applicationId, []));

    expect(res.status).toBe(200);
    expect(res.body.envInputs.removed).toEqual([]);
    expect(await fsPromises.readFile(operatorFile, 'utf8')).toBe('C=3\n');
  });

  it('leaves files alone when the hub sends no env inputs at all', async () => {
    const { blueprint, applicationId } = converted();
    stubDeploy();
    await request(app)
      .post('/api/blueprints/apply-local')
      .set('Authorization', `Bearer ${machineToken()}`)
      .send(applyBody(blueprint, applicationId, [envFile('.env', 'A=1\n')]))
      .expect(200);

    const res = await request(app)
      .post('/api/blueprints/apply-local')
      .set('Authorization', `Bearer ${machineToken()}`)
      .send({
        stackName: blueprint.name,
        composeContent: 'services:\n  web:\n    image: alpine:3.20\n',
        markerContent: marker(blueprint, applicationId),
        allowGitManagedContent: true,
      });

    expect(res.status).toBe(200);
    expect(res.body.envInputs).toBeUndefined();
    expect(await fsPromises.readFile(path.join(composeDir(), blueprint.name, '.env'), 'utf8')).toBe('A=1\n');
  });

  function applyWith(blueprint: import('../services/DatabaseService').Blueprint, applicationId: string, files: ReturnType<typeof envFile>[]) {
    return request(app)
      .post('/api/blueprints/apply-local')
      .set('Authorization', `Bearer ${machineToken()}`)
      .send(applyBody(blueprint, applicationId, files));
  }

  function readMarker(stackName: string): { envInputs?: Array<{ path: string; sha256: string }> } {
    return JSON.parse(fs.readFileSync(path.join(composeDir(), stackName, '.blueprint.json'), 'utf8'));
  }

  it('puts the previous environment files back when the apply fails', async () => {
    const { blueprint, applicationId } = converted();
    stubDeploy();
    await applyWith(blueprint, applicationId, [envFile('.env', 'A=1\n'), envFile('old.env', 'B=2\n')]).expect(200);
    vi.restoreAllMocks();
    vi.spyOn(ComposeService.prototype, 'deployStack').mockRejectedValue(new Error('compose up failed'));

    const res = await applyWith(blueprint, applicationId, [envFile('.env', 'A=2\n')]);

    expect(res.status).toBe(500);
    const stackDir = path.join(composeDir(), blueprint.name);
    expect(fs.readFileSync(path.join(stackDir, '.env'), 'utf8')).toBe('A=1\n');
    expect(fs.readFileSync(path.join(stackDir, 'old.env'), 'utf8')).toBe('B=2\n');
  });

  it('removes a file the failed apply created', async () => {
    const { blueprint, applicationId } = converted();
    stubDeploy();
    await applyWith(blueprint, applicationId, []).expect(200);
    vi.restoreAllMocks();
    vi.spyOn(ComposeService.prototype, 'deployStack').mockRejectedValue(new Error('compose up failed'));

    await applyWith(blueprint, applicationId, [envFile('new.env', 'N=1\n')]);

    expect(fs.existsSync(path.join(composeDir(), blueprint.name, 'new.env'))).toBe(false);
  });

  it('puts back the files already written when a later write of the same apply fails', async () => {
    const { blueprint, applicationId } = converted();
    stubDeploy();
    await applyWith(blueprint, applicationId, [envFile('.env', 'A=1\n')]).expect(200);
    const stackDir = path.join(composeDir(), blueprint.name);
    // A regular file where the next apply needs a directory makes its second write fail.
    fs.writeFileSync(path.join(stackDir, 'sub'), 'not a directory\n');

    const res = await applyWith(blueprint, applicationId, [envFile('.env', 'A=2\n'), envFile('new.env', 'N=1\n'), envFile('sub/x.env', 'X=1\n')]);

    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(fs.readFileSync(path.join(stackDir, '.env'), 'utf8')).toBe('A=1\n');
    expect(fs.existsSync(path.join(stackDir, 'new.env'))).toBe(false);
  });

  it('puts back a file it wrote through a link inside the stack when a later write fails', async () => {
    const { blueprint, applicationId } = converted();
    stubDeploy();
    await applyWith(blueprint, applicationId, []).expect(200);
    const stackDir = path.join(composeDir(), blueprint.name);
    fs.writeFileSync(path.join(stackDir, 'shared.env'), 'S=orig\n');
    fs.symlinkSync('shared.env', path.join(stackDir, '.env'));
    fs.writeFileSync(path.join(stackDir, 'sub'), 'not a directory\n');

    const res = await applyWith(blueprint, applicationId, [envFile('.env', 'A=2\n'), envFile('sub/x.env', 'X=1\n')]);

    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(fs.lstatSync(path.join(stackDir, '.env')).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(path.join(stackDir, 'shared.env'), 'utf8')).toBe('S=orig\n');
  });

  it('restores the original bytes when two delivered paths are one file through a link', async () => {
    const { blueprint, applicationId } = converted();
    stubDeploy();
    await applyWith(blueprint, applicationId, []).expect(200);
    const stackDir = path.join(composeDir(), blueprint.name);
    fs.writeFileSync(path.join(stackDir, 'app.env'), 'ORIGINAL=1\n');
    fs.symlinkSync('app.env', path.join(stackDir, '.env'));
    // A regular file where the third delivery needs a directory makes it fail.
    fs.writeFileSync(path.join(stackDir, 'sub'), 'not a directory\n');

    const res = await applyWith(blueprint, applicationId, [
      envFile('.env', 'A=1\n'),
      envFile('app.env', 'B=1\n'),
      envFile('sub/x.env', 'X=1\n'),
    ]);

    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(fs.lstatSync(path.join(stackDir, '.env')).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(path.join(stackDir, 'app.env'), 'utf8')).toBe('ORIGINAL=1\n');
  });

  it('refuses a too large existing file before the apply changes anything', async () => {
    const { blueprint, applicationId } = converted();
    const deploy = stubDeploy();
    await applyWith(blueprint, applicationId, []).expect(200);
    const stackDir = path.join(composeDir(), blueprint.name);
    const big = `BIG=${'x'.repeat(70 * 1024)}\n`;
    fs.writeFileSync(path.join(stackDir, 'app.env'), big);
    fs.writeFileSync(path.join(stackDir, '.env'), 'ORIGINAL=1\n');
    const composeBefore = fs.readFileSync(path.join(stackDir, 'compose.yaml'));
    deploy.mockClear();
    const { FileSystemService } = await import('../services/FileSystemService');
    const { StackUpdateRecoveryService } = await import('../services/StackUpdateRecoveryService');
    const writes = vi.spyOn(FileSystemService.prototype, 'writeStackFile');
    const capture = vi.spyOn(StackUpdateRecoveryService.getInstance(), 'captureCandidate');

    const res = await request(app)
      .post('/api/blueprints/apply-local')
      .set('Authorization', `Bearer ${machineToken()}`)
      .send({ ...applyBody(blueprint, applicationId, [envFile('.env', 'A=1\n'), envFile('app.env', 'B=1\n')]), captureRecovery: true });

    expect(res.status).toBe(422);
    expect(res.body.code).toBe('env_input_restore_too_large');
    expect(res.body.error).toMatch(/"app\.env" on this node is larger than 64 KiB/);
    expect(fs.readFileSync(path.join(stackDir, 'app.env'), 'utf8')).toBe(big);
    expect(fs.readFileSync(path.join(stackDir, '.env'), 'utf8')).toBe('ORIGINAL=1\n');
    expect(fs.readFileSync(path.join(stackDir, 'compose.yaml'))).toEqual(composeBefore);
    expect(writes).not.toHaveBeenCalled();
    expect(capture).not.toHaveBeenCalled();
    expect(deploy).not.toHaveBeenCalled();
  });

  it('names the file behind a link when that file is the one too large, before the apply changes anything', async () => {
    const { blueprint, applicationId } = converted();
    const deploy = stubDeploy();
    await applyWith(blueprint, applicationId, []).expect(200);
    const stackDir = path.join(composeDir(), blueprint.name);
    const big = `BIG=${'x'.repeat(70 * 1024)}\n`;
    fs.writeFileSync(path.join(stackDir, 'big.env'), big);
    fs.symlinkSync('big.env', path.join(stackDir, '.env'));
    fs.writeFileSync(path.join(stackDir, 'app.env'), 'APP=1\n');
    const composeBefore = fs.readFileSync(path.join(stackDir, 'compose.yaml'));
    deploy.mockClear();
    const { FileSystemService } = await import('../services/FileSystemService');
    const { StackUpdateRecoveryService } = await import('../services/StackUpdateRecoveryService');
    const writes = vi.spyOn(FileSystemService.prototype, 'writeStackFile');
    const capture = vi.spyOn(StackUpdateRecoveryService.getInstance(), 'captureCandidate');

    const res = await request(app)
      .post('/api/blueprints/apply-local')
      .set('Authorization', `Bearer ${machineToken()}`)
      .send({ ...applyBody(blueprint, applicationId, [envFile('app.env', 'B=1\n'), envFile('.env', 'A=1\n')]), captureRecovery: true });

    expect(res.status).toBe(422);
    expect(res.body.code).toBe('env_input_restore_too_large');
    expect(res.body.error).toMatch(/"\.env" \(a link to "big\.env"\) on this node is larger than 64 KiB/);
    expect(fs.lstatSync(path.join(stackDir, '.env')).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(path.join(stackDir, 'big.env'), 'utf8')).toBe(big);
    expect(fs.readFileSync(path.join(stackDir, 'app.env'), 'utf8')).toBe('APP=1\n');
    expect(fs.readFileSync(path.join(stackDir, 'compose.yaml'))).toEqual(composeBefore);
    expect(writes).not.toHaveBeenCalled();
    expect(capture).not.toHaveBeenCalled();
    expect(deploy).not.toHaveBeenCalled();
  });

  it('keeps a previously delivered path that became a link out of the stack, as not a regular file', async () => {
    const { blueprint, applicationId } = converted();
    stubDeploy();
    await applyWith(blueprint, applicationId, [envFile('old.env', 'A=1\n')]).expect(200);
    const stackDir = path.join(composeDir(), blueprint.name);
    const outside = fs.mkdtempSync(path.join(tmpDir, 'outside-link-'));
    fs.writeFileSync(path.join(outside, 'elsewhere.env'), 'A=1\n');
    fs.rmSync(path.join(stackDir, 'old.env'));
    fs.symlinkSync(path.join(outside, 'elsewhere.env'), path.join(stackDir, 'old.env'));

    const res = await applyWith(blueprint, applicationId, []);

    expect(res.status).toBe(200);
    expect(res.body.envInputs.kept).toEqual([{ path: 'old.env', reason: 'not_regular' }]);
    expect(readMarker(blueprint.name).envInputs?.map((record) => record.path)).toEqual(['old.env']);
    expect(fs.lstatSync(path.join(stackDir, 'old.env')).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(path.join(outside, 'elsewhere.env'), 'utf8')).toBe('A=1\n');
  });

  it('keeps an edited file grown past the cap without trying to remove it', async () => {
    const { blueprint, applicationId } = converted();
    stubDeploy();
    await applyWith(blueprint, applicationId, [envFile('old.env', 'A=1\n')]).expect(200);
    const stackDir = path.join(composeDir(), blueprint.name);
    const grown = `A=${'y'.repeat(70 * 1024)}\n`;
    fs.writeFileSync(path.join(stackDir, 'old.env'), grown);
    const { FileSystemService } = await import('../services/FileSystemService');
    const remove = vi.spyOn(FileSystemService.prototype, 'removeDeliveredStackFile');

    const res = await applyWith(blueprint, applicationId, []);

    expect(res.status).toBe(200);
    expect(res.body.envInputs.kept).toEqual([{ path: 'old.env', reason: 'modified' }]);
    expect(remove).not.toHaveBeenCalled();
    expect(fs.readFileSync(path.join(stackDir, 'old.env'), 'utf8')).toBe(grown);
  });

  it('reports a delivered path that became a link to a large file as no longer a regular file', async () => {
    const { blueprint, applicationId } = converted();
    stubDeploy();
    await applyWith(blueprint, applicationId, [envFile('old.env', 'A=1\n')]).expect(200);
    const stackDir = path.join(composeDir(), blueprint.name);
    fs.writeFileSync(path.join(stackDir, 'big.env'), `B=${'z'.repeat(70 * 1024)}\n`);
    fs.rmSync(path.join(stackDir, 'old.env'));
    fs.symlinkSync('big.env', path.join(stackDir, 'old.env'));

    const res = await applyWith(blueprint, applicationId, []);

    expect(res.status).toBe(200);
    expect(res.body.envInputs.kept).toEqual([{ path: 'old.env', reason: 'not_regular' }]);
    expect(fs.lstatSync(path.join(stackDir, 'old.env')).isSymbolicLink()).toBe(true);
  });

  describe('a recovery point that cannot be recorded because a delivered file is gone', () => {
    const RENDER_ERROR = 'Sencho could not render the effective Compose model. Check the compose and env files for a YAML syntax error, an unresolved include or merge, or a required variable with no value.';
    // `.env` is read only for interpolation; `app.env` is a required env_file.
    const READS_APP_ENV = 'services:\n  web:\n    image: alpine:3.20\n    environment:\n      V: ${V:-default}\n    env_file: app.env\n';
    const REMEDY = /Nothing was changed on this node\. Put the file back on the node and resume the rollout, or remove the stack folder on the node \(with anything else in it\) and push a new commit to the source\.$/;

    async function applyAfterCaptureFails(
      prepare: (stackDir: string) => void,
      opts: { firstCompose?: string; secondFiles?: Array<[string, string]> } = {},
    ) {
      const { blueprint, applicationId } = converted();
      stubDeploy();
      await request(app)
        .post('/api/blueprints/apply-local')
        .set('Authorization', `Bearer ${machineToken()}`)
        .send({ ...applyBody(blueprint, applicationId, [envFile('.env', 'A=1\n'), envFile('app.env', 'B=1\n')]), composeContent: opts.firstCompose ?? READS_APP_ENV })
        .expect(200);
      vi.restoreAllMocks();
      const stackDir = path.join(composeDir(), blueprint.name);
      prepare(stackDir);
      const composeBefore = fs.readFileSync(path.join(stackDir, 'compose.yaml'));
      const { StackUpdateRecoveryService } = await import('../services/StackUpdateRecoveryService');
      // The capture renders the stack as it stands; its render error is all it
      // says. (Which shapes make Compose fail is pinned by the unit tests of
      // the check below, against what `docker compose config` does.)
      const capture = vi.spyOn(StackUpdateRecoveryService.getInstance(), 'captureCandidate').mockRejectedValue(new Error(RENDER_ERROR));
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const deploy = stubDeploy();
      const second = (opts.secondFiles ?? [['.env', 'A=2\n'], ['app.env', 'B=2\n']]).map(([rel, content]) => envFile(rel, content));
      const res = await request(app)
        .post('/api/blueprints/apply-local')
        .set('Authorization', `Bearer ${machineToken()}`)
        .send({ ...applyBody(blueprint, applicationId, second), captureRecovery: true });
      expect(capture).toHaveBeenCalledTimes(1);
      expect(deploy).not.toHaveBeenCalled();
      // Nothing was written: the compose is the one before.
      expect(fs.readFileSync(path.join(composeDir(), blueprint.name, 'compose.yaml'))).toEqual(composeBefore);
      // The capture's own error is logged, whatever the answer says.
      expect(warn.mock.calls.some((call) => call.join(' ').includes(RENDER_ERROR))).toBe(true);
      return { res, stackDir };
    }

    it('names a required env_file that is gone, and how to recover, instead of the render error', async () => {
      const { res, stackDir } = await applyAfterCaptureFails((dir) => fs.rmSync(path.join(dir, 'app.env')));
      expect(res.status).toBe(500);
      expect(res.body.error).toMatch(/^"app\.env", which an earlier rollout delivered and the compose requires as an env_file, is not in the stack on this node, so Compose cannot read the stack/);
      expect(res.body.error).toMatch(REMEDY);
      expect(fs.existsSync(path.join(stackDir, 'app.env'))).toBe(false);
    });

    it('says the file is no longer a regular file when a directory took its place', async () => {
      const { res } = await applyAfterCaptureFails((dir) => {
        fs.rmSync(path.join(dir, 'app.env'));
        fs.mkdirSync(path.join(dir, 'app.env'));
      });
      expect(res.body.error).toMatch(/^"app\.env", which an earlier rollout delivered and the compose requires as an env_file, is no longer a regular file in the stack on this node/);
    });

    it('says the file is a link to nothing when a dangling link took its place', async () => {
      // This apply no longer delivers app.env, so only the capture reads it.
      const { res } = await applyAfterCaptureFails((dir) => {
        fs.rmSync(path.join(dir, 'app.env'));
        fs.symlinkSync('nowhere.env', path.join(dir, 'app.env'));
      }, { secondFiles: [['.env', 'A=2\n']] });
      expect(res.body.error).toMatch(/^"app\.env", which an earlier rollout delivered and the compose requires as an env_file, is a link to nothing in the stack on this node/);
      expect(res.body.error).toMatch(REMEDY);
    });

    it('keeps the capture\'s own error when the gone file is read only for interpolation', async () => {
      // Compose renders without a .env no env_file names, so it is not the cause.
      const { res } = await applyAfterCaptureFails((dir) => fs.rmSync(path.join(dir, '.env')));
      expect(res.body.error).toBe(RENDER_ERROR);
    });

    it('keeps the capture\'s own error when the gone file is an optional env_file', async () => {
      const { res } = await applyAfterCaptureFails(
        (dir) => fs.rmSync(path.join(dir, 'app.env')),
        { firstCompose: 'services:\n  web:\n    image: alpine:3.20\n    env_file:\n      - path: app.env\n        required: false\n' },
      );
      expect(res.body.error).toBe(RENDER_ERROR);
    });

    it('keeps the capture\'s own error when the required env_file is a link to a readable file', async () => {
      const { res } = await applyAfterCaptureFails((dir) => {
        fs.renameSync(path.join(dir, 'app.env'), path.join(dir, 'real.env'));
        fs.symlinkSync('real.env', path.join(dir, 'app.env'));
      }, { secondFiles: [['.env', 'A=2\n']] });
      expect(res.body.error).toBe(RENDER_ERROR);
    });

    it('keeps the capture\'s own error when the gone file is one the stack\'s compose no longer reads', async () => {
      const { res } = await applyAfterCaptureFails(
        (dir) => fs.rmSync(path.join(dir, 'app.env')),
        { firstCompose: 'services:\n  web:\n    image: alpine:3.20\n' },
      );
      expect(res.body.error).toBe(RENDER_ERROR);
    });

    it('never looks at a path the marker records outside the stack', async () => {
      let statTargets: () => string[] = () => [];
      let outside = '';
      const { res } = await applyAfterCaptureFails((dir) => {
        // A marker edited on the node names a file beside the stack folder.
        outside = path.join(path.dirname(dir), 'outside.env');
        fs.writeFileSync(outside, 'OUT=1\n');
        const markerPath = path.join(dir, '.blueprint.json');
        const marker = JSON.parse(fs.readFileSync(markerPath, 'utf8'));
        // First, so it is reached before the file that is gone.
        marker.envInputs = [{ path: '../outside.env', sha256: sha256('OUT=1\n') }, ...marker.envInputs];
        fs.writeFileSync(markerPath, JSON.stringify(marker));
        fs.rmSync(path.join(dir, 'app.env'));
        const stat = vi.spyOn(fs.promises, 'stat');
        statTargets = () => stat.mock.calls.map((call) => path.resolve(String(call[0])));
      });
      // The file inside the stack is still named; the one outside is never statted.
      expect(res.body.error).toMatch(/^"app\.env", which an earlier rollout delivered/);
      expect(statTargets()).not.toContain(outside);
    });

    it('keeps the capture\'s own error when every delivered file is still there', async () => {
      const { res } = await applyAfterCaptureFails(() => undefined);
      expect(res.status).toBe(500);
      expect(res.body.error).toBe(RENDER_ERROR);
    });

    it('keeps the capture\'s own error, and logs why, when the files cannot be looked at', async () => {
      const compose = 'services:\n  web:\n    image: alpine:3.20\n    env_file: conf/app.env\n';
      const { blueprint, applicationId } = converted();
      stubDeploy();
      await request(app)
        .post('/api/blueprints/apply-local')
        .set('Authorization', `Bearer ${machineToken()}`)
        .send({ ...applyBody(blueprint, applicationId, [envFile('conf/app.env', 'B=1\n')]), composeContent: compose })
        .expect(200);
      vi.restoreAllMocks();
      const confDir = path.join(composeDir(), blueprint.name, 'conf');
      const { StackUpdateRecoveryService } = await import('../services/StackUpdateRecoveryService');
      vi.spyOn(StackUpdateRecoveryService.getInstance(), 'captureCandidate').mockRejectedValue(new Error(RENDER_ERROR));
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      stubDeploy();
      // A folder nobody may search: looking for the file fails with EACCES.
      fs.chmodSync(confDir, 0o000);
      try {
        const res = await request(app)
          .post('/api/blueprints/apply-local')
          .set('Authorization', `Bearer ${machineToken()}`)
          .send({ ...applyBody(blueprint, applicationId, []), captureRecovery: true });
        expect(res.body.error).toBe(RENDER_ERROR);
        expect(warn.mock.calls.some((call) => call.join(' ').includes('Could not check the delivered environment files'))).toBe(true);
      } finally {
        fs.chmodSync(confDir, 0o755);
      }
    });
  });

  describe('a delivered path that is a link out of the stack or to nothing', () => {
    it.each([
      ['a link to nothing', (dir: string) => fs.symlinkSync('nowhere.env', path.join(dir, 'app.env'))],
      ['a link out of the stack', (dir: string) => {
        const outside = fs.mkdtempSync(path.join(tmpDir, 'outside-link-'));
        fs.writeFileSync(path.join(outside, 'app.env'), 'OUT=1\n');
        fs.symlinkSync(path.join(outside, 'app.env'), path.join(dir, 'app.env'));
      }],
    ])('names the file and how to clear %s, before the apply changes anything', async (_name, place) => {
      const { blueprint, applicationId } = converted();
      stubDeploy();
      await applyWith(blueprint, applicationId, [envFile('.env', 'A=1\n')]).expect(200);
      vi.restoreAllMocks();
      const stackDir = path.join(composeDir(), blueprint.name);
      place(stackDir);
      const composeBefore = fs.readFileSync(path.join(stackDir, 'compose.yaml'));
      const { StackUpdateRecoveryService } = await import('../services/StackUpdateRecoveryService');
      const capture = vi.spyOn(StackUpdateRecoveryService.getInstance(), 'captureCandidate');
      const deploy = stubDeploy();

      const res = await request(app)
        .post('/api/blueprints/apply-local')
        .set('Authorization', `Bearer ${machineToken()}`)
        .send({ ...applyBody(blueprint, applicationId, [envFile('.env', 'A=2\n'), envFile('app.env', 'B=2\n')]), captureRecovery: true });

      expect(res.status).toBe(500);
      expect(res.body.error).toBe('"app.env", which this rollout delivers, is a link on this node that leads out of the stack or to nothing, so the rollout cannot keep a copy of it to put back if the apply fails. Nothing was changed on this node. Replace the link with a regular file, then resume the rollout.');
      expect(capture).not.toHaveBeenCalled();
      expect(deploy).not.toHaveBeenCalled();
      expect(fs.readFileSync(path.join(stackDir, 'compose.yaml'))).toEqual(composeBefore);
      expect(fs.readFileSync(path.join(stackDir, '.env'), 'utf8')).toBe('A=1\n');
    });
  });

  it('puts the files back when the recovery point cannot restore them', async () => {
    const { blueprint, applicationId } = converted();
    stubDeploy();
    await applyWith(blueprint, applicationId, [envFile('.env', 'A=1\n')]).expect(200);
    vi.restoreAllMocks();
    const { StackUpdateRecoveryService } = await import('../services/StackUpdateRecoveryService');
    const recovery = StackUpdateRecoveryService.getInstance();
    vi.spyOn(recovery, 'captureCandidate').mockResolvedValue({ id: 'rec-undo' } as never);
    vi.spyOn(recovery, 'markAcquired').mockReturnValue(true);
    vi.spyOn(recovery, 'handoff').mockReturnValue(true);
    vi.spyOn(recovery, 'markReconciling').mockReturnValue(true);
    vi.spyOn(recovery, 'compensateWithCandidate').mockResolvedValue(false);
    vi.spyOn(ComposeService.prototype, 'deployStack').mockRejectedValue(new Error('compose up failed'));

    const res = await request(app)
      .post('/api/blueprints/apply-local')
      .set('Authorization', `Bearer ${machineToken()}`)
      .send({ ...applyBody(blueprint, applicationId, [envFile('.env', 'A=2\n')]), captureRecovery: true });

    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(fs.readFileSync(path.join(composeDir(), blueprint.name, '.env'), 'utf8')).toBe('A=1\n');
  });

  it('leaves a kept file exactly as the operator left it when the apply fails', async () => {
    const { blueprint, applicationId } = converted();
    stubDeploy();
    await applyWith(blueprint, applicationId, [envFile('edited.env', 'E=1\n')]).expect(200);
    const editedPath = path.join(composeDir(), blueprint.name, 'edited.env');
    fs.writeFileSync(editedPath, 'E=mine\n');
    fs.chmodSync(editedPath, 0o644);
    vi.restoreAllMocks();
    vi.spyOn(ComposeService.prototype, 'deployStack').mockRejectedValue(new Error('compose up failed'));

    await applyWith(blueprint, applicationId, [envFile('.env', 'A=1\n')]);

    expect(fs.readFileSync(editedPath, 'utf8')).toBe('E=mine\n');
    expect(fs.statSync(editedPath).mode & 0o777).toBe(0o644);
  });

  it('keeps marker fields this node does not know when it records the delivered files', async () => {
    const { blueprint, applicationId } = converted();
    stubDeploy();
    const body = applyBody(blueprint, applicationId, [envFile('.env', 'A=1\n')]);
    body.markerContent = JSON.stringify({ ...JSON.parse(body.markerContent), laterHubField: { kept: true } });

    await request(app).post('/api/blueprints/apply-local').set('Authorization', `Bearer ${machineToken()}`).send(body).expect(200);

    const written = readMarker(blueprint.name) as Record<string, unknown>;
    expect(written.laterHubField).toEqual({ kept: true });
    expect(written.envInputs).toEqual([{ path: '.env', sha256: envFile('.env', 'A=1\n').sha256 }]);
  });

  it('keeps reporting an edited file on every apply until it is gone', async () => {
    const { blueprint, applicationId } = converted();
    stubDeploy();
    await applyWith(blueprint, applicationId, [envFile('.env', 'A=1\n')]).expect(200);
    const envPath = path.join(composeDir(), blueprint.name, '.env');
    fs.writeFileSync(envPath, 'A=edited\n');

    const second = await applyWith(blueprint, applicationId, []);
    expect(second.body.envInputs.kept).toEqual([{ path: '.env', reason: 'modified' }]);
    const third = await applyWith(blueprint, applicationId, []);
    expect(third.body.envInputs.kept).toEqual([{ path: '.env', reason: 'modified' }]);

    fs.rmSync(envPath);
    const fourth = await applyWith(blueprint, applicationId, []);
    expect(fourth.body.envInputs.kept).toEqual([]);
    expect(readMarker(blueprint.name).envInputs ?? []).toEqual([]);
  });

  it('keeps the delivered list when an apply carries no environment contract, so a later rollout can still remove them', async () => {
    const { blueprint, applicationId } = converted();
    stubDeploy();
    const env = envFile('.env', 'A=1\n');
    await applyWith(blueprint, applicationId, [env]).expect(200);

    await request(app)
      .post('/api/blueprints/apply-local')
      .set('Authorization', `Bearer ${machineToken()}`)
      .send({
        stackName: blueprint.name,
        composeContent: 'services:\n  web:\n    image: alpine:3.20\n',
        markerContent: marker(blueprint, applicationId),
        allowGitManagedContent: true,
      })
      .expect(200);
    expect(readMarker(blueprint.name).envInputs).toEqual([{ path: '.env', sha256: env.sha256 }]);

    const dropped = await applyWith(blueprint, applicationId, []);
    expect(dropped.body.envInputs.removed).toEqual(['.env']);
  });

  it.each([
    ['a parent segment', '../escape.env', 'invalid_path'],
    ['an absolute path', '/etc/escape.env', 'invalid_path'],
  ])('keeps a recorded path with %s instead of removing through it', async (_label, recorded, reason) => {
    const { blueprint, applicationId } = converted();
    stubDeploy();
    await applyWith(blueprint, applicationId, []).expect(200);
    const markerPath = path.join(composeDir(), blueprint.name, '.blueprint.json');
    const current = JSON.parse(fs.readFileSync(markerPath, 'utf8'));
    fs.writeFileSync(markerPath, JSON.stringify({ ...current, envInputs: [{ path: recorded, sha256: 'a'.repeat(64) }] }));

    const res = await applyWith(blueprint, applicationId, []);

    expect(res.status).toBe(200);
    expect(res.body.envInputs.kept).toEqual([{ path: recorded, reason }]);
  });

  it('keeps a recorded path that is now a directory', async () => {
    const { blueprint, applicationId } = converted();
    stubDeploy();
    await applyWith(blueprint, applicationId, [envFile('d.env', 'A=1\n')]).expect(200);
    const target = path.join(composeDir(), blueprint.name, 'd.env');
    fs.rmSync(target);
    fs.mkdirSync(target);

    const res = await applyWith(blueprint, applicationId, []);

    expect(res.body.envInputs.kept).toEqual([{ path: 'd.env', reason: 'not_regular' }]);
    expect(fs.statSync(target).isDirectory()).toBe(true);
  });

  it('keeps a recorded path whose parent directory now links outside the stack', async () => {
    const { blueprint, applicationId } = converted();
    stubDeploy();
    await applyWith(blueprint, applicationId, [envFile('sub/x.env', 'A=1\n')]).expect(200);
    const stackDir = path.join(composeDir(), blueprint.name);
    const outside = fs.mkdtempSync(path.join(tmpDir, 'outside-'));
    fs.writeFileSync(path.join(outside, 'x.env'), 'A=1\n');
    fs.rmSync(path.join(stackDir, 'sub'), { recursive: true });
    fs.symlinkSync(outside, path.join(stackDir, 'sub'));

    const res = await applyWith(blueprint, applicationId, []);

    expect(res.body.envInputs.kept).toEqual([{ path: 'sub/x.env', reason: 'invalid_path' }]);
    expect(fs.existsSync(path.join(outside, 'x.env'))).toBe(true);
    // Reported once, then dropped from the removal authority: a later apply
    // must never try to remove through that link again.
    expect(readMarker(blueprint.name).envInputs ?? []).toEqual([]);
  });
});

describe('a drift repair needs the delivered files already in the stack', () => {
  function repairBody(blueprint: import('../services/DatabaseService').Blueprint, applicationId: string, requireEnvInputs: unknown) {
    return {
      stackName: blueprint.name,
      composeContent: 'services:\n  web:\n    image: alpine:3.21\n',
      markerContent: marker(blueprint, applicationId),
      allowGitManagedContent: true,
      requireEnvInputs,
    };
  }

  async function delivered(): Promise<{ blueprint: import('../services/DatabaseService').Blueprint; applicationId: string; stackDir: string }> {
    const { blueprint, applicationId } = converted();
    stubDeploy();
    await request(app)
      .post('/api/blueprints/apply-local')
      .set('Authorization', `Bearer ${machineToken()}`)
      .send(applyBody(blueprint, applicationId, [envFile('.env', 'A=1\n'), envFile('conf/app.env', 'B=2\n')]))
      .expect(200);
    vi.restoreAllMocks();
    return { blueprint, applicationId, stackDir: path.join(composeDir(), blueprint.name) };
  }

  it('refuses, creating nothing, when the stack directory is gone', async () => {
    const { blueprint, applicationId, stackDir } = await delivered();
    fs.rmSync(stackDir, { recursive: true });
    const deploy = stubDeploy();

    const res = await request(app)
      .post('/api/blueprints/apply-local')
      .set('Authorization', `Bearer ${machineToken()}`)
      .send(repairBody(blueprint, applicationId, ['.env', 'conf/app.env']));

    expect(res.status).toBe(409);
    expect(res.body.code).toBe('env_inputs_absent');
    expect(fs.existsSync(stackDir)).toBe(false);
    expect(deploy).not.toHaveBeenCalled();
  });

  it('refuses, changing nothing, when one delivered file was removed', async () => {
    const { blueprint, applicationId, stackDir } = await delivered();
    fs.rmSync(path.join(stackDir, 'conf/app.env'));
    const composeBefore = fs.readFileSync(path.join(stackDir, 'compose.yaml'), 'utf8');
    const deploy = stubDeploy();

    const res = await request(app)
      .post('/api/blueprints/apply-local')
      .set('Authorization', `Bearer ${machineToken()}`)
      .send(repairBody(blueprint, applicationId, ['.env', 'conf/app.env']));

    expect(res.status).toBe(409);
    expect(res.body.code).toBe('env_inputs_absent');
    expect(res.body.error).toContain('conf/app.env');
    expect(fs.readFileSync(path.join(stackDir, 'compose.yaml'), 'utf8')).toBe(composeBefore);
    expect(deploy).not.toHaveBeenCalled();
  });

  it('repairs as before when the files are there, and leaves them as they are', async () => {
    const { blueprint, applicationId, stackDir } = await delivered();
    const deploy = stubDeploy();

    const res = await request(app)
      .post('/api/blueprints/apply-local')
      .set('Authorization', `Bearer ${machineToken()}`)
      .send(repairBody(blueprint, applicationId, ['.env', 'conf/app.env']));

    expect(res.status).toBe(200);
    expect(deploy).toHaveBeenCalledTimes(1);
    expect(fs.readFileSync(path.join(stackDir, 'conf/app.env'), 'utf8')).toBe('B=2\n');
    expect(fs.readFileSync(path.join(stackDir, 'compose.yaml'), 'utf8')).toContain('alpine:3.21');
  });

  it('refuses the field off the machine hop, beside delivered files, or with a path that is not plain', async () => {
    const { blueprint, applicationId } = await delivered();
    const fromBrowser = await request(app)
      .post('/api/blueprints/apply-local')
      .set('Cookie', adminCookie)
      .send(repairBody(blueprint, applicationId, ['.env']));
    expect(fromBrowser.status).toBe(400);
    for (const bad of [[], ['../x.env'], ['./.env'], ['compose.yaml'], [7], '.env']) {
      const res = await request(app)
        .post('/api/blueprints/apply-local')
        .set('Authorization', `Bearer ${machineToken()}`)
        .send(repairBody(blueprint, applicationId, bad));
      expect(res.status, JSON.stringify(bad)).toBe(400);
    }
    // A marker that names no application is not a Git-managed repair.
    const unbound = JSON.parse(marker(blueprint, applicationId)) as { applicationId?: string };
    delete unbound.applicationId;
    const withoutApplication = await request(app)
      .post('/api/blueprints/apply-local')
      .set('Authorization', `Bearer ${machineToken()}`)
      .send({ ...repairBody(blueprint, applicationId, ['.env']), markerContent: JSON.stringify(unbound) });
    expect(withoutApplication.status).toBe(400);
    const withDelivery = await request(app)
      .post('/api/blueprints/apply-local')
      .set('Authorization', `Bearer ${machineToken()}`)
      .send({ ...applyBody(blueprint, applicationId, [envFile('.env', 'A=1\n')]), requireEnvInputs: ['.env'] });
    expect(withDelivery.status).toBe(400);
  });

  it('answers the hub\'s presence question by path only, with the check the lease applies', async () => {
    const { blueprint, stackDir } = await delivered();
    const ask = (paths: unknown) => request(app)
      .post('/api/blueprints/env-inputs-presence')
      .set('Authorization', `Bearer ${machineToken()}`)
      .send({ stackName: blueprint.name, paths });

    const present = await ask(['.env', 'conf/app.env']);
    expect(present.status).toBe(200);
    expect(present.body).toEqual({ contractVersion: 1, missing: null });

    const shapes: Array<[string, () => void, 'absent' | 'not_regular']> = [
      ['removed', () => undefined, 'absent'],
      ['a directory', () => fs.mkdirSync(path.join(stackDir, 'conf/app.env')), 'not_regular'],
      ['a dangling link', () => fs.symlinkSync(path.join(stackDir, 'gone.env'), path.join(stackDir, 'conf/app.env')), 'not_regular'],
      ['a FIFO', () => execFileSync('mkfifo', [path.join(stackDir, 'conf/app.env')]), 'not_regular'],
      ['under a linked directory', () => {
        const outside = fs.mkdtempSync(path.join(tmpDir, 'conf-out-'));
        fs.writeFileSync(path.join(outside, 'app.env'), 'B=2\n');
        fs.rmSync(path.join(stackDir, 'conf'), { recursive: true });
        fs.symlinkSync(outside, path.join(stackDir, 'conf'));
      }, 'not_regular'],
    ];
    for (const [name, make, state] of shapes) {
      fs.rmSync(path.join(stackDir, 'conf'), { recursive: true, force: true });
      fs.mkdirSync(path.join(stackDir, 'conf'), { recursive: true });
      make();
      const res = await ask(['.env', 'conf/app.env']);
      expect(res.status, name).toBe(200);
      expect(res.body.missing, name).toEqual({ path: 'conf/app.env', state });
      expect(JSON.stringify(res.body), name).not.toContain('B=2');

      // The lease check on the apply refuses the same shape.
      const deploy = stubDeploy();
      const repair = await request(app)
        .post('/api/blueprints/apply-local')
        .set('Authorization', `Bearer ${machineToken()}`)
        .send(repairBody(blueprint, (JSON.parse(fs.readFileSync(path.join(stackDir, '.blueprint.json'), 'utf8')) as { applicationId: string }).applicationId, ['.env', 'conf/app.env']));
      expect(repair.status, name).toBe(409);
      expect(repair.body.code, name).toBe('env_inputs_absent');
      expect(deploy, name).not.toHaveBeenCalled();
      vi.restoreAllMocks();
    }

    fs.rmSync(stackDir, { recursive: true, force: true });
    expect((await ask(['.env'])).body.missing).toEqual({ path: '.env', state: 'absent' });
  });

  it('reads a same-named stack no Blueprint owns as a name conflict before it checks the files', async () => {
    const { blueprint, applicationId } = converted();
    const stackDir = path.join(composeDir(), blueprint.name);
    fs.mkdirSync(stackDir, { recursive: true });
    fs.writeFileSync(path.join(stackDir, 'compose.yaml'), 'services: {}\n');
    const deploy = stubDeploy();

    const res = await request(app)
      .post('/api/blueprints/apply-local')
      .set('Authorization', `Bearer ${machineToken()}`)
      .send(repairBody(blueprint, applicationId, ['.env']));

    expect(res.status).toBe(409);
    expect(res.body.code).toBe('name_conflict');
    expect(deploy).not.toHaveBeenCalled();
  });

  it('takes as many required files as a rollout can deliver, and one cap for both', async () => {
    const { blueprint, applicationId } = await delivered();
    const { ENV_INPUT_FILE_COUNT_CAP, ENV_INPUT_PRESENCE_BATCH, parseEnvInputsBody } = await import('../services/gitops/blueprintEnvInputs');
    const many = (n: number) => Array.from({ length: n }, (_, i) => `conf/f${i}.env`);

    // Past 64 files the repair still reaches the lease check (and is refused there for the missing files).
    const sixtyFive = await request(app).post('/api/blueprints/apply-local')
      .set('Authorization', `Bearer ${machineToken()}`)
      .send(repairBody(blueprint, applicationId, many(65)));
    expect(sixtyFive.status).toBe(409);
    expect(sixtyFive.body.code).toBe('env_inputs_absent');
    const atCap = await request(app).post('/api/blueprints/apply-local')
      .set('Authorization', `Bearer ${machineToken()}`)
      .send(repairBody(blueprint, applicationId, many(ENV_INPUT_FILE_COUNT_CAP)));
    expect(atCap.body.code).toBe('env_inputs_absent');
    const overCap = await request(app).post('/api/blueprints/apply-local')
      .set('Authorization', `Bearer ${machineToken()}`)
      .send(repairBody(blueprint, applicationId, many(ENV_INPUT_FILE_COUNT_CAP + 1)));
    expect(overCap.status).toBe(400);

    // A delivery is capped at the same count.
    const files = many(ENV_INPUT_FILE_COUNT_CAP + 1).map((rel) => envFile(rel, ''));
    expect(parseEnvInputsBody({ contractVersion: 1, files })).toEqual({ ok: false, error: 'envInputs names too many files' });
    expect(parseEnvInputsBody({ contractVersion: 1, files: files.slice(1) }).ok).toBe(true);

    // The presence question takes one batch; the hub splits a longer list.
    const ask = (n: number) => request(app).post('/api/blueprints/env-inputs-presence')
      .set('Authorization', `Bearer ${machineToken()}`)
      .send({ stackName: blueprint.name, paths: many(n) });
    expect((await ask(ENV_INPUT_PRESENCE_BATCH)).status).toBe(200);
    expect((await ask(ENV_INPUT_PRESENCE_BATCH + 1)).status).toBe(400);
  });

  it('answers the hub\'s role-free presence call as a viewer reading the stack, never as a background admin call', async () => {
    const { blueprint } = await delivered();
    const permissions = await import('../middleware/permissions');
    const asked: Array<{ role: unknown; background: unknown; action: string; stack: unknown }> = [];
    const real = permissions.requirePermission;
    const watch = vi.spyOn(permissions, 'requirePermission').mockImplementation((req, res, action, type, id, nodeId) => {
      if (req.path.endsWith('/env-inputs-presence')) {
        asked.push({ role: req.user?.role, background: req.hubBackgroundCall, action, stack: id });
      }
      return real(req, res, action, type, id, nodeId);
    });
    try {
      const res = await request(app)
        .post('/api/blueprints/env-inputs-presence')
        .set('Authorization', `Bearer ${machineToken()}`)
        .send({ stackName: blueprint.name, paths: ['.env'] });
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ contractVersion: 1, missing: null });
    } finally {
      watch.mockRestore();
    }
    expect(asked).toEqual([{ role: 'viewer', background: false, action: 'stack:read', stack: blueprint.name }]);
  });

  it('answers the presence question to the hub only, and only for plain paths', async () => {
    const { blueprint } = await delivered();
    const fromBrowser = await request(app).post('/api/blueprints/env-inputs-presence').set('Cookie', adminCookie)
      .send({ stackName: blueprint.name, paths: ['.env'] });
    expect(fromBrowser.status).toBe(403);
    for (const bad of [[], ['../x.env'], ['compose.yaml'], '.env']) {
      const res = await request(app).post('/api/blueprints/env-inputs-presence')
        .set('Authorization', `Bearer ${machineToken()}`)
        .send({ stackName: blueprint.name, paths: bad });
      expect(res.status, JSON.stringify(bad)).toBe(400);
    }
  });

});
