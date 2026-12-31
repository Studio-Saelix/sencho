/**
 * Docker-backed: a stack whose `pre_start` hook failed, or still runs because
 * the Compose that started it was cut off, stays usable. Compose records no
 * folder on a hook container, so it is judged by its service container.
 *
 * Skipped automatically when Docker is unavailable or its Compose does not know
 * `pre_start`. The claim rules themselves are in docker-controller.test.ts.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { execFileSync, spawn } from 'child_process';
import { randomUUID } from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import request from 'supertest';
import '../helpers/allowLoopbackTargets';
import { startHttpsGitRepo, type HttpsGitRepo } from '../helpers/httpsGitRepo';
import { setupTestDb, cleanupTestDb, loginAsTestAdmin } from '../helpers/setupTestDb';

const IMAGE = 'alpine:3.20';
// Not the image of the service: a capture must not take the hook for a replica.
const HOOK_IMAGE = 'busybox:1.36';
const SLEEP = '["sleep", "600"]';

function docker(...args: string[]): string {
  return execFileSync('docker', args, { encoding: 'utf8', timeout: 120_000, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

/** Without a `hook`, no service of the file has one. */
const compose = (hook: string | null, image = IMAGE) => [
  'services:',
  '  web:',
  `    image: ${image}`,
  '    pull_policy: missing',
  '    init: true',
  `    command: ${SLEEP}`,
  '    volumes: ["data:/data"]',
  // Puts the id of another container in the hook's VolumesFrom too.
  '    volumes_from: ["side"]',
  ...(hook === null ? [] : [
    '    pre_start:',
    `      - image: ${HOOK_IMAGE}`,
    '        init: true',
    `        command: ${hook}`,
  ]),
  '  side:',
  `    image: ${IMAGE}`,
  '    init: true',
  `    command: ${SLEEP}`,
  'volumes:',
  '  data:',
  '',
].join('\n');

function composeRunsHooks(): boolean {
  try {
    docker('info');
    execFileSync('docker', ['compose', '-f', '-', 'config', '--quiet'], {
      input: `name: probe\n${compose('["true"]')}`, stdio: ['pipe', 'ignore', 'ignore'], timeout: 30_000,
    });
    return true;
  } catch {
    return false;
  }
}

