/**
 * Rolling a stack back when its files are reached through links.
 *
 * Driven through the real rollback route and the real file service, on a compose
 * folder on disk. Only the Compose run is stubbed. Every refusal is checked
 * against a listing of the whole compose folder taken before the request, so a
 * partly written stack cannot pass.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { randomUUID } from 'crypto';
import fs from 'fs';
import path from 'path';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { setupTestDb, cleanupTestDb, loginAsTestAdmin } from './helpers/setupTestDb';

const { mockDeployStack, mockComposeUp } = vi.hoisted(() => ({
  mockDeployStack: vi.fn(),
  mockComposeUp: vi.fn(),
}));

vi.mock('../services/ComposeService', async () => {
  const actual = await vi.importActual<typeof import('../services/ComposeService')>('../services/ComposeService');
  return {
    ...actual,
    ComposeService: {
      ...actual.ComposeService,
      getInstance: () => ({
        evaluateDockerEndpoint: async () => null,
        deployStack: mockDeployStack,
        composeUpWithRecoveryOverride: mockComposeUp,
      }),
    },
  };
});

const NODE = 1;
const OLD = 'services:\n  web:\n    image: nginx:1.26\n';
const LIVE = 'services:\n  web:\n    image: nginx:1.27\n';
const EDITED = 'services:\n  web:\n    image: nginx:1.28\n';
const OTHER = 'services:\n  db:\n    image: postgres:17\n';
const DELIVERY = { attestation: jwt.sign({ jti_t: 'op' }, 'test'), auths: [], prepId: 'prep', notAfter: Date.now() + 600_000, deliverySourceId: 'test' };

/** The previous version that a generation recorded; its held image is stubbed, like the Compose run. */
const RUNNING_WEB = JSON.stringify([{
  serviceName: 'web', scale: 1, hasBuild: false, declaredImageRef: 'nginx:1.26', referenceKind: 'moving_tag',
  replicas: [{ containerId: 'c1', imageId: 'sha256:abc', repoDigest: null, state: 'running', rollbackTag: 'sencho-rb/aaaaaaaaaaaa/web:hold' }],
}]);

let tmpDir: string;
let root: string;
let app: import('express').Express;
let cookie: string;

const at = (...parts: string[]) => path.join(root, ...parts);
const read = (...parts: string[]) => fs.readFileSync(at(...parts), 'utf8');
/** What a path holds for someone in the folder of stack a. Not `path.join`, which drops `a/..` before a link at `a` is followed. */
const openFromStack = (rel: string) => fs.readFileSync(`${at('a')}/${rel}`, 'utf8');
function put(rel: string, content: string): void {
  fs.mkdirSync(path.dirname(at(rel)), { recursive: true });
  fs.writeFileSync(at(rel), content);
}
function link(rel: string, target: string): void {
  fs.rmSync(at(rel), { recursive: true, force: true });
  fs.symlinkSync(target, at(rel));
}

/** Every entry under the compose folder and beside it, with content or link target. */
function listing(dir = path.dirname(root)): Record<string, string> {
  const seen: Record<string, string> = {};
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, entry.name);
    if (entry.isSymbolicLink()) seen[abs] = `-> ${fs.readlinkSync(abs)}`;
    else if (entry.isDirectory()) Object.assign(seen, { [abs]: 'dir' }, listing(abs));
    else seen[abs] = fs.readFileSync(abs, 'utf8');
  }
  return seen;
}

/** A listing without the files a rollback kept, and those by the path each one had in the stack. */
function splitKept(all: Record<string, string>): [rest: Record<string, string>, kept: Record<string, string>] {
  const folder = at('a/rollback-kept');
  const isKept = (abs: string) => abs === folder || abs.startsWith(folder + path.sep);
  const entries = Object.entries(all);
  return [
    Object.fromEntries(entries.filter(([abs]) => !isKept(abs))),
    Object.fromEntries(entries.filter(([abs, held]) => isKept(abs) && held !== 'dir')
      .map(([abs, held]) => [path.relative(folder, abs).split(path.sep).slice(1).join('/'), held])),
  ];
}

/** Save a file of stack a the way the editor does. */
async function save(file: 'compose.yaml' | '.env', content: string): Promise<void> {
  const create = file === '.env' && !fs.existsSync(at('a/.env')) ? '?create=1' : '';
  const res = await request(app).put(`/api/stacks/a${file === '.env' ? '/env' : ''}${create}`).set('Cookie', cookie).send({ content });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
}

const rollback = (body: object = {}) => request(app).post('/api/stacks/a/rollback').set('Cookie', cookie).send(body);

async function files() {
  const { FileSystemService } = await import('../services/FileSystemService');
  return FileSystemService.getInstance(NODE);
}

async function database() {
  const { DatabaseService } = await import('../services/DatabaseService');
  return DatabaseService.getInstance();
}

/** Make the shared folder act as its own mount: neither a second name nor a move crosses its edge. */
function mountShared(): import('vitest').MockInstance[] {
  const isShared = (file: unknown) => String(file).startsWith(at('shared') + path.sep);
  return (['link', 'rename'] as const).map((name) => {
    const real = fs.promises[name].bind(fs.promises);
    return vi.spyOn(fs.promises, name).mockImplementation(async (from, to) => {
      if (isShared(from) !== isShared(to)) throw Object.assign(new Error(`EXDEV: cross-device link not permitted, ${name}`), { code: 'EXDEV' });
      return real(from, to);
    });
  });
}

/** Run `step` in the place of every write the restore makes into a stack. */
function onRestoreWrite(step: (to: string, write: () => Promise<void>) => Promise<void>) {
  const writeFile = fs.promises.writeFile.bind(fs.promises);
  return vi.spyOn(fs.promises, 'writeFile').mockImplementation(async (to, ...rest) => {
    const write = () => writeFile(to, ...rest);
    return String(to).startsWith(root + path.sep) ? step(String(to), write) : write();
  });
}

/** The backup slot of stack a, holding its files as they are now. */
async function captureSlot(): Promise<void> {
  await (await files()).backupStackFiles('a');
}

/** A current recovery generation of stack a, holding its files as they are now. */
async function captureGeneration(): Promise<string> {
  const { RollbackGenerationStore } = await import('../services/RollbackGenerationStore');
  const { resolveRollbackInventory } = await import('../services/rollbackInventory');
  const id = randomUUID();
  await RollbackGenerationStore.captureGeneration({
    nodeId: NODE, stackName: 'a', generationId: id, inventory: await resolveRollbackInventory(NODE, 'a'),
  });
  (await database()).insertStackUpdateRecoveryGeneration({
    id, node_id: NODE, stack_name: 'a', status: 'active', phase: 'immediate_verified',
    is_current: 1, backup_slot_id: id, content_path: id, operation_kind: 'update',
    override_path: 'rollback-override-path', services_json: RUNNING_WEB,
    health_gate_id: null, gate_retain_until: null,
    artifact_expires_at: null, operation_lease_expires_at: null, created_at: Date.now(),
    updated_at: Date.now(), created_by: 'tester', artifacts_retired: 0,
    released_at: null, released_by: null,
  });
  return id;
}

/** Deliver `payload` as the prepared source the rollback request names. */
async function deliver(payload: Record<string, string>): Promise<void> {
  const dir = fs.mkdtempSync(path.join(tmpDir, 'payload-'));
  for (const [rel, content] of Object.entries(payload)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), content);
  }
  const { PreparedSourceStore } = await import('../services/preparedSourceStore');
  vi.spyOn(PreparedSourceStore.getInstance(), 'peekPayloadPath').mockReturnValue(dir);
}

async function deliveredRollback() {
  const { REGISTRY_DELIVERY_BODY_FIELD } = await import('../helpers/registryDeliveryBodyLimits');
  return rollback({ [REGISTRY_DELIVERY_BODY_FIELD]: DELIVERY });
}

function expectRefused(res: request.Response, before: Record<string, string>, reason: RegExp): void {
  expect(listing()).toEqual(before);
  expect(res.status).toBe(409);
  expect(res.body).toMatchObject({ code: 'restore_link_refused', failureClass: 'pre_mutation' });
  expect(res.body.error).toMatch(reason);
  expect(res.body.error).toContain('no files were written');
  expect(res.body.error).toContain('Replace the link with a regular file or folder');
  expect(mockDeployStack).not.toHaveBeenCalled();
  expect(mockComposeUp).not.toHaveBeenCalled();
}

