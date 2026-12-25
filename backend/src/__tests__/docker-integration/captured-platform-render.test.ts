/**
 * The platform a policy judges for a rollback or a service restore must be the
 * one Compose would run.
 *
 * Every case captures a real rollback point, replaces the live files with the
 * version being rolled back from, and lets the real Compose CLI read the
 * platform. Only the CLI is needed: `compose config` never asks the daemon, and
 * what the daemon would say about the image is given.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach, vi } from 'vitest';
import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { setupTestDb, cleanupTestDb } from '../helpers/setupTestDb';

function composeAvailable(): boolean {
  try {
    execFileSync('docker', ['compose', 'version'], { stdio: 'ignore', timeout: 8_000, windowsHide: true });
    return true;
  } catch {
    return false;
  }
}

const IMAGE = `sha256:${'e'.repeat(64)}`;
const HOLD = 'sencho-rb/aaaaaaaaaaaa/web:hold';
const FALSE_LINE = 'NOTE="first line\nDOCKER_DEFAULT_PLATFORM=linux/386"\n';
const web = (...lines: string[]) => ['services:', '  web:', '    image: web:1', ...lines.map((line) => `    ${line}`), ''].join('\n');
/** Another file's `web` service, on the platform only the captured version uses. */
const OTHER_PLATFORM = web('platform: linux/386');