describe.skipIf(!composeRunsHooks())('a stack with a leftover pre_start hook container', () => {
  let tmpDir: string;
  let composeDir: string;
  let app: import('express').Express;
  let cookie: string;
  let CacheService: typeof import('../../services/CacheService').CacheService;
  const projects: string[] = [];
  const images: string[] = [];

  const list = (project: string, ...filters: string[]) => docker('ps', '-aq', '--no-trunc',
    ...[`label=com.docker.compose.project=${project}`, ...filters].flatMap((filter) => ['--filter', filter])).split('\n').filter(Boolean);
  const hooks = (project: string) => list(project, 'label=com.docker.compose.hook');
  const service = (project: string, name: string) => list(project, `label=com.docker.compose.service=${name}`)
    .filter((id) => !hooks(project).includes(id));
  const running = (id: string) => docker('inspect', '-f', '{{.State.Running}}', id) === 'true';
  const call = async (method: 'post' | 'delete', url: string, body?: object) => {
    CacheService.getInstance().flush();
    return request(app)[method](`/api/stacks/${url}`).set('Cookie', cookie).send(body);
  };
  const expectOk = async (method: 'post' | 'delete', url: string, body?: object) => {
    const res = await call(method, url, body);
    expect(res.status, `${method} ${url}: ${JSON.stringify(res.body)}`).toBe(200);
  };
  const expectServing = (stack: string) => {
    expect(service(stack, 'web').map(running)).toEqual([true]);
    expect(hooks(stack)).toEqual([]);
  };
  /** Nothing of the hook is in the way of what comes next. */
  const expectStaysUsable = async (stack: string) => {
    for (const action of ['deploy', 'update']) await expectOk('post', `${stack}/${action}`);
    expectServing(stack);
    await expectOk('delete', stack);
    expect(list(stack)).toEqual([]);
  };
  const write = (stack: string, yaml: string) => {
    fs.mkdirSync(path.join(composeDir, stack), { recursive: true });
    fs.writeFileSync(path.join(composeDir, stack, 'compose.yaml'), yaml);
  };
  const newStack = (yaml: string) => {
    const stack = `hookleft${randomUUID().slice(0, 8)}`;
    projects.push(stack);
    write(stack, yaml);
    return stack;
  };
  // Compose keeps a hook that failed. One that runs outlives a Compose that is killed.
  const leaveHook = async (stack: string, state: 'failed' | 'running', dir = path.join(composeDir, stack), project = stack) => {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'compose.yaml'), compose(state === 'failed' ? '["false"]' : SLEEP));
    // The plugin itself: killed through the CLI, it would still clean up.
    const plugin = docker('info', '-f', '{{range .ClientInfo.Plugins}}{{if eq .Name "compose"}}{{.Path}}{{end}}{{end}}');
    const up = spawn(plugin, ['--project-directory', dir, '-f', path.join(dir, 'compose.yaml'), '-p', project, 'up', '-d', '-t', '1'], { stdio: 'ignore' });
    const ended = new Promise((resolve) => { up.once('exit', resolve); });
    if (state === 'running') {
      await vi.waitFor(() => expect(hooks(project).map(running)).toEqual([true]), { timeout: 60_000, interval: 250 });
      up.kill('SIGKILL');
    }
    await ended;
    const [hook, ...more] = hooks(project);
    expect(more).toEqual([]);
    expect(running(hook)).toBe(state === 'running');
    return hook;
  };

  /** Kill the Compose that works in this folder, so that it cleans nothing up. */
  const killCompose = (dir: string) => {
    const pids = fs.readdirSync('/proc').filter((pid) => {
      try {
        return /^\d+$/.test(pid) && fs.readlinkSync(`/proc/${pid}/cwd`) === fs.realpathSync(dir)
          && fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0')[0].endsWith('docker-compose');
      } catch {
        return false;
      }
    });
    expect(pids).toHaveLength(1);
    process.kill(Number(pids[0]), 'SIGKILL');
  };

  beforeAll(async () => {
    for (const image of [IMAGE, HOOK_IMAGE]) docker('pull', '-q', image);
    tmpDir = await setupTestDb();
    composeDir = process.env.COMPOSE_DIR!;
    ({ app } = await import('../../index'));
    ({ CacheService } = await import('../../services/CacheService'));
    cookie = await loginAsTestAdmin(app);
  });

  afterEach(() => {
    for (const project of projects.splice(0)) {
      const left = list(project);
      if (left.length > 0) docker('rm', '-f', ...left);
      for (const kind of ['volume', 'network']) {
        const found = docker(kind, 'ls', '-q', '--filter', `label=com.docker.compose.project=${project}`);
        if (found) docker(kind, 'rm', ...found.split('\n'));
      }
    }
    for (const image of images.splice(0)) docker('image', 'rm', '-f', image);
  });

  afterAll(() => cleanupTestDb(tmpDir));

  describe.each(['failed', 'running'] as const)('that %s', (state) => {
    it.each(['deploy', 'update'])('goes on with %s', async (action) => {
      const stack = newStack(compose('["true"]'));
      await leaveHook(stack, state);
      write(stack, compose('["true"]'));
      await expectOk('post', `${stack}/${action}`);
      expectServing(stack);
    });

    it.each([
      ['post', '/down'], ['post', '/down?removeVolumes=true'], ['delete', ''], ['delete', '?pruneVolumes=true'],
    ] as const)('goes on with %s %s', async (method, suffix) => {
      const stack = newStack(compose('["true"]'));
      await leaveHook(stack, state);
      await expectOk(method, `${stack}${suffix}`);
      expect(list(stack)).toEqual([]);
    });

    it.each(['with', 'without'])('goes on with a manual rollback to a version %s a hook', async (which) => {
      const stack = newStack(compose(which === 'with' ? '["true"]' : null));
      for (let deploys = 0; deploys < 2; deploys += 1) await expectOk('post', `${stack}/deploy`);
      await leaveHook(stack, state);
      await expectOk('post', `${stack}/rollback`);
      expectServing(stack);
      await expectStaysUsable(stack);
    });

    // Compose clears old hooks only while a service of the file has one.
    it.each(['deploy', 'update', 'services/web/update'])('goes on with %s once the file has no hook', async (action) => {
      const stack = newStack(compose(null));
      await expectOk('post', `${stack}/deploy`);
      const hook = await leaveHook(stack, state);
      write(stack, compose(null));
      // Of another service, so the hook and what shows whose it is stay.
      await expectOk('post', `${stack}/services/side/update`);
      expect(hooks(stack)).toEqual([hook]);
      await expectOk('post', `${stack}/${action}`);
      expectServing(stack);
      await expectStaysUsable(stack);
    });

    it('is cleared by a deploy under a new project name that removes its service container', async () => {
      const stack = newStack(compose('["true"]'));
      projects.push(`${stack}two`);
      await leaveHook(stack, state);
      write(stack, `name: ${stack}two\n${compose(null)}`);
      await expectOk('post', `${stack}/deploy`);
      expect(hooks(stack)).toEqual([]);
      write(stack, compose(null));
      await expectOk('post', `${stack}/deploy`);
    });
  });

  describe('of a stack from Git', () => {
    let repo: HttpsGitRepo;
    afterEach(() => repo.close());

    // A Git deploy checks the registry first.
    const PUBLIC = 'mirror.gcr.io/library/busybox:1.36.1';
    const version = (hook: string | null, more = '') => compose(hook).replace(/image: .*/g, `image: ${PUBLIC}`) + more;
    const apply = async (stack: string, yaml: string) => {
      const commitSha = repo.commit({ 'compose.yaml': yaml });
      const pull = await call('post', `${stack}/git-source/pull`, {});
      expect(pull.status, JSON.stringify(pull.body)).toBe(200);
      const res = await call('post', `${stack}/git-source/apply`, {
        commitSha, planFingerprint: pull.body.planFingerprint ?? pull.body.plan?.fingerprint, deploy: true,
      });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      return res.body;
    };

    it('goes on after a commit adds a failing hook and the next one takes it out', async () => {
      const stack = `hookleft${randomUUID().slice(0, 8)}`;
      projects.push(stack);
      docker('pull', '-q', PUBLIC);
      const root = path.join(tmpDir, stack);
      fs.mkdirSync(root);
      repo = await startHttpsGitRepo(root);
      repo.commit({ 'compose.yaml': version(null) });
      const created = await request(app).post('/api/stacks/from-git').set('Cookie', cookie).send({
        stack_name: stack, repo_url: repo.url, branch: 'main', compose_path: 'compose.yaml', auth_type: 'none',
        ca_bundle: repo.caPem, sync_env: false, deploy_now: true, skip_scan: true,
      });
      expect(created.body, JSON.stringify(created.body)).toMatchObject({ deployed: true });

      const failed = await apply(stack, version('["false"]'));
      expect(failed.deployed).toBe(false);
      expect(await apply(stack, version(null, '# fixed\n'))).toMatchObject({ deployed: true });
      expectServing(stack);
      expect(await apply(stack, version(null, '# next\n'))).toMatchObject({ deployed: true });
      await expectOk('post', `${stack}/rollback`);
      expectServing(stack);
      await expectOk('delete', stack);
      expect(list(stack)).toEqual([]);
    });
  });

  it('gets its version back by itself when the hook of a new image fails', async () => {
    const image = `localhost:1/${randomUUID()}:dev`;
    images.push(image, `${image}-first`);
    const build = (extra: string) => execFileSync('docker', ['build', '-q', '-t', image, '-'], { input: `FROM ${IMAGE}\n${extra}`, stdio: ['pipe', 'ignore', 'pipe'] });
    build('');
    // An image that loses its only name is gone at once from some image stores.
    docker('tag', image, `${image}-first`);
    const stack = newStack(compose('["test", "!", "-e", "/broken"]', image)
      .replace(`- image: ${HOOK_IMAGE}\n        init`, '- init'));
    await expectOk('post', `${stack}/deploy`);
    const before = docker('inspect', '-f', '{{.Image}}', ...service(stack, 'web'));

    build('RUN touch /broken');
    const failed = await call('post', `${stack}/deploy`);
    expect(failed.status, JSON.stringify(failed.body)).toBe(500);
    expect(failed.body).toMatchObject({ rolledBack: true });
    expectServing(stack);
    expect(docker('inspect', '-f', '{{.Image}}', ...service(stack, 'web'))).toBe(before);
  });

  // A blueprint takes its recovery point before it writes the new file.
  it.each(['failed', 'running'] as const)('gets a version without a hook back by itself when the hook of the new one %s', async (state) => {
    const { BlueprintService } = await import('../../services/BlueprintService');
    const stack = `hookleft${randomUUID().slice(0, 8)}`;
    projects.push(stack);
    const apply = (revision: number, yaml: string) => {
      CacheService.getInstance().flush();
      return BlueprintService.getInstance().applyLocalUnderLock(1, stack, yaml,
        JSON.stringify({ blueprintId: 7, revision, lastApplied: 0 }), '/api/blueprints/apply-local', { captureRecovery: true });
    };
    await apply(1, compose(null));
    const failing = expect(apply(2, compose(state === 'failed' ? '["false"]' : SLEEP))).rejects.toMatchObject({ previousVersionRestored: true });
    if (state === 'running') {
      await vi.waitFor(() => expect(hooks(stack).map(running)).toEqual([true]), { timeout: 60_000, interval: 250 });
      killCompose(path.join(composeDir, stack));
    }
    await failing;
    expectServing(stack);
    expect(fs.readFileSync(path.join(composeDir, stack, 'compose.yaml'), 'utf8')).toBe(compose(null));
    await expectStaysUsable(stack);
  });

  it('deploys after a first deploy whose hook failed', async () => {
    const stack = newStack(compose('["false"]'));
    expect((await call('post', `${stack}/deploy`)).status).toBe(500);
    write(stack, compose('["true"]'));
    await expectOk('post', `${stack}/deploy`);
    expectServing(stack);
  });

  it('leaves no hook behind when it removes a renamed version whose hook failed', async () => {
    const stack = newStack('');
    const [first, second] = [`${stack}one`, `${stack}two`];
    projects.push(first, second);
    write(stack, `name: ${first}\n${compose('["true"]')}`);
    await expectOk('post', `${stack}/deploy`);
    const before = list(first).sort();

    write(stack, `name: ${second}\n${compose('["false"]')}`);
    const failed = await call('post', `${stack}/deploy`);
    expect(failed.status, JSON.stringify(failed.body)).toBe(500);
    expect(failed.body.error).toContain('The containers of the new version were removed.');
    expect(list(second)).toEqual([]);
    expect(list(first).sort()).toEqual(before);
    expect(before.map(running)).toEqual([true, true]);
  });

  // The last checks of a rollback come after Compose's files are ready.
  it.each(['failed', 'running'] as const)('leaves a hook that %s as it is when a rollback is refused', async (state) => {
    const { StackUpdateRecoveryService } = await import('../../services/StackUpdateRecoveryService');
    const { RollbackGenerationStore } = await import('../../services/RollbackGenerationStore');
    const stack = newStack('');
    const project = `${stack}named`;
    projects.push(project);
    const yaml = `name: ${project}\n${compose(null)}`;
    write(stack, yaml);
    for (let deploys = 0; deploys < 2; deploys += 1) await expectOk('post', `${stack}/deploy`);
    // An earlier release did not record which project its point is of.
    const point = StackUpdateRecoveryService.getInstance().getCurrent(1, stack)!;
    const file = path.join(RollbackGenerationStore.getGenerationDir(point.node_id, stack, point.content_path!), 'generation.json');
    const { capturedSelectedProject, ...earlier } = JSON.parse(fs.readFileSync(file, 'utf8'));
    expect(capturedSelectedProject).toBe(true);
    fs.writeFileSync(file, JSON.stringify(earlier));
    const hook = await leaveHook(stack, state, path.join(composeDir, stack), project);
    write(stack, yaml);
    const containers = () => list(project).sort().map((id) => [id, running(id)]);
    const before = containers();
    expect(before).toContainEqual([hook, state === 'running']);

    const refused = await call('post', `${stack}/rollback`);
    expect(refused.status, JSON.stringify(refused.body)).toBe(409);
    expect(refused.body.error).toContain('Nothing was changed');
    expect(containers()).toEqual(before);
    await expectOk('post', `${stack}/deploy`);
    expectServing(project);
  });

  it.each(['failed', 'running'] as const)('asks about a hook that %s once its service container is gone', async (state) => {
    const stack = newStack(compose('["true"]'));
    const hook = await leaveHook(stack, state);
    docker('rm', '-f', ...service(stack, 'web'));
    write(stack, compose('["true"]'));

    for (const [method, url] of [['post', `${stack}/deploy`], ['post', `${stack}/down`], ['delete', stack]] as const) {
      const refused = await call(method, url);
      expect(refused.status, `${method} ${url}: ${JSON.stringify(refused.body)}`).toBe(409);
      expect(refused.body.code).toBe('project_claim_conflict');
    }
    // Nothing shows whose it is, so only an answer that names it ends it.
    await expectOk('post', `${stack}/stop`);
    expect(running(hook)).toBe(state === 'running');
    const asked = await call('post', `${stack}/down`);
    expect(asked.body.confirmContainers).toEqual([expect.objectContaining({ id: hook })]);
    expect(asked.body.confirmContainers[0].running).toBe(state === 'running' ? true : undefined);
    await expectOk('post', `${stack}/down`, { confirmContainers: [hook] });
    await expectOk('post', `${stack}/deploy`);
    expectServing(stack);
  });

  it.each([
    ['failed', 'a folder'], ['running', 'a folder'], ['failed', 'another stack'], ['running', 'another stack'],
  ] as const)('leaves a hook that %s alone when %s started its service container', async (state, where) => {
    const stack = newStack(compose('["true"]'));
    const elsewhere = where === 'a folder'
      ? fs.mkdtempSync(path.join(os.tmpdir(), 'elsewhere-'))
      : path.join(composeDir, `${stack}-other`);
    const hook = await leaveHook(stack, state, elsewhere);
    const theirs = list(stack).sort();

    for (const [method, url] of [
      ['post', `${stack}/deploy`], ['post', `${stack}/update`], ['delete', stack],
      ['post', `${stack}/down`], ['post', `${stack}/down?removeVolumes=true`],
    ] as const) {
      const refused = await call(method, url, url.endsWith('/down') ? { confirmContainers: theirs } : undefined);
      expect(refused.status, `${method} ${url}: ${JSON.stringify(refused.body)}`).toBe(409);
      expect(refused.body.code).toBe('project_claim_conflict');
    }
    await call('post', `${stack}/stop`);
    expect(list(stack).sort()).toEqual(theirs);
    expect(running(hook)).toBe(state === 'running');
    fs.rmSync(elsewhere, { recursive: true });
  });
});