beforeAll(async () => {
  tmpDir = await setupTestDb();
  root = path.join(tmpDir, 'work', 'compose');
  fs.mkdirSync(root, { recursive: true });
  process.env.COMPOSE_DIR = root;
  (await database()).getDb().prepare('UPDATE nodes SET compose_dir = ? WHERE is_default = 1').run(root);
  ({ app } = await import('../index'));
  cookie = await loginAsTestAdmin(app);
  const { RegistryDeliveryService } = await import('../services/RegistryDeliveryService');
  vi.spyOn(RegistryDeliveryService.getInstance(), 'parseAttestation').mockReturnValue({} as never);
  const { StackUpdateRecoveryService } = await import('../services/StackUpdateRecoveryService');
  vi.spyOn(StackUpdateRecoveryService.prototype, 'probeRecoveredStack').mockResolvedValue(true);
  // These stacks have no containers; without a Docker daemon that cannot be told, and the undo then keeps files.
  vi.spyOn(StackUpdateRecoveryService.prototype, 'hasStartedSince').mockResolvedValue(false);
  const heldImages = await import('../services/capturedImageTarget');
  vi.spyOn(heldImages, 'resolveHeldImageTargets').mockResolvedValue({ ok: true, images: [], state: new Map() });
});

afterAll(() => {
  vi.restoreAllMocks();
  cleanupTestDb(tmpDir);
});

beforeEach(async () => {
  mockDeployStack.mockReset().mockResolvedValue({ recoveryId: null, deployedGenerationId: null, gitopsOperationId: null });
  mockComposeUp.mockReset().mockResolvedValue(undefined);
  fs.rmSync(path.dirname(root), { recursive: true, force: true });
  fs.mkdirSync(root, { recursive: true });
  fs.rmSync(path.join(tmpDir, 'backups'), { recursive: true, force: true });
  (await database()).getDb().prepare('DELETE FROM stack_update_recovery_generations').run();
  put('a/compose.yaml', OLD);
  put('a/.env', 'TAG=old\n');
  put('b/compose.yaml', OTHER);
  put('b/.env', 'TAG=b\n');
});

afterEach(async () => {
  const { StackOpLockService } = await import('../services/StackOpLockService');
  StackOpLockService.resetForTests();
});

describe('rollback from the backup slot', () => {
  it('leaves both stacks alone when a compose file added since the backup links into another stack', async () => {
    await captureSlot();
    // Restored first, so a check made file by file would already have written it.
    put('a/.env', 'TAG=live\n');
    link('a/compose.yaml', '../b/compose.yaml');
    const before = listing();
    expectRefused(await rollback(), before, /^"compose\.yaml" is reached through a link into another stack/);
  });

  it('leaves both stacks alone when only the last restored file links into another stack', async () => {
    await captureSlot();
    put('a/compose.yaml', LIVE);
    link('a/.env', '../b/.env');
    const before = listing();
    expectRefused(await rollback(), before, /^"\.env" is reached through a link into another stack/);
  });

  it('leaves the other stack alone when the stack folder is a link to it', async () => {
    await captureSlot();
    link('a', 'b');
    const before = listing();
    expectRefused(await rollback(), before, /^The stack folder is reached through a link into another stack/);
  });

  it.each([
    ['the backup slot', async () => rollback()],
    ['a delivered source', async () => { await deliver({ 'compose.yaml': OLD }); return deliveredRollback(); }],
  ])('writes nothing from %s when the stack folder is a link out of the compose folder', async (_name, send) => {
    await captureSlot();
    put('../outside/live/compose.yaml', LIVE);
    link('a', '../outside/live');
    const before = listing();
    expectRefused(await send(), before, /^The stack folder is reached through a link that leaves the compose folder/);
  });

  describe.each(['store/a', 'store/sub/b'])('when the stack folder is a link to %s in the compose folder', (folder) => {
    beforeEach(async () => {
      await captureSlot();
      fs.mkdirSync(path.dirname(at(folder)), { recursive: true });
      fs.renameSync(at('a'), at(folder));
      link('a', folder);
      put('a/.env', 'TAG=live\n');
    });

    it('names the kept file by a path that opens from the stack folder', async () => {
      const res = await rollback();
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.body.keptFiles).toEqual([expect.stringMatching(/^\.env\.before-rollback-\d{8}T\d{6}Z$/)]);
      const [kept] = res.body.keptFiles as string[];
      expect(res.body.message).toContain(`"${kept}"`);
      expect(openFromStack(kept)).toBe('TAG=live\n');
      expect(read('a/.env')).toBe('TAG=old\n');
      expect(await (await files()).stillKeptFiles('a', [kept])).toEqual([kept]);
    });

    it('does the same for the restored file that an undo sets aside', async () => {
      const { StackUpdateRecoveryService } = await import('../services/StackUpdateRecoveryService');
      vi.spyOn(StackUpdateRecoveryService.prototype, 'hasStartedSince').mockResolvedValueOnce(true);
      await refuseWith('data restore');
      const res = await rollback();
      expect(res.body.failureClass, JSON.stringify(res.body)).toBe('pre_mutation');
      const [kept] = fs.readdirSync(at(folder)).filter((name) => name.includes('before-rollback'));
      expect(kept).toMatch(/^\.env\.before-rollback-[^/]+-undone$/);
      expect(res.body.error).toContain(`"${kept}"`);
      expect(openFromStack(kept)).toBe('TAG=old\n');
      expect(read('a/.env')).toBe('TAG=live\n');
    });
  });

  it('names a file on another filesystem by a path that opens from a linked stack folder at another depth', async () => {
    put('shared/app.env', 'TAG=old\n');
    fs.mkdirSync(at('store/sub'), { recursive: true });
    fs.renameSync(at('a'), at('store/sub/b'));
    link('a', 'store/sub/b');
    link('a/.env', '../../../shared/app.env');
    await captureSlot();
    put('shared/app.env', 'TAG=live\n');
    const mounts = mountShared();
    let res: request.Response;
    try {
      res = await rollback();
    } finally {
      mounts.forEach((mount) => mount.mockRestore());
    }
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.keptFiles).toEqual([expect.stringMatching(/^\.\.\/\.\.\/\.\.\/shared\/app\.env\.before-rollback-\d{8}T\d{6}Z$/)]);
    const [kept] = res.body.keptFiles as string[];
    expect(openFromStack(kept)).toBe('TAG=live\n');
    expect(await (await files()).stillKeptFiles('a', [kept])).toEqual([kept]);
  });

  it('follows a chain of links to its end', async () => {
    await captureSlot();
    fs.mkdirSync(at('shared'));
    link('shared/base.yaml', '../b/compose.yaml');
    link('a/compose.yaml', '../shared/base.yaml');
    const before = listing();
    expectRefused(await rollback(), before, /into another stack/);
  });

  it('refuses a link to a file the other stack does not have yet', async () => {
    await captureSlot();
    put('a/compose.yaml', LIVE);
    // `hop/..` is the parent of where hop leads, which is stack b.
    fs.mkdirSync(at('b/sub'));
    link('hop', 'b/sub');
    link('a/.env', '../hop/../new.env');
    const before = listing();
    expectRefused(await rollback(), before, /into another stack/);
  });

  it('writes through a link into a shared folder that is not a stack', async () => {
    put('shared/base.yaml', OLD);
    link('a/compose.yaml', '../shared/base.yaml');
    await captureSlot();
    put('shared/base.yaml', LIVE);
    const res = await rollback();
    expect(res.status).toBe(200);
    expect(read('shared/base.yaml')).toBe(OLD);
    expect(fs.readlinkSync(at('a/compose.yaml'))).toBe('../shared/base.yaml');
    expect(mockDeployStack).toHaveBeenCalledTimes(1);
  });

  it('refuses the same shared folder once it has become a stack, and works again when the link is replaced', async () => {
    put('shared/base.yaml', OLD);
    link('a/compose.yaml', '../shared/base.yaml');
    await captureSlot();
    put('shared/base.yaml', LIVE);
    put('shared/compose.yaml', OTHER);
    const before = listing();
    expectRefused(await rollback(), before, /^"compose\.yaml" is reached through a link into another stack/);

    fs.rmSync(at('a/compose.yaml'));
    put('a/compose.yaml', LIVE);
    expect((await rollback()).status).toBe(200);
    expect(read('a/compose.yaml')).toBe(OLD);
    expect(read('shared/base.yaml')).toBe(LIVE);
  });

  it('follows a link inside the stack and a link to a file beside the stacks', async () => {
    put('a/conf/real.yaml', OLD);
    link('a/compose.yaml', 'conf/real.yaml');
    put('common.env', 'TAG=old\n');
    link('a/.env', '../common.env');
    await captureSlot();
    put('a/conf/real.yaml', LIVE);
    put('common.env', 'TAG=live\n');
    expect((await rollback()).status).toBe(200);
    expect(read('a/conf/real.yaml')).toBe(OLD);
    expect(read('common.env')).toBe('TAG=old\n');
  });

  it('refuses when the compose folder is itself a link', async () => {
    await captureSlot();
    const real = path.join(path.dirname(root), 'real');
    fs.renameSync(root, real);
    fs.symlinkSync('real', root);
    link('a/compose.yaml', '../b/compose.yaml');
    const before = listing();
    expectRefused(await rollback(), before, /^"compose\.yaml" is reached through a link into another stack/);

    // The same folder still counts as inside for a link that is allowed.
    fs.mkdirSync(at('shared'));
    link('a/compose.yaml', '../shared/base.yaml');
    put('a/docker-compose.yml', LIVE);
    expect((await rollback()).status).toBe(200);
    expect(read('shared/base.yaml')).toBe(OLD);
  });

  it('refuses a link into a folder whose compose files cannot be read', async () => {
    await captureSlot();
    // A name that loops cannot be opened, so nothing says whether it is a stack.
    fs.mkdirSync(at('odd'));
    link('odd/compose.yaml', 'compose.yaml');
    put('odd/.env', 'TAG=odd\n');
    link('a/.env', '../odd/.env');
    const before = listing();
    expectRefused(await rollback(), before, /^"\.env" is reached through a link into a folder Sencho cannot read/);
  });

  it('refuses a chain of links too long to follow', async () => {
    await captureSlot();
    // Each hop stays within what the system opens; together they are too long to place.
    const deep = Array.from({ length: 14 }, () => 'd'.repeat(240)).join('/');
    fs.mkdirSync(at(deep), { recursive: true });
    for (let i = 0; i < 6; i += 1) {
      fs.symlinkSync(i === 5 ? path.relative(at(deep), at('b/.env')) : `hop${i + 1}`, at(deep, `hop${i}`));
    }
    link('a/.env', `../${deep}/hop0`);
    expect(read('a/.env')).toBe('TAG=b\n');
    const before = listing();
    expectRefused(await rollback(), before, /^"\.env" is reached through a chain of links that is too long to follow/);
  });

  it.each([
    ['.env', '../../outside/live'],
    ['compose.yaml', '../../outside/live'],
    ['.env', '../../outside/not-there-yet'],
    ['.env', '../../gone/app.env'],
  ])('writes nothing when %s links out of the compose folder to %s, and works again when the link is replaced', async (rel, target) => {
    await captureSlot();
    put('../outside/live', LIVE);
    put('a/compose.yaml', LIVE);
    put('a/.env', 'TAG=live\n');
    put('a/docker-compose.yml', LIVE);
    link(`a/${rel}`, target);
    const before = listing();
    expectRefused(await rollback(), before, new RegExp(`^"${rel}" is reached through a link that leaves the compose folder`));

    fs.rmSync(at('a', rel));
    put(`a/${rel}`, LIVE);
    expect((await rollback()).status).toBe(200);
    expect(read('a/compose.yaml')).toBe(OLD);
    expect(read('a/.env')).toBe('TAG=old\n');
    expect(read('../outside/live')).toBe(LIVE);
  });

  it('writes nothing when a file links into a missing folder', async () => {
    await captureSlot();
    put('a/compose.yaml', LIVE);
    put('a/docker-compose.yml', LIVE);
    link('a/.env', '../gone/app.env');
    const before = listing();
    expectRefused(await rollback(), before, /^"\.env" is reached through a link to a missing file or folder/);
  });

  it('removes a link the backup does not hold and never touches its target', async () => {
    await captureSlot();
    link('a/docker-compose.yml', '../b/compose.yaml');
    expect((await rollback()).status).toBe(200);
    expect(fs.existsSync(at('a/docker-compose.yml'))).toBe(false);
    expect(read('b/compose.yaml')).toBe(OTHER);
  });
});

