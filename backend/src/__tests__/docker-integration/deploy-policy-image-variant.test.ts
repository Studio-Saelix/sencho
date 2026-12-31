/**
 * The image variant the deploy policy checks must be the one Compose would run.
 *
 * Every case writes a real project and lets the real Compose CLI read it, with
 * the gate, the service model and the image list as they ship. Only the CLI is
 * needed: `compose config` never asks the daemon. What the registry, the local
 * image store and the scanner would answer is given.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach, vi } from 'vitest';
import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { setupTestDb, cleanupTestDb } from '../helpers/setupTestDb';
import type { PolicyEnforcementOptions } from '../../services/PolicyEnforcement';

function composeAvailable(): boolean {
  try {
    execFileSync('docker', ['compose', 'version'], { stdio: 'ignore', timeout: 8_000, windowsHide: true });
    return true;
  } catch {
    return false;
  }
}

const HOOK = ['pre_start:', '  - image: hook:1', '    command: ["true"]'];
const JOB = 'jobs:\n  nightly:\n    image: hook:1\n    triggers:\n      schedule:\n        - cron: "0 0 * * *"\n';

/** The hook cases need a Compose that knows `pre_start`, and the job case one that knows `jobs`. */
const composeKnowsHooks = () => composeReads(web(...HOOK));
const composeKnowsJobs = () => composeReads(web(...HOOK) + JOB);
function composeReads(project: string): boolean {
  try {
    execFileSync('docker', ['compose', '-f', '-', 'config', '--quiet'], {
      input: `name: probe\n${project}`, stdio: ['pipe', 'ignore', 'ignore'], timeout: 30_000, windowsHide: true,
    });
    return true;
  } catch {
    return false;
  }
}

const DIGEST = `sha256:${'d'.repeat(64)}`;
/** The variant of each image the gate asked the registry for, as `ref platform`. */
const resolved = vi.hoisted(() => [] as string[]);
/** The variant of the image the node holds. */
const heldPlatform = vi.hoisted(() => ({ value: 'linux/amd64' }));
vi.mock('../../services/candidateImage', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../services/candidateImage')>(),
  nodePlatformFor: async () => ({ os: 'linux', architecture: 'amd64' }),
  localImageExists: async () => true,
  localImagePlatform: async () => 'linux/amd64',
  heldImage: async () => ({ platform: heldPlatform.value, digests: [DIGEST], severalVariants: false }),
  resolveCandidateImage: async (_nodeId: number, ref: string, platform: { os: string; architecture: string }) => {
    const label = `${platform.os}/${platform.architecture}`;
    resolved.push(`${ref} ${label}`);
    return {
      kind: 'candidate', ref, scanRef: `${ref}@${DIGEST}`, indexDigest: DIGEST, platformDigest: DIGEST, platform: label, qualification: 'exact',
    };
  },
}));

const web = (...lines: string[]) => ['services:', '  web:', '    image: web:1', ...lines.map((line) => `    ${line}`), ''].join('\n');
const SETTING = 'DOCKER_DEFAULT_PLATFORM=linux/arm64\n';
const FALSE_LINE = `NOTE="first line\n${SETTING.trim()}"\n`;