describe.skipIf(!composeAvailable())('the platform a captured project runs on', () => {
  let tmpDir: string;
  let base: string;
  let nodeId: number;
  let count = 0;
  let stack: string;
  /** The variant of every image `judged` named last. */
  let variants: Array<string | null>;

  const write = (rel: string, content: string) => {
    const target = path.join(base, stack, rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  };
  const leftovers = () => fs.readdirSync(os.tmpdir()).filter((name) => /^sencho-(captured-project|platform-layer)-/.test(name));

  /** Capture the stack as it is now, then make `change` to the live files. */
  async function capture(change: () => void = () => undefined): Promise<string> {
    const { resolveComposeProjectContext } = await import('../../services/composeProjectContext');
    const id = await (await resolveComposeProjectContext(nodeId, stack)).backupFromContext('deployment');
    change();
    return id;
  }

  /** What the gate is asked to judge for `web` when rolling back to `generation`. */
  async function judged(generation: string) {
    const { resolveHeldImageTargets } = await import('../../services/capturedImageTarget');
    const before = fs.readdirSync(path.join(base, stack), { recursive: true });
    const kept = leftovers();
    const result = await resolveHeldImageTargets(
      { node_id: nodeId, stack_name: stack, content_path: generation } as never,
      [{
        serviceName: 'web', scale: 1, hasBuild: false, declaredImageRef: null, referenceKind: 'moving_tag',
        replicas: [{ containerId: 'c1', imageId: IMAGE, repoDigest: null, state: 'running', rollbackTag: HOLD }],
      }] as never,
    );
    expect(fs.readdirSync(path.join(base, stack), { recursive: true })).toEqual(before);
    expect(leftovers()).toEqual(kept);
    if (!result.ok) throw new Error(result.error);
    const [{ platform, unproven }, ...others] = result.images;
    variants = [platform, ...others.map((image) => image.platform)];
    return { platform, unproven };
  }

  beforeAll(async () => {
    tmpDir = await setupTestDb();
    const { NodeRegistry } = await import('../../services/NodeRegistry');
    nodeId = NodeRegistry.getInstance().getDefaultNodeId();
    base = NodeRegistry.getInstance().getComposeDir(nodeId);
  });
  afterAll(() => cleanupTestDb(tmpDir));

  beforeEach(async () => {
    count += 1;
    stack = `render${count}`;
    fs.mkdirSync(path.join(base, 'common'), { recursive: true });
    fs.writeFileSync(path.join(base, 'shared.env'), 'GREETING=hello\n');
    fs.writeFileSync(path.join(base, 'common', 'other.yml'), OTHER_PLATFORM);
    const DockerController = (await import('../../services/DockerController')).default;
    vi.spyOn(DockerController.prototype, 'getDocker').mockReturnValue({
      getImage: () => ({
        inspect: async () => ({
          Id: IMAGE, Os: 'linux', Architecture: 'amd64', Descriptor: { mediaType: 'application/vnd.oci.image.index.v1+json' },
        }),
      }),
      modem: {
        dial: (_options: unknown, done: (error: unknown, data: unknown) => void) => done(null, {
          Manifests: ['amd64', '386'].map((architecture) => ({
            Kind: 'image', Available: true, ImageData: { Platform: { os: 'linux', architecture } },
          })),
        }),
      },
    } as never);
  });
  afterEach(() => { vi.restoreAllMocks(); });

  const PROVEN_DEFAULT = { platform: null, unproven: undefined };
  const PROVEN_386 = { platform: 'linux/386', unproven: undefined };

  describe('the project default', () => {
    it('is not taken from a line inside another value', async () => {
      write('compose.yaml', web());
      write('.env', FALSE_LINE);
      expect(await judged(await capture())).toEqual(PROVEN_DEFAULT);
    });

    it('is read next to such a value, and an own platform wins over it', async () => {
      write('compose.yaml', web());
      write('.env', 'NOTE="first line\nDOCKER_DEFAULT_PLATFORM=linux/amd64"\nDOCKER_DEFAULT_PLATFORM=linux/386\n');
      const byDefault = await capture(() => write('compose.yaml', web('platform: linux/amd64')));
      expect(await judged(byDefault)).toEqual(PROVEN_386);
      expect(await judged(await capture())).toEqual(PROVEN_DEFAULT);
    });

    it('cannot be answered by the project itself', async () => {
      write('compose.yaml', `x-sencho-platform: linux/386\n${web()}`);
      expect(await judged(await capture())).toEqual(PROVEN_DEFAULT);
      write('compose.yaml', `x-sencho-platform: [linux/386]\n${web()}`);
      expect(await judged(await capture())).toMatchObject({ unproven: expect.any(String) });
    });

    it.each([
      ['its own service', { web: ['web:1'] }],
      ['another service', { api: ['web:1'] }],
    ])('leaves the image of a hook of %s to the node, next to the variant of the service', async (_name, hooks: Record<string, string[]>) => {
      const { ComposeService } = await import('../../services/ComposeService');
      const read = vi.spyOn(ComposeService.prototype, 'projectPlatforms').mockResolvedValue({
        services: ['web', 'api'].map((name) => ({ name, image: `${name}:1`, platform: 'linux/386', hooks: hooks[name] ?? [] })),
        fallback: 'linux/386',
      });
      write('compose.yaml', web());
      await judged(await capture());
      expect(variants).toEqual(['linux/386', null]);
      // A restore of one service starts no hook of another one.
      const live = await ComposeService.getInstance(nodeId).servicePlatforms(stack);
      expect(live.get('web')?.hook).toBe('web' in hooks);
      read.mockResolvedValue({ services: [{ name: 'web', image: 'web:1', platform: 'linux/amd64', hooks: ['web:1'] }], fallback: null });
      await judged(await capture());
      expect(variants).toEqual([null]);
    });

    it('for a service restore follows the files Compose picks for the live project', async () => {
      const { ComposeService } = await import('../../services/ComposeService');
      const live = async () => Object.fromEntries(
        [...await ComposeService.getInstance(nodeId).servicePlatforms(stack)].map(([name, { platform }]) => [name, platform]),
      );
      write('compose.yaml', web());
      write('.env', FALSE_LINE);
      expect(await live()).toEqual({ web: null });
      write('compose.override.yaml', web('platform: linux/arm64'));
      expect(await live()).toEqual({ web: 'linux/arm64' });
      // The chain moves the project directory; the stack's own `.env` still counts.
      write('nested/prod.yaml', `${web()}  api:\n    image: api:1\n    platform: linux/arm64\n`);
      write('.env', 'COMPOSE_FILE=nested/prod.yaml\nDOCKER_DEFAULT_PLATFORM=linux/386\n');
      expect(await live()).toEqual({ web: 'linux/386', api: 'linux/arm64' });
      expect(leftovers()).toEqual([]);
    });
  });

  describe('files outside the stack folder', () => {
    it.each<[string, string, typeof PROVEN_386 | typeof PROVEN_DEFAULT]>([
      ['env_file', web('env_file: ../shared.env'), PROVEN_DEFAULT],
      ['extends', 'services:\n  web:\n    extends: { file: ../common/other.yml, service: web }\n', PROVEN_386],
      ['include', 'include: [../common/other.yml]\nservices:\n  api:\n    image: api:1\n', PROVEN_386],
    ])('are read as they are now, through %s', async (_name, compose, expected) => {
      write('compose.yaml', compose);
      const generation = await capture(() => write('compose.yaml', web('platform: linux/arm64')));
      expect(await judged(generation)).toEqual(expected);
      expect(fs.readFileSync(path.join(base, 'common', 'other.yml'), 'utf8')).toBe(OTHER_PLATFORM);
    });

    it('are read through a link the rollback point could not hold', async () => {
      fs.writeFileSync(path.join(base, 'shared.env'), 'DOCKER_DEFAULT_PLATFORM=linux/386\n');
      write('compose.yaml', web());
      fs.symlinkSync('../shared.env', path.join(base, stack, '.env'));
      expect(await judged(await capture())).toEqual(PROVEN_386);
    });

    it.each([
      ['are read', () => undefined],
      ['were removed since', (file: string) => fs.rmSync(file)],
    ])('stay untouched when a linked folder and files in it are all inputs and %s', async (_name, change) => {
      const common = path.join(base, 'common');
      const appEnv = path.join(common, 'app.env');
      fs.writeFileSync(appEnv, 'GREETING=hello\n');
      write('compose.yaml', `${web(
        'platform: linux/386', 'configs: [shared]', 'env_file: [{ path: ./linked/app.env, required: false }]',
      )}configs:\n  shared: { file: ./linked }\n`);
      fs.symlinkSync('../common', path.join(base, stack, 'linked'));
      const generation = await capture(() => change(appEnv));
      const before = fs.readdirSync(common);
      const result = await judged(generation);
      expect(fs.readdirSync(common)).toEqual(before);
      expect(result).toEqual(PROVEN_386);
    });
  });

  describe('files inside the stack folder', () => {
    it('are the captured ones, also when an outside file leads back to them', async () => {
      write('base.yml', OTHER_PLATFORM);
      fs.writeFileSync(
        path.join(base, 'common', 'back.yml'),
        `services:\n  web:\n    extends: { file: ../${stack}/base.yml, service: web }\n`,
      );
      for (const file of ['./base.yml', '../common/back.yml']) {
        write('compose.yaml', [
          'services:', `  web:\n    extends: { file: ${file}, service: web }`,
          '  api:\n    extends: { file: ./base.yml, service: web }', '',
        ].join('\n'));
        write('base.yml', OTHER_PLATFORM);
        const generation = await capture(() => write('base.yml', web()));
        expect(await judged(generation)).toEqual(PROVEN_386);
      }
    });

    it('that were added since count only where the rollback reads them', async () => {
      write('compose.yaml', web('env_file: ../shared.env'));
      const generation = await capture(() => write('.env', 'DOCKER_DEFAULT_PLATFORM=linux/386\n'));
      // The point pins "no project env file", so the added one is not read.
      expect(await judged(generation)).toEqual(PROVEN_DEFAULT);
    });

    it('that were added since beside an included file prove nothing when they change the platform', async () => {
      const { RollbackGenerationStore } = await import('../../services/RollbackGenerationStore');
      const { resolveRollbackInventory } = await import('../../services/rollbackInventory');
      write('compose.yaml', 'include: [./sub/app.yml]\nservices:\n  api:\n    image: api:1\n    env_file: ../shared.env\n');
      write('sub/app.yml', web('platform: ${VARIANT:-linux/amd64}'));
      const generation = await capture(() => write('sub/.env', 'GREETING=hello\n'));
      expect(await judged(generation)).toEqual(PROVEN_DEFAULT);
      write('sub/.env', 'VARIANT=linux/386\n');
      expect(await judged(generation)).toMatchObject({ unproven: expect.stringContaining('added since') });
      // The rollback does keep the added file, and Compose would read it.
      const live = (await resolveRollbackInventory(nodeId, stack)).entries.map((entry) => entry.relativePath);
      await RollbackGenerationStore.restoreGeneration(nodeId, stack, generation, live);
      expect(fs.existsSync(path.join(base, stack, 'sub', '.env'))).toBe(true);
    });

    /** Roll the files back for real, and tell what the stack folder then has at `rel`. */
    async function afterRollback(generation: string, rel: string): Promise<string | null> {
      const { resolveComposeProjectContextForGeneration } = await import('../../services/composeProjectContext');
      await (await resolveComposeProjectContextForGeneration(nodeId, stack, generation)).restoreFromContext();
      const file = path.join(base, stack, rel);
      return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
    }
    const absolute = (rel: string) => path.join(base, stack, rel);

    it.each([
      ['extends', () => `services:\n  web:\n    extends: { file: ${absolute('sub.yml')}, service: web }\n`],
      ['include', () => `include: [${absolute('sub.yml')}]\nservices:\n  api:\n    image: api:1\n`],
    ])('are read live by absolute path when the rollback leaves them alone, through %s', async (_name, compose) => {
      write('sub.yml', web());
      write('compose.yaml', compose());
      const generation = await capture(() => write('sub.yml', OTHER_PLATFORM));
      expect(await judged(generation)).toEqual(PROVEN_386);
      expect(await afterRollback(generation, 'sub.yml')).toBe(OTHER_PLATFORM);
    });

    it('prove nothing by absolute path when the rollback would remove them', async () => {
      const { RollbackGenerationStore } = await import('../../services/RollbackGenerationStore');
      write('sub.yml', OTHER_PLATFORM);
      write('compose.yaml', `services:\n  web:\n    extends: { file: ${absolute('sub.yml')}, service: web }\n`);
      const generation = await capture();
      // Points from before uncaptured inputs were recorded remove what the live project declares.
      const file = path.join(RollbackGenerationStore.getGenerationDir(nodeId, stack, generation), 'generation.json');
      const { uncapturedInputs: _inputs, uncapturedRelativePaths: _paths, ...older } = JSON.parse(fs.readFileSync(file, 'utf8'));
      fs.writeFileSync(file, JSON.stringify(older));
      expect(await judged(generation)).toEqual(PROVEN_386);
      write('compose.yaml', 'services:\n  web:\n    extends: { file: ./sub.yml, service: web }\n');
      expect(await judged(generation)).toMatchObject({ unproven: expect.stringContaining('still holds the current version') });
      expect(await afterRollback(generation, 'sub.yml')).toBeNull();
    });

    it('prove nothing by absolute path when the point manages them, whatever name leads there', async () => {
      const { RollbackGenerationStore } = await import('../../services/RollbackGenerationStore');
      write('sub.yml', OTHER_PLATFORM);
      fs.symlinkSync('sub.yml', absolute('alias.yml'));
      write('compose.yaml', `services:\n  web:\n    extends: { file: ${absolute('alias.yml')}, service: web }\n`);
      const generation = await capture(() => write('compose.yaml', web()));
      expect(await judged(generation)).toEqual(PROVEN_386);
      // A Git-managed file the stack did not have at capture: the rollback removes it.
      const file = path.join(RollbackGenerationStore.getGenerationDir(nodeId, stack, generation), 'generation.json');
      const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
      manifest.managedRelativePaths.push('sub.yml');
      manifest.entries.push({ ...manifest.entries[0], relativePath: 'sub.yml', state: 'tombstoned', contentSha256: null, sizeBytes: null });
      fs.writeFileSync(file, JSON.stringify(manifest));
      expect(await judged(generation)).toMatchObject({ unproven: expect.stringContaining('still holds the current version') });
      expect(await afterRollback(generation, 'sub.yml')).toBeNull();
    });

    it('prove nothing by absolute path when the rollback would replace them', async () => {
      write('base.yml', OTHER_PLATFORM);
      write('compose.yaml', [
        'services:', `  web:\n    extends: { file: ${absolute('base.yml')}, service: web }`,
        '  api:\n    extends: { file: ./base.yml, service: web }', '',
      ].join('\n'));
      const generation = await capture(() => write('base.yml', web()));
      expect(await judged(generation)).toMatchObject({ unproven: expect.stringContaining('still holds the current version') });
      expect(await afterRollback(generation, 'base.yml')).toBe(OTHER_PLATFORM);
    });
  });
});