/**
 * Every refusal that arrives after the restore has written, just before Compose
 * runs. `meanwhile` runs at that moment.
 */
const REFUSALS = ['project claim', 'policy', 'pulled image policy', 'secret volume', 'missing network', 'data restore', 'Docker connection'] as const;
async function refuseWith(refusal: (typeof REFUSALS)[number], meanwhile: () => void | Promise<void> = () => undefined): Promise<void> {
  const block = { ok: false as const, violations: [] };
  if (refusal === 'policy') {
    const policy = await import('../services/PolicyEnforcement');
    vi.spyOn(policy, 'enforcePolicyPreDeploy').mockImplementationOnce(async () => {
      await meanwhile();
      return { ...block, bypassed: false };
    });
    return;
  }
  const errors = {
    'project claim': async () => new (await import('../services/ComposeService')).ComposeProjectClaimError('claimed'),
    'pulled image policy': async () => new (await import('../helpers/policyGate')).PulledCandidateBlockedError(block),
    'secret volume': async () => new (await import('../helpers/secretVolume')).SecretVolumeProtectedError('reserved'),
    'missing network': async () => new (await import('../services/network/missingExternalNetworksError'))
      .MissingExternalNetworksError({ kind: 'prompt', message: 'network missing' }),
    'data restore': async () => new (await import('../helpers/dataRestoreFenceError')).DataRestoreFenceError('/srv/data', 'stack', 'directory'),
    'Docker connection': async () => new (await import('../helpers/dockerEndpointGuard'))
      .DockerEndpointProtectedError({ reason: 'provider', service: 'web', message: 'protected' }),
  };
  const error = await errors[refusal]();
  mockDeployStack.mockImplementationOnce(async () => {
    await meanwhile();
    throw error;
  });
}

/** An ordinary failure of the image step, before any container changes. */
function failImageStep(meanwhile: () => void | Promise<void>): void {
  mockDeployStack.mockImplementationOnce(async () => {
    await meanwhile();
    throw new Error('image download failed');
  });
}

async function selectEnvFiles(names: string[]): Promise<void> {
  (await database()).setStackProjectEnvFiles(NODE, 'a', names);
}

