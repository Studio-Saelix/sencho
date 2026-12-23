/**
 * Docker-backed: a rollback must bring back the previous version whatever
 * Compose project name the stack's files select, or fail and leave what runs
 * alone. Every step goes through the public routes against a real engine.
 * Skipped when Docker is unavailable.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import type { Express } from 'express';
import request from 'supertest';
import '../helpers/allowLoopbackTargets';
import { startHttpsGitRepo, type HttpsGitRepo } from '../helpers/httpsGitRepo';
import { buildSopsAgeDotenvDocument } from '../helpers/sopsFixtures';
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
// Public tags for the Git stacks: applying a commit checks the registry first.
const BASE_IMAGE = 'busybox:1.36.1';
const NEXT_IMAGE = 'busybox:1.36.0';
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

  const call = (method: 'get' | 'post' | 'put', url: string, body?: object) => {
    const req = request(app)[method](`/api/stacks${url}`).set('Cookie', cookie);
    return body === undefined ? req : req.send(body);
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

  async function applyCommit(stack: string, files: Record<string, string>): Promise<void> {
    const commitSha = gitRepo!.commit(files);
    const pull = await call('post', `/${stack}/git-source/pull`, {});
    expect(pull.status, JSON.stringify(pull.body)).toBe(200);
    const res = await call('post', `/${stack}/git-source/apply`, {
      commitSha,
      planFingerprint: pull.body.planFingerprint ?? pull.body.plan?.fingerprint,
      deploy: true,
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.deployed, JSON.stringify(res.body)).toBe(true);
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

  it('brings the previous commit of a custom-named Git stack back up', async () => {
    const stack = `${RUN}gt`;
    const project = `${RUN}gt-custom`;
    await gitStack(stack, { 'compose.yaml': composeText(project, BASE_IMAGE, [STAY_UP]) }, false);
    await applyCommit(stack, { 'compose.yaml': composeText(project, NEXT_IMAGE, [STAY_UP]) });

    const res = await call('post', `/${stack}/rollback`, {});

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(running(stack).map((c) => [c.project, c.image])).toEqual([[project, imageId(BASE_IMAGE)]]);
  });

  it('brings back the previous values of an encrypted Git stack whose commit renamed the project', async () => {
    const stack = `${RUN}en`;
    const { identity, recipient } = await ageIdentity();
    const files = async (project: string, value: string, image: string) => ({
      'compose.yaml': composeText(project, image, [STAY_UP, '    environment:', '      APP_VALUE: ${APP_VALUE}']),
      '.env': await buildSopsAgeDotenvDocument({ values: { APP_VALUE: value }, identity, recipient }),
    });
    await encryptedGitStack(stack, identity, await files(`${RUN}en-one`, 'first', BASE_IMAGE));
    await applyCommit(stack, await files(`${RUN}en-two`, 'second', NEXT_IMAGE));

    const res = await call('post', `/${stack}/rollback`, {});

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const after = running(stack);
    expect(after.map((c) => [c.project, c.image])).toEqual([[`${RUN}en-one`, imageId(BASE_IMAGE)]]);
    expect(after[0].env).toContain('APP_VALUE=first');
  });

  async function ageIdentity(): Promise<{ identity: string; recipient: string }> {
    const age = await import('age-encryption');
    const identity = await age.generateX25519Identity();
    return { identity, recipient: await age.identityToRecipient(identity) };
  }

  /** A stack created from plaintext first: the key is stored on the source, so the source has to exist. */
  async function encryptedGitStack(stack: string, identity: string, files: Record<string, string>): Promise<void> {
    await gitStack(stack, { ...files, '.env': 'APP_VALUE=plain\n' }, true);
    const imported = await call('post', `/${stack}/git-source/sops-identities/import`, { identity });
    expect(imported.status, JSON.stringify(imported.body)).toBe(201);
    await applyCommit(stack, files);
  }
});
