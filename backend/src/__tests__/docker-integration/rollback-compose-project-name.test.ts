/**
 * Docker-backed: a rollback must bring back the previous version whatever
 * Compose project name the stack's files select and however its services were
 * renamed, or fail, say why, and leave what runs alone. Every step goes through the public routes against a real engine.
 * Skipped when Docker is unavailable.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import type { Express } from 'express';
import request from 'supertest';
import '../helpers/allowLoopbackTargets';
import { startHttpsGitRepo, type HttpsGitRepo } from '../helpers/httpsGitRepo';
import { buildSopsAgeDotenvDocument } from '../helpers/sopsFixtures';
import { setEvaluateRegistryReadinessForTests } from '../../services/gitops/registryReadiness';
import { buildPreflightEvidence } from '../../services/gitops/preflight';
import { cleanupTestDb, loginAsTestAdmin, setupTestDb } from '../helpers/setupTestDb';

function docker(args: string[]): string {
  return execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 120_000 }).trim();
}

function dockerAvailable(): boolean {
  try {
    docker(['info']);
    return true;
  } catch {
    return false;
  }
}

const hasDocker = dockerAvailable();
const RUN = `rbn${process.pid.toString(36)}`;
// Public tags for the Git stacks: applying a commit checks the registry first. From a mirror, because
// Docker Hub allows an address 100 requests an hour.
const BASE_IMAGE = 'mirror.gcr.io/library/busybox:1.36.1';
const NEXT_IMAGE = 'mirror.gcr.io/library/busybox:1.36.0';
const STAY_UP = '    command: ["sleep", "3600"]';
const GOOD_V1 = `${RUN}-good:1`;
const GOOD_V2 = `${RUN}-good:2`;
const CRASHING = `${RUN}-crash:1`;

interface Running {
  id: string;
  project: string;
  service: string;
  image: string;
  env: string[];
}

/** Running containers whose project name starts with `prefix`. */
function running(prefix: string): Running[] {
  const ids = docker(['ps', '-q', '--filter', 'label=com.docker.compose.project']).split('\n').filter(Boolean);
  if (ids.length === 0) return [];
  const rows = JSON.parse(docker(['inspect', ...ids])) as Array<{
    Id: string;
    Image: string;
    Config: { Labels: Record<string, string>; Env: string[] };
  }>;
  return rows
    .map((row) => ({
      id: row.Id,
      project: row.Config.Labels['com.docker.compose.project'],
      service: row.Config.Labels['com.docker.compose.service'],
      image: row.Image,
      env: row.Config.Env,
    }))
    .filter((row) => row.project.startsWith(prefix));
}

function imageId(ref: string): string {
  return docker(['image', 'inspect', '--format', '{{.Id}}', ref]);
}

/** One image per version, distinct in id, so a container proves which version it runs. */
function commitImage(tag: string, command: string[]): void {
  const id = docker(['create', BASE_IMAGE, 'true']);
  docker(['commit', '-m', tag, '--change', `CMD ${JSON.stringify(command)}`, '--change', `LABEL version=${tag}`, id, tag]);
  docker(['rm', id]);
}

function composeText(name: string | null, image: string, extra: string[] = []): string {
  return [
    ...(name === null ? [] : [`name: ${name}`]),
    'services:',
    '  web:',
    `    image: ${image}`,
    '    pull_policy: never',
    '    stop_grace_period: 1s',
    '    init: true',
    ...extra,
    '',
  ].join('\n');
}