describe('putting the files back after a refused rollback', () => {
  const sources = {
    'the backup slot': async () => rollback(),
    'a delivered source': async () => {
      await deliver({ 'compose.yaml': OLD });
      return deliveredRollback();
    },
  };
  const cases = REFUSALS.flatMap((refusal) => (Object.keys(sources) as Array<keyof typeof sources>)
    .map((source) => [refusal, source] as const));
  let alerts: import('vitest').MockInstance;

  beforeEach(async () => {
    fs.rmSync(at('a/.env'));
    await captureSlot();
    const { NotificationService } = await import('../services/NotificationService');
    alerts = vi.spyOn(NotificationService.getInstance(), 'dispatchAlert').mockResolvedValue({ persisted: true });
    alerts.mockClear();
  });

  afterEach(() => selectEnvFiles([]));

  it.each(cases)('leaves everything as it was when a %s refuses %s and other files link into another stack', async (refusal, source) => {
    put('a/compose.yaml', LIVE);
    put('b/prod.env', 'P=b\n');
    link('a/prod.env', '../b/prod.env');
    link('a/.env', '../b/.env');
    await selectEnvFiles(['prod.env']);
    const before = listing();
    let restored = '';
    await refuseWith(refusal, () => { restored = read('a/compose.yaml'); });
    const res = await sources[source]();
    expect(restored).toBe(OLD);
    expect(listing()).toEqual(before);
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(res.body.failureClass).not.toBe('post_mutation');
    expect(alerts).not.toHaveBeenCalled();
  });

  it.each(cases)('puts back what it can and says so when a %s refuses %s and a link into another stack has appeared', async (refusal, source) => {
    put('a/compose.yaml', LIVE);
    put('a/.env', 'TAG=live\n');
    const before = listing();
    await refuseWith(refusal, () => link('a/compose.yaml', '../b/compose.yaml'));
    const res = await sources[source]();
    expect(listing()).toEqual({ ...before, [at('a/compose.yaml')]: '-> ../b/compose.yaml' });
    expect(res.body.failureClass).toBe('post_mutation');
    expect(res.body.error).toContain('could not be put back');
    expect(res.body.error).not.toContain('no files were written');
    expect(alerts).toHaveBeenCalledTimes(1);
    const [, , message] = alerts.mock.calls[0];
    expect(message).toContain('"compose.yaml" is reached through a link into another stack');
    expect(message).not.toContain('.env');
    expect(message).not.toContain('no files were written');
  });

  it.each(Object.keys(sources) as Array<keyof typeof sources>)('leaves everything as it was after %s when other files link out of the compose folder', async (source) => {
    put('a/compose.yaml', LIVE);
    put('../outside/app.env', 'TAG=outside\n');
    link('a/.env', '../../outside/app.env');
    const before = listing();
    let restored = '';
    await refuseWith('policy', () => { restored = read('a/compose.yaml'); });
    const res = await sources[source]();
    expect(restored).toBe(OLD);
    expect(listing()).toEqual(before);
    expect(res.body.failureClass).not.toBe('post_mutation');
    expect(alerts).not.toHaveBeenCalled();
  });

  it('puts back the rest when a link out of the compose folder has appeared', async () => {
    put('a/compose.yaml', LIVE);
    put('a/.env', 'TAG=live\n');
    put('../outside/app.yaml', OTHER);
    const before = listing();
    await refuseWith('data restore', () => link('a/compose.yaml', '../../outside/app.yaml'));
    expect((await rollback()).body.failureClass).toBe('post_mutation');
    expect(listing()).toEqual({ ...before, [at('a/compose.yaml')]: '-> ../../outside/app.yaml' });
    expect(alerts.mock.calls[0][2]).toContain('"compose.yaml" is reached through a link that leaves the compose folder');
  });

  it.each([
    ['into another stack', '../b/compose.yaml', 'is reached through a link into another stack'],
    ['into a shared folder', '../shared/same.yaml', 'is no longer the file or link it was before'],
  ])('says so when a file has become a link %s, even one that holds the same content', async (_name, target, reason) => {
    put('a/compose.yaml', OTHER);
    put('shared/same.yaml', OTHER);
    const before = listing();
    await refuseWith('data restore', () => link('a/compose.yaml', target));
    expect((await rollback()).body.failureClass).toBe('post_mutation');
    expect(listing()).toEqual({ ...before, [at('a/compose.yaml')]: `-> ${target}` });
    expect(alerts.mock.calls[0][2]).toContain(`"compose.yaml" ${reason}`);
  });

  it.each([
    ['a file has become a link', () => link('a/compose.yaml', '../shared/other.yaml'), { 'a/compose.yaml': '-> ../shared/other.yaml' }],
    ['a link was pointed elsewhere', () => link('a/.env', '../shared/other.env'), { 'a/.env': '-> ../shared/other.env' }],
    ['a link was replaced by a file', () => { fs.rmSync(at('a/.env')); put('a/.env', 'TAG=mine\n'); }, { 'a/.env': 'TAG=mine\n' }],
  ])('writes nothing into a shared folder and says so when %s while the rollback ran', async (_name, meanwhile, changed) => {
    put('shared/app.env', 'TAG=old\n');
    put('shared/other.env', 'TAG=other\n');
    put('shared/other.yaml', OTHER);
    link('a/.env', '../shared/app.env');
    await captureSlot();
    put('a/compose.yaml', LIVE);
    const before = listing();
    await refuseWith('data restore', meanwhile);
    const res = await rollback();
    expect(listing()).toEqual({ ...before, ...Object.fromEntries(Object.entries(changed).map(([rel, now]) => [at(rel), now])) });
    expect(res.body.failureClass).toBe('post_mutation');
    expect(alerts).toHaveBeenCalledTimes(1);
    expect(alerts.mock.calls[0][2]).toContain(`"${Object.keys(changed)[0].slice(2)}" is no longer the file or link it was before`);
  });

  it('puts a link back that the restore replaced by copying through another link to it', async () => {
    fs.mkdirSync(at('shared'));
    put('shared/base.yaml', LIVE);
    link('a/docker-compose.yml', '../shared/base.yaml');
    link('a/compose.yaml', 'docker-compose.yml');
    const before = listing();
    let replaced = false;
    await refuseWith('data restore', () => { replaced = fs.lstatSync(at('a/docker-compose.yml')).isFile(); });
    expect((await rollback()).body.failureClass).toBe('pre_mutation');
    expect(replaced).toBe(true);
    expect(listing()).toEqual(before);
    expect(alerts).not.toHaveBeenCalled();
  });

  it('never removes a new file from a shared folder that a folder of the stack was pointed at', async () => {
    fs.mkdirSync(at('a/conf'));
    await selectEnvFiles(['conf/new.env']);
    await refuseWith('data restore', () => {
      put('shared/new.env', 'S=1\n');
      link('a/conf', '../shared');
    });
    expect((await rollback()).body.failureClass).toBe('post_mutation');
    expect(read('shared/new.env')).toBe('S=1\n');
  });

  it('never removes a new file of another stack behind a folder that was linked all along', async () => {
    fs.mkdirSync(at('b/conf'));
    link('a/conf', '../b/conf');
    await selectEnvFiles(['conf/new.env']);
    await refuseWith('data restore', () => put('b/conf/new.env', 'B=1\n'));
    expect((await rollback()).body.failureClass).toBe('post_mutation');
    expect(read('b/conf/new.env')).toBe('B=1\n');
  });

  it.each(Object.keys(sources) as Array<keyof typeof sources>)('leaves everything as it was when %s is restored and the deploy fails before it changes a container', async (source) => {
    put('a/compose.yaml', LIVE);
    const before = listing();
    let restored = '';
    mockDeployStack.mockImplementationOnce(async () => {
      restored = read('a/compose.yaml');
      throw new Error('Deploy blocked: required environment variable TAG is missing');
    });
    const res = await sources[source]();
    expect(restored).toBe(OLD);
    expect(listing()).toEqual(before);
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ error: 'Deploy blocked: required environment variable TAG is missing', failureClass: 'pre_mutation' });
    expect(alerts).toHaveBeenCalledTimes(1);
  });

  it('says so when such a failure leaves a file that could not be put back', async () => {
    put('a/compose.yaml', LIVE);
    mockDeployStack.mockImplementationOnce(async () => {
      link('a/compose.yaml', '../b/compose.yaml');
      throw new Error('registry sign-in failed');
    });
    const res = await rollback();
    expect(res.body.failureClass).toBe('post_mutation');
    expect(res.body.error).toMatch(/^registry sign-in failed .*could not be put back/);
  });

  it('keeps the restored files when the deploy fails after it started changing containers', async () => {
    put('a/compose.yaml', LIVE);
    mockDeployStack.mockImplementationOnce(async (...args: unknown[]) => {
      (args[3] as { beforeUp: () => void }).beforeUp();
      throw new Error('container exited');
    });
    const res = await rollback();
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ error: 'container exited' });
    expect(read('a/compose.yaml')).toBe(OLD);
  });

  it('leaves everything as it was when the restore itself stops part way', async () => {
    put('a/.env', 'TAG=old\n');
    await captureSlot();
    put('a/compose.yaml', LIVE);
    put('a/.env', 'TAG=live\n');
    const before = listing();
    const copied: string[] = [];
    const failing = onRestoreWrite(async (to, write) => {
      if (copied.length === 1) throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
      copied.push(to);
      await write();
    });
    const res = await rollback();
    failing.mockRestore();
    expect(copied).toHaveLength(1);
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ error: 'disk full', failureClass: 'pre_mutation' });
    expect(mockDeployStack).not.toHaveBeenCalled();
    expect(listing()).toEqual(before);
  });

  it('puts the content of a shared file back through its link', async () => {
    fs.mkdirSync(at('shared'));
    put('shared/base.yaml', LIVE);
    link('a/compose.yaml', '../shared/base.yaml');
    const before = listing();
    await refuseWith('data restore');
    expect((await rollback()).body.failureClass).toBe('pre_mutation');
    expect(listing()).toEqual(before);
  });

  it('puts back a file the backup holds that is no longer a selected env file', async () => {
    put('a/prod.env', 'P=old\n');
    await selectEnvFiles(['prod.env']);
    await captureSlot();
    await selectEnvFiles([]);
    put('a/prod.env', 'P=live\n');
    const before = listing();
    await refuseWith('data restore');
    expect((await rollback()).body.failureClass).toBe('pre_mutation');
    expect(listing()).toEqual(before);
  });

  it('never removes a file of another stack through a linked folder', async () => {
    await selectEnvFiles(['conf/new.env']);
    await refuseWith('data restore', () => {
      put('b/conf/new.env', 'B=1\n');
      link('a/conf', '../b/conf');
    });
    expect((await rollback()).body.failureClass).toBe('post_mutation');
    expect(read('b/conf/new.env')).toBe('B=1\n');
  });

  it.each([
    ['before', 'compose.yaml', 'docker-compose.yml'],
    ['after', 'docker-compose.yml', 'compose.yaml'],
  ])('removes a file the restore created through a link, and only then judges the one %s it', async (_name, kept, created) => {
    // Creating shared/compose.yaml makes the shared folder a stack until it is gone again.
    put('shared/compose.yaml', OLD);
    put('shared/base.yaml', OLD);
    link(`a/${created}`, '../shared/compose.yaml');
    link(`a/${kept}`, '../shared/base.yaml');
    await captureSlot();
    fs.rmSync(at('shared/compose.yaml'));
    put('shared/base.yaml', LIVE);
    const before = listing();
    let written = '';
    await refuseWith('data restore', () => { written = read('shared/compose.yaml') + read('shared/base.yaml'); });
    expect((await rollback()).body.failureClass).toBe('pre_mutation');
    expect(written).toBe(OLD + OLD);
    expect(listing()).toEqual(before);
  });

  it.each([
    ['another stack', 'b/prod.env', 'is reached through a link into another stack'],
    ['a file outside the compose folder', '../outside/prod.env', 'is reached through a link that leaves the compose folder'],
  ])('never writes into %s when a linked file changed there while the rollback ran', async (_name, rel, reason) => {
    put(rel, 'P=1\n');
    link('a/prod.env', `../${rel}`);
    await selectEnvFiles(['prod.env']);
    await refuseWith('data restore', () => put(rel, 'P=2\n'));
    expect((await rollback()).body.failureClass).toBe('post_mutation');
    expect(read(rel)).toBe('P=2\n');
    expect(alerts.mock.calls[0][2]).toContain(`"prod.env" ${reason}`);
  });

  it('keeps a file changed since the restore created it through a link, and says so', async () => {
    put('a/.env', 'TAG=old\n');
    await captureSlot();
    fs.mkdirSync(at('shared'));
    link('a/.env', '../shared/app.env');
    await refuseWith('data restore', () => put('shared/app.env', 'TAG=mine\n'));
    expect((await rollback()).body.failureClass).toBe('post_mutation');
    expect(fs.readlinkSync(at('a/.env'))).toBe('../shared/app.env');
    expect(read('shared/app.env')).toBe('TAG=mine\n');
    expect(alerts.mock.calls[0][2]).toContain('".env" linked to a missing file before, and that file exists now');
  });

  it('never removes a file of another stack through a link that was changed while the rollback ran', async () => {
    put('a/.env', 'TAG=old\n');
    await captureSlot();
    put('b/same.env', 'TAG=old\n');
    fs.mkdirSync(at('shared'));
    link('a/.env', '../shared/app.env');
    await refuseWith('data restore', () => link('a/.env', '../b/same.env'));
    expect((await rollback()).body.failureClass).toBe('post_mutation');
    expect(read('b/same.env')).toBe('TAG=old\n');
  });

  it.each([
    ['in another stack', 'b/new.env'],
    ['outside the compose folder', '../new.env'],
  ])('never removes a file that appears %s while the rollback runs', async (_name, rel) => {
    put('a/.env', 'TAG=old\n');
    await captureSlot();
    link('a/.env', `../${rel}`);
    await deliver({ 'compose.yaml': OLD });
    await refuseWith('data restore', () => put(rel, 'TAG=old\n'));
    expect((await deliveredRollback()).body.failureClass).toBe('post_mutation');
    expect(read(rel)).toBe('TAG=old\n');
  });

  /** What changes while the rollback runs, after `setUp` decided what the backup and the stack hold. */
  const edits = {
    'a saved compose file': {
      file: 'compose.yaml', setUp: async () => undefined, edit: () => save('compose.yaml', EDITED),
      changed: { 'a/compose.yaml': EDITED },
    },
    'a saved .env': {
      file: '.env',
      setUp: async () => { put('a/.env', 'TAG=old\n'); await captureSlot(); put('a/.env', 'TAG=live\n'); },
      edit: () => save('.env', 'TAG=mine\n'), changed: { 'a/.env': 'TAG=mine\n' },
    },
    'an .env created where there was none': {
      file: '.env', setUp: async () => undefined, edit: () => save('.env', 'TAG=mine\n'), changed: { 'a/.env': 'TAG=mine\n' },
    },
    'an .env saved again after the restore removed it': {
      file: '.env', setUp: async () => put('a/.env', 'TAG=live\n'), edit: () => save('.env', 'TAG=mine\n'), changed: { 'a/.env': 'TAG=mine\n' },
    },
    'an edited file that .env links to': {
      file: '.env',
      setUp: async () => {
        put('shared/app.env', 'TAG=old\n');
        link('a/.env', '../shared/app.env');
        await captureSlot();
        put('shared/app.env', 'TAG=live\n');
      },
      edit: async () => put('shared/app.env', 'TAG=mine\n'), changed: { 'shared/app.env': 'TAG=mine\n' },
    },
  };
  /** The edits to a file that held something else before the rollback replaced or removed it. */
  const REPLACED: Partial<Record<keyof typeof edits, true>> = {
    'a saved .env': true, 'an .env saved again after the restore removed it': true, 'an edited file that .env links to': true,
  };
  const failures = ['failed image step', ...REFUSALS] as const;
  const editCases = (Object.keys(edits) as Array<keyof typeof edits>).flatMap((edit) => [
    ...failures.map((failure) => [edit, failure, 'the backup slot'] as const),
    [edit, 'failed image step', 'a delivered source'] as const,
    [edit, 'project claim', 'a delivered source'] as const,
  ]);

  it.each(editCases)('keeps %s, puts the rest back and says so when a %s stops %s', async (name, failure, source) => {
    const { file, setUp, edit, changed } = edits[name];
    put('a/docker-compose.yml', OTHER);
    await setUp();
    put('a/compose.yaml', LIVE);
    put('a/docker-compose.yml', LIVE);
    const before = listing();
    if (failure === 'failed image step') failImageStep(edit);
    else await refuseWith(failure, edit);
    const res = await sources[source]();
    const [rest, kept] = splitKept(listing());
    expect(rest).toEqual({ ...before, ...Object.fromEntries(Object.entries(changed).map(([rel, now]) => [at(rel), now])) });
    // The undo leaves the edit in place, so what the rollback replaced stays kept, and the answer names it.
    expect(kept).toEqual(REPLACED[name] && source === 'the backup slot' ? { '.env': 'TAG=live\n' } : {});
    expect(res.body.error.includes('Sencho kept content that the rollback replaced')).toBe(Object.keys(kept).length > 0);
    expect(res.body.failureClass).toBe('post_mutation');
    expect(res.body.error).toContain('could not be put back');
    const named = alerts.mock.calls.map((call) => String(call[2])).filter((message) => message.includes('could not be put back'));
    expect(named).toHaveLength(1);
    expect(named[0]).toContain(`"${file}" was changed while the rollback ran`);
    expect(named[0].match(/"/g)).toHaveLength(2);
  });

  it('does not bring back a file that was removed while the rollback ran, and says so', async () => {
    put('a/.env', 'TAG=old\n');
    await captureSlot();
    put('a/.env', 'TAG=live\n');
    failImageStep(() => fs.rmSync(at('a/.env')));
    expect((await rollback()).body.failureClass).toBe('post_mutation');
    expect(fs.existsSync(at('a/.env'))).toBe(false);
  });

  it('does not bring back a link that was removed while the rollback ran, and says so', async () => {
    put('shared/app.env', 'TAG=old\n');
    link('a/.env', '../shared/app.env');
    await captureSlot();
    failImageStep(() => fs.rmSync(at('a/.env')));
    expect((await rollback()).body.failureClass).toBe('post_mutation');
    expect(fs.existsSync(at('a/.env'))).toBe(false);
  });

  it('answers that nothing moved when a file was saved back to what it was before', async () => {
    put('a/compose.yaml', LIVE);
    const before = listing();
    failImageStep(() => save('compose.yaml', LIVE));
    expect((await rollback()).body.failureClass).toBe('pre_mutation');
    expect(listing()).toEqual(before);
  });

  it('keeps a compose file saved while the restore is still writing', async () => {
    put('a/compose.yaml', LIVE);
    let saving: Promise<void> | undefined;
    const slow = onRestoreWrite(async (to, write) => {
      await write();
      if (to !== at('a/compose.yaml') || saving) return;
      saving = save('compose.yaml', EDITED);
      await new Promise((resolve) => { setTimeout(resolve, 150); });
    });
    failImageStep(async () => { await saving; });
    const res = await rollback();
    slow.mockRestore();
    expect(saving).toBeDefined();
    expect(read('a/compose.yaml')).toBe(EDITED);
    expect(res.body.failureClass).toBe('post_mutation');
  });

  it('keeps a compose file saved while the files are being put back', async () => {
    put('a/compose.yaml', LIVE);
    const open = fs.promises.open;
    let saving: Promise<void> | undefined;
    let undoing = false;
    const slow = vi.spyOn(fs.promises, 'open').mockImplementation(async (...args) => {
      if (undoing && !saving && String(args[0]) === at('a/compose.yaml')) {
        saving = save('compose.yaml', EDITED);
        await new Promise((resolve) => { setTimeout(resolve, 150); });
      }
      return open(...args);
    });
    failImageStep(() => { undoing = true; });
    await rollback();
    await saving;
    slow.mockRestore();
    expect(saving).toBeDefined();
    expect(read('a/compose.yaml')).toBe(EDITED);
  });

  it('puts the content back when a copy stopped half way through a file', async () => {
    put('shared/base.yaml', OLD);
    link('a/compose.yaml', '../shared/base.yaml');
    await captureSlot();
    put('shared/base.yaml', LIVE);
    const before = listing();
    const failing = onRestoreWrite(async (to) => {
      fs.writeFileSync(to, OLD.slice(0, 5));
      throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
    });
    const res = await rollback();
    failing.mockRestore();
    expect(res.body).toEqual({ error: 'disk full', failureClass: 'pre_mutation' });
    expect(listing()).toEqual(before);
  });

  it('never removes a file of another stack when a link further along was changed while the rollback ran', async () => {
    put('a/.env', 'TAG=old\n');
    await captureSlot();
    put('b/.env', 'TAG=old\n');
    fs.mkdirSync(at('shared'));
    link('shared/mid', 'x.env');
    link('a/.env', '../shared/mid');
    failImageStep(() => link('shared/mid', '../b/.env'));
    expect((await rollback()).body.failureClass).toBe('post_mutation');
    expect(read('b/.env')).toBe('TAG=old\n');
    expect(alerts.mock.calls.map((call) => String(call[2])).join()).toContain('".env" linked to a missing file before');
  });

  it('keeps a file that appeared while the restore ran and is not in the backup', async () => {
    put('a/compose.yaml', LIVE);
    const writing = onRestoreWrite(async (_to, write) => {
      await write();
      put('a/.env', 'TAG=mine\n');
    });
    failImageStep(() => undefined);
    const res = await rollback();
    writing.mockRestore();
    expect(res.body.failureClass).toBe('post_mutation');
    expect(read('a/.env')).toBe('TAG=mine\n');
  });

  it('keeps a link put in the place of a file the restore added, even one that holds the same content', async () => {
    put('a/.env', 'TAG=old\n');
    await captureSlot();
    fs.rmSync(at('a/.env'));
    put('shared/same.env', 'TAG=old\n');
    failImageStep(() => link('a/.env', '../shared/same.env'));
    expect((await rollback()).body.failureClass).toBe('post_mutation');
    expect(fs.readlinkSync(at('a/.env'))).toBe('../shared/same.env');
  });

  it('keeps a file created with the content of the backup when the restore did not add it', async () => {
    put('a/.env', 'TAG=old\n');
    await captureSlot();
    fs.rmSync(at('a/.env'));
    await deliver({ 'compose.yaml': OLD });
    failImageStep(() => save('.env', 'TAG=old\n'));
    expect((await deliveredRollback()).body.failureClass).toBe('post_mutation');
    expect(read('a/.env')).toBe('TAG=old\n');
  });

  it('keeps a file of another stack that appeared while the restore ran, even one that holds what the backup holds', async () => {
    put('a/.env', 'TAG=old\n');
    await captureSlot();
    link('a/.env', '../b/new.env');
    put('a/compose.yaml', LIVE);
    await deliver({ 'compose.yaml': OLD });
    const writing = onRestoreWrite(async (_to, write) => {
      await write();
      put('b/new.env', 'TAG=old\n');
    });
    failImageStep(() => undefined);
    const res = await deliveredRollback();
    writing.mockRestore();
    expect(res.body.failureClass).toBe('post_mutation');
    expect(read('b/new.env')).toBe('TAG=old\n');
  });

  it('never removes a file of another stack that the stack folder was pointed at, even one that holds the same content', async () => {
    put('a/.env', 'TAG=old\n');
    await captureSlot();
    fs.rmSync(at('a/.env'));
    put('b/.env', 'TAG=old\n');
    failImageStep(() => {
      fs.renameSync(at('a'), at('moved'));
      link('a', 'b');
    });
    expect((await rollback()).body.failureClass).toBe('post_mutation');
    expect(read('b/.env')).toBe('TAG=old\n');
    expect(read('b/compose.yaml')).toBe(OTHER);
  });

  it('never puts a link into a folder of the stack that was pointed elsewhere', async () => {
    put('shared/app.env', 'TAG=live\n');
    fs.mkdirSync(at('a/conf'));
    link('a/conf/app.env', '../../shared/app.env');
    fs.mkdirSync(at('other'));
    await selectEnvFiles(['conf/app.env']);
    await deliver({ 'conf/app.env': 'TAG=old\n' });
    const failing = onRestoreWrite(async (to) => {
      fs.rmSync(to);
      link('a/conf', '../other');
      throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
    });
    const res = await deliveredRollback();
    failing.mockRestore();
    expect(res.body.failureClass).toBe('post_mutation');
    expect(fs.readdirSync(at('other'))).toEqual([]);
  });

  it('keeps permissions that were changed while the rollback ran on a file it did not touch', async () => {
    put('a/prod.env', 'P=1\n');
    fs.chmodSync(at('a/prod.env'), 0o644);
    await selectEnvFiles(['prod.env']);
    failImageStep(() => fs.chmodSync(at('a/prod.env'), 0o600));
    expect((await rollback()).body.failureClass).toBe('pre_mutation');
    expect(fs.statSync(at('a/prod.env')).mode & 0o777).toBe(0o600);
  });

  it.each([
    ['a file the restore removed', false, 'TAG=live\n'],
    ['a file the restore replaced', true, 'TAG=live\n'],
    ['a file the backup holds with the same content', true, 'TAG=old\n'],
  ])('leaves %s with the permissions it had', async (_name, inBackup, content) => {
    if (inBackup) {
      put('a/.env', 'TAG=old\n');
      fs.chmodSync(at('a/.env'), 0o644);
      await captureSlot();
      const slot = path.join(tmpDir, 'backups', String(NODE), 'a', '.env');
      fs.chmodSync(slot, 0o644);
    }
    put('a/.env', content);
    fs.chmodSync(at('a/.env'), 0o600);
    let restored: number | undefined;
    failImageStep(() => { restored = fs.statSync(at('a/.env'), { throwIfNoEntry: false })?.mode; });
    expect((await rollback()).body.failureClass).toBe('pre_mutation');
    expect(restored === undefined ? undefined : restored & 0o777).toBe(inBackup ? 0o600 : undefined);
    expect(read('a/.env')).toBe(content);
    expect(fs.statSync(at('a/.env')).mode & 0o777).toBe(0o600);
  });

  it('leaves a link to a missing file in place', async () => {
    link('a/prod.env', '../b/gone.env');
    await selectEnvFiles(['prod.env']);
    const before = listing();
    await refuseWith('data restore');
    expect((await rollback()).body.failureClass).toBe('pre_mutation');
    expect(listing()).toEqual(before);
  });

  describe('when a linked file is on another filesystem than the stack folder', () => {
    const beside = /^\.\.\/shared\/app\.env\.before-rollback-\d{8}T\d{6}Z$/;
    let mounts: import('vitest').MockInstance[];

    beforeEach(async () => {
      put('shared/app.env', 'TAG=old\n');
      link('a/.env', '../shared/app.env');
      await captureSlot();
      put('shared/app.env', 'TAG=live\n');
      put('a/compose.yaml', LIVE);
      mounts = mountShared();
    });

    afterEach(() => mounts.forEach((mount) => mount.mockRestore()));

    /** The files in the shared folder that a rollback kept there, by their path from the stack folder. */
    const keptThere = () => fs.readdirSync(at('shared')).filter((name) => name !== 'app.env').map((name) => `../shared/${name}`);

    it('answers that the rollback went through, and names the file kept beside the original', async () => {
      const res = await rollback();
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      const [kept] = keptThere();
      expect(kept).toMatch(beside);
      expect(res.body.keptFiles).toEqual([kept]);
      expect(res.body.message).toContain(`"${kept}"`);
      expect(read('a', kept)).toBe('TAG=live\n');
      expect(read('shared/app.env')).toBe('TAG=old\n');
      expect(alerts.mock.calls.map((call) => call[1])).toEqual(['deploy_success']);
      expect(alerts.mock.calls[0][2]).toContain(`"${kept}"`);
    });

    it('does the same for a recovery point that only has the file backup', async () => {
      const id = await captureGeneration();
      (await database()).getDb().prepare('UPDATE stack_update_recovery_generations SET content_path = NULL, backup_slot_id = NULL WHERE id = ?').run(id);
      const res = await rollback();
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      const [kept] = keptThere();
      expect(kept).toMatch(beside);
      expect(res.body.keptFiles).toEqual([kept]);
      expect(read('a', kept)).toBe('TAG=live\n');
      expect(mockComposeUp).toHaveBeenCalledTimes(1);
    });

    it.each(['policy', 'data restore'] as const)('puts the file back when a %s refuses the rollback', async (refusal) => {
      const before = listing();
      let during: string[] = [];
      await refuseWith(refusal, () => { during = keptThere(); });
      const res = await rollback();
      expect(during).toEqual([expect.stringMatching(beside)]);
      expect(res.status, JSON.stringify(res.body)).toBe(409);
      expect(res.body.error).not.toContain('before-rollback');
      expect(res.body.failureClass ?? 'pre_mutation').toBe('pre_mutation');
      expect(listing()).toEqual(before);
      expect(alerts).not.toHaveBeenCalled();
    });

    it.each(['policy', 'data restore', 'failed image step'] as const)('names the kept file when it cannot be put back after a %s', async (failure) => {
      const edit = () => put('shared/app.env', 'TAG=mine\n');
      if (failure === 'failed image step') failImageStep(edit);
      else await refuseWith(failure, edit);
      const res = await rollback();
      const [kept] = keptThere();
      expect(kept).toMatch(beside);
      expect(res.status, JSON.stringify(res.body)).toBe(failure === 'failed image step' ? 500 : 409);
      expect(res.body.failureClass).toBe('post_mutation');
      expect(res.body.error).toContain(`"${kept}"`);
      expect(read('a', kept)).toBe('TAG=live\n');
      expect(read('shared/app.env')).toBe('TAG=mine\n');
      const messages = alerts.mock.calls.map((call) => String(call[2]));
      expect(messages[0]).toContain('".env" was changed while the rollback ran');
      expect(messages.some((message) => message.includes(`"${kept}"`))).toBe(failure === 'failed image step');
    });

    it('names the restored file it set aside when a container has restarted before the refusal', async () => {
      const { StackUpdateRecoveryService } = await import('../services/StackUpdateRecoveryService');
      vi.spyOn(StackUpdateRecoveryService.prototype, 'hasStartedSince').mockResolvedValueOnce(true);
      await refuseWith('data restore');
      const res = await rollback();
      const [kept] = keptThere();
      expect(kept).toMatch(/^\.\.\/shared\/app\.env\.before-rollback-[^/]+-undone$/);
      expect(res.status, JSON.stringify(res.body)).toBe(409);
      expect(res.body.failureClass).toBe('pre_mutation');
      expect(res.body.error).toContain(`"${kept}"`);
      expect(read('a', kept)).toBe('TAG=old\n');
      expect(read('shared/app.env')).toBe('TAG=live\n');
    });

    it('names the kept file when Compose has started and then fails', async () => {
      mockDeployStack.mockImplementationOnce(async (...args: unknown[]) => {
        (args[3] as { beforeUp: () => void }).beforeUp();
        throw new Error('container exited');
      });
      const res = await rollback();
      const [kept] = keptThere();
      expect(kept).toMatch(beside);
      expect(res.status).toBe(500);
      expect(res.body.error).toMatch(/^container exited\. /);
      expect(res.body.error).toContain(`"${kept}"`);
      expect(alerts.mock.calls[0][2]).toContain(`"${kept}"`);
    });
  });
});

