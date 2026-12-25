/**
 * Docker-backed: sequences of saves, commits, deploys, stops, copies started by
 * hand and rollbacks around a change of the Compose project name. Two rules hold
 * after every step of every sequence:
 *
 * 1. A deploy or rollback stops or removes a container only when it belongs to
 *    the project it runs, when the deploy replaces leftovers named after the
 *    stack, or when a rollback replaces the project that Sencho deployed last
 *    and that had no containers when the recovery point was taken.
 * 2. An answer reports a complete rollback only when every service of the
 *    previous version runs again with the volume it had.
 *
 * The expected state is worked out from the steps alone, not from what Sencho
 * recorded. Skipped when Docker is unavailable.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFile, execFileSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import { promisify } from 'util';
import type { Express } from 'express';
import request from 'supertest';
import '../helpers/allowLoopbackTargets';
import { startHttpsGitRepo, type HttpsGitRepo } from '../helpers/httpsGitRepo';
import { cleanupTestDb, loginAsTestAdmin, setupTestDb } from '../helpers/setupTestDb';

const run = promisify(execFile);
const docker = async (...args: string[]): Promise<string> => (await run('docker', args, { timeout: 120_000 })).stdout.trim();
const lines = (text: string): string[] => text.split('\n').filter(Boolean);

const hasDocker = (() => {
  try {
    execFileSync('docker', ['info'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();
const RUN = `rnm${process.pid.toString(36)}`;
const V1 = 'busybox:1.36.1';
const V2 = 'busybox:1.36.0';
/**
 * What a version runs is in its image: a deploy after a save captures the saved
 * files, so a command in them would not come back.
 */
const BUILT = { v1: `${RUN}:v1`, v2: `${RUN}:v2`, crash: `${RUN}:crash` };

type Version = 'v1' | 'v2' | 'crash';
/** `null` is the stack's own name. */
type Name = 'a' | 'b' | 'hand' | null;
type Step =
  | { save: Name; version: Version }
  | { commit: Name; version: Version; deploy: boolean }
  | { deploy: true }
  | { startByHand: true }
  | { stop: Name }
  | { rollback: true };

const save = (name: Name, version: Version): Step => ({ save: name, version });
const commit = (name: Name, version: Version, deploy: boolean): Step => ({ commit: name, version, deploy });
const DEPLOY: Step = { deploy: true };
const HAND: Step = { startByHand: true };
const ROLLBACK: Step = { rollback: true };

const show = (step: Step): string => {
  if ('save' in step) return `save ${step.save ?? 'own'} ${step.version}`;
  if ('commit' in step) return `commit ${step.commit ?? 'own'} ${step.version}${step.deploy ? ' and deploy' : ''}`;
  if ('stop' in step) return `stop ${step.stop ?? 'own'}`;
  return Object.keys(step)[0];
};

function sequences(): Array<{ git: boolean; steps: Step[] }> {
  const all: Array<{ git: boolean; steps: Step[] }> = [];
  for (const first of ['a', null] as const) {
    const changes: Step[][] = [
      [save('b', 'v2'), DEPLOY],
      [save('b', 'v2'), DEPLOY, DEPLOY],
      [save('b', 'crash'), DEPLOY],
    ];
    const afterwards: Step[][] = [
      [],
      [save(first, 'v1')],
      [HAND, save('hand', 'v1')],
      [{ stop: first }],
      [save(first, 'crash'), DEPLOY],
    ];
    for (const change of changes) {
      for (const after of afterwards) all.push({ git: false, steps: [save(first, 'v1'), DEPLOY, ...change, ...after, ROLLBACK] });
    }
    const commits: Step[][] = [
      [commit('b', 'v2', true)],
      [commit('b', 'crash', true)],
      [commit('b', 'v2', false), DEPLOY],
    ];
    for (const change of commits) {
      for (const after of [[], [commit(first, 'v1', false)], [HAND]] as Step[][]) {
        all.push({ git: true, steps: [commit(first, 'v1', true), ...change, ...after, ROLLBACK] });
      }
    }
  }
  return all;
}

interface Container {
  id: string;
  project: string;
  service: string;
  image: string;
  running: boolean;
  /** What the volume of the service holds, for a running container that has one. */
  data: string | null;
}

