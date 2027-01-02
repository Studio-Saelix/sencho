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
import { keptFilesNoteIn } from '../helpers/keptFilesNote';
import { keptEntryOf } from '../services/keptFiles';
import { rollbackErrorNote } from '../helpers/rollbackNote';
import { sanitizeNotificationMessage } from '../utils/notificationMessage';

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

/** Watches `keptFilesNow`: a file service is made for every call, so on the class. */
async function watchLookups(): Promise<import('vitest').MockInstance> {
  const { FileSystemService } = await import('../services/FileSystemService');
  return vi.spyOn(FileSystemService.prototype, 'keptFilesNow');
}

/** Runs `before` and `after` around the next keep of a file backup restore. The restore then looks at the links again. */
async function aroundKeep({ before, after }: { before?: () => void; after?: () => void }): Promise<void> {
  const { FileSystemService } = await import('../services/FileSystemService');
  const keep = FileSystemService.prototype.keepReplacedMounts;
  const spy = vi.spyOn(FileSystemService.prototype, 'keepReplacedMounts').mockImplementation(async function (this: InstanceType<typeof FileSystemService>, ...args) {
    spy.mockRestore();
    before?.();
    const kept = await keep.apply(this, args);
    after?.();
    return kept;
  });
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
  // With a daemon the capture would record that no container mounts these files, and nothing would be kept.
  const { default: DockerController } = await import('../services/DockerController');
  vi.spyOn(DockerController.prototype, 'listBindSources').mockRejectedValue(new Error('no Docker daemon'));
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

  /** The .env of stack a, a link into a shared folder, which the file backup restores through that link. */
  async function linkedEnv(live?: string): Promise<void> {
    put('shared/app.env', 'TAG=old\n');
    link('a/.env', '../shared/app.env');
    await captureSlot();
    if (live === undefined) fs.rmSync(at('shared/app.env'));
    else put('shared/app.env', live);
    put('a/compose.yaml', LIVE);
  }

  describe.each(['failed image step', 'policy', 'data restore'] as const)('when a shared folder has become another stack before a %s', (failure) => {
    /** The rollback fails once the folder is a stack. Answers the response and the files right before the undo. */
    async function rollbackInto(meanwhile: () => void, restarted: boolean): Promise<[res: request.Response, before: Record<string, string>]> {
      const { StackUpdateRecoveryService } = await import('../services/StackUpdateRecoveryService');
      vi.spyOn(StackUpdateRecoveryService.prototype, 'hasStartedSince').mockResolvedValueOnce(restarted);
      let before: Record<string, string> = {};
      const step = () => { meanwhile(); before = listing(); };
      if (failure === 'failed image step') failImageStep(step);
      else await refuseWith(failure, step);
      const res = await rollback();
      return [res, before];
    }

    it.each([false, true])('leaves a replaced file where it was kept (a container has restarted: %s)', async (restarted) => {
      await linkedEnv('TAG=live\n');
      const [res, before] = await rollbackInto(() => put('shared/compose.yaml', OTHER), restarted);
      const [kept] = Object.keys(before).filter((abs) => abs.startsWith(at('a/rollback-kept')) && abs.endsWith('/.env'));
      expect(before[kept]).toBe('TAG=live\n');
      expect(before[at('shared/app.env')]).toBe('TAG=old\n');
      // Nothing else moved: with a restarted container, a second kept copy would show up here.
      expect(listing()).toEqual({ ...before, [at('a/compose.yaml')]: LIVE });
      expect(res.body.failureClass).toBe('post_mutation');
      const keptName = `"${path.relative(at('a'), kept)}"`;
      expect(res.body.error).toContain(keptName);
      const messages = alerts.mock.calls.map((call) => String(call[2]));
      expect(messages[0]).toContain('".env" is reached through a link into another stack');
      // One alert, which also says where the file is.
      expect(messages).toHaveLength(1);
      expect(messages[0]).toContain(keptName);
    });

    it.each([false, true])('leaves a file the restore created there (a container has restarted: %s)', async (restarted) => {
      await linkedEnv();
      const [res, before] = await rollbackInto(() => put('shared/compose.yaml', OTHER), restarted);
      expect(before[at('shared/app.env')]).toBe('TAG=old\n');
      expect(listing()).toEqual({ ...before, [at('a/compose.yaml')]: LIVE });
      expect(res.body.failureClass).toBe('post_mutation');
      expect(alerts.mock.calls[0][2]).toContain('".env" is reached through a link into another stack');
    });
  });

  it.each([
    ['a plain folder', false],
    ['itself a link', true],
  ])('removes every file the restore created in a shared folder that only its own Compose files make a stack (the compose folder is %s)', async (_name, linkedRoot) => {
    const created = { 'compose.yml': 'compose.yml', 'docker-compose.yml': 'docker-compose.yml', '.env': 'app.env' };
    for (const [file, target] of Object.entries(created)) {
      put(`shared/${target}`, file === '.env' ? 'TAG=old\n' : OLD);
      link(`a/${file}`, `../shared/${target}`);
    }
    await captureSlot();
    for (const target of Object.values(created)) fs.rmSync(at('shared', target));
    if (linkedRoot) {
      fs.renameSync(root, path.join(path.dirname(root), 'real'));
      fs.symlinkSync('real', root);
    }
    const before = listing();
    let written: string[] = [];
    await refuseWith('data restore', () => { written = fs.readdirSync(at('shared')).sort(); });
    expect((await rollback()).body.failureClass).toBe('pre_mutation');
    expect(written).toEqual(Object.values(created).sort());
    expect(listing()).toEqual(before);
  });

  it('leaves what the restore created in a shared folder when its Compose file there was edited since', async () => {
    put('shared/compose.yaml', OLD);
    link('a/docker-compose.yml', '../shared/compose.yaml');
    await linkedEnv();
    fs.rmSync(at('shared/compose.yaml'));
    await refuseWith('data restore', () => put('shared/compose.yaml', EDITED));
    expect((await rollback()).body.failureClass).toBe('post_mutation');
    expect(read('shared/compose.yaml')).toBe(EDITED);
    expect(read('shared/app.env')).toBe('TAG=old\n');
  });

  it('leaves a Compose file the restore created in a shared folder when another one there, which goes after it, was edited since', async () => {
    for (const file of ['compose.yml', 'docker-compose.yml']) {
      put(`shared/${file}`, OLD);
      link(`a/${file}`, `../shared/${file}`);
    }
    await captureSlot();
    for (const file of ['compose.yml', 'docker-compose.yml']) fs.rmSync(at('shared', file));
    let before: Record<string, string> = {};
    await refuseWith('data restore', () => { put('shared/docker-compose.yml', EDITED); before = listing(); });
    expect((await rollback()).body.failureClass).toBe('post_mutation');
    expect(before[at('shared/compose.yml')]).toBe(OLD);
    expect(listing()).toEqual(before);
    expect(alerts.mock.calls[0][2]).toContain('"compose.yml" is reached through a link into another stack');
  });

  it.each([
    ['before its own turn', 'before'],
    ['right after it was removed', 'after'],
  ])('leaves what the restore created in a shared folder when someone saves its Compose file there %s', async (_name, when) => {
    put('shared/compose.yaml', OLD);
    link('a/docker-compose.yml', '../shared/compose.yaml');
    await linkedEnv();
    fs.rmSync(at('shared/compose.yaml'));
    await refuseWith('data restore');
    const service = Object.getPrototypeOf(await files()) as { removeAddedFile: (stack: string, file: string, ...rest: unknown[]) => Promise<void> };
    const remove = service.removeAddedFile;
    const saved = vi.spyOn(service, 'removeAddedFile').mockImplementation(async function (this: unknown, stack, file, ...rest) {
      const save = () => { if (file === 'docker-compose.yml') put('shared/compose.yaml', EDITED); };
      if (when === 'before') save();
      await remove.call(this, stack, file, ...rest);
      save();
    });
    let res: request.Response;
    try {
      res = await rollback();
    } finally {
      saved.mockRestore();
    }
    expect(read('shared/compose.yaml')).toBe(EDITED);
    expect(read('shared/app.env')).toBe('TAG=old\n');
    expect(res.body.failureClass).toBe('post_mutation');
    expect(alerts.mock.calls[0][2]).toContain('".env" is reached through a link into another stack');
  });

  it.each([
    ['created', undefined],
    ['replaced', 'TAG=live\n'],
  ])('leaves a shared folder alone when a link to the Compose file the restore created there made it a stack (.env %s)', async (_name, live) => {
    put('shared/base.yaml', OLD);
    link('a/docker-compose.yml', '../shared/base.yaml');
    await linkedEnv(live);
    fs.rmSync(at('shared/base.yaml'));
    let before: Record<string, string> = {};
    await refuseWith('data restore', () => { link('shared/compose.yaml', 'base.yaml'); before = listing(); });
    const res = await rollback();
    expect(await (await files()).getStacks()).toContain('shared');
    expect(before[at('shared/base.yaml')]).toBe(OLD);
    expect(before[at('shared/app.env')]).toBe('TAG=old\n');
    expect(listing()).toEqual({ ...before, [at('a/compose.yaml')]: LIVE });
    expect(res.body.failureClass).toBe('post_mutation');
    expect(alerts.mock.calls[0][2]).toMatch(/"(docker-compose\.yml|\.env)" is reached through a link into another stack/);
  });

  it('leaves a shared folder alone when a link took the place of a Compose file the restore created there', async () => {
    for (const file of ['compose.yml', 'docker-compose.yml']) {
      put(`shared/${file}`, OLD);
      link(`a/${file}`, `../shared/${file}`);
    }
    await linkedEnv();
    for (const file of ['compose.yml', 'docker-compose.yml']) fs.rmSync(at('shared', file));
    let before: Record<string, string> = {};
    await refuseWith('data restore', () => {
      put('shared/base.yaml', OLD);
      link('shared/docker-compose.yml', 'base.yaml');
      before = listing();
    });
    expect((await rollback()).body.failureClass).toBe('post_mutation');
    expect(listing()).toEqual({ ...before, [at('a/compose.yaml')]: LIVE });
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
    const messages = alerts.mock.calls.map((call) => String(call[2]));
    expect(messages).toHaveLength(1);
    const [reason] = messages[0].split('Check them before deploying again.');
    expect(reason).toContain(`could not be put back after the rollback was refused: "${file}" was changed while the rollback ran`);
    expect(reason.match(/"/g)).toHaveLength(2);
    expect(keptFilesNoteIn(messages[0])).toBe(keptFilesNoteIn(res.body.error));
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
      expect(alerts).toHaveBeenCalledTimes(1);
      const alert = String(alerts.mock.calls[0][2]);
      const reason = alert.indexOf('".env" was changed while the rollback ran');
      expect(reason).toBeGreaterThan(0);
      expect(alert.indexOf(`"${kept}"`)).toBeGreaterThan(reason);
      expect(keptFilesNoteIn(alert)).toBe(keptFilesNoteIn(res.body.error));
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
      expect(alerts.mock.calls.map((call) => call[2])).toEqual([res.body.error]);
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

/** Alerts sent since this was called. */
async function watchAlerts(): Promise<() => string[]> {
  const { NotificationService } = await import('../services/NotificationService');
  const alerts = vi.spyOn(NotificationService.getInstance(), 'dispatchAlert').mockResolvedValue({ persisted: true });
  alerts.mockClear();
  return () => alerts.mock.calls.map((call) => String(call[2]));
}

describe('the folder of the stack changes between the keep and the answer', () => {
  const OUTSIDE = ['removed', '../outside'];
  const shapes: Array<[becomes: string, up: string]> = [
    ['unchanged', '../../../'], ['c', '../'], ['x/y/z/b', '../../../../'], ['../outside', '../'], ['removed', '../'],
  ];
  let sent: () => string[];

  /** Move what `a` leads to, and let the link follow. */
  function become(folder: string): void {
    if (folder === 'unchanged') return;
    if (folder === 'removed') {
      fs.rmSync(at('store'), { recursive: true });
      fs.rmSync(at('a'));
      return;
    }
    fs.mkdirSync(path.dirname(at(folder)), { recursive: true });
    fs.renameSync(at('store/sub/b'), at(folder));
    link('a', folder);
  }

  /** Stack a is a link to a folder two levels down. */
  async function nest(): Promise<void> {
    fs.mkdirSync(at('store/sub'), { recursive: true });
    fs.renameSync(at('a'), at('store/sub/b'));
    link('a', 'store/sub/b');
  }

  beforeEach(async () => { sent = await watchAlerts(); });

  /** What the operator finds at `name`. A folder that is gone or outside opens nothing, so the name is then read as text. */
  const opened = (becomes: string, name: string) => (
    OUTSIDE.includes(becomes) ? fs.readFileSync(path.join(at('a'), name), 'utf8') : openFromStack(name)
  );

  describe.each(shapes)('to %s, with a file kept beside the original on another filesystem', (becomes, up) => {
    const name = /"([./]*shared\/app\.env\.before-rollback-\d{8}T\d{6}Z)"/;
    let mounts: import('vitest').MockInstance[];

    beforeEach(async () => {
      put('shared/app.env', 'TAG=old\n');
      await nest();
      link('a/.env', '../../../shared/app.env');
      await captureSlot();
      put('shared/app.env', 'TAG=live\n');
      mounts = mountShared();
    });
    afterEach(() => mounts.forEach((mount) => mount.mockRestore()));

    it.each(['went through', 'data restore', 'failed image step', 'failed after Compose started'] as const)('names it when the rollback ends as: %s', async (outcome) => {
      // The edit leaves the undo a file that it cannot return.
      const change = (edit = '') => { if (edit) put('shared/app.env', edit); become(becomes); };
      if (outcome === 'data restore') await refuseWith('data restore', () => change('TAG=mine\n'));
      else if (outcome === 'failed image step') failImageStep(() => change('TAG=mine\n'));
      else {
        mockDeployStack.mockImplementationOnce(async (...args: unknown[]) => {
          (args[3] as { beforeUp: () => void }).beforeUp();
          change();
          if (outcome !== 'went through') throw new Error('container exited');
          return { recoveryId: null, deployedGenerationId: null, gitopsOperationId: null };
        });
      }
      const lookUp = await watchLookups();
      const res = await rollback();
      const lookups = lookUp.mock.calls.length;
      lookUp.mockRestore();

      expect(res.status, JSON.stringify(res.body)).toBe({
        'went through': 200, 'data restore': 409, 'failed image step': 500, 'failed after Compose started': 500,
      }[outcome]);
      expect(res.body.failureClass).toBe(['data restore', 'failed image step'].includes(outcome) ? 'post_mutation' : undefined);
      const text: string = res.body.message ?? res.body.error;
      const [, kept] = name.exec(text) ?? [];
      expect(kept, text).toBeDefined();
      expect(kept.startsWith(`${up}shared/`), kept).toBe(true);
      expect(opened(becomes, kept)).toBe('TAG=live\n');
      expect(text).not.toContain('outside');
      expect(res.body.keptFiles).toEqual(outcome === 'went through' ? [kept] : undefined);
      if (outcome === 'failed after Compose started') expect(text).toMatch(/^container exited\. /);
      expect(sent()).toHaveLength(1);
      expect(keptFilesNoteIn(sent()[0])).toBe(keptFilesNoteIn(text));
      if (res.body.failureClass === 'post_mutation') {
        expect(sent()[0]).toMatch(/^Some stack files could not be put back.* (?:image download failed|.*data restore.*)\. Sencho /);
      }
      expect(lookups).toBe(1);
    });
  });

  describe.each(['went through', 'failed image step'] as const)('with a file kept inside that folder, when the rollback ends as: %s', (outcome) => {
    it.each([
      ['the folder is moved and the link follows', () => become('c'), /^\.env\.before-rollback-\d{8}T\d{6}Z$/],
      ['only the link is moved', () => { put('c/compose.yaml', OLD); link('a', 'c'); }, /^\.\.\/store\/sub\/b\/\.env\.before-rollback-\d{8}T\d{6}Z$/],
      ['the folder is moved and the link removed', () => { fs.renameSync(at('store/sub/b'), at('c')); fs.rmSync(at('a')); }, null],
    ])('answers when %s', async (_how, change, name) => {
      await nest();
      await captureSlot();
      put('a/.env', 'TAG=live\n');
      const edit = () => { put('a/.env', 'TAG=mine\n'); change(); };
      if (outcome === 'failed image step') failImageStep(edit);
      else mockDeployStack.mockImplementationOnce(async () => { change(); });
      const res = await rollback();
      expect(res.status, JSON.stringify(res.body)).toBe(outcome === 'went through' ? 200 : 500);
      const [, kept] = /"([^"]*before-rollback-[^"]*)"/.exec(keptFilesNoteIn(res.body.message ?? res.body.error)) ?? [];
      if (name === null) expect(kept).toBeUndefined();
      else {
        expect(kept).toMatch(name);
        expect(openFromStack(kept)).toBe('TAG=live\n');
      }
      expect(sent()).toHaveLength(1);
    });
  });
});

describe('a rollback that stops after files were kept', () => {
  const ENV_LIVE = 'TAG=live\n';
  let sent: () => string[];

  beforeEach(async () => {
    sent = await watchAlerts();
    await captureSlot();
    put('a/.env', ENV_LIVE);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  const afterKeep = (after: () => void) => aroundKeep({ after });

  async function onlyFileBackup(): Promise<string> {
    const id = await captureGeneration();
    (await database()).getDb().prepare('UPDATE stack_update_recovery_generations SET content_path = NULL, backup_slot_id = NULL WHERE id = ?').run(id);
    return id;
  }

  const sources = {
    'the backup slot': { status: 409, send: () => rollback() },
    'a delivered source': {
      status: 409,
      send: async () => { await deliver({ 'compose.yaml': OLD, '.env': 'TAG=old\n' }); return deliveredRollback(); },
    },
    'a recovery point that only has the file backup': {
      status: 500,
      send: async () => { await onlyFileBackup(); return rollback(); },
    },
  };
  const sourceNames = Object.keys(sources) as Array<keyof typeof sources>;
  const keptInStack = () => Object.entries(listing(at('a'))).filter(([file, held]) => file.includes('rollback-kept') && held !== 'dir').map(([file]) => path.relative(at('a'), file));

  function expectStopped(res: request.Response, source: keyof typeof sources): void {
    expect(res.status, JSON.stringify(res.body)).toBe(sources[source].status);
    expect(res.body.failureClass).toBe('post_mutation');
    expect(res.body.code).toBe('restore_link_refused');
    expect(res.body.error).toContain('is reached through a link into another stack, so the rollback stopped before it restored any file. ');
    expect(res.body.error).toContain('were not put back');
    expect(res.body.error).toContain('Replace the link with a regular file or folder');
    expect(res.body.error).not.toContain('no files were written');
    expect(mockDeployStack).not.toHaveBeenCalled();
    expect(mockComposeUp).not.toHaveBeenCalled();
    expect(sent()).toHaveLength(1);
    if (sources[source].status === 500) {
      expect(res.body.error).toMatch(/^Rollback restore did not complete: "compose\.yaml" is reached through a link/);
      expect(sent()).toEqual([res.body.error]);
    }
  }

  it.each(sourceNames)('leaves the kept file and its copy alone when a link appears before %s is restored', async (source) => {
    const original = fs.statSync(at('a/.env')).ino;
    await afterKeep(() => link('a/compose.yaml', '../b/compose.yaml'));
    const res = await sources[source].send();
    expectStopped(res, source);
    const [kept] = keptInStack();
    expect(fs.statSync(at('a', kept)).ino).toBe(original);
    expect(read('a/.env')).toBe(ENV_LIVE);
    expect(res.body.error).toContain(`"${kept}"`);
    expect(sent()[0]).toContain(`"${kept}"`);
    expect(read('b/compose.yaml')).toBe(OTHER);
  });

  it.each(sourceNames)('does not touch what is written to either file after %s was refused', async (source) => {
    const changes: string[] = [];
    const spies: import('vitest').MockInstance[] = [];
    await afterKeep(() => {
      put('a/.env', 'TAG=edited before\n');
      link('a/compose.yaml', '../b/compose.yaml');
      for (const name of ['rename', 'link', 'unlink', 'rm', 'writeFile', 'copyFile', 'open'] as const) {
        const real = (fs.promises[name] as (...args: unknown[]) => Promise<unknown>).bind(fs.promises);
        spies.push(vi.spyOn(fs.promises, name).mockImplementation((async (...args: unknown[]) => {
          const isRead = name === 'open' && (args[1] === undefined || args[1] === 'r' || args[1] === 0);
          if (String(args[0]).startsWith(at('a')) && !isRead) changes.push(`${name} ${args[0]}`);
          return real(...args);
        }) as never));
      }
    });
    const res = await sources[source].send();
    spies.forEach((spy) => spy.mockRestore());
    expectStopped(res, source);
    expect(changes).toEqual([]);
    expect(read('a/.env')).toBe('TAG=edited before\n');
    expect(read('a', keptInStack()[0])).toBe(ENV_LIVE);
  });

  it.each(sourceNames)('still says that files changed when the kept file is gone before %s is refused', async (source) => {
    await afterKeep(() => {
      for (const kept of keptInStack()) fs.rmSync(at('a', kept));
      link('a/compose.yaml', '../b/compose.yaml');
    });
    const res = await sources[source].send();
    expectStopped(res, source);
    expect(keptFilesNoteIn(res.body.error)).toBe('');
    expect(read('a/.env')).toBe(ENV_LIVE);
  });

  it('does the same when the folder of the stack was pointed at another stack', async () => {
    await afterKeep(() => {
      fs.renameSync(at('a'), at('moved'));
      link('a', 'b');
    });
    const res = await rollback();
    expectStopped(res, 'the backup slot');
    expect(read('b/.env')).toBe('TAG=b\n');
    expect(read('moved/.env')).toBe(ENV_LIVE);
  });

  it('keeps an edit made on the host when the link refuses after the keep', async () => {
    put('a/compose.yaml', LIVE);
    await afterKeep(() => {
      put('a/compose.yaml', EDITED);
      link('a/.env', '../b/.env');
    });
    const res = await rollback();
    expectStopped(res, 'the backup slot');
    expect(read('a/compose.yaml')).toBe(EDITED);
    expect(keptInStack().map((kept) => read('a', kept))).toEqual([ENV_LIVE]);
    expect(res.body.error).toContain(`"${keptInStack()[0]}"`);
  });

  it.each([
    ['the backup slot', 'after the keep', async () => rollback()],
    ['a recovery point that only has the file backup', 'after the keep', async () => { await onlyFileBackup(); return rollback(); }],
  ])('names the kept file when the link leads out of the compose folder, for %s, %s', async (_source, _when, send) => {
    await afterKeep(() => {
      fs.mkdirSync(path.join(path.dirname(root), 'outside'), { recursive: true });
      fs.cpSync(at('a'), at('../outside/a'), { recursive: true });
      fs.renameSync(at('a'), at('moved'));
      link('a', '../outside/a');
    });
    const res = await send();
    expect(res.status, JSON.stringify(res.body)).toBe(500);
    expect(res.body.failureClass).toBe('post_mutation');
    expect(sent()).toHaveLength(1);
  });

  describe('a keep that fails half way', () => {
    /** The first file is kept, and then the second cannot be, in the folder nor beside itself. `between` runs in the middle. */
    function failSecondKeep(between: () => void = () => undefined): import('vitest').MockInstance {
      const real = fs.promises.link.bind(fs.promises);
      let first: string | undefined;
      return vi.spyOn(fs.promises, 'link').mockImplementation(async (from, to) => {
        if (!/rollback-kept|before-rollback/.test(String(to)) || String(from) === (first ??= String(from))) return real(from, to);
        between();
        throw Object.assign(new Error('EXDEV'), { code: 'EXDEV' });
      });
    }
    beforeEach(async () => {
      put('a/prod.env', 'P=old\n');
      await selectEnvFiles(['prod.env']);
      put('a/.env', 'TAG=old\n');
      await captureSlot();
      put('a/.env', ENV_LIVE);
      put('a/prod.env', 'P=live\n');
    });
    afterEach(() => selectEnvFiles([]));

    /** Both files are kept, and then the disk is full while the copy for the second one is made. */
    async function failSecondCopy(between: () => void = () => undefined, isDiskFull = true): Promise<import('vitest').MockInstance> {
      const { FileSystemService } = await import('../services/FileSystemService');
      const service = FileSystemService.prototype as unknown as { writeStackFileAtomic(...args: unknown[]): Promise<unknown> };
      const real = service.writeStackFileAtomic;
      let calls = 0;
      return vi.spyOn(service, 'writeStackFileAtomic').mockImplementation(async function (this: unknown, ...args) {
        calls += 1;
        if (calls === 2) between();
        if (calls !== 2 || !isDiskFull) return real.apply(this, args);
        throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' });
      });
    }

    type Source = 'route' | 'recovery point' | 'recovery generation';
    const steps = ['the second file cannot be kept', 'the disk is full for its copy'] as const;
    const cases = (['route', 'recovery point'] as const).flatMap((source) => steps.map((step) => [source, step] as const));

    async function send(source: Source, between?: () => void, step: (typeof steps)[number] | 'nothing else fails' = steps[0]): Promise<request.Response> {
      if (source === 'recovery point') await onlyFileBackup();
      const failing = step === steps[0] ? failSecondKeep(between) : await failSecondCopy(between, step === steps[1]);
      try {
        return await rollback();
      } finally {
        failing.mockRestore();
      }
    }

    it.each(cases)('changes nothing when every kept file is back, for the %s when %s', async (source, step) => {
      const inodes = () => ['a/.env', 'a/prod.env'].map((file) => fs.statSync(at(file)).ino);
      const before = inodes();
      const res = await send(source, undefined, step);
      expect(res.status, JSON.stringify(res.body)).toBe(409);
      expect(res.body).toMatchObject({ code: 'rollback_copy_failed', failureClass: 'pre_mutation' });
      expect(res.body.error).toContain('No files were changed.');
      expect(res.body.error).not.toContain('Sencho kept');
      expect(inodes()).toEqual(before);
      expect(fs.existsSync(at('a/rollback-kept'))).toBe(false);
      expect(sent()).toEqual([]);
    });

    it.each([
      ...cases, ['recovery generation', steps[0]] as const,
      // Gone just before its copy is made from it.
      ['route', 'nothing else fails'] as const, ['recovery point', 'nothing else fails'] as const,
    ])('does not say so when a kept file is gone by then, for the %s when %s', async (source, step) => {
      if (source === 'recovery generation') {
        // Only what the invocation reads is in a generation, so this has its own pair of mounted files.
        put('a/compose.yaml', `${OLD}    env_file: [one.env, prod.env]\n`);
        put('a/one.env', 'O=old\n');
        put('a/prod.env', 'P=old\n');
        await captureGeneration();
        put('a/one.env', 'O=live\n');
        put('a/prod.env', 'P=live\n');
      }
      const res = await send(source, () => keptInStack().forEach((kept) => fs.rmSync(at('a', kept), { force: true })), step);
      expect(res.status, JSON.stringify(res.body)).toBe(source === 'route' ? 409 : 500);
      expect(res.body.code).toBe('rollback_copy_failed');
      expect(res.body.failureClass).toBe('post_mutation');
      expect(res.body.error).not.toContain('No files were changed');
      expect(res.body.error).toContain('A file that it had already kept was gone');
      expect(read('a/prod.env')).toBe('P=live\n');
      expect(read('a/.env')).toBe(ENV_LIVE);
      expect(sent()).toHaveLength(1);
      if (source !== 'route') {
        expect(res.body.error).toMatch(/^Rollback restore did not complete: Sencho could not keep a copy of "/);
        expect(sent()).toEqual([res.body.error]);
      }
    });

    describe.each([
      ['on another filesystem', 'shared/app.env'], ['in a stack folder that is a link', 'a/prod.env'],
    ] as const)('when two names lead to one file %s', (where, real) => {
      let mounts: import('vitest').MockInstance[] = [];

      beforeEach(async () => {
        fs.rmSync(at('a/.env'));
        fs.rmSync(at('a/prod.env'));
        put(real, 'TAG=old\n');
        if (where === 'on another filesystem') {
          link('a/.env', '../shared/app.env');
          link('a/prod.env', '../shared/app.env');
        } else {
          link('a/.env', 'prod.env');
          fs.mkdirSync(at('store'));
          fs.renameSync(at('a'), at('store/b'));
          link('a', 'store/b');
        }
        await captureSlot();
        put(real, ENV_LIVE);
        if (where === 'on another filesystem') mounts = mountShared();
      });
      afterEach(() => mounts.splice(0).forEach((mount) => mount.mockRestore()));

      it.each(['route', 'recovery point'] as const)('counts the one return for both, for the %s', async (source) => {
        const inode = fs.statSync(at(real)).ino;
        const before = listing();
        const res = await send(source, undefined, steps[1]);
        expect(res.status, JSON.stringify(res.body)).toBe(409);
        expect(res.body).toMatchObject({ code: 'rollback_copy_failed', failureClass: 'pre_mutation' });
        expect(res.body.error).toContain('No files were changed.');
        expect(listing()).toEqual(before);
        expect(fs.statSync(at(real)).ino).toBe(inode);
        expect(sent()).toEqual([]);
      });

      it.each(['route', 'recovery point'] as const)('does not when the file they share was gone, for the %s', async (source) => {
        const res = await send(source, () => {
          for (const file of Object.keys(listing(root))) if (file.includes('.before-rollback-')) fs.rmSync(file);
        }, steps[1]);
        expect(res.body.failureClass).toBe('post_mutation');
        expect(res.body.error).toContain('A file that it had already kept was gone');
        expect(sent()).toHaveLength(1);
      });
    });

    describe('what a recovery generation leaves for the undo', () => {
      let id: string;
      const store = async () => (await import('../services/RollbackGenerationStore')).RollbackGenerationStore;
      const recovery = async () => (await import('../services/StackUpdateRecoveryService')).StackUpdateRecoveryService;
      const inGeneration = async () => {
        const held = fs.readdirSync((await store()).getGenerationDir(NODE, 'a', id));
        return { intent: held.includes('restore-intent.json'), snapshot: held.includes('pre-restore') };
      };
      const live = () => ['a/one.env', 'a/prod.env'].map((file) => read(file));

      beforeEach(async () => {
        put('a/compose.yaml', `${OLD}    env_file: [one.env, prod.env]\n`);
        put('a/one.env', 'O=old\n');
        put('a/prod.env', 'P=old\n');
        id = await captureGeneration();
        put('a/one.env', 'O=live\n');
        put('a/prod.env', 'P=live\n');
      });

      const removeKept = () => keptInStack().forEach((kept) => fs.rmSync(at('a', kept)));
      const failReturn = () => {
        const unlink = fs.promises.unlink.bind(fs.promises);
        return vi.spyOn(fs.promises, 'unlink').mockImplementation(async (target) => {
          if (String(target).includes('rollback-kept')) throw Object.assign(new Error('EIO'), { code: 'EIO' });
          return unlink(target);
        });
      };
      async function failRollback(way: 'a kept file is gone' | 'a return fails'): Promise<string> {
        const blocked = way === 'a return fails' ? failReturn() : undefined;
        const res = await send('recovery generation', way === 'a kept file is gone' ? removeKept : undefined);
        blocked?.mockRestore();
        expect(res.status, JSON.stringify(res.body)).toBe(500);
        expect(res.body.failureClass).toBe('post_mutation');
        return res.body.error;
      }

      const WARNING = 'Sencho finishes undoing the rollback by itself, usually within a few minutes. An edit to the stack files before that can be lost.';

      it('is told in the answer and the alert when no kept file is left, as the undo writes over an edit', async () => {
        const error = await failRollback('a kept file is gone');
        expect(error).toMatch(/^Rollback restore did not complete: Sencho could not keep a copy of "/);
        expect(error.endsWith(`so check the files that the services mount. ${WARNING}`)).toBe(true);
        expect(sent()).toEqual([error]);
        const before = read('a/compose.yaml');
        put('a/compose.yaml', EDITED);
        await (await recovery()).getInstance().reconcileInterruptedRestoresAtStartup();
        expect(read('a/compose.yaml')).toBe(before);
      });

      it('is told at the end of the note on kept files when one is left', async () => {
        const error = await failRollback('a return fails');
        expect(keptFilesNoteIn(error)).toContain('Sencho has not finished undoing the rollback.');
        expect(keptFilesNoteIn(error).endsWith(`and start the stack. ${WARNING}`)).toBe(true);
        expect(error.split(WARNING)).toHaveLength(2);
        expect(sent()).toEqual([error]);
      });

      /** The start of the containers fails with `error`, and then the undo fails too. */
      async function failStartAndUndo(error: Error): Promise<void> {
        const generations = await store();
        mockComposeUp.mockImplementationOnce(async () => {
          vi.spyOn(generations, 'reconcileInterruptedRestore').mockRejectedValueOnce(new Error('disk full'));
          throw error;
        });
      }
      const sameEnvFiles = () => { put('a/one.env', 'O=old\n'); put('a/prod.env', 'P=old\n'); };

      it.each([['no kept file', true], ['a kept file', false]])('stays in the alert after a long error, with %s', async (_what, isSame) => {
        if (isSame) sameEnvFiles();
        const folder = at('a', 'a-long-folder-name/'.repeat(30));
        await failStartAndUndo(new Error(`EACCES: permission denied, rename '${folder}app.conf.tmp' -> '${folder}app.conf'`));
        const res = await rollback();
        expect(res.status, JSON.stringify(res.body)).toBe(500);
        expect(res.body.error.length).toBeGreaterThan(1000);
        expect(sent()).toHaveLength(1);
        const stored = sanitizeNotificationMessage(sent()[0]);
        expect(stored.length).toBeLessThanOrEqual(1000);
        expect(stored).toMatch(/^Rollback restore did not complete: EACCES: permission denied/);
        expect(stored.endsWith(WARNING)).toBe(true);
        expect(keptInStack()).toHaveLength(isSame ? 0 : 2);
        for (const kept of keptInStack()) expect(stored).toContain(`"${kept}"`);
      });

      it.each([
        ['a start that failed', undefined, ''],
        ['a refusal', 'ROLLBACK_PROHIBITED', ': The held image for service "web" could not be checked'],
      ])('is in the note of a failed apply after %s, with the reason when it is known', async (_what, code, reason) => {
        sameEnvFiles();
        await failStartAndUndo(Object.assign(new Error('The held image for service "web" could not be checked.'), code ? { code } : {}));
        const error = await (await recovery()).getInstance().compensateWithCandidate(id, mockComposeUp).then(() => null, (e: unknown) => e);
        expect(rollbackErrorNote(error)).toBe(`The automatic rollback failed${reason}. It may not have started the previous version. ${WARNING}`);
      });

      it('is told after a failed check of the restored containers, when the undo of it fails', async () => {
        const service = await recovery();
        vi.spyOn(service.prototype, 'probeRecoveredStack').mockResolvedValueOnce(false);
        const generations = await store();
        // Not before the restore, which ends an earlier one first.
        mockComposeUp.mockImplementationOnce(async () => {
          vi.spyOn(generations, 'reconcileInterruptedRestore').mockRejectedValueOnce(new Error('disk full'));
        });
        put('a/one.env', 'O=old\n');
        put('a/prod.env', 'P=old\n');
        const res = await rollback();
        expect(res.body.code, JSON.stringify(res.body)).toBe('RECOVERY_PROBE_FAILED');
        expect(res.body.error.endsWith(WARNING)).toBe(true);
        expect(sent()).toEqual([`recovery probe failed. ${WARNING}`]);
      });

      describe.each(['a kept file is gone', 'a return fails'] as const)('when %s', (way) => {
        it('is the intent and its snapshot, which the next start uses up', async () => {
          await failRollback(way);
          expect(await inGeneration()).toEqual({ intent: true, snapshot: true });
          const service = await recovery();
          await expect(service.getInstance().assertNoBlockingRestoreIntent(NODE, 'a')).rejects.toMatchObject({ code: 'RESTORE_INTENT_BLOCKING' });

          service.resetForTests();
          await service.getInstance().reconcileInterruptedRestoresAtStartup();
          expect(await inGeneration()).toEqual({ intent: false, snapshot: false });
          await service.getInstance().assertNoBlockingRestoreIntent(NODE, 'a');
          expect(service.getInstance().get(id)?.status).toBe('recovery_required');
          expect(live()).toEqual(['O=live\n', 'P=live\n']);
          expect(fs.existsSync(at('a/rollback-kept'))).toBe(false);
        });

        it('does not stop the next attempt', async () => {
          await failRollback(way);
          const res = await rollback();
          expect(res.status, JSON.stringify(res.body)).toBe(200);
          expect(live()).toEqual(['O=old\n', 'P=old\n']);
          expect(await inGeneration()).toEqual({ intent: false, snapshot: false });
        });
      });

      it('is nothing when every kept file is back, and the next attempt goes through', async () => {
        const res = await send('recovery generation');
        expect(res.status, JSON.stringify(res.body)).toBe(409);
        expect(res.body).toMatchObject({ code: 'rollback_copy_failed', failureClass: 'pre_mutation' });
        expect(res.body.error).not.toContain(WARNING);
        expect(await inGeneration()).toEqual({ intent: false, snapshot: false });
        expect(fs.existsSync(at('a/rollback-kept'))).toBe(false);
        expect(live()).toEqual(['O=live\n', 'P=live\n']);

        const service = (await recovery()).getInstance();
        await service.assertNoBlockingRestoreIntent(NODE, 'a');
        await service.reconcileInterruptedRestoresAtStartup();
        expect(service.get(id)?.status).toBe('active');
        expect((await rollback()).status).toBe(200);
        expect(live()).toEqual(['O=old\n', 'P=old\n']);
      });
    });

    describe('after a deploy or update that failed', () => {
      async function automatic(id: string): Promise<Error & { code?: string; failureClass?: string }> {
        const { StackUpdateRecoveryService } = await import('../services/StackUpdateRecoveryService');
        const ended = await StackUpdateRecoveryService.getInstance().compensateWithCandidate(id, async () => undefined).catch((e: unknown) => e);
        expect(ended).toBeInstanceOf(Error);
        return ended as Error;
      }
      const removeKept = () => keptInStack().forEach((kept) => fs.rmSync(at('a', kept)));

      it.each(['still there', 'gone'])('gives the link and the fix when one appears after the keep, with the kept file %s', async (state) => {
        const id = await onlyFileBackup();
        let kept: string[] = [];
        await afterKeep(() => {
          if (state === 'gone') removeKept();
          kept = keptInStack();
          link('a/compose.yaml', '../b/compose.yaml');
        });
        const error = await automatic(id);
        expect(error).toMatchObject({ code: 'restore_link_refused', failureClass: 'post_mutation' });
        expect(error.message).toMatch(/^"compose\.yaml" is reached through a link into another stack, so the rollback stopped before it restored any file\. /);
        expect(error.message).toContain('Replace the link with a regular file or folder');
        expect(error.message).not.toContain('no files were written');
        expect(kept).toHaveLength(state === 'gone' ? 0 : 2);
        for (const file of kept) expect(error.message).toContain(`"${file}"`);
        if (state === 'gone') expect(keptFilesNoteIn(error.message)).toBe('');
      });

      it.each(['recovery point', 'recovery generation'] as const)('gives the file that could not be kept when another kept one is gone, for the %s', async (source) => {
        if (source === 'recovery generation') {
          put('a/compose.yaml', `${OLD}    env_file: [one.env, prod.env]\n`);
          put('a/one.env', 'O=old\n');
        }
        const id = source === 'recovery point' ? await onlyFileBackup() : await captureGeneration();
        if (source === 'recovery generation') {
          put('a/one.env', 'O=newer\n');
          put('a/prod.env', 'P=newer\n');
        }
        const failing = failSecondKeep(removeKept);
        const error = await automatic(id);
        failing.mockRestore();
        expect(error).toMatchObject({ code: 'rollback_copy_failed', failureClass: 'post_mutation' });
        expect(error.message).toMatch(/^Sencho could not keep a copy of "prod\.env", which a service mounts and the rollback would replace: /);
        expect(error.message).toContain('A file that it had already kept was gone');
        expect(error.message).not.toContain('No files were changed');
      });
    });

    it.each(['route', 'recovery point'] as const)('names a file that it cannot return, and says that files changed, for the %s', async (source) => {
      const unlink = fs.promises.unlink.bind(fs.promises);
      const blocked = vi.spyOn(fs.promises, 'unlink').mockImplementation(async (target) => {
        if (String(target).includes('rollback-kept')) throw Object.assign(new Error('EIO'), { code: 'EIO' });
        return unlink(target);
      });
      const res = await send(source);
      blocked.mockRestore();
      expect(res.status, JSON.stringify(res.body)).toBe(500);
      expect(res.body.failureClass).toBe('post_mutation');
      const [kept] = keptInStack();
      expect(res.body.error).toContain(`"${kept}"`);
      expect(sent()).toHaveLength(1);
      expect(sent()[0]).toContain(`"${kept}"`);
    });

    it('leaves what a service wrote since the snapshot', async () => {
      await aroundKeep({ before: () => put('a/.env', 'TAG=written-by-service\n') });
      const res = await send('route');
      expect(res.body).toMatchObject({ code: 'rollback_copy_failed', failureClass: 'pre_mutation' });
      expect(read('a/.env')).toBe('TAG=written-by-service\n');
    });
  });

  describe('a recovery point that only has the file backup', () => {
    const ways = ['the rollback button', 'a failed run'] as const;

    async function run(way: (typeof ways)[number]): Promise<{ failureClass?: string; text: string }> {
      const id = await onlyFileBackup();
      if (way === 'the rollback button') {
        const res = await rollback();
        expect(res.status, JSON.stringify(res.body)).toBe(500);
        expect(sent()).toHaveLength(1);
        return { failureClass: res.body.failureClass, text: res.body.error };
      }
      const { StackUpdateRecoveryService } = await import('../services/StackUpdateRecoveryService');
      // The public call for a failed run answers the reason only for a link or a copy that failed.
      const service = StackUpdateRecoveryService.getInstance() as unknown as {
        compensate(...args: unknown[]): ReturnType<typeof StackUpdateRecoveryService.prototype.compensateWithCandidateOutcome>;
      };
      const outcome = await service.compensate(id, async () => undefined, undefined, 'failed_run');
      if (outcome.rolledBack) throw new Error('rolled back');
      return { failureClass: outcome.failureClass, text: outcome.reason ?? '' };
    }

    async function mountOnly(...names: string[]): Promise<import('vitest').MockInstance> {
      const { MountedFiles } = await import('../services/mountedFiles');
      return vi.spyOn(MountedFiles.prototype, 'has').mockImplementation((rel) => names.includes(rel));
    }

    it.each(ways.flatMap((way) => [[way, 'a file was kept'], [way, 'nothing was kept']] as const))('does not call it unchanged for %s when a write fails after the first one and %s', async (way, state) => {
      const isKept = state === 'a file was kept';
      const mounted = await mountOnly(...(isKept ? ['.env'] : []));
      // Not in the backup, and not mounted.
      put('a/docker-compose.yml', LIVE);
      put('a/compose.yaml', LIVE);
      const failing = onRestoreWrite(async (to, write) => {
        if (to !== at('a/compose.yaml') && to !== at('a/.env')) return write();
        throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
      });
      const { failureClass, text } = await run(way);
      failing.mockRestore();
      mounted.mockRestore();
      expect(fs.existsSync(at('a/docker-compose.yml'))).toBe(false);
      expect(failureClass).toBe('post_mutation');
      expect(text).toContain('no space left on device');
      expect(keptInStack().map((kept) => read('a', kept))).toEqual(isKept ? [ENV_LIVE] : []);
      expect(read('a/.env')).toBe(ENV_LIVE);
      if (isKept) expect(text).toContain(`"${keptInStack()[0]}"`);
      else expect(text).not.toContain('Sencho kept');
    });

    it.each(ways)('does not call it unchanged for %s when a removal fails after another one', async (way) => {
      const mounted = await mountOnly();
      const added = ['a/docker-compose.yml', 'a/docker-compose.yaml', 'a/compose.yml'];
      for (const file of added) put(file, LIVE);
      const unlink = fs.promises.unlink.bind(fs.promises);
      let removals = 0;
      const blocked = vi.spyOn(fs.promises, 'unlink').mockImplementation(async (target) => {
        if (added.some((file) => String(target) === at(file)) && (removals += 1) === 2) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
        return unlink(target);
      });
      const { failureClass, text } = await run(way);
      blocked.mockRestore();
      mounted.mockRestore();
      expect(added.filter((file) => fs.existsSync(at(file)))).toHaveLength(2);
      expect(failureClass).toBe('post_mutation');
      expect(text).toMatch(/Rollback aborted: could not remove stale .* \(EACCES\)/);
    });

    it.each(ways)('keeps nothing when the backup is damaged, for %s', async (way) => {
      const inode = fs.statSync(at('a/.env')).ino;
      fs.writeFileSync(path.join(tmpDir, 'backups', String(NODE), 'a', 'compose.yaml'), 'damaged');
      const { failureClass, text } = await run(way);
      expect(failureClass).toBe('pre_mutation');
      expect(text).toContain('the backup of compose.yaml is corrupt');
      expect(fs.existsSync(at('a/rollback-kept'))).toBe(false);
      expect(fs.statSync(at('a/.env')).ino).toBe(inode);
    });

    it('stays usable when a link was there before the keep', async () => {
      const id = await onlyFileBackup();
      link('a/compose.yaml', '../b/compose.yaml');
      const before = listing();
      expectRefused(await rollback(), before, /^"compose\.yaml" is reached through a link into another stack/);
      const { StackUpdateRecoveryService } = await import('../services/StackUpdateRecoveryService');
      expect(StackUpdateRecoveryService.getInstance().getCurrent(NODE, 'a')).toMatchObject({ id, status: 'active' });
      expect(sent()).toEqual([]);
    });
  });

  describe('an error after the rollback went through', () => {
    it('names the file from the answer of a recovery generation, without another lookup', async () => {
      await captureGeneration();
      put('a/.env', 'TAG=newer\n');
      const caches = await import('../helpers/cacheInvalidation');
      const failing = vi.spyOn(caches, 'invalidateNodeCaches').mockImplementationOnce(() => { throw new Error('cache failed'); });
      const lookUp = await watchLookups();
      const res = await rollback();
      failing.mockRestore();
      const lookups = lookUp.mock.calls.length;
      lookUp.mockRestore();
      expect(res.status, JSON.stringify(res.body)).toBe(500);
      const [kept] = keptInStack();
      expect(res.body.error).toMatch(/^cache failed\. /);
      expect(res.body.error).toContain(`"${kept}"`);
      expect(sent()).toEqual([res.body.error]);
      // The service's own, before the answer.
      expect(lookups).toBe(1);
    });

    it('names the file that the file backup kept, also when it is gone by then', async () => {
      mockDeployStack.mockImplementationOnce(async (...args: unknown[]) => { (args[3] as { beforeUp: () => void }).beforeUp(); });
      const notes = await import('../services/gitops/blueprintDeploymentProducers');
      let kept: string[] = [];
      const failing = vi.spyOn(notes, 'clearRollbackNoteForStack').mockImplementationOnce(() => {
        kept = keptInStack();
        kept.forEach((file) => fs.rmSync(at('a', file)));
        throw new Error('late failure');
      });
      const res = await rollback();
      failing.mockRestore();
      expect(res.status, JSON.stringify(res.body)).toBe(500);
      expect(kept).toHaveLength(1);
      expect(res.body.error).toMatch(/^late failure\. /);
      expect(res.body.error).toContain(`"${kept[0]}"`);
      expect(sent()).toEqual([res.body.error]);
    });
  });

  it('sends one alert that names what the undo of a recovery generation set aside', async () => {
    await captureGeneration();
    put('a/.env', 'TAG=newer\n');
    const { StackUpdateRecoveryService } = await import('../services/StackUpdateRecoveryService');
    const started = vi.spyOn(StackUpdateRecoveryService.prototype, 'hasStartedSince').mockResolvedValueOnce(true);
    const { DataRestoreFenceError } = await import('../helpers/dataRestoreFenceError');
    mockComposeUp.mockRejectedValueOnce(new DataRestoreFenceError('/srv/data', 'stack', 'directory'));
    const res = await rollback();
    expect(started).toHaveBeenCalled();
    expect(res.status, JSON.stringify(res.body)).toBe(409);
    expect(res.body.failureClass).toBe('pre_mutation');
    expect(res.body.error).toMatch(/"rollback-kept\/[^/]+-undone\/\.env"/);
    expect(sent()).toEqual([res.body.error]);
  });

  it.each([
    ['ROLLBACK_PROHIBITED', false], ['ROLLBACK_PROHIBITED', true],
    ['PREVIOUS_VERSION_RUNS', false], ['PREVIOUS_VERSION_RUNS', true],
  ] as const)('alerts for a recovery point refused with %s only when its undo is incomplete (complete: %s)', async (code, isComplete) => {
    await captureGeneration();
    // No service mounts it, so no kept file is named and only the undo decides.
    put('a/compose.yaml', LIVE);
    const { RollbackGenerationStore } = await import('../services/RollbackGenerationStore');
    mockComposeUp.mockImplementationOnce(async () => {
      if (!isComplete) vi.spyOn(RollbackGenerationStore, 'reconcileInterruptedRestore').mockRejectedValueOnce(new Error('disk full'));
      throw Object.assign(new Error('The recovery point was refused.'), { code });
    });
    const res = await rollback();
    expect(res.status, JSON.stringify(res.body)).toBe(409);
    expect(res.body.code).toBe(code);
    expect(res.body.failureClass).toBe(isComplete ? 'pre_mutation' : 'post_mutation');
    expect(keptInStack()).toEqual([]);
    expect(sent()).toEqual(isComplete ? [] : [res.body.error]);
  });

  it('keeps the reason and the name in an alert with a long policy text', async () => {
    const policy = await import('../services/PolicyEnforcement');
    vi.spyOn(policy, 'enforcePolicyPreDeploy').mockImplementationOnce(async () => {
      put('a/.env', 'TAG=mine\n');
      return { ok: false, bypassed: false, violations: [], policy: { name: 'x'.repeat(2000) } } as never;
    });
    const res = await rollback();
    expect(res.status).toBe(409);
    expect(sent()).toHaveLength(1);
    const shown = sanitizeNotificationMessage(sent()[0]);
    expect(shown.length).toBeLessThanOrEqual(1000);
    expect(shown).toContain('".env" was changed while the rollback ran');
    expect(shown).toContain(`"${keptInStack()[0]}"`);
  });
});

describe('looking up the files a rollback kept', () => {
  const now = async (...entries: Array<[place: string, inStack?: string]>) => (
    await (await files()).keptFilesNow('a', entries.map((parts) => keptEntryOf(...parts)))
  ).map((file) => file.path);

  it('finds them in the stack folder and elsewhere in the compose folder, and leaves out those that are gone', async () => {
    put('a/rollback-kept/t/.env', 'x');
    put('shared/app.env.before-rollback-t', 'x');
    put('common.env.before-rollback-t', 'x');
    expect(await now(
      ['a/rollback-kept/t/.env', 'rollback-kept/t/.env'], ['shared/app.env.before-rollback-t'], ['common.env.before-rollback-t'],
      ['shared/gone'], ['gone/app.env'], ['a/gone', 'gone'],
    )).toEqual(['rollback-kept/t/.env', '../shared/app.env.before-rollback-t', '../common.env.before-rollback-t']);
  });

  it.each(['..', '../x', 'a/../../x', '/x', '.', ''])('has no entry for a path that leads out of its folder: "%s"', (bad) => {
    const refused = expect.objectContaining({ code: 'INVALID_PATH' });
    expect(() => keptEntryOf(bad)).toThrow(refused);
    expect(() => keptEntryOf('shared/x', bad)).toThrow(refused);
  });

  it('has one entry for two spellings of a place', () => {
    expect(keptEntryOf('a/./x', './x')).toEqual(keptEntryOf('a/x', 'x'));
  });

  it.each(['../outside/secret', '/outside/secret'])('refuses a place %s that did not come from there', async (place) => {
    put('../outside/secret', 'x');
    await expect((await files()).keptFilesNow('a', [{ place }])).rejects.toMatchObject({ code: 'INVALID_PATH' });
  });

  it.each([
    ['../outside/z', 'an entry', () => [keptEntryOf('shared/x')]],
    ['../outside/z', 'no entry', () => []],
    ['..', 'an entry', () => [keptEntryOf('shared/x')]],
    ['a/../../outside', 'an entry', () => [keptEntryOf('shared/x')]],
  ])('refuses the stack name %s with %s before it looks at the disk', async (name, _what, entries) => {
    put('shared/x', 'x');
    const svc = await files();
    const spies = (['realpath', 'lstat'] as const).map((fn) => vi.spyOn(fs.promises, fn));
    try {
      spies.forEach((spy) => spy.mockClear());
      await expect(svc.keptFilesNow(name, entries())).rejects.toMatchObject({ code: 'INVALID_PATH' });
      spies.forEach((spy) => expect(spy).not.toHaveBeenCalled());
      fs.renameSync(root, `${root}-gone`);
      await expect(svc.keptFilesNow(name, entries())).rejects.toMatchObject({ code: 'INVALID_PATH' });
    } finally {
      spies.forEach((spy) => spy.mockRestore());
    }
    expect(await svc.keptFilesNow('a', [keptEntryOf('shared/x')])).toEqual([]);
  });

  it('answers a place that is told twice once, where it was told first', async () => {
    put('a/one', 'x');
    put('shared/two', 'x');
    expect(await now(['a/one', 'one'], ['shared/two'], ['a/./one'])).toEqual(['one', '../shared/two']);
  });

  it('goes on with the next stack when the folder of one leads out of the compose folder', async () => {
    const sent = await watchAlerts();
    fs.mkdirSync(path.join(path.dirname(root), 'outside'), { recursive: true });
    const { DatabaseService } = await import('../services/DatabaseService');
    const { RollbackGenerationStore } = await import('../services/RollbackGenerationStore');
    const { StackUpdateRecoveryService } = await import('../services/StackUpdateRecoveryService');
    const { keptEntryInStack } = await import('../services/keptFiles');
    for (const stack of ['a', 'b']) put(`${stack}/rollback-kept/T/.env`, 'TAG=kept\n');
    link('a', '../outside');
    const spies = [
      vi.spyOn(console, 'error').mockImplementation(() => undefined),
      vi.spyOn(DatabaseService.prototype, 'listStackUpdateRecoveryGenerationsForNode').mockReturnValue(
        ['a', 'b'].map((stack) => ({ id: `gen-${stack}`, node_id: NODE, stack_name: stack, content_path: `gen-${stack}`, status: 'active' })) as never,
      ),
      vi.spyOn(RollbackGenerationStore, 'reconcileInterruptedRestore').mockImplementation(async (_node, stack, _path, options) => {
        options?.onKept?.(keptEntryInStack(stack, 'rollback-kept/T/.env'));
        throw new Error('disk full');
      }),
      vi.spyOn(RollbackGenerationStore, 'recordToldKeptFiles').mockResolvedValue(undefined),
    ];
    await StackUpdateRecoveryService.getInstance().reconcileInterruptedRestoresAtStartup().catch(() => undefined);
    spies.forEach((spy) => spy.mockRestore());
    StackUpdateRecoveryService.resetForTests();
    expect(sent()).toHaveLength(1);
    expect(sent()[0]).toMatch(/a rollback of b .*"rollback-kept\/T\/\.env"/);
  });

  it.each(['outside', 'compose-other'])('does not follow a folder that is a link out of the compose folder, to %s', async (name) => {
    expect(path.basename(root)).toBe('compose');
    put(`../${name}/secret`, 'x');
    link('shared', `../${name}`);
    expect(await now(['shared/secret'])).toEqual([]);
  });

  it('finds them when the compose folder is itself a link', async () => {
    fs.renameSync(root, path.join(path.dirname(root), 'real'));
    fs.symlinkSync('real', root);
    put('a/rollback-kept/t/.env', 'x');
    put('shared/k', 'x');
    expect(await now(['a/.env', '.env'], ['a/rollback-kept/t/.env', 'rollback-kept/t/.env'], ['shared/k'])).toEqual(['.env', 'rollback-kept/t/.env', '../shared/k']);
  });

  it('leaves them out when the stack folder has become a link out of the compose folder', async () => {
    put('../outside/rollback-kept/t/.env', 'x');
    put('shared/k', 'x');
    link('a', '../outside');
    expect(await now(['a/rollback-kept/t/.env', 'rollback-kept/t/.env'], ['shared/k'])).toEqual(['../shared/k']);
  });

  it.each([
    ['the compose folder itself', '.', 'shared/k'],
    ['nothing', 'gone', '../shared/k'],
    ['itself', 'a', '../shared/k'],
  ])('shows a path when the stack folder has become a link to %s', async (_what, target, shown) => {
    put('shared/k', 'x');
    link('a', target);
    expect(await now(['shared/k'])).toEqual([shown]);
  });

  it('leaves out a link or a folder in the place of a kept file', async () => {
    put('shared/k', 'x');
    link('shared/linked', 'k');
    fs.mkdirSync(at('shared/folder'));
    expect(await now(['shared/linked'], ['shared/folder'], ['shared/k'])).toEqual(['../shared/k']);
  });

  it.each([
    ['one folder that cannot be read', () => at('shared'), ['one', '../shared/gone']],
    ['a compose folder that cannot be read', () => root, ['one', 'two', '../shared/gone']],
  ])('names what it cannot check behind %s', async (_what, folder, shown) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    put('a/one', 'x');
    const real = fs.promises.realpath.bind(fs.promises) as (target: unknown) => Promise<string>;
    const blocked = vi.spyOn(fs.promises, 'realpath').mockImplementation((async (target: unknown) => {
      if (String(target) === folder()) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
      return real(target);
    }) as never);
    const found = await now(['a/one', 'one'], ['a/two', 'two'], ['shared/gone']).finally(() => blocked.mockRestore());
    expect(found).toEqual(shown);
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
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