describe('looking up the files a rollback kept', () => {
  const still = async (...names: string[]) => (await files()).stillKeptFiles('a', names);

  it('finds them in the stack folder and elsewhere in the compose folder, and leaves out those that are gone', async () => {
    put('a/rollback-kept/t/.env', 'x');
    put('shared/app.env.before-rollback-t', 'x');
    put('common.env.before-rollback-t', 'x');
    const there = ['rollback-kept/t/.env', '../shared/app.env.before-rollback-t', '../common.env.before-rollback-t'];
    expect(await still(...there, '../shared/gone', '../gone/app.env')).toEqual(there);
  });

  it.each([
    ['above the compose folder', () => '../../outside/secret'],
    ['in a folder whose name starts like the compose folder', () => `../../${path.basename(root)}-other/secret`],
    ['named by an absolute path', () => path.join(path.dirname(root), 'outside/secret')],
  ])('refuses a path %s', async (_name, rel) => {
    put('../outside/secret', 'x');
    put(`../${path.basename(root)}-other/secret`, 'x');
    await expect(still(rel())).rejects.toMatchObject({ code: 'INVALID_PATH' });
  });

  it('refuses a stack name that leads out of the compose folder', async () => {
    put('../outside/secret', 'x');
    await expect((await files()).stillKeptFiles('../outside', ['secret'])).rejects.toMatchObject({ code: 'INVALID_PATH' });
  });

  it.each(['outside', 'compose-other'])('does not follow a folder that is a link out of the compose folder, to %s', async (name) => {
    expect(path.basename(root)).toBe('compose');
    put(`../${name}/secret`, 'x');
    link('shared', `../${name}`);
    expect(await still('../shared/secret')).toEqual([]);
  });

  it('finds them when the compose folder is itself a link', async () => {
    fs.renameSync(root, path.join(path.dirname(root), 'real'));
    fs.symlinkSync('real', root);
    put('a/rollback-kept/t/.env', 'x');
    put('shared/k', 'x');
    const there = ['.env', 'rollback-kept/t/.env', '../shared/k'];
    expect(await still(...there)).toEqual(there);
  });

  it('leaves them out when the stack folder has become a link out of the compose folder', async () => {
    put('../outside/rollback-kept/t/.env', 'x');
    link('a', '../outside');
    expect(await still('rollback-kept/t/.env')).toEqual([]);
  });
});