describe.skipIf(!hasDocker)('rollback of a stack whose files name the Compose project', () => {
  let tmpDir: string;
  let app: Express;
  let cookie: string;
  let gitRepo: HttpsGitRepo | null = null;

  beforeAll(async () => {
    tmpDir = await setupTestDb();
    ({ app } = await import('../../index'));
    cookie = await loginAsTestAdmin(app);
    docker(['pull', '-q', BASE_IMAGE]);
    docker(['pull', '-q', NEXT_IMAGE]);
    commitImage(GOOD_V1, ['sleep', '3600']);
    commitImage(GOOD_V2, ['sleep', '3601']);
    commitImage(CRASHING, ['false']);
  }, 300_000);

  afterEach(async () => {
    vi.restoreAllMocks();
    setEvaluateRegistryReadinessForTests(null);
    await gitRepo?.close();
    gitRepo = null;
    const ids = docker(['ps', '-aq', '--filter', 'label=com.docker.compose.project']).split('\n').filter(Boolean);
    const mine = ids.filter((id) => docker(['inspect', '--format', '{{index .Config.Labels "com.docker.compose.project"}}', id]).startsWith(RUN));
    if (mine.length > 0) docker(['rm', '-f', ...mine]);
    for (const kind of ['network', 'volume']) {
      const names = docker([kind, 'ls', '--format', '{{.Name}}']).split('\n').filter((name) => name.startsWith(RUN));
      if (names.length > 0) docker([kind, 'rm', ...names]);
    }
  });

  afterAll(() => {
    const refs = docker(['image', 'ls', '--format', '{{.Repository}}:{{.Tag}}']).split('\n')
      .filter((ref) => ref.startsWith(RUN) || ref.startsWith('sencho-rb/'));
    if (refs.length > 0) docker(['rmi', '-f', ...refs]);
    cleanupTestDb(tmpDir);
  });

  /** Everything written to the console from here on. */
  function captureConsole(): () => string {
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((level) => vi.spyOn(console, level));
    return () => spies.flatMap((spy) => spy.mock.calls).map((args) => args.map(String).join(' ')).join('\n');
  }

  const answered: string[] = [];
  /** Everything the API answers from here on. */
  function captureAnswers(): () => string {
    const from = answered.length;
    return () => answered.slice(from).join('\n');
  }

  const call = async (method: 'get' | 'post' | 'put' | 'delete', url: string, body?: object) => {
    const req = request(app)[method](`/api/stacks${url}`).set('Cookie', cookie);
    const res = await (body === undefined ? req : req.send(body));
    answered.push(res.text);
    return res;
  };

  async function editorStack(stack: string, content: string): Promise<void> {
    expect((await call('post', '', { stackName: stack })).status).toBe(200);
    await save(stack, content);
  }

  async function save(stack: string, content: string): Promise<void> {
    const res = await call('put', `/${stack}`, { content });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
  }

  async function deploy(stack: string): Promise<void> {
    const res = await call('post', `/${stack}/deploy`, {});
    expect(res.status, JSON.stringify(res.body)).toBe(200);
  }

  async function gitStack(stack: string, files: Record<string, string>, syncEnv: boolean): Promise<void> {
    const root = path.join(tmpDir, `git-${stack}`);
    fs.mkdirSync(root, { recursive: true });
    gitRepo = await startHttpsGitRepo(root);
    gitRepo.commit(files);
    const res = await call('post', '/from-git', {
      stack_name: stack,
      repo_url: gitRepo.url,
      branch: 'main',
      compose_path: 'compose.yaml',
      auth_type: 'none',
      ca_bundle: gitRepo.caPem,
      sync_env: syncEnv,
      env_path: syncEnv ? '.env' : undefined,
      deploy_now: true,
      skip_scan: true,
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.deployError).toBeUndefined();
    expect(res.body.deployed).toBe(true);
  }

  async function applyCommit(stack: string, files: Record<string, string>, deployNow = true): Promise<void> {
    const commitSha = gitRepo!.commit(files);
    const pull = await call('post', `/${stack}/git-source/pull`, {});
    expect(pull.status, JSON.stringify(pull.body)).toBe(200);
    const res = await call('post', `/${stack}/git-source/apply`, {
      commitSha,
      planFingerprint: pull.body.planFingerprint ?? pull.body.plan?.fingerprint,
      deploy: deployNow,
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.deployed, JSON.stringify(res.body)).toBe(deployNow);
  }

  it('brings the previous version of an editor stack back up under its own project name', async () => {
    const stack = `${RUN}ed`;
    const project = `${RUN}ed-custom`;
    const withData = ['    volumes: ["data:/data"]', 'volumes:', '  data: {}'];
    await editorStack(stack, composeText(project, GOOD_V1, withData));
    await deploy(stack);
    docker(['exec', running(project)[0].id, 'sh', '-c', 'echo kept > /data/marker']);
    await save(stack, composeText(project, GOOD_V2, withData));
    await deploy(stack);
    expect(running(project).map((c) => c.image)).toEqual([imageId(GOOD_V2)]);

    const res = await call('post', `/${stack}/rollback`, {});

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(running(stack).map((c) => [c.project, c.image])).toEqual([[project, imageId(GOOD_V1)]]);
    expect(docker(['exec', running(project)[0].id, 'cat', '/data/marker'])).toBe('kept');
  });

  it('puts the previous version back when a deploy of a custom-named stack crashes', async () => {
    const stack = `${RUN}at`;
    const project = `${RUN}at-custom`;
    await editorStack(stack, composeText(project, GOOD_V1));
    await deploy(stack);
    await save(stack, composeText(project, CRASHING));

    const res = await call('post', `/${stack}/deploy`, {});

    expect(res.status, JSON.stringify(res.body)).toBe(500);
    expect(running(stack).map((c) => [c.project, c.image])).toEqual([[project, imageId(GOOD_V1)]]);
  });

  it('reports no rollback when a deploy over stopped containers crashes, and cleans up', async () => {
    const stack = `${RUN}dc`;
    await editorStack(stack, composeText(null, GOOD_V1));
    await deploy(stack);
    docker(['kill', running(stack)[0].id]);
    await save(stack, composeText(null, CRASHING));

    const res = await call('post', `/${stack}/deploy`, {});

    expect(res.status, JSON.stringify(res.body)).toBe(500);
    expect(res.body.rolledBack).toBe(false);
    expect(res.body.error).toContain('Container exited after deployment');
    expect(res.body.error).toContain('There was no previous version to bring back');
    expect(docker(['ps', '-aq', '--filter', `label=com.docker.compose.project=${stack}`])).toBe('');
    // The recovery point has the stopped container, so a Rollback restores that: it starts nothing.
    const rollback = await call('post', `/${stack}/rollback`, {});
    expect(rollback.status, JSON.stringify(rollback.body)).toBe(200);
    expect(rollback.body.stoppedServices).toEqual(['web']);
    expect(running(stack)).toEqual([]);
  });

  /** A Rollback to a point taken while nothing ran: refused until the stack is stopped, then it puts the files back. */
  async function rollsBackOnceStopped(stack: string, files: string, isInReach = true): Promise<void> {
    const file = path.join(process.env.COMPOSE_DIR!, stack, 'compose.yaml');
    const [runs, saved] = [running(stack), fs.readFileSync(file, 'utf8')];
    expect(runs).toHaveLength(1);

    const refused = await call('post', `/${stack}/rollback`, {});

    expect(refused.status, JSON.stringify(refused.body)).toBe(409);
    expect(refused.body).toMatchObject({ code: 'ROLLBACK_PROHIBITED', failureClass: 'pre_mutation' });
    const advice = isInReach
      ? 'stop the stack first, then roll back'
      : `because Stop does not find them (container ids: ${runs[0].id.slice(0, 12)}), then roll back`;
    expect(refused.body.error).toContain(advice);
    const readiness = await call('get', `/${stack}/rollback-readiness`);
    expect(readiness.body.items.find((item: { id: string }) => item.id === 'recovery_generation'))
      .toMatchObject({ state: 'blocked', detail: expect.stringContaining(advice) });
    expect(running(stack)).toEqual(runs);
    expect(fs.readFileSync(file, 'utf8')).toBe(saved);

    if (isInReach) {
      const stopped = await call('post', `/${stack}/stop`, {});
      expect(stopped.status, JSON.stringify(stopped.body)).toBe(200);
    } else {
      expect((await call('post', `/${stack}/stop`, {})).status).toBe(404);
      docker(['stop', runs[0].id]);
    }
    expect(running(stack)).toEqual([]);
    const res = await call('post', `/${stack}/rollback`, {});

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.message).toContain('Not running when captured, so left stopped: web.');
    expect(fs.readFileSync(file, 'utf8')).toBe(files);
    expect(running(stack)).toEqual([]);
  }

  it('refuses to stop a running stack for a point at which nothing ran, and restores its files once the stack is stopped', async () => {
    const stack = `${RUN}ds`;
    const before = composeText(null, BASE_IMAGE, [STAY_UP]);
    await gitStack(stack, { 'compose.yaml': before }, false);
    docker(['stop', running(stack)[0].id]);
    await applyCommit(stack, { 'compose.yaml': composeText(null, NEXT_IMAGE, [STAY_UP]) });
    expect(running(stack).map((c) => c.image)).toEqual([imageId(NEXT_IMAGE)]);
    const row = async () => (await call('get', `/${stack}/rollback-readiness`)).body.items
      .find((item: { id: string }) => item.id === 'recovery_generation');
    expect(await row()).toMatchObject({ state: 'blocked', detail: expect.stringContaining('stop the stack first, then roll back') });

    await rollsBackOnceStopped(stack, before);

    expect(await row()).toMatchObject({ state: 'warning', detail: expect.stringContaining('leaves the stack stopped') });
  });

  it('refuses it too after a commit that changed the project name and was deployed in the same step', async () => {
    const stack = `${RUN}dr`;
    const before = composeText(`${stack}-one`, BASE_IMAGE, [STAY_UP]);
    await gitStack(stack, { 'compose.yaml': before }, false);
    docker(['stop', running(stack)[0].id]);
    await applyCommit(stack, { 'compose.yaml': composeText(`${stack}-two`, NEXT_IMAGE, [STAY_UP]) });

    await rollsBackOnceStopped(stack, before);
  });

  it('refuses it too when a new project name was saved and not deployed', async () => {
    const stack = `${RUN}du`;
    const before = composeText(null, BASE_IMAGE, [STAY_UP]);
    await gitStack(stack, { 'compose.yaml': before }, false);
    docker(['stop', running(stack)[0].id]);
    await applyCommit(stack, { 'compose.yaml': composeText(null, NEXT_IMAGE, [STAY_UP]) });
    await save(stack, composeText(`${stack}-new`, NEXT_IMAGE, [STAY_UP]));

    await rollsBackOnceStopped(stack, before, false);
  });

  it('refuses it too when the project name is an encrypted value, and does not show the name', async () => {
    const stack = `${RUN}dx`;
    const { identity, recipient } = await ageIdentity();
    const files = async (image: string) => ({
      'compose.yaml': composeText('${PROJECT_NAME}', image, [STAY_UP]),
      '.env': await buildSopsAgeDotenvDocument({ values: { PROJECT_NAME: `${stack}-hidden` }, identity, recipient }),
    });
    const logged = captureConsole();
    await gitStack(stack, { 'compose.yaml': composeText(null, BASE_IMAGE, [STAY_UP]), '.env': 'APP_VALUE=plain\n' }, true);
    expect((await call('post', `/${stack}/git-source/sops-identities/import`, { identity })).status).toBe(201);
    const first = await files(BASE_IMAGE);
    await applyCommit(stack, first);
    docker(['stop', running(`${stack}-hidden`)[0].id]);
    await applyCommit(stack, await files(NEXT_IMAGE));
    const answers = captureAnswers();

    await rollsBackOnceStopped(stack, first['compose.yaml'], false);

    expect(answers()).toContain('Stop does not find them');
    expect(answers()).not.toContain('hidden');
    expect(logged()).not.toContain('hidden');
  });

  it('brings the previous commit of a custom-named Git stack back up', async () => {
    const stack = `${RUN}gt`;
    const project = `${RUN}gt-custom`;
    await gitStack(stack, { 'compose.yaml': composeText(project, BASE_IMAGE, [STAY_UP]) }, false);
    await applyCommit(stack, { 'compose.yaml': composeText(project, NEXT_IMAGE, [STAY_UP]) });

    const res = await call('post', `/${stack}/rollback`, {});

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(running(stack).map((c) => [c.project, c.image])).toEqual([[project, imageId(BASE_IMAGE)]]);
  });

  it.each([
    ['in the compose file', (project: string) => ({ name: project, env: {} })],
    ['from an encrypted value', (project: string) => ({ name: '${PROJECT_NAME}', env: { PROJECT_NAME: project } })],
  ])('brings back the previous values of an encrypted Git stack whose commit renamed the project %s', async (_where, naming) => {
    const stack = `${RUN}en`;
    const { identity, recipient } = await ageIdentity();
    const files = async (project: string, value: string, image: string) => {
      const { name, env } = naming(project);
      return {
        'compose.yaml': composeText(name, image, [STAY_UP, '    environment:', '      APP_VALUE: ${APP_VALUE}']),
        '.env': await buildSopsAgeDotenvDocument({ values: { APP_VALUE: value, ...env }, identity, recipient }),
      };
    };
    const logged = captureConsole();
    await gitStack(stack, { 'compose.yaml': composeText(null, BASE_IMAGE, [STAY_UP]), '.env': 'APP_VALUE=plain\n' }, true);
    const imported = await call('post', `/${stack}/git-source/sops-identities/import`, { identity });
    expect(imported.status, JSON.stringify(imported.body)).toBe(201);
    await applyCommit(stack, await files(`${stack}-one`, 'first', BASE_IMAGE));
    await applyCommit(stack, await files(`${stack}-two`, 'second', NEXT_IMAGE));

    const res = await call('post', `/${stack}/rollback`, {});

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const after = running(stack);
    expect(after.map((c) => [c.project, c.image])).toEqual([[`${stack}-one`, imageId(BASE_IMAGE)]]);
    expect(after[0].env).toContain('APP_VALUE=first');
    if (naming('x').name !== 'x') expect(logged()).not.toMatch(new RegExp(`${stack}-(one|two)`));
    await call('delete', `/${stack}`);
  });

  it.each([
    ['', null, '-custom'],
    [' that starts with the current project name', '-custom', null],
  ])('brings back a version that shares a fixed container name%s with the one it replaces', async (_which, first, second) => {
    const stack = `${RUN}cn${first === null ? 'a' : 'b'}`;
    const named = (suffix: string | null) => (suffix === null ? null : `${stack}${suffix}`);
    const fixed = [STAY_UP, `    container_name: ${stack}-fixed`];
    await gitStack(stack, { 'compose.yaml': composeText(named(first), BASE_IMAGE, fixed) }, false);
    await applyCommit(stack, { 'compose.yaml': composeText(named(second), NEXT_IMAGE, fixed) });
    expect(running(stack).map((c) => c.project)).toEqual([named(second) ?? stack]);

    const res = await call('post', `/${stack}/rollback`, {});

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(running(stack).map((c) => [c.project, c.image])).toEqual([[named(first) ?? stack, imageId(BASE_IMAGE)]]);
  });

  describe('when another project name was used for the stack before', () => {
    const PORT = 20_000 + (process.pid % 30_000);
    const port = (offset: number) => [`    ports: ["${PORT + offset}:80"]`];
    const two = ['    scale: 2'];
    const DATA = ['    volumes: ["data:/data"]', 'volumes:', '  data: {}'];
    const STILL_RUNS = 'The version before the project name changed was not touched and still runs under its earlier name.';
    const OTHER_VOLUMES = 'The previous version runs under the changed project name, which has its own volumes.';

    /** Every container of the projects named like the stack, stopped ones too, with the data it sees. */
    const all = (stack: string) => docker(['ps', '-a', '--no-trunc', '--format', '{{.ID}} {{.Label "com.docker.compose.project"}} {{.State}}'])
      .split('\n').filter((line) => line.split(' ')[1]?.startsWith(stack)).sort();
    const mark = (id: string) => docker(['exec', id, 'sh', '-c', 'echo kept > /data/marker']);
    const data = (id: string) => docker(['exec', id, 'sh', '-c', 'cat /data/marker 2>/dev/null || echo empty']);
    const byHand = (stack: string, project: string, ...args: string[]) => execFileSync(
      'docker', ['compose', '-p', project, ...args], { cwd: path.join(process.env.COMPOSE_DIR!, stack), stdio: 'pipe' },
    );

    async function deployed(stack: string, name: string | null, extra: string[] = []): Promise<string[]> {
      await editorStack(stack, composeText(name, GOOD_V1, [...extra, ...DATA]));
      await deploy(stack);
      mark(running(stack)[0].id);
      return all(stack);
    }

    async function expectRefused(stack: string, reason: string): Promise<void> {
      const before = all(stack);
      const readiness = await call('get', `/${stack}/rollback-readiness`);
      const res = await call('post', `/${stack}/rollback`, {});
      expect(res.status, JSON.stringify(res.body)).toBe(409);
      expect(res.body.error).toContain(reason);
      expect(all(stack)).toEqual(before);
      expect(readiness.body.items).toContainEqual(expect.objectContaining({ id: 'recovery_generation', state: 'blocked' }));
    }

    it.each([
      ['one custom name to another, and the new version crashes', 'a', '-foo', '-bar', CRASHING, []],
      ['one custom name to another, with two replicas', 'b', '-foo', '-bar', CRASHING, two],
      ['one custom name to another, with a published port', 'c', '-foo', '-bar', GOOD_V2, port(0)],
      ['a custom name back to the stack name, with a published port', 'd', '-foo', '', GOOD_V2, port(1)],
    ])('leaves the version before a failed deploy running with its data: %s', async (_how, tag, first, second, image, extra) => {
      const stack = `${RUN}k${tag}`;
      const before = await deployed(stack, `${stack}${first}`, extra);
      await save(stack, composeText(`${stack}${second}`, image, [...extra, ...DATA]));

      const res = await call('post', `/${stack}/deploy`, {});

      expect(res.status, JSON.stringify(res.body)).toBe(500);
      expect(res.body.rolledBack, JSON.stringify(res.body)).toBe(false);
      expect(res.body.error).toContain(`${STILL_RUNS} The containers of the new version were removed.`);
      expect(all(stack)).toEqual(before);
      expect(data(running(stack)[0].id)).toBe('kept');
      await expectRefused(stack, STILL_RUNS);
    });

    it('leaves it running when an update after the rename fails', async () => {
      const stack = `${RUN}ku`;
      const before = await deployed(stack, `${stack}-foo`);
      await save(stack, composeText(`${stack}-bar`, CRASHING, DATA));

      const res = await call('post', `/${stack}/update`, {});

      expect(res.status, JSON.stringify(res.body)).toBe(500);
      expect(res.body.rolledBack, JSON.stringify(res.body)).toBe(false);
      expect(res.body.error).toContain(STILL_RUNS);
      expect(all(stack)).toEqual(before);
    });

    it('refuses a manual rollback while the version before a rename still runs beside the new one', async () => {
      const stack = `${RUN}km`;
      const [before] = await deployed(stack, `${stack}-foo`);
      await save(stack, composeText(`${stack}-bar`, GOOD_V2, DATA));
      await deploy(stack);
      expect(all(stack)).toHaveLength(2);

      await expectRefused(stack, STILL_RUNS);
      expect(all(stack)).toContain(before);

      docker(['rm', '-f', before.split(' ')[0]]);
      const res = await call('post', `/${stack}/rollback`, {});
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.body.notRestored).toContain(OTHER_VOLUMES);
      expect(running(stack).map((c) => [c.project, c.image])).toEqual([[`${stack}-bar`, imageId(GOOD_V1)]]);
    });

    it('starts the previous image under the new name when the deploy removed its containers, and says that the volumes differ', async () => {
      const stack = `${RUN}ks`;
      await deployed(stack, null, port(3));
      await save(stack, composeText(`${stack}-bar`, CRASHING, [...port(3), ...DATA]));

      const res = await call('post', `/${stack}/deploy`, {});

      expect(res.status, JSON.stringify(res.body)).toBe(500);
      expect(res.body.rolledBack, JSON.stringify(res.body)).toBe(false);
      expect(res.body.error).toContain(OTHER_VOLUMES);
      const [now] = running(stack);
      expect([now.project, now.image, data(now.id)]).toEqual([`${stack}-bar`, imageId(GOOD_V1), 'empty']);
      expect(docker(['run', '--rm', '-v', `${stack}_data:/data`, BASE_IMAGE, 'cat', '/data/marker'])).toBe('kept');

      // The way back that the answer gives, with the port both versions publish.
      expect(res.body.error).toContain("stop the stack's current containers first");
      expect((await call('post', `/${stack}/stop`, {})).status).toBe(200);
      await save(stack, composeText(null, GOOD_V1, [...port(3), ...DATA]));
      await deploy(stack);
      const [back] = running(stack);
      expect([back.project, data(back.id)]).toEqual([stack, 'kept']);
    });

    it('reports a rollback when the containers are gone and the version had no volumes', async () => {
      const stack = `${RUN}kn`;
      await editorStack(stack, composeText(null, GOOD_V1));
      await deploy(stack);
      await save(stack, composeText(`${stack}-bar`, CRASHING));

      const res = await call('post', `/${stack}/deploy`, {});

      expect(res.status, JSON.stringify(res.body)).toBe(500);
      expect(res.body.rolledBack, JSON.stringify(res.body)).toBe(true);
      expect(running(stack).map((c) => [c.project, c.image])).toEqual([[`${stack}-bar`, imageId(GOOD_V1)]]);
    });

    it('does not report a rollback when the deploy removed only one of two replicas', async () => {
      const stack = `${RUN}kp`;
      const before = await deployed(stack, null, two);
      await save(stack, composeText(`${stack}-bar`, CRASHING, [...two, ...DATA]));

      const res = await call('post', `/${stack}/deploy`, {});

      expect(res.status, JSON.stringify(res.body)).toBe(500);
      expect(res.body.rolledBack, JSON.stringify(res.body)).toBe(false);
      expect(res.body.error).toContain('1 of the 2 containers of the version before the project name changed still runs under its earlier name.');
      expect(all(stack)).toHaveLength(1);
      expect(before).toContain(all(stack)[0]);
      await expectRefused(stack, '1 of the 2 containers');
    });

    it.each([
      ['running', 'h', []],
      ['stopped', 'i', ['stop']],
    ])('ignores a project started by hand from the stack folder: %s', async (_state, tag, then) => {
      const stack = `${RUN}k${tag}`;
      await editorStack(stack, composeText(null, GOOD_V1, DATA));
      byHand(stack, `${stack}-staging`, 'up', '-d');
      mark(running(stack)[0].id);
      if (then.length > 0) byHand(stack, `${stack}-staging`, ...then);
      const staging = all(stack);
      expect(staging).toHaveLength(1);

      await save(stack, composeText(null, CRASHING, DATA));
      const crashed = await call('post', `/${stack}/deploy`, {});

      expect(crashed.status, JSON.stringify(crashed.body)).toBe(500);
      expect(crashed.body.rolledBack, JSON.stringify(crashed.body)).toBe(false);
      expect(crashed.body.error).toContain('There was no previous version to bring back');
      expect(all(stack)).toEqual(staging);

      await save(stack, composeText(null, GOOD_V2, DATA));
      await deploy(stack);
      expect(all(stack)).toHaveLength(2);
      await expectRefused(stack, 'There is nothing to roll back to');
      expect(all(stack)).toContain(staging[0]);
    });

    it('leaves a newer copy started by hand out of a rename', async () => {
      const stack = `${RUN}kw`;
      await deployed(stack, `${stack}-foo`);
      await save(stack, composeText(`${stack}-foo`, GOOD_V2, DATA));
      byHand(stack, `${stack}-staging`, 'up', '-d');
      const before = all(stack);
      await save(stack, composeText(`${stack}-bar`, CRASHING, DATA));

      const res = await call('post', `/${stack}/deploy`, {});

      expect(res.body.rolledBack, JSON.stringify(res.body)).toBe(false);
      expect(res.body.error).toContain(STILL_RUNS);
      expect(all(stack)).toEqual(before);

      docker(['rm', '-f', running(`${stack}-foo`)[0].id]);
      const staging = all(`${stack}-staging`);
      const rollback = await call('post', `/${stack}/rollback`, {});
      expect(rollback.status, JSON.stringify(rollback.body)).toBe(200);
      expect(running(`${stack}-bar`).map((c) => c.image)).toEqual([imageId(GOOD_V1)]);
      expect(all(`${stack}-staging`)).toEqual(staging);
    });

    it('ignores a project with its own Compose file in the stack folder', async () => {
      const stack = `${RUN}kt`;
      await editorStack(stack, composeText(null, CRASHING));
      fs.writeFileSync(
        path.join(process.env.COMPOSE_DIR!, stack, 'tools.yaml'),
        composeText(null, GOOD_V1).replace('  web:', '  adminer:'),
      );
      byHand(stack, `${stack}-tools`, '-f', 'tools.yaml', 'up', '-d');
      const tools = all(stack);

      const res = await call('post', `/${stack}/deploy`, {});

      expect(res.status, JSON.stringify(res.body)).toBe(500);
      expect(res.body.error).toContain('There was no previous version to bring back');
      expect(res.body.error).not.toContain('adminer');
      expect(all(stack)).toEqual(tools);
    });

    it('knows the name a stack from Git was first deployed under, before it had a recovery point', async () => {
      const stack = `${RUN}kg`;
      await gitStack(stack, { 'compose.yaml': composeText(`${stack}-foo`, BASE_IMAGE, [STAY_UP, ...DATA]) }, false);
      const before = all(stack);
      const crashing = composeText(`${stack}-bar`, BASE_IMAGE, ['    command: ["false"]', ...DATA]);
      await applyCommit(stack, { 'compose.yaml': crashing }, false);

      const res = await call('post', `/${stack}/deploy`, {});

      expect(res.status, JSON.stringify(res.body)).toBe(500);
      expect(res.body.rolledBack, JSON.stringify(res.body)).toBe(false);
      expect(res.body.error).toContain(STILL_RUNS);
      expect(all(stack)).toEqual(before);
    });

    it('only removes the new version when a rollout is rolled back while the one before a rename runs', async () => {
      const stack = `${RUN}kr`;
      await gitStack(stack, { 'compose.yaml': composeText(`${stack}-foo`, BASE_IMAGE, [STAY_UP, ...DATA]) }, false);
      const before = all(stack);
      await applyCommit(stack, { 'compose.yaml': composeText(`${stack}-bar`, NEXT_IMAGE, [STAY_UP, ...DATA]) }, false);
      await deploy(stack);
      expect(all(stack)).toHaveLength(2);
      const { DatabaseService } = await import('../../services/DatabaseService');
      const [point] = DatabaseService.getInstance().listStackUpdateRecoveryForStack(1, stack);

      const res = await call('post', `/${stack}/rollback`, { expectedGitopsGenerationId: point.gitops_generation_id });

      expect(res.status, JSON.stringify(res.body)).toBe(409);
      expect(res.body).toMatchObject({ code: 'PREVIOUS_VERSION_RUNS', failureClass: 'post_mutation' });
      expect(res.body.error).toContain(`${STILL_RUNS} The containers of the new version were removed.`);
      expect(all(stack)).toEqual(before);
    });

    /** As if a version of Sencho that kept no record had made every deploy so far. */
    async function forgetRecords(stack: string): Promise<void> {
      const { DatabaseService } = await import('../../services/DatabaseService');
      const db = DatabaseService.getInstance().getDb();
      db.prepare('DELETE FROM stack_deployed_projects WHERE stack_name = ?').run(stack);
      db.prepare('UPDATE stack_update_recovery_generations SET projects_at_capture = NULL WHERE stack_name = ?').run(stack);
    }

    it('refuses to replace a renamed version when nothing says that the last deploy started it', async () => {
      const stack = `${RUN}kj`;
      await gitStack(stack, { 'compose.yaml': composeText(null, BASE_IMAGE, [STAY_UP, ...DATA]) }, false);
      await applyCommit(stack, { 'compose.yaml': composeText(`${stack}-bar`, NEXT_IMAGE, [STAY_UP, ...DATA]) });
      const renamed = all(stack);
      expect(renamed).toHaveLength(1);
      mark(running(stack)[0].id);
      await forgetRecords(stack);

      const refused = await call('post', `/${stack}/rollback`, {});

      expect(refused.status, JSON.stringify(refused.body)).toBe(409);
      expect(refused.body).toMatchObject({ code: 'ROLLBACK_PROHIBITED', failureClass: 'pre_mutation' });
      expect(refused.body.error).toContain(`(container ids: ${renamed[0].slice(0, 12)}). Nothing was changed.`);
      expect(all(stack)).toEqual(renamed);
      expect(data(running(stack)[0].id)).toBe('kept');

      docker(['rm', '-f', renamed[0].split(' ')[0]]);
      const res = await call('post', `/${stack}/rollback`, {});
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(running(stack).map((c) => [c.project, c.image])).toEqual([[stack, imageId(BASE_IMAGE)]]);
    });

    it('does not report a rollback when only the service with a fixed name of an unrecorded version was replaced', async () => {
      const stack = `${RUN}kv`;
      const files = (name: string, image: string) => composeText(`${stack}-${name}`, image, [
        `    container_name: ${stack}-web`, ...composeText(null, GOOD_V1).split('\n').slice(1, -1).map((line) => line.replace('web:', 'db:')), ...DATA,
      ]);
      await editorStack(stack, files('foo', GOOD_V1));
      await deploy(stack);
      await forgetRecords(stack);
      const db = running(stack).find((c) => c.service === 'db')!;
      mark(db.id);
      await save(stack, files('bar', CRASHING));

      const res = await call('post', `/${stack}/deploy`, {});

      expect(res.status, JSON.stringify(res.body)).toBe(500);
      expect(res.body.rolledBack, JSON.stringify(res.body)).toBe(false);
      expect(res.body.error).toContain('1 of the 2 containers of the version before the project name changed still runs');
      expect(running(stack).map((c) => c.id)).toEqual([db.id]);
      expect(data(db.id)).toBe('kept');
    });

    it.each([
      ['is named after the project in a way of its own', 'l', (_stack: string) => ['    volumes: ["data:/data"]', 'volumes:', '  data:', '    name: ${COMPOSE_PROJECT_NAME}-data'], 'empty'],
      ['is anonymous', 'o', (_stack: string) => ['    volumes: ["/data"]'], 'empty'],
      ['is external and only looks like one of the project', 'q', (stack: string) => ['    volumes: ["data:/data"]', 'volumes:', '  data:', '    external: true', `    name: ${stack}_data`], 'kept'],
    ])('reports a rollback after a rename only when the volume is the same: one that %s', async (_which, tag, volume, expected) => {
      const stack = `${RUN}k${tag}`;
      docker(['volume', 'create', `${stack}_data`]);
      await editorStack(stack, composeText(null, GOOD_V1, volume(stack)));
      await deploy(stack);
      mark(running(stack)[0].id);
      await save(stack, composeText(`${stack}-bar`, CRASHING, volume(stack)));

      const res = await call('post', `/${stack}/deploy`, {});

      expect(res.status, JSON.stringify(res.body)).toBe(500);
      expect(res.body.rolledBack, JSON.stringify(res.body)).toBe(expected === 'kept');
      expect(String(res.body.error).includes(OTHER_VOLUMES), res.body.error).toBe(expected !== 'kept');
      expect(running(stack).map((c) => [c.project, data(c.id)])).toEqual([[`${stack}-bar`, expected]]);
    });

    it.each([
      ['a stopped container is left under the name', 'x', true],
      ['the deploy of the running version was not recorded', 'y', false],
    ])('says that containers run under another name when %s', async (_why, tag, back) => {
      const stack = `${RUN}k${tag}`;
      await deployed(stack, `${stack}-foo`);
      if (back) {
        await save(stack, composeText(`${stack}-bar`, GOOD_V2, DATA));
        await deploy(stack);
        docker(['stop', '-t', '1', running(`${stack}-foo`)[0].id]);
      } else {
        await forgetRecords(stack);
      }
      const before = running(stack).map((c) => c.id);
      await save(stack, composeText(`${stack}-${back ? 'foo' : 'bar'}`, CRASHING, DATA));

      const res = await call('post', `/${stack}/deploy`, {});

      expect(res.status, JSON.stringify(res.body)).toBe(500);
      expect(res.body.rolledBack, JSON.stringify(res.body)).toBe(false);
      expect(res.body.error).toContain("Containers from this stack's folder still run under another project name");
      expect(running(stack).map((c) => c.id)).toEqual(before);
    });

    it('does not store an encrypted project name that Compose put into the name of an image it built', async () => {
      const stack = `${RUN}ki2`;
      const { identity, recipient } = await ageIdentity();
      const files = async (name: string | null, version: string, env: Record<string, string> | null) => ({
        'compose.yaml': composeText(name, 'none', [STAY_UP]).replace('    image: none', '    build: ./app').replace('    pull_policy: never\n', ''),
        'app/Dockerfile': `FROM ${BASE_IMAGE}\nLABEL version=${version}\n`,
        '.env': env ? await buildSopsAgeDotenvDocument({ values: env, identity, recipient }) : 'A=b\n',
      });
      // The registry lookup cannot be completed for an image that is only built here.
      setEvaluateRegistryReadinessForTests(async ({ artifactSetId, requiredNodeIds }) => buildPreflightEvidence({
        artifactSetId,
        targets: requiredNodeIds.map((nodeId) => ({
          nodeId, sourceClass: 'public' as const, readiness: 'not_required' as const, hosts: [], expired: false,
        })),
      }));
      const logged = captureConsole();
      await gitStack(stack, await files(null, '0', null), true);
      expect((await call('post', `/${stack}/git-source/sops-identities/import`, { identity })).status).toBe(201);
      await applyCommit(stack, await files('${PROJECT_NAME}', '1', { PROJECT_NAME: `${stack}-hidden` }));
      expect(running(stack).map((c) => c.project)).toContain(`${stack}-hidden`);
      await applyCommit(stack, await files('${PROJECT_NAME}', '2', { PROJECT_NAME: `${stack}-hidden` }));

      const res = await call('post', `/${stack}/rollback`, {});

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      const { DatabaseService } = await import('../../services/DatabaseService');
      const rows = DatabaseService.getInstance().listStackUpdateRecoveryForStack(1, stack);
      expect(rows.length).toBeGreaterThan(1);
      expect(logged() + JSON.stringify([res.body, rows])).not.toContain(`${stack}-hidden`);
      await call('delete', `/${stack}`);
    });

    it('does not show or store an encrypted project name', async () => {
      const stack = `${RUN}ke`;
      const { identity, recipient } = await ageIdentity();
      const files = async (project: string, command: string) => ({
        'compose.yaml': composeText('${PROJECT_NAME}', BASE_IMAGE, [`    command: ${command}`]),
        '.env': await buildSopsAgeDotenvDocument({ values: { PROJECT_NAME: project }, identity, recipient }),
      });
      await gitStack(stack, { 'compose.yaml': composeText(null, BASE_IMAGE, [STAY_UP]), '.env': 'A=b\n' }, true);
      expect((await call('post', `/${stack}/git-source/sops-identities/import`, { identity })).status).toBe(201);
      await applyCommit(stack, await files(`${stack}-one`, '["sleep", "3600"]'));
      const before = all(`${stack}-one`);
      await applyCommit(stack, await files(`${stack}-two`, '["sleep", "3600"]'), false);
      const logged = captureConsole();

      const commitSha = gitRepo!.commit(await files(`${stack}-two`, '["false"]'));
      const pull = await call('post', `/${stack}/git-source/pull`, {});
      const res = await call('post', `/${stack}/git-source/apply`, {
        commitSha, planFingerprint: pull.body.planFingerprint ?? pull.body.plan?.fingerprint, deploy: true,
      });
      const rollback = await call('post', `/${stack}/rollback`, {});

      expect(res.body.deployed, JSON.stringify(res.body)).not.toBe(true);
      expect(rollback.status, JSON.stringify(rollback.body)).toBe(409);
      expect(rollback.body.error).toContain(STILL_RUNS);
      expect(all(`${stack}-one`)).toEqual(before);
      const { DatabaseService } = await import('../../services/DatabaseService');
      const db = DatabaseService.getInstance();
      const rows = db.listStackUpdateRecoveryForStack(1, stack);
      expect(rows[0].earlier_project).toBeTruthy();
      expect(db.getDeployedProjects(1, stack)).toHaveLength(3);
      expect(logged() + JSON.stringify([res.body, rollback.body, rows, db.getDeployedProjects(1, stack)])).not.toMatch(new RegExp(`${stack}-(one|two)`));
      await call('delete', `/${stack}`);
    });
  });

  it('brings the previous image back when a save renamed the project', async () => {
    const stack = `${RUN}sv`;
    await editorStack(stack, composeText(null, GOOD_V1));
    await deploy(stack);
    await save(stack, composeText(`${stack}-custom`, GOOD_V2));
    await deploy(stack);

    const res = await call('post', `/${stack}/rollback`, {});

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(running(stack).map((c) => [c.project, c.image])).toEqual([[`${stack}-custom`, imageId(GOOD_V1)]]);
  });

  it('refuses when the recovery point recorded no running version, and leaves the stack running', async () => {
    const stack = `${RUN}no`;
    await editorStack(stack, composeText(`${stack}-custom`, GOOD_V1));
    await deploy(stack);
    const before = running(stack).map((c) => c.id);

    const readiness = await call('get', `/${stack}/rollback-readiness`);
    expect(readiness.body.overall).toBe('not_ready');
    const res = await call('post', `/${stack}/rollback`, {});

    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ code: 'ROLLBACK_PROHIBITED', failureClass: 'pre_mutation' });
    expect(res.body.error).toContain('There is nothing to roll back to');
    expect(running(stack).map((c) => c.id)).toEqual(before);
  });

  it('refuses a recovery point an earlier version took of a custom-named stack', async () => {
    const stack = `${RUN}ol`;
    await editorStack(stack, composeText(`${stack}-custom`, GOOD_V1));
    await deploy(stack);
    await save(stack, composeText(`${stack}-custom`, GOOD_V2));
    await deploy(stack);
    const before = running(stack).map((c) => c.id);
    const { StackUpdateRecoveryService } = await import('../../services/StackUpdateRecoveryService');
    const { RollbackGenerationStore } = await import('../../services/RollbackGenerationStore');
    const row = StackUpdateRecoveryService.getInstance().getCurrent(1, stack)!;
    const file = path.join(RollbackGenerationStore.getGenerationDir(row.node_id, stack, row.content_path!), 'generation.json');
    const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
    delete manifest.capturedSelectedProject;
    fs.writeFileSync(file, JSON.stringify(manifest));

    const res = await call('post', `/${stack}/rollback`, {});

    expect(res.status, JSON.stringify(res.body)).toBe(409);
    expect(res.body).toMatchObject({ code: 'ROLLBACK_PROHIBITED', failureClass: 'pre_mutation' });
    expect(running(stack).map((c) => c.id)).toEqual(before);
  });

  describe('when a service was renamed', () => {
    /** One service per name, each running `image`. */
    const services = (image: string, ...names: string[]) => [
      'services:',
      ...names.flatMap((name) => composeText(null, image, [STAY_UP]).split('\n').slice(1, -1)
        .map((line) => (line === '  web:' ? `  ${name}:` : line))),
      '',
    ].join('\n');
    const names = (stack: string) => running(stack).map((c) => c.service).sort();

    it('refuses to roll back right after the first deploy of a new stack', async () => {
      const stack = `${RUN}fd`;
      await editorStack(stack, services(GOOD_V1, 'web'));
      await deploy(stack);
      const before = running(stack).map((c) => c.id);
      expect(before).toHaveLength(1);

      const res = await call('post', `/${stack}/rollback`, {});

      expect(running(stack).map((c) => c.id)).toEqual(before);
      expect(res.status, JSON.stringify(res.body)).toBe(409);
      expect(res.body.error).toContain('There is nothing to roll back to');
    });

    it.each([
      ['the only service', ['web'], ['site']],
      ['one service of two', ['web', 'worker'], ['site', 'worker']],
    ])('refuses and names it when a save renamed %s, and leaves the stack running', async (_which, first, second) => {
      const stack = `${RUN}rs${second.length}`;
      await editorStack(stack, services(GOOD_V1, ...first));
      await deploy(stack);
      await save(stack, services(GOOD_V2, ...second));
      await deploy(stack);
      const before = running(stack).map((c) => c.id).sort();
      expect(names(stack)).toEqual(second);

      const readiness = await call('get', `/${stack}/rollback-readiness`);
      const res = await call('post', `/${stack}/rollback`, {});

      expect(running(stack).map((c) => c.id).sort()).toEqual(before);
      expect(res.status, JSON.stringify(res.body)).toBe(409);
      expect(res.body).toMatchObject({ code: 'ROLLBACK_PROHIBITED', failureClass: 'pre_mutation' });
      expect(res.body.error).toContain('cannot bring back the previous version');
      expect(res.body.error).toContain('"web"');
      expect(readiness.body.overall).toBe('not_ready');
      expect(fs.readFileSync(path.join(process.env.COMPOSE_DIR!, stack, 'compose.yaml'), 'utf8')).toContain('site:');
    });

    it('does not report a rollback when the deploy that renamed it crashes', async () => {
      const stack = `${RUN}rc`;
      await editorStack(stack, services(GOOD_V1, 'web'));
      await deploy(stack);
      await save(stack, services(CRASHING, 'site').replace(STAY_UP, '    command: ["false"]'));

      const res = await call('post', `/${stack}/deploy`, {});

      expect(res.status, JSON.stringify(res.body)).toBe(500);
      expect(res.body.rolledBack).toBe(false);
      expect(res.body.error).toContain('Container exited after deployment');
      expect(res.body.error).toContain('cannot bring back the previous version');
    });

    it('brings the previous commit of a Git stack back up under the old service name', async () => {
      const stack = `${RUN}rg`;
      await gitStack(stack, { 'compose.yaml': services(BASE_IMAGE, 'web') }, false);
      await applyCommit(stack, { 'compose.yaml': services(NEXT_IMAGE, 'site') });
      expect(names(stack)).toEqual(['site']);

      const res = await call('post', `/${stack}/rollback`, {});

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(running(stack).map((c) => [c.service, c.image])).toEqual([['web', imageId(BASE_IMAGE)]]);
    });

    it('refuses without the service name when a Git commit was applied first and deployed later', async () => {
      const stack = `${RUN}rl`;
      await gitStack(stack, { 'compose.yaml': services(BASE_IMAGE, 'web') }, false);
      await applyCommit(stack, { 'compose.yaml': services(NEXT_IMAGE, 'site') }, false);
      await deploy(stack);
      const before = running(stack).map((c) => c.id);
      expect(names(stack)).toEqual(['site']);

      const res = await call('post', `/${stack}/rollback`, {});

      expect(running(stack).map((c) => c.id)).toEqual(before);
      expect(res.status, JSON.stringify(res.body)).toBe(409);
      expect(res.body.error).toContain('cannot bring back the previous version');
      // The name can come from a file outside the repository.
      expect(res.body.error).not.toContain('"web"');
    });

    it('still rolls back while a service behind a profile that is off runs', async () => {
      const stack = `${RUN}pf`;
      const withTool = (image: string) => services(image, 'web', 'tool').replace('  tool:\n', '  tool:\n    profiles: ["tools"]\n');
      await editorStack(stack, withTool(GOOD_V1));
      await deploy(stack);
      const dir = path.join(process.env.COMPOSE_DIR!, stack);
      docker(['compose', '--project-directory', dir, '-f', path.join(dir, 'compose.yaml'), '--profile', 'tools', 'up', '-d', 'tool']);
      await save(stack, withTool(GOOD_V2));
      await deploy(stack);
      expect(names(stack)).toEqual(['tool', 'web']);

      const res = await call('post', `/${stack}/rollback`, {});

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(running(stack).filter((c) => c.service === 'web').map((c) => c.image)).toEqual([imageId(GOOD_V1)]);
      expect(names(stack)).toEqual(['tool', 'web']);
    });
  });

  describe('when a service was removed', () => {
    /** One service per entry, each running its image's own command. */
    const services = (images: Record<string, string>) => [
      'services:',
      ...Object.entries(images).flatMap(([name, image]) => composeText(null, image).split('\n').slice(1, -1)
        .map((line) => (line === '  web:' ? `  ${name}:` : line))),
      '',
    ].join('\n');
    const now = (stack: string) => running(stack).map((c) => [c.service, c.image]).sort();
    const WITHOUT_CACHE = 'The previous version is back without the service "cache", which ran before: its files do not define it.';

    it('brings the others back when the deploy that removed it crashes, and names it', async () => {
      const stack = `${RUN}rd`;
      await editorStack(stack, services({ web: GOOD_V1, cache: GOOD_V1 }));
      await deploy(stack);
      await save(stack, services({ web: CRASHING }));

      const res = await call('post', `/${stack}/deploy`, {});

      expect(now(stack)).toEqual([['web', imageId(GOOD_V1)]]);
      expect(res.status, JSON.stringify(res.body)).toBe(500);
      expect(res.body.rolledBack).toBe(false);
      expect(res.body.error).toContain('Container exited after deployment');
      expect(res.body.error).toContain(WITHOUT_CACHE);
    });

    it('brings the others back when an update after the save fails, and names it', async () => {
      const stack = `${RUN}ru`;
      const moving = `${RUN}-moving:1`;
      docker(['tag', GOOD_V1, moving]);
      await editorStack(stack, services({ web: moving, cache: GOOD_V1 }));
      await deploy(stack);
      await save(stack, services({ web: moving }));
      docker(['tag', CRASHING, moving]);

      const res = await call('post', `/${stack}/update`, {});

      expect(now(stack)).toEqual([['web', imageId(GOOD_V1)]]);
      expect(res.status, JSON.stringify(res.body)).toBe(500);
      expect(res.body.rolledBack).toBe(false);
      expect(res.body.error).toContain(WITHOUT_CACHE);
    });

    it('rolls the others back when asked to, and names it', async () => {
      const stack = `${RUN}rm`;
      await editorStack(stack, services({ web: GOOD_V1, cache: GOOD_V1 }));
      await deploy(stack);
      await save(stack, services({ web: GOOD_V2 }));
      await deploy(stack);

      const readiness = await call('get', `/${stack}/rollback-readiness`);
      const res = await call('post', `/${stack}/rollback`, {});

      expect(now(stack)).toEqual([['web', imageId(GOOD_V1)]]);
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.body.message).toContain(WITHOUT_CACHE);
      expect(res.body.notRestored).toContain(WITHOUT_CACHE);
      expect(readiness.body.overall).toBe('partial');
      expect(readiness.body.items).toContainEqual(expect.objectContaining({ id: 'recovery_generation', state: 'warning' }));
    });

    it.each([
      ['scale', ['    scale: 0']],
      ['deploy.replicas', ['    deploy:', '      replicas: 0']],
    ])('rolls the others back beside a service the files set to zero with %s', async (_how, zero) => {
      const stack = `${RUN}rz${zero.length}`;
      const spare = services({ spare: GOOD_V1 }).replace('services:\n', '').trimEnd().split('\n').concat(zero, '').join('\n');
      await editorStack(stack, services({ web: GOOD_V1, cache: GOOD_V1 }) + spare);
      await deploy(stack);
      await save(stack, services({ web: GOOD_V2 }) + spare);
      await deploy(stack);

      const res = await call('post', `/${stack}/rollback`, {});

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(now(stack)).toEqual([['web', imageId(GOOD_V1)]]);
      expect(res.body.notRestored).toBe(`${WITHOUT_CACHE} To run it again, add it to the Compose files and deploy.`);
    });

    it('rolls the others back without the service name for a Git commit that was deployed later', async () => {
      const stack = `${RUN}ro`;
      const long = (images: Record<string, string>) => services(images).replaceAll('    init: true', `    init: true\n${STAY_UP}`);
      await gitStack(stack, { 'compose.yaml': long({ web: BASE_IMAGE, cache: BASE_IMAGE }) }, false);
      await applyCommit(stack, { 'compose.yaml': long({ web: NEXT_IMAGE }) }, false);
      await deploy(stack);

      const res = await call('post', `/${stack}/rollback`, {});

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(now(stack)).toEqual([['web', imageId(BASE_IMAGE)]]);
      expect(res.body.message).toContain('without one or more services that ran before: its files do not define them');
      expect(res.body.message).not.toContain('"cache"');
    });

    it('brings back what kept its name when the deploy that renamed another service crashes', async () => {
      const stack = `${RUN}rk`;
      await editorStack(stack, services({ web: GOOD_V1, worker: GOOD_V1 }));
      await deploy(stack);
      await save(stack, services({ site: CRASHING, worker: GOOD_V2 }));

      const res = await call('post', `/${stack}/deploy`, {});

      expect(now(stack)).toEqual([['worker', imageId(GOOD_V1)]]);
      expect(res.status, JSON.stringify(res.body)).toBe(500);
      expect(res.body.rolledBack).toBe(false);
      expect(res.body.error).toContain('without the service "web", which ran before');
    });
  });

  describe('when the stack still has a file backup from a version before recovery points', () => {
    /** What such a version left behind: the files as they are now, in the stack's backup folder. */
    async function fileBackup(stack: string): Promise<void> {
      const { FileSystemService } = await import('../../services/FileSystemService');
      await FileSystemService.getInstance(1).backupStackFiles(stack);
    }

    async function expectRolledBackToV1(stack: string): Promise<void> {
      const res = await call('post', `/${stack}/rollback`, {});

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(running(stack).map((c) => c.image)).toEqual([imageId(GOOD_V1)]);
    }

    it('restores it when the first deploy with recovery points failed', async () => {
      const stack = `${RUN}fb`;
      await editorStack(stack, composeText(null, GOOD_V1));
      const dir = path.join(process.env.COMPOSE_DIR!, stack);
      docker(['compose', '--project-directory', dir, '-f', path.join(dir, 'compose.yaml'), 'up', '-d']);
      await fileBackup(stack);
      await save(stack, composeText(null, `127.0.0.1:1/${RUN}-missing:1`).replace('pull_policy: never', 'pull_policy: always'));
      expect((await call('post', `/${stack}/deploy`, {})).status).toBe(500);

      await expectRolledBackToV1(stack);
    });

    it('restores it when the recovery point was released', async () => {
      const stack = `${RUN}fr`;
      const api = (method: 'get' | 'post' | 'patch', url: string) => request(app)[method](`/api${url}`).set('Cookie', cookie);
      expect((await api('patch', '/settings').send({ health_gate_enabled: '0' })).status).toBe(200);
      await editorStack(stack, composeText(null, GOOD_V1));
      await deploy(stack);
      await fileBackup(stack);
      await save(stack, composeText(null, GOOD_V2));
      await deploy(stack);
      const listed = await api('get', '/system/rollback/generations');
      expect(listed.status, JSON.stringify(listed.body)).toBe(200);
      const point = (listed.body as Array<{ id: string; stackName: string; isCurrent: boolean }>)
        .find((entry) => entry.stackName === stack && entry.isCurrent)!;
      const released = await api('post', `/system/rollback/generations/${point.id}/release`).send({});
      expect(released.status, JSON.stringify(released.body)).toBe(200);
      expect((await api('patch', '/settings').send({ health_gate_enabled: '1' })).status).toBe(200);

      await expectRolledBackToV1(stack);
    });
  });

  describe('when a commit renamed the project and its previous containers are gone', () => {
    async function renamedStack(stack: string): Promise<string[]> {
      await gitStack(stack, { 'compose.yaml': composeText(`${stack}-one`, BASE_IMAGE, [STAY_UP]) }, false);
      await applyCommit(stack, { 'compose.yaml': composeText(`${stack}-two`, NEXT_IMAGE, [STAY_UP]) });
      docker(['rm', '-f', ...running(`${stack}-one`).map((c) => c.id)]);
      return running(stack).map((c) => c.id);
    }

    it('says why and starts the current version again when the previous one cannot start', async () => {
      const stack = `${RUN}fl`;
      const before = await renamedStack(stack);
      // An image that another test left can have no other name, and would be gone for good.
      const held = docker(['image', 'ls', '--format', '{{.Repository}}:{{.Tag}}']).split('\n')
        .filter((ref) => ref.startsWith('sencho-rb/') && imageId(ref) === imageId(BASE_IMAGE));
      docker(['rmi', ...held]);

      const res = await call('post', `/${stack}/rollback`, {});

      expect(res.status, JSON.stringify(res.body)).toBe(500);
      expect(res.body.error).toContain('image is missing');
      expect(res.body.error).toContain('started again');
      expect(running(stack).map((c) => c.id)).toEqual(before);
      expect(fs.readFileSync(path.join(process.env.COMPOSE_DIR!, stack, 'compose.yaml'), 'utf8')).toContain(`${stack}-two`);

      held.forEach((ref) => docker(['tag', BASE_IMAGE, ref]));
      const again = await call('post', `/${stack}/rollback`, {});
      expect(again.status, JSON.stringify(again.body)).toBe(200);
      expect(running(stack).map((c) => [c.project, c.image])).toEqual([[`${stack}-one`, imageId(BASE_IMAGE)]]);
    });

    it('refuses when another folder runs the previous project name, and touches neither', async () => {
      const stack = `${RUN}fo`;
      const before = await renamedStack(stack);
      const elsewhere = path.join(tmpDir, 'elsewhere');
      fs.mkdirSync(elsewhere, { recursive: true });
      fs.writeFileSync(path.join(elsewhere, 'compose.yaml'), composeText(`${stack}-one`, GOOD_V1));
      docker(['compose', '-f', path.join(elsewhere, 'compose.yaml'), 'up', '-d']);
      const foreign = running(`${stack}-one`).map((c) => c.id);

      const res = await call('post', `/${stack}/rollback`, {});

      expect(res.status, JSON.stringify(res.body)).toBe(409);
      expect(res.body).toMatchObject({ code: 'project_claim_conflict', failureClass: 'pre_mutation' });
      expect(running(`${stack}-two`).map((c) => c.id)).toEqual(before);
      expect(running(`${stack}-one`).map((c) => c.id)).toEqual(foreign);
    });

    it('refuses for a container of the old project whose labels do not show its files, and rolls back once it is removed as told', async () => {
      const stack = `${RUN}v1`;
      const before = await renamedStack(stack);
      const leftover = docker([
        'run', '-d', '--init', '--name', `${stack}-one-left`,
        '--label', `com.docker.compose.project=${stack}-one`,
        '--label', 'com.docker.compose.service=web',
        '--label', 'com.docker.compose.oneoff=False',
        '--label', `com.docker.compose.project.working_dir=${path.join(process.env.COMPOSE_DIR!, stack)}`,
        '--label', 'com.docker.compose.project.config_files=compose.yaml',
        BASE_IMAGE, 'sleep', '3600',
      ]);

      const refused = await call('post', `/${stack}/rollback`, {});

      expect(refused.status, JSON.stringify(refused.body)).toBe(409);
      expect(refused.body.error).toContain(leftover.slice(0, 12));
      expect(refused.body.error).toContain('docker rm -f <container id>');
      // A take down acts on the current project and would not reach it.
      expect(refused.body.error).not.toContain('take it down');
      expect(running(`${stack}-two`).map((c) => c.id)).toEqual(before);
      docker(['rm', '-f', leftover.slice(0, 12)]);

      const res = await call('post', `/${stack}/rollback`, {});

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(running(stack).map((c) => [c.project, c.image])).toEqual([[`${stack}-one`, imageId(BASE_IMAGE)]]);
    });
  });

  async function ageIdentity(): Promise<{ identity: string; recipient: string }> {
    const age = await import('age-encryption');
    const identity = await age.generateX25519Identity();
    return { identity, recipient: await age.identityToRecipient(identity) };
  }
});