describe.skipIf(!hasDocker)('a rollback around a change of the Compose project name', () => {
  let tmpDir: string;
  let app: Express;
  let cookie: string;

  beforeAll(async () => {
    tmpDir = await setupTestDb();
    ({ app } = await import('../../index'));
    cookie = await loginAsTestAdmin(app);
    for (const image of [V1, V2]) await docker('pull', '-q', image);
    const id = await docker('create', V1, 'true');
    for (const [version, image] of Object.entries(BUILT)) {
      await docker('commit', '--change', `CMD ${version === 'crash' ? '["false"]' : '["sleep", "3600"]'}`, '--change', `LABEL version=${version}`, id, image);
    }
    await docker('rm', id);
  }, 300_000);
  afterAll(async () => {
    const holds = lines(await docker('image', 'ls', '--format', '{{.Repository}}:{{.Tag}}')).filter((ref) => ref.startsWith('sencho-rb/') || ref.startsWith(`${RUN}:`));
    if (holds.length > 0) await docker('rmi', '-f', ...holds);
    cleanupTestDb(tmpDir);
  });

  const call = (method: 'post' | 'put' | 'delete', url: string, body: object = {}) =>
    request(app)[method](`/api/stacks${url}`).set('Cookie', cookie).send(body);

  class Stack {
    private repo: HttpsGitRepo | null = null;
    /** What the files select, what Sencho deployed last, and every name it deployed under. */
    private files: Name = null;
    private version: Version = 'v1';
    private readonly deployed: string[] = [];
    /** Taken from the steps when a recovery point is captured. */
    private point: { projects: Set<string>; previous: Container[] } | null = null;

    constructor(private readonly name: string, private readonly git: boolean) {}

    private project(name: Name): string {
      return name === null ? this.name : `${this.name}-${name}`;
    }

    private get dir(): string {
      return path.join(process.env.COMPOSE_DIR!, this.name);
    }

    private text(name: Name, version: Version): string {
      // Applying a commit looks its images up in the registry, so a stack from Git names public ones.
      const service = (key: string, runs: Version) => [
        `  ${key}:`, `    image: ${this.git ? (version === 'v1' ? V1 : V2) : BUILT[runs]}`,
        '    pull_policy: never', '    stop_grace_period: 1s', '    init: true',
        ...(this.git ? [`    command: ${runs === 'crash' ? '["false"]' : '["sleep", "3600"]'}`] : []),
      ];
      return [
        ...(name === null ? [] : [`name: ${this.project(name)}`]),
        'services:', ...service('web', version), '    volumes: ["data:/data"]', ...service('db', version === 'crash' ? 'v2' : version),
        'volumes:', '  data: {}', '',
      ].join('\n');
    }

    async containers(): Promise<Container[]> {
      const format = '{{.ID}} {{.Label "com.docker.compose.project"}} {{.Label "com.docker.compose.service"}} {{.Image}} {{.State}}';
      const listed = lines(await docker('ps', '-a', '--no-trunc', '--filter', 'label=com.docker.compose.project', '--format', format))
        .map((line) => line.split(' '))
        .filter(([, project]) => project === this.name || project.startsWith(`${this.name}-`));
      return Promise.all(listed.map(async ([id, project, service, , state]) => ({
        id,
        project,
        service,
        image: await docker('inspect', '--format', '{{.Image}}', id),
        running: state === 'running',
        data: state === 'running' && service === 'web' ? await this.read(id) : null,
      })));
    }

    /** A busy engine can lose the output of an exec, and neither answer here is empty. */
    private async read(id: string): Promise<string> {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const data = await docker('exec', id, 'sh', '-c', 'cat /data/marker 2>/dev/null || echo empty');
        if (data) return data;
      }
      throw new Error(`could not read the volume of ${id}`);
    }

    /** Put a value into every volume that has none, so each project's data can be told apart. */
    private async mark(): Promise<void> {
      for (const { id, project, data } of await this.containers()) {
        if (data === 'empty') await docker('exec', id, 'sh', '-c', `echo ${project} > /data/marker`);
      }
    }

    private capture(before: Container[]): void {
      const selected = this.project(this.files);
      const running = before.filter((c) => c.running);
      const names = before.some((c) => c.project === selected)
        ? [selected]
        : [...this.deployed].reverse().filter((project) => running.some((c) => c.project === project)).slice(0, 1);
      this.point = {
        projects: new Set(before.map((c) => c.project)),
        previous: running.filter((c) => names.includes(c.project)),
      };
    }

    private remember(project: string): void {
      if (this.deployed.includes(project)) this.deployed.splice(this.deployed.indexOf(project), 1);
      this.deployed.push(project);
    }

    private expectComplete(after: Container[], project: string, answer: string): void {
      const { previous } = this.point!;
      expect(previous, `nothing ran before: ${answer}`).not.toEqual([]);
      for (const { service, image, data } of previous) {
        const now = after.find((c) => c.running && c.project === project && c.service === service);
        expect(now && { image: now.image, data: now.data }, `${service} is not back as it was: ${answer}`).toEqual({ image, data });
      }
    }

    private expectKept(before: Container[], after: Container[], mayReplace: (c: Container) => boolean, answer: string): void {
      const running = new Set(after.filter((c) => c.running).map((c) => c.id));
      const known = new Set(after.map((c) => c.id));
      const lost = before.filter((c) => !(c.running ? running : known).has(c.id) && !mayReplace(c));
      expect(lost, `stopped or removed: ${answer}`).toEqual([]);
    }

    private async deploy(request: () => Promise<{ body: Record<string, unknown> }>, before: Container[]): Promise<void> {
      const project = this.project(this.files);
      const { body } = await request();
      const after = await this.containers();
      const answer = JSON.stringify(body);
      this.remember(project);
      const nameless = !before.some((c) => c.project === project);
      this.expectKept(before, after, (c) => c.project === project || (nameless && c.project === this.name), answer);
      if (body.rolledBack === true) this.expectComplete(after, project, answer);
      await this.mark();
    }

    private async rollback(before: Container[]): Promise<void> {
      const current = this.project(this.files);
      const last = this.deployed.at(-1);
      const res = await call('post', `/${this.name}/rollback`);
      const after = await this.containers();
      const answer = `${res.status} ${JSON.stringify(res.body)}`;
      if (res.status !== 200) {
        expect(res.status, answer).toBe(409);
        expect(after.map(({ id, running }) => [id, running]).sort()).toEqual(before.map(({ id, running }) => [id, running]).sort());
        return;
      }
      const restored = /^name: (.+)$/m.exec(fs.readFileSync(path.join(this.dir, 'compose.yaml'), 'utf8'))?.[1] ?? this.name;
      const replaces = current === last && !this.point!.projects.has(current);
      this.expectKept(before, after, (c) => c.project === restored || (replaces && c.project === current), answer);
      if (replaces && current !== restored) expect(after.filter((c) => c.project === current), answer).toEqual([]);
      if (current !== restored && after.some((c) => c.running && c.project === current)) {
        expect(res.body.notRestored, answer).toContain('still run');
      }
      if (!res.body.notRestored) this.expectComplete(after, restored, answer);
    }

    private async applyCommit(step: { commit: Name; version: Version; deploy: boolean }): Promise<void> {
      const files = { 'compose.yaml': this.text(step.commit, step.version) };
      if (!this.repo) {
        const root = path.join(tmpDir, `git-${this.name}`);
        fs.mkdirSync(root, { recursive: true });
        this.repo = await startHttpsGitRepo(root);
        this.repo.commit(files);
        this.files = step.commit;
        this.version = step.version;
        const res = await call('post', '/from-git', {
          stack_name: this.name, repo_url: this.repo.url, branch: 'main', compose_path: 'compose.yaml', auth_type: 'none',
          ca_bundle: this.repo.caPem, sync_env: false, deploy_now: true, skip_scan: true,
        });
        expect(res.body.deployed, JSON.stringify(res.body)).toBe(true);
        this.remember(this.project(this.files));
        await this.mark();
        return;
      }
      const commitSha = this.repo.commit(files);
      const pull = await call('post', `/${this.name}/git-source/pull`);
      const before = await this.containers();
      this.capture(before);
      this.files = step.commit;
      this.version = step.version;
      const apply = () => call('post', `/${this.name}/git-source/apply`, {
        commitSha, planFingerprint: pull.body.planFingerprint ?? pull.body.plan?.fingerprint, deploy: step.deploy,
      });
      if (step.deploy) {
        await this.deploy(apply, before);
      } else {
        const res = await apply();
        expect(res.status, JSON.stringify(res.body)).toBe(200);
        this.expectKept(before, await this.containers(), () => false, JSON.stringify(res.body));
      }
    }

    async take(step: Step): Promise<void> {
      if ('commit' in step) return this.applyCommit(step);
      if ('save' in step) {
        if (!fs.existsSync(this.dir)) expect((await call('post', '', { stackName: this.name })).status).toBe(200);
        const res = await call('put', `/${this.name}`, { content: this.text(step.save, step.version) });
        expect(res.status, JSON.stringify(res.body)).toBe(200);
        this.files = step.save;
        this.version = step.version;
        return;
      }
      const before = await this.containers();
      if ('deploy' in step) {
        this.capture(before);
        return this.deploy(() => call('post', `/${this.name}/deploy`), before);
      }
      if ('rollback' in step) return this.rollback(before);
      if ('stop' in step) {
        const ids = before.filter((c) => c.running && c.project === this.project(step.stop)).map((c) => c.id);
        if (ids.length > 0) await docker('stop', '-t', '1', ...ids);
        return;
      }
      await run('docker', ['compose', '-p', this.project('hand'), 'up', '-d'], { cwd: this.dir });
      if (this.version === 'crash') {
        // It runs for a moment first, and must not be read as a running copy then.
        const web = await docker(
          'ps', '-aq', '--filter', `label=com.docker.compose.project=${this.project('hand')}`, '--filter', 'label=com.docker.compose.service=web',
        );
        await docker('wait', ...lines(web));
      }
      await this.mark();
    }

    async remove(): Promise<void> {
      await this.repo?.close();
      const ids = (await this.containers()).map((c) => c.id);
      if (ids.length > 0) await docker('rm', '-f', ...ids);
      for (const kind of ['network', 'volume']) {
        const names = lines(await docker(kind, 'ls', '--format', '{{.Name}}'))
          .filter((name) => name.startsWith(`${this.name}_`) || name.startsWith(`${this.name}-`));
        if (names.length > 0) await docker(kind, 'rm', ...names);
      }
    }
  }

  it.concurrent.each(sequences().map(({ git, steps }, index) => (
    [`${git ? 'Git' : 'editor'}: ${steps.map(show).join(', ')}`, steps, index, git] as const
  )))('%s', async (_title, steps, index, git) => {
    const stack = new Stack(`${RUN}n${String(index).padStart(2, '0')}`, git);
    try {
      for (const step of steps) await stack.take(step);
    } finally {
      await stack.remove();
    }
  });
});