describe('a rollback that the policy and the links both decide', () => {
  afterEach(() => policySpy.mockRestore());
  let policySpy: import('vitest').MockInstance;

  /** Answer for the policy on the images a recovery generation captured, and what the folder tree was then. */
  async function policyAnswers(ok: boolean) {
    const asked: Array<Record<string, string>> = [];
    const policy = await import('../services/PolicyEnforcement');
    policySpy = vi.spyOn(policy, 'enforcePolicyForCapturedImages').mockImplementation(async () => {
      asked.push(listing());
      return { ok, bypassed: false, violations: [], policy: { name: 'no-criticals' } as never };
    });
    return asked;
  }

  it('asks the policy about a recovery generation first, and the links still stop one it allows', async () => {
    const id = await captureGeneration();
    link('a/compose.yaml', '../b/compose.yaml');
    const before = listing();
    const asked = await policyAnswers(true);
    expectRefused(await rollback(), before, /^"compose\.yaml" is reached through a link into another stack/);
    expect(asked).toEqual([before]);
    const { StackUpdateRecoveryService } = await import('../services/StackUpdateRecoveryService');
    expect(StackUpdateRecoveryService.getInstance().getCurrent(NODE, 'a')).toMatchObject({ id, status: 'active' });
  });

  it('answers with the policy, and changes nothing, when both would stop a recovery generation', async () => {
    const id = await captureGeneration();
    link('a/compose.yaml', '../b/compose.yaml');
    const before = listing();
    await policyAnswers(false);
    const res = await rollback();
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ code: 'ROLLBACK_PROHIBITED', failureClass: 'pre_mutation' });
    expect(res.body.error).toContain('no-criticals');
    expect(listing()).toEqual(before);
    expect(mockComposeUp).not.toHaveBeenCalled();
    const { StackUpdateRecoveryService } = await import('../services/StackUpdateRecoveryService');
    expect(StackUpdateRecoveryService.getInstance().getCurrent(NODE, 'a')).toMatchObject({ id, status: 'active' });
  });

  it.each([
    ['the backup slot', async () => rollback()],
    ['a delivered source', async () => { await deliver({ 'compose.yaml': OLD }); return deliveredRollback(); }],
  ])('checks the links of %s first, and asks the policy about the restored files only when they are clear', async (_name, send) => {
    await captureSlot();
    const policy = await import('../services/PolicyEnforcement');
    const judged: string[] = [];
    policySpy = vi.spyOn(policy, 'enforcePolicyPreDeploy').mockImplementation(async () => {
      judged.push(read('a/compose.yaml'));
      return { ok: false, bypassed: false, violations: [] };
    });
    link('a/compose.yaml', '../b/compose.yaml');
    const linked = listing();
    expectRefused(await send(), linked, /^"compose\.yaml" is reached through a link into another stack/);
    expect(judged).toEqual([]);

    fs.rmSync(at('a/compose.yaml'));
    put('a/compose.yaml', LIVE);
    const before = listing();
    expect((await send()).status).toBe(409);
    expect(judged).toEqual([OLD]);
    expect(listing()).toEqual(before);
    expect(mockDeployStack).not.toHaveBeenCalled();
  });
});

