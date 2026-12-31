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
import { setupTestDb, cleanupTestDb, loginAsTestAdmin } from '../helpers/setupTestDb';

const IMAGE = 'alpine:3.20';
// Not the image of the service: a capture must not take the hook for a replica.
const HOOK_IMAGE = 'busybox:1.36';
const SLEEP = '["sleep", "600"]';

function docker(...args: string[]): string {
  return execFileSync('docker', args, { encoding: 'utf8', timeout: 120_000, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

const compose = (hook: string, image = IMAGE) => [
  'services:',
  '  web:',
  `    image: ${image}`,
  '    pull_policy: missing',
  '    init: true',
  `    command: ${SLEEP}`,
  '    volumes: ["data:/data"]',
  // Puts the id of another container in the hook's VolumesFrom too.
  '    volumes_from: ["side"]',
  '    pre_start:',
  `      - image: ${HOOK_IMAGE}`,
  '        init: true',
  `        command: ${hook}`,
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
  const leaveHook = async (stack: string, state: 'failed' | 'running', dir = path.join(composeDir, stack)) => {
    fs.writeFileSync(path.join(dir, 'compose.yaml'), compose(state === 'failed' ? '["false"]' : SLEEP));
    // The plugin itself: killed through the CLI, it would still clean up.
    const plugin = docker('info', '-f', '{{range .ClientInfo.Plugins}}{{if eq .Name "compose"}}{{.Path}}{{end}}{{end}}');
    const up = spawn(plugin, ['--project-directory', dir, '-f', path.join(dir, 'compose.yaml'), '-p', stack, 'up', '-d', '-t', '1'], { stdio: 'ignore' });
    const ended = new Promise((resolve) => { up.once('exit', resolve); });
    if (state === 'running') {
      await vi.waitFor(() => expect(hooks(stack).map(running)).toEqual([true]), { timeout: 60_000, interval: 250 });
      up.kill('SIGKILL');
    }
    await ended;
    const [hook, ...more] = hooks(stack);
    expect(more).toEqual([]);
    expect(running(hook)).toBe(state === 'running');
    return hook;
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

    it('goes on with a manual rollback', async () => {
      const stack = newStack(compose('["true"]'));
      for (let deploys = 0; deploys < 2; deploys += 1) await expectOk('post', `${stack}/deploy`);
      await leaveHook(stack, state);
      await expectOk('post', `${stack}/rollback`);
      expectServing(stack);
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
    // What the refusal says to do.
    await expectOk('post', `${stack}/stop`);
    expect(running(hook)).toBe(false);
    const asked = await call('post', `${stack}/down`);
    expect(asked.body.confirmContainers.map(({ id }: { id: string }) => id)).toEqual([hook]);
    await expectOk('post', `${stack}/down`, { confirmContainers: [hook] });
    await expectOk('post', `${stack}/deploy`);
    expectServing(stack);
  });

  it.each(['failed', 'running'] as const)('leaves a hook that %s alone when another folder started its service container', async (state) => {
    const stack = newStack(compose('["true"]'));
    const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), 'elsewhere-'));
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