describe.skipIf(!composeAvailable())('the image variant the deploy policy checks', () => {
  let tmpDir: string;
  let base: string;
  let nodeId: number;
  let count = 0;
  let stack: string;
  /** The variant of each installed image the gate had scanned; `null` when none was named. */
  let scanned: Array<string | null>;

  const write = (rel: string, content: string) => {
    const target = path.join(base, stack, rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  };
  const leftovers = () => fs.readdirSync(os.tmpdir()).filter((name) => name.startsWith('sencho-platform-layer-'));

  async function gate(imageSource: PolicyEnforcementOptions['imageSource'], more: Partial<PolicyEnforcementOptions> = {}) {
    const { enforcePolicyPreDeploy } = await import('../../services/PolicyEnforcement');
    resolved.length = 0;
    scanned = [];
    return enforcePolicyPreDeploy(stack, nodeId, { bypass: false, actor: 'u', imageSource, ...more });
  }

  /** What an update, a plain deploy and an operation that pulls nothing are checked for. */
  async function checked() {
    await gate('registry');
    const update = [...resolved];
    await gate('compose');
    const deploy = [...scanned];
    await gate('installed');
    expect(leftovers()).toEqual([]);
    return { update, deploy, installed: scanned };
  }
  const NODE = { update: ['web:1 linux/amd64'], deploy: [null], installed: [null] };
  const ARM = { update: ['web:1 linux/arm64'], deploy: ['linux/arm64'], installed: ['linux/arm64'] };

  beforeAll(async () => {
    tmpDir = await setupTestDb();
    const { NodeRegistry } = await import('../../services/NodeRegistry');
    const { DatabaseService } = await import('../../services/DatabaseService');
    nodeId = NodeRegistry.getInstance().getDefaultNodeId();
    base = NodeRegistry.getInstance().getComposeDir(nodeId);
    DatabaseService.getInstance().createScanPolicy({
      name: 'gate', node_id: null, node_identity: '', stack_pattern: null, max_severity: 'HIGH',
      block_on_deploy: 1, block_on_severity: 1, block_on_kev: 0, block_on_fixable: 0, enabled: 1, replicated_from_control: 0,
    });
  });
  afterAll(() => cleanupTestDb(tmpDir));

  beforeEach(async () => {
    count += 1;
    heldPlatform.value = 'linux/amd64';
    stack = `variant${count}`;
    const TrivyService = (await import('../../services/TrivyService')).default;
    vi.spyOn(TrivyService.getInstance(), 'isTrivyAvailable').mockReturnValue(true);
    vi.spyOn(TrivyService.getInstance(), 'scanImagePreflight').mockImplementation(async (_ref, _nodeId, _stack, options) => {
      if (!options?.scanRef) scanned.push(options?.platform ?? null);
      return { id: 1, status: 'completed', highest_severity: 'LOW', scanned_at: Date.now(), image_digest: DIGEST } as never;
    });
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('is the one of the node when the project names none', async () => {
    write('compose.yaml', web());
    expect(await checked()).toEqual(NODE);
  });

  it('is the one the project .env names', async () => {
    write('compose.yaml', web());
    write('.env', SETTING);
    expect(await checked()).toEqual(ARM);
  });

  it('is the one a project env file names', async () => {
    const { DatabaseService } = await import('../../services/DatabaseService');
    write('compose.yaml', web());
    write('.env', 'DOCKER_DEFAULT_PLATFORM=linux/386\n');
    write('prod.env', SETTING);
    DatabaseService.getInstance().setStackProjectEnvFiles(nodeId, stack, ['prod.env']);
    expect(await checked()).toEqual(ARM);
  });

  it('is the one an env file named by the Compose environment names', async () => {
    write('compose.yaml', web());
    write('prod.env', SETTING);
    write('.env', 'COMPOSE_ENV_FILES=prod.env\n');
    expect(await checked()).toEqual(NODE);
    vi.stubEnv('COMPOSE_ENV_FILES', 'prod.env');
    expect(await checked()).toEqual(ARM);
  });

  it('is the one the environment Sencho gives Compose names, before the .env', async () => {
    write('compose.yaml', web());
    write('.env', 'DOCKER_DEFAULT_PLATFORM=linux/386\n');
    vi.stubEnv('DOCKER_DEFAULT_PLATFORM', 'linux/arm64');
    expect(await checked()).toEqual(ARM);
  });

  it('is not taken from a line inside another value', async () => {
    write('compose.yaml', web());
    write('.env', FALSE_LINE);
    expect(await checked()).toEqual(NODE);
  });

  it('is not taken from the env file of a service', async () => {
    write('compose.yaml', web('env_file: ./app.env'));
    write('app.env', SETTING);
    expect(await checked()).toEqual(NODE);
  });

  it('is the one the service names, before the one of the project', async () => {
    write('compose.yaml', `${web('platform: linux/386')}  api:\n    image: api:1\n`);
    write('.env', SETTING);
    expect(await checked()).toEqual({
      update: expect.arrayContaining(['web:1 linux/386', 'api:1 linux/arm64']),
      deploy: expect.arrayContaining(['linux/386', 'linux/arm64']),
      installed: expect.arrayContaining(['linux/386', 'linux/arm64']),
    });
  });

  it.each([['is the one of the project', 'linux/arm64', 'linux/arm64'], ['is the held one until the build brings the one of the project', 'linux/amd64', null]])(
    '%s for an image it builds', async (_name, platform, expected) => {
      heldPlatform.value = platform;
      write('compose.yaml', 'services:\n  web:\n    build: .\n');
      write('.env', SETTING);
      await gate('registry');
      expect({ resolved: [...resolved], scanned }).toEqual({ resolved: [], scanned: [expected] });
    },
  );

  describe('for a hook', () => {
    const hook = (...lines: string[]) => ['pre_start:', '  - command: ["true"]', ...lines.map((line) => `    ${line}`)];
    const own = ['image: hook:1'];

    it.skipIf(!composeKnowsHooks()).each<[string, string[], string, Awaited<ReturnType<typeof checked>>]>([
      ['its own image', hook(...own), SETTING,
        { update: ['web:1 linux/arm64', 'hook:1 linux/amd64'], deploy: ['linux/arm64'], installed: ['linux/arm64', null] }],
      ['its own image and a platform', hook(...own, 'platform: linux/386'), SETTING,
        { update: ['web:1 linux/arm64', 'hook:1 linux/amd64'], deploy: ['linux/arm64'], installed: ['linux/arm64', null] }],
      ['the image of its service, on a platform the service names', ['platform: linux/386', ...hook()], '',
        { update: ['web:1 linux/386'], deploy: ['linux/386'], installed: ['linux/386', null] }],
      ['the image of its service', hook(), SETTING,
        { update: ['web:1 linux/arm64'], deploy: ['linux/arm64'], installed: ['linux/arm64', null] }],
    ])('is the one of the node as well, with %s', async (_name, lines, env, expected) => {
      write('compose.yaml', web(...lines));
      write('.env', env);
      const result = await checked();
      expect({ ...result, update: result.update.sort() }).toEqual({ ...expected, update: expected.update.sort() });
    });

    const ID = `sha256:${'e'.repeat(64)}`;
    it.skipIf(!composeKnowsHooks()).each([
      ['allowed', 'LOW', true],
      ['refused', 'CRITICAL', false],
    ])('is read by its local ID when the hook names one, and %s', async (_name, severity, ok) => {
      const TrivyService = (await import('../../services/TrivyService')).default;
      const seen: string[] = [];
      vi.spyOn(TrivyService.getInstance(), 'scanImagePreflight').mockImplementation(async (ref) => {
        seen.push(ref);
        return { id: 1, status: 'completed', highest_severity: ref === ID ? severity : 'LOW', scanned_at: Date.now(), image_digest: DIGEST } as never;
      });
      // The image of a service that is an ID is left out of the list.
      write('compose.yaml', `${web(...hook(`image: ${ID}`))}  api:\n    image: ${DIGEST}\n`);
      for (const source of ['compose', 'installed'] as const) {
        seen.length = 0;
        expect((await gate(source)).ok).toBe(ok);
        expect(seen.sort()).toEqual([ID, 'web:1']);
      }
    });

    // What a job pulls when its image is missing is judged later, just before the stack comes up.
    it.skipIf(!composeKnowsJobs())('is the one of a job too when a job always pulls the image of the hook', async () => {
      const project = web('pull_policy: never', ...hook(...own));
      for (const [content, asked] of [
        [project, ['linux/amd64']],
        [project + JOB, ['linux/amd64']],
        [`${project}${JOB}    platform: linux/386\n`, ['linux/amd64']],
        [`${project}${JOB}    platform: linux/386\n    pull_policy: always\n`, ['linux/386', 'linux/amd64']],
        [`${project}${JOB}    platform: linux/386\n    pull_policy: never\n`, ['linux/amd64']],
        [`${web('pull_policy: never')}${JOB}    platform: linux/386\n`, ['linux/amd64']],
      ] as const) {
        write('compose.yaml', content);
        await gate('compose');
        expect([...new Set(resolved)].sort()).toEqual(asked.map((platform) => `hook:1 ${platform}`));
      }
    });

    it('is not the platform the rendered project gives the hook', async () => {
      const { ComposeService } = await import('../../services/ComposeService');
      vi.spyOn(ComposeService.prototype as unknown as { captureCompose: () => Promise<string> }, 'captureCompose').mockResolvedValue(JSON.stringify({
        'x-sencho-platform': 'linux/arm64',
        services: {
          web: { image: 'web:1', platform: 'linux/386', pre_start: [{ platform: 'linux/386' }, { image: 'hook:1', platform: 'linux/386' }] },
          api: { pre_start: [{ image: 'web:1' }, {}] },
        },
        jobs: { nightly: { image: 'job:1' }, weekly: { platform: 'linux/386', pull_policy: 'always' } },
      }));
      write('compose.yaml', web());
      expect(await ComposeService.getInstance(nodeId).projectPlatforms(stack)).toEqual({
        services: [
          { name: 'web', image: 'web:1', platform: 'linux/386', hooks: ['web:1', 'hook:1'] },
          { name: 'api', image: `${stack}-api`, platform: 'linux/arm64', generated: true, hooks: ['web:1', `${stack}-api`] },
        ],
        jobs: [
          { image: 'job:1', platform: 'linux/arm64', ownPlatform: false, pullPolicy: null },
          { image: `${stack}-weekly`, platform: 'linux/386', ownPlatform: true, pullPolicy: 'always' },
        ],
        fallback: 'linux/arm64',
      });
    });
  });

  it('counts as a failed scan when Compose cannot render the project', async () => {
    write('compose.yaml', web());
    write('.env', SETTING);
    const { ComposeService } = await import('../../services/ComposeService');
    vi.spyOn(ComposeService.prototype, 'listStackImages').mockResolvedValue(['web:1']);
    write('compose.yaml', web('container_name: ${NAME:?no name}'));
    const result = await gate('compose');
    expect(result.ok).toBe(false);
    expect(result.violations[0].error).toContain('these required variables have no value: NAME');
    expect({ resolved, scanned }).toEqual({ resolved: [], scanned: [] });
  });

  describe('for a project that is not the one in the stack folder', () => {
    const composeService = async () => (await import('../../services/ComposeService')).ComposeService.getInstance(nodeId);

    it('is read from the decrypted copy a deploy from Git runs', async () => {
      const { gitSecretsAreaBase } = await import('../../services/gitops/managedPaths');
      write('compose.yaml', web());
      write('.env', 'DOCKER_DEFAULT_PLATFORM=ENC[AES256_GCM,data:x,type:str]\n');
      const overlayDir = path.join(gitSecretsAreaBase(), String(nodeId), stack, '00000000-0000-4000-8000-000000000001');
      fs.mkdirSync(overlayDir, { recursive: true });
      fs.writeFileSync(path.join(overlayDir, 'compose.yaml'), web());
      fs.writeFileSync(path.join(overlayDir, '.env'), SETTING);
      const compose = await composeService();
      await gate('registry', { overlayDir });
      expect(resolved).toEqual(['web:1 linux/arm64']);

      fs.writeFileSync(path.join(overlayDir, 'compose.yaml'), web('container_name: ${NAME:?text}'));
      await expect(compose.projectPlatforms(stack, { overlayDir })).rejects.toThrow(/^Sencho could not render the Compose files$/);

      // A decrypted value that is not a platform stays out of the failure.
      fs.writeFileSync(path.join(overlayDir, 'compose.yaml'), web('platform: ${VALUE}'));
      for (const value of ['decrypted-text', 'linux/decrypted-text', 'linux/arm64/decrypted-text']) {
        fs.writeFileSync(path.join(overlayDir, '.env'), `VALUE=${value}\n`);
        const failed = await gate('registry', { overlayDir });
        expect(failed.ok).toBe(false);
        expect(failed.violations[0].error).toContain('the project names a platform Sencho does not know');
        expect(JSON.stringify(failed)).not.toContain('decrypted-text');
      }
    });

    it.each(['the stack folder', 'a rollback point'])('is not repeated when a project from Git in %s names no known platform', async (where) => {
      const { DatabaseService } = await import('../../services/DatabaseService');
      const compose = await composeService();
      write('compose.yaml', web('platform: ${VALUE}'));
      write('.env', 'VALUE=other-text\n');
      const project = { dir: path.join(base, stack), assertInputs: async () => undefined };
      const read = () => compose.projectPlatforms(stack, where === 'a rollback point' ? { project: project as never, invocation: null } : undefined);
      expect((await read()).services[0].platform).toBe('other-text');
      vi.spyOn(DatabaseService.getInstance(), 'getGitSource').mockReturnValue({} as never);
      expect((await read()).services[0].platform).toBe('(hidden)');
      write('.env', 'VALUE=linux/arm64\n');
      expect((await read()).services[0].platform).toBe('linux/arm64');
    });

    it.each([
      ['wasi/wasm', 'web:1 wasi/wasm'],
      ['linux/arm/7', 'web:1 linux/arm'],
      ['windows(10.0.17763)/amd64', null],
    ])('leaves the other services alone when one in a project from Git names %s', async (platform, web1) => {
      const { DatabaseService } = await import('../../services/DatabaseService');
      vi.spyOn(DatabaseService.getInstance(), 'getGitSource').mockReturnValue({} as never);
      write('compose.yaml', `${web(`platform: ${platform}`)}  api:\n    image: api:1\n`);
      write('.env', SETTING);
      const result = await gate('registry');
      expect([...resolved].sort()).toEqual(['api:1 linux/arm64', ...(web1 ? [web1] : [])]);
      expect(result.violations.map(({ imageRef }) => imageRef)).toEqual(web1 ? [] : ['web:1']);
      expect(JSON.stringify(result)).not.toContain('17763');
    });

    it('is read for new content with the files the stack folder keeps', async () => {
      const compose = await composeService();
      const read = async () => (await compose.projectPlatformsForContent(stack, web())).services;
      expect(await read()).toEqual([{ name: 'web', image: 'web:1', platform: null, hooks: [] }]);
      write('compose.yaml', 'services:\n  old:\n    image: old:1\n');
      write('.env', SETTING);
      expect(await read()).toEqual([{ name: 'web', image: 'web:1', platform: 'linux/arm64', hooks: [] }]);
      write('compose.override.yaml', web('platform: linux/386'));
      expect(await read()).toEqual([{ name: 'web', image: 'web:1', platform: 'linux/386', hooks: [] }]);
      expect(leftovers()).toEqual([]);
      expect(fs.readdirSync(path.join(base, stack)).sort()).toEqual(['.env', 'compose.override.yaml', 'compose.yaml']);
    });

    it('is read from a staged Git version, with the profiles that will run', async () => {
      const { GitSourceService } = await import('../../services/GitSourceService');
      const { stackManagedRoot } = await import('../../services/gitops/directApplication');
      const staged = path.join(stackManagedRoot(stack), 'generations', 'candidate-1');
      fs.mkdirSync(staged, { recursive: true });
      fs.writeFileSync(path.join(staged, 'compose.yaml'), web('profiles: [extra]'));
      fs.writeFileSync(path.join(staged, 'prod.yaml'), 'services:\n  api:\n    image: api:1\n    platform: linux/386\n');
      fs.writeFileSync(path.join(staged, '.env'), SETTING);
      const read = (candidateDir: string, app: object = {}) => GitSourceService.getInstance().stagedCandidatePlatforms(
        stack,
        { id: 'app', compose_paths_json: '["compose.yaml","prod.yaml"]', context_dir: null, sync_env: 1, target_mode: 'direct', ...app } as never,
        { id: 'gen', candidate_dir: candidateDir, commit_sha: 'c'.repeat(40), secret_capability_json: null } as never,
      );
      const platforms = async (app?: object) =>
        Object.fromEntries((await read('generations/candidate-1', app)).services.map(({ name, platform }) => [name, platform]));
      const both = { web: 'linux/arm64', api: 'linux/386' };
      expect(await platforms()).toEqual({ api: 'linux/386' });
      // Each node of a Blueprint activates its own profiles.
      expect(await platforms({ target_mode: 'blueprint' })).toEqual(both);
      fs.appendFileSync(path.join(staged, '.env'), 'COMPOSE_PROFILES=extra\n');
      expect(await platforms()).toEqual(both);

      // Without a synced .env the deploy keeps the one of the stack folder.
      fs.rmSync(path.join(staged, '.env'));
      write('.env', `${SETTING}COMPOSE_PROFILES=extra\n`);
      expect(await platforms({ sync_env: 0 })).toEqual(both);
      expect(await platforms({ sync_env: 1 })).toEqual({ api: 'linux/386' });
      await expect(read('../../elsewhere')).rejects.toThrow('not in its folder');
    });
  });
});