describe('rollback from a recovery generation', () => {
  it('leaves both stacks alone when a captured file now links into another stack, and stays usable', async () => {
    const id = await captureGeneration();
    put('a/.env', 'TAG=live\n');
    link('a/compose.yaml', '../b/compose.yaml');
    const before = listing();
    expectRefused(await rollback(), before, /^"compose\.yaml" is reached through a link into another stack/);
    const { StackUpdateRecoveryService } = await import('../services/StackUpdateRecoveryService');
    expect(StackUpdateRecoveryService.getInstance().getCurrent(NODE, 'a')).toMatchObject({ id, status: 'active' });

    fs.rmSync(at('a/compose.yaml'));
    put('a/compose.yaml', LIVE);
    expect((await rollback()).status).toBe(200);
    expect(read('a/compose.yaml')).toBe(OLD);
    expect(read('b/compose.yaml')).toBe(OTHER);
  });

  it('leaves both stacks alone when a captured folder now links into another stack', async () => {
    put('a/compose.yaml', `${OLD}    env_file: conf/app.env\n`);
    put('a/conf/app.env', 'A=old\n');
    put('b/conf/app.env', 'A=b\n');
    await captureGeneration();
    link('a/conf', '../b/conf');
    const before = listing();
    expectRefused(await rollback(), before, /^"conf\/app\.env" is reached through a link into another stack/);
  });

  it('leaves both stacks alone when a file it would only remove is behind a folder linked into another stack', async () => {
    await captureGeneration();
    put('a/compose.yaml', `${LIVE}    env_file: conf/app.env\n`);
    put('b/conf/app.env', 'A=b\n');
    link('a/conf', '../b/conf');
    const before = listing();
    expectRefused(await rollback(), before, /^"conf\/app\.env" is reached through a link into another stack/);
  });

  it('says so when a captured file now links into a shared folder', async () => {
    await captureGeneration();
    put('shared/base.yaml', LIVE);
    link('a/compose.yaml', '../shared/base.yaml');
    const before = listing();
    expectRefused(await rollback(), before, /^"compose\.yaml" is reached through a link that leaves the stack folder/);
  });

  it('restores the rest when a shared file was already linked at capture', async () => {
    put('shared/base.yaml', OLD);
    link('a/compose.yaml', '../shared/base.yaml');
    await captureGeneration();
    put('shared/base.yaml', LIVE);
    put('a/.env', 'TAG=live\n');
    expect((await rollback()).status).toBe(200);
    expect(read('a/.env')).toBe('TAG=old\n');
    expect(read('shared/base.yaml')).toBe(LIVE);
  });
});

describe('rollback from a delivered source', () => {
  beforeEach(captureSlot);

  it('leaves both stacks alone when a file links into another stack', async () => {
    await deliver({ '.env': 'TAG=old\n', 'compose.yaml': OLD });
    put('a/.env', 'TAG=live\n');
    link('a/compose.yaml', '../b/compose.yaml');
    const before = listing();
    expectRefused(await deliveredRollback(), before, /^"compose\.yaml" is reached through a link into another stack/);
  });

  it('leaves both stacks alone when a folder links into another stack', async () => {
    await deliver({ 'compose.yaml': OLD, 'conf/x.yml': 'x: old\n' });
    put('a/compose.yaml', LIVE);
    put('b/conf/x.yml', 'x: b\n');
    link('a/conf', '../b/conf');
    const before = listing();
    expectRefused(await deliveredRollback(), before, /^"conf" is reached through a link into another stack/);
  });

  it.each([
    ['a folder', 'conf', '../../outside'],
    ['a file that does not exist yet', 'compose.yaml', '../../outside/new.yaml'],
  ])('writes nothing outside the compose folder through a link to %s', async (_name, rel, target) => {
    await deliver({ '.env': 'TAG=old\n', 'compose.yaml': OLD, 'conf/x.yml': 'x: old\n' });
    put('../outside/x.yml', 'x: outside\n');
    link(`a/${rel}`, target);
    // The rollback route only answers for a stack that has a compose file.
    if (rel === 'compose.yaml') put('a/docker-compose.yml', LIVE);
    const before = listing();
    expectRefused(await deliveredRollback(), before, /leaves the compose folder/);
  });

  it('writes through a folder linked to the compose folder itself, but not into a stack below it', async () => {
    await deliver({ 'compose.yaml': OLD, 'conf/x.yml': 'x: old\n' });
    link('a/conf', '..');
    expect((await deliveredRollback()).status).toBe(200);
    expect(read('x.yml')).toBe('x: old\n');

    await deliver({ 'compose.yaml': LIVE, 'conf/b/compose.yaml': OLD });
    const before = listing();
    mockDeployStack.mockClear();
    expectRefused(await deliveredRollback(), before, /^"conf\/b" is reached through a link into another stack/);
  });

  it('writes nothing through a folder linked to a missing one', async () => {
    await deliver({ 'compose.yaml': OLD, 'conf/x.yml': 'x: old\n' });
    put('a/compose.yaml', LIVE);
    link('a/conf', '../gone');
    const before = listing();
    expectRefused(await deliveredRollback(), before, /^"conf\/x\.yml" is reached through a link to a missing file or folder/);
  });

  it('writes through links into the stack and into a shared folder that is not a stack', async () => {
    await deliver({ 'compose.yaml': OLD, 'conf/x.yml': 'x: old\n' });
    put('a/real.yaml', LIVE);
    link('a/compose.yaml', 'real.yaml');
    put('shared/x.yml', 'x: live\n');
    link('a/conf', '../shared');
    expect((await deliveredRollback()).status).toBe(200);
    expect(read('a/real.yaml')).toBe(OLD);
    expect(read('shared/x.yml')).toBe('x: old\n');
  });
});

describe('template deploy from a delivered source', () => {
  it('writes the delivered files into the new stack', async () => {
    await deliver({ 'compose.yaml': OLD, 'conf/x.yml': 'x: new\n' });
    const { REGISTRY_DELIVERY_BODY_FIELD } = await import('../helpers/registryDeliveryBodyLimits');
    const res = await request(app).post('/api/templates/deploy').set('Cookie', cookie).send({
      stackName: 'fresh', template: { title: 'fresh', image: 'nginx:1.26' }, skip_scan: true,
      [REGISTRY_DELIVERY_BODY_FIELD]: DELIVERY,
    });
    expect(res.status).toBe(200);
    expect(read('fresh/compose.yaml')).toBe(OLD);
    expect(read('fresh/conf/x.yml')).toBe('x: new\n');
  });
});
