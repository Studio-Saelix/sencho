/**
 * Docker-backed: sequences of saves, commits, deploys, stops, copies started by
 * hand and rollbacks around a change of the Compose project name. These rules
 * hold after every step of every sequence:
 *
 * 1. A deploy or rollback stops or removes a container only when it belongs to
 *    the project it runs, when the deploy replaces leftovers named after the
 *    stack, or when a rollback replaces the project that Sencho deployed last
 *    and that had no containers when the recovery point was taken. It only stops
 *    them when a container of the restored version restarted after the check.
 * 2. An answer reports a complete rollback only when every service of the
 *    previous version runs again with the volume it had, and it lists every
 *    other container of the stack that still runs.
 * 3. A rollback that fails leaves the containers and the files as they were: what
 *    ran runs, nothing else does, and nothing is left behind.
 * 4. A rollback is refused only for one of the reasons in `mustRefuse`.
 * 5. Containers that a rollback kept stay stopped, under a name of their own and
 *    without a restart policy. They are in the way of nothing but a deletion of
 *    the stack, and are gone once their own project is started again.
 *
 * The expected state is worked out from the steps alone, not from what Sencho
 * recorded. Skipped when Docker is unavailable.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { execFile, execFileSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import { promisify } from 'util';
import type { Express } from 'express';
import request from 'supertest';
import '../helpers/allowLoopbackTargets';
import { startHttpsGitRepo, type HttpsGitRepo } from '../helpers/httpsGitRepo';
import { buildPreflightEvidence } from '../../services/gitops/preflight';
import { setEvaluateRegistryReadinessForTests } from '../../services/gitops/registryReadiness';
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
/** From a mirror, because Docker Hub allows an address 100 requests an hour. */
const V1 = 'mirror.gcr.io/library/busybox:1.36.1';
const V2 = 'mirror.gcr.io/library/busybox:1.36.0';
/**
 * What a version runs is in its image: a deploy after a save captures the saved
 * files, so a command in them would not come back.
 */
const BUILT = { v1: `${RUN}:v1`, v2: `${RUN}:v2`, crash: `${RUN}:crash` };

type Version = 'v1' | 'v2' | 'crash';
/** `null` is the stack's own name. */
type Name = 'a' | 'b' | 'c' | 'hand' | null;
/** What the stack has besides a web service with a volume and a database. */
type Extra = 'fixed name' | 'restart policy' | 'port and restart' | 'database that starts late'
  | 'fixed name and slow stop' | 'app in the network of another' | 'build of its own'
  | 'fixed name and crash loop' | 'port and crash loop' | 'database that starts late, after the check';
type Step =
  | { save: Name; version: Version }
  | { commit: Name; version: Version; deploy: boolean }
  | { deploy: true }
  | { update: true }
  /** Deploys without taking a recovery point. */
  | { deployByLabel: true }
  | { startByHand: true }
  | { stop: Name }
  /** By hand, and only the container of the web service. */
  | { removeWeb: Name }
  /** Makes the web service crash, or unhealthy with a restart policy, at its next start under this name. With a crash loop it crashes after a while, each time. */
  | { damage: Name }
  | { repair: Name }
  /** Through Sencho, on the whole stack. */
  | { act: 'restart' | 'stop' | 'down' }
  /** Refused while a rollback kept containers. */
  | { deleteStack: true }
  /** As if a version of Sencho that kept no record had made every deploy so far. */
  | { forgetRecords: true }
  | { rollback: true };

const save = (name: Name, version: Version): Step => ({ save: name, version });
const commit = (name: Name, version: Version, deploy: boolean): Step => ({ commit: name, version, deploy });
const DEPLOY: Step = { deploy: true };
const UPDATE: Step = { update: true };
const LABEL: Step = { deployByLabel: true };
const FORGET: Step = { forgetRecords: true };
const HAND: Step = { startByHand: true };
const ROLLBACK: Step = { rollback: true };

const show = (step: Step): string => {
  if ('save' in step) return `save ${step.save ?? 'own'} ${step.version}`;
  if ('commit' in step) return `commit ${step.commit ?? 'own'} ${step.version}${step.deploy ? ' and deploy' : ''}`;
  for (const verb of ['stop', 'removeWeb', 'damage', 'repair'] as const) {
    if (verb in step) return `${verb} ${(step as Record<string, Name>)[verb] ?? 'own'}`;
  }
  return 'act' in step ? step.act : Object.keys(step)[0];
};

interface Sequence {
  git: boolean;
  steps: Step[];
  extra?: Extra;
}

/** What the plain combinations below do not reach. */
function specialSequences(): Sequence[] {
  const all: Sequence[] = [];
  for (const first of ['a', null] as const) {
    const renamed = [commit(first, 'v1', true), commit('b', 'v2', true)];
    const retried: Step[] = [{ damage: first }, ROLLBACK, { repair: first }, ROLLBACK];
    all.push(
      { git: true, steps: [...renamed, ...retried] },
      { git: true, steps: [...renamed, save(first, 'v1'), ROLLBACK] },
      { git: true, steps: [...renamed, save('c', 'v2'), ROLLBACK] },
      { git: true, steps: [renamed[0], HAND, renamed[1], ROLLBACK] },
      { git: true, steps: [...renamed, FORGET, ROLLBACK, { stop: 'b' }, ROLLBACK] },
      { git: true, extra: 'fixed name', steps: [...renamed, ...retried] },
      { git: false, steps: [save(first, 'v1'), DEPLOY, DEPLOY, save('b', 'v2'), LABEL, save(first, 'v1'), ROLLBACK] },
      { git: false, steps: [save(first, 'v1'), DEPLOY, DEPLOY, HAND, save('hand', 'v1'), FORGET, ROLLBACK, { stop: 'hand' }, ROLLBACK] },
    );
  }
  const a: Step[] = [commit('a', 'v1', true), commit('b', 'v2', true), { stop: 'a' }];
  // The commit cannot start `b` while `a` holds the port. Some engines run a container whose first start
  // failed without its port later, so a new one is made. A deploy by label keeps the recovery point.
  const port = [...a, { removeWeb: 'b' } as Step, LABEL];
  const partly: Step[] = [commit('a', 'v1', true), commit('b', 'v2', true), { removeWeb: 'a' }, { removeWeb: 'b' }, LABEL];
  const again: Step[] = [{ damage: 'a' }, ROLLBACK, { repair: 'a' }, ROLLBACK];
  const edited = [save('a', 'v1'), DEPLOY, save('b', 'v2')];
  const keeps: Step[] = [commit('a', 'v1', true), commit('b', 'v2', true), { damage: 'a' }, ROLLBACK, { repair: 'a' }];
  all.push(
    ...(['database that starts late', 'build of its own'] as const).map((extra) => (
      { git: true, extra, steps: [commit('a', 'v1', true), commit('b', 'v2', true), ROLLBACK, commit('b', 'v1', true), ROLLBACK] }
    )),
    { git: false, extra: 'database that starts late', steps: [save('a', 'v1'), DEPLOY, save('a', 'v2'), DEPLOY, ROLLBACK] },
    { git: false, extra: 'database that starts late', steps: [save('a', 'v1'), DEPLOY, save('a', 'crash'), DEPLOY] },
    { git: true, extra: 'app in the network of another', steps: [commit('a', 'v1', true), commit('b', 'v2', true), ...again] },
    { git: true, extra: 'fixed name and slow stop', steps: [commit('a', 'v1', true), commit('b', 'v2', true), save('a', 'v1'), ROLLBACK] },
    { git: true, extra: 'database that starts late, after the check', steps: [commit('a', 'v1', true), commit('b', 'v2', true), ROLLBACK] },
    {
      git: true,
      extra: 'port and crash loop',
      steps: [commit(null, 'v1', true), commit('b', 'v2', true), { damage: null }, ROLLBACK, { repair: null }, commit('b', 'v1', true), ROLLBACK],
    },
    {
      git: true,
      extra: 'fixed name and crash loop',
      steps: [
        commit('a', 'v1', true), commit('b', 'v2', true), { damage: 'a' }, ROLLBACK, { repair: 'a' }, UPDATE, ROLLBACK, commit('b', 'v1', true), ROLLBACK,
      ],
    },
    // The replaced version again, unchanged: Compose would start the containers that the rollback kept.
    { git: true, extra: 'fixed name and crash loop', steps: [...keeps, commit('b', 'v2', true), ROLLBACK] },
    { git: true, extra: 'fixed name and crash loop', steps: [...keeps, commit('b', 'v2', false), DEPLOY, ROLLBACK] },
    { git: true, extra: 'fixed name and crash loop', steps: [...keeps, commit('b', 'v2', false), UPDATE, ROLLBACK] },
    // The second commit takes a recovery point of the files that select `b` again.
    {
      git: true,
      extra: 'port and crash loop',
      steps: [...keeps, commit('b', 'v2', false), commit('b', 'v1', false), { stop: 'a' }, ROLLBACK],
    },
    // One recovery point used twice, with a kept container of each version it replaced.
    {
      git: true,
      extra: 'fixed name and crash loop',
      steps: [...keeps.slice(0, -1), save('c', 'v2'), LABEL, ROLLBACK],
    },
    { git: true, extra: 'fixed name and crash loop', steps: [...keeps, { act: 'restart' }, { act: 'stop' }, { act: 'down' }, { deleteStack: true }] },
    { git: false, steps: [save('a', 'v1'), DEPLOY, DEPLOY, HAND, ...again] },
    { git: false, steps: [save('a', 'v1'), DEPLOY, HAND, { damage: 'a' }, save('a', 'crash'), DEPLOY] },
    { git: true, extra: 'restart policy', steps: [...a, ...again] },
    { git: true, extra: 'port and restart', steps: [...port, ...again] },
    { git: true, extra: 'port and restart', steps: [...port, save('a', 'v1'), ROLLBACK] },
    { git: true, extra: 'port and restart', steps: [...port, save('c', 'v2'), ROLLBACK] },
    { git: true, extra: 'port and restart', steps: [...partly, ...again] },
    { git: true, extra: 'port and restart', steps: [...partly, save('a', 'v1'), ROLLBACK] },
    { git: true, extra: 'fixed name', steps: [commit('a', 'v1', true), commit('b', 'v2', true), save('a', 'v1'), ROLLBACK] },
    { git: false, steps: [save('a', 'v1'), DEPLOY, DEPLOY, save('b', 'v2'), LABEL, save('c', 'v1'), ROLLBACK] },
    { git: false, steps: [...edited, UPDATE, ROLLBACK] },
    { git: false, steps: [save('a', 'v1'), DEPLOY, save('b', 'crash'), UPDATE, ROLLBACK] },
    { git: false, extra: 'fixed name', steps: [...edited, DEPLOY, ROLLBACK] },
    { git: false, extra: 'port and restart', steps: [...edited, DEPLOY, ROLLBACK] },
  );
  return all;
}

function sequences(): Sequence[] {
  const all: Sequence[] = [];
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
  return [...all, ...specialSequences()];
}

interface Container {
  id: string;
  name: string;
  project: string;
  service: string;
  image: string;
  running: boolean;
  /** What the volume of the service holds, for a running container that has one. */
  data: string | null;
}

interface RecoveryPoint {
  /** The project its files select. */
  target: string;
  /** Every project that had containers of the stack. */
  projects: Set<string>;
  previous: Container[];
  recorded: boolean;
}

/** Compose recreates a container under the same project and service. */
const slot = ({ project, service }: Container): string => `${project}/${service}`;
const PORTS = 20_000 + (process.pid % 20_000);
const STARTS = '["sh", "-c", "test -f /data/bad && exit 1; exec sleep 3600"]';
/**
 * With a restart policy a damaged service stays up and is unhealthy: the check after a rollback looks
 * once, and can meet a container that restarts in a loop in the moment it is up.
 */
const UNHEALTHY = [
  '    command: ["sleep", "3600"]', '    restart: unless-stopped',
  '    healthcheck: { test: ["CMD", "test", "!", "-e", "/data/bad"], interval: 500ms, retries: 1 }',
];
/**
 * The web service exits at its first start, before the database accepts connections, and waits for it at
 * the next one. Exiting until it does would leave the check on a busy host between two restarts.
 */
const NEEDS_DATABASE = '["sh", "-c", "test -f /tried || { touch /tried; exit 1; }; until nc -z -w1 db 5432; do sleep 0.1; done; exec sleep 3600"]';
/** Docker kills it only after the grace period. */
const SLOW_STOP_SECONDS = 8;
const IGNORES_STOP = '["sh", "-c", "trap : TERM; while :; do sleep 1; done"]';
/** Up at the check three seconds after the start, and restarted at the look five seconds later. */
const CRASHES_LATE = '{ sleep 6; exit 1; }';
const LOOPS = `["sh", "-c", "test -f /data/bad && ${CRASHES_LATE}; exec sleep 3600"]`;
const NEEDS_LATER_DATABASE = `["sh", "-c", "nc -z -w1 db 5432 || ${CRASHES_LATE}; exec sleep 3600"]`;
const LATER_DATABASE = '["sh", "-c", "sleep 4; exec nc -lk -p 5432 -e true"]';
const LATE_DATABASE = '["sh", "-c", "sleep 0.8; exec nc -lk -p 5432 -e true"]';

describe.skipIf(!hasDocker)('a rollback around a change of the Compose project name', () => {
  let tmpDir: string;
  let app: Express;
  let cookie: string;

  beforeAll(async () => {
    tmpDir = await setupTestDb();
    ({ app } = await import('../../index'));
    cookie = await loginAsTestAdmin(app);
    // The registry lookup cannot be completed for an image that is only built here.
    setEvaluateRegistryReadinessForTests(async ({ artifactSetId, requiredNodeIds }) => buildPreflightEvidence({
      artifactSetId,
      targets: requiredNodeIds.map((nodeId) => ({
        nodeId, sourceClass: 'public' as const, readiness: 'not_required' as const, hosts: [], expired: false,
      })),
    }));
    for (const image of [V1, V2]) await docker('pull', '-q', image);
    const id = await docker('create', V1, 'true');
    for (const [version, image] of Object.entries(BUILT)) {
      await docker('commit', '--change', `CMD ${version === 'crash' ? '["false"]' : STARTS}`, '--change', `LABEL version=${version}`, id, image);
    }
    await docker('rm', id);
  }, 300_000);
  afterAll(async () => {
    const holds = lines(await docker('image', 'ls', '--format', '{{.Repository}}:{{.Tag}}')).filter((ref) => ref.startsWith('sencho-rb/') || ref.startsWith(`${RUN}:`));
    if (holds.length > 0) await docker('rmi', '-f', ...holds);
    setEvaluateRegistryReadinessForTests(null);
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
    private readonly damaged = new Set<string>();
    /** Ids of the stopped containers that a rollback kept. */
    private kept = new Set<string>();
    private label: number | null = null;
    private commits = 0;
    /** Taken from the steps when a recovery point is captured. */
    private point: RecoveryPoint | null = null;

    constructor(private readonly name: string, private readonly git: boolean, private readonly port: number, private readonly extra?: Extra) {}

    private project(name: Name): string {
      return name === null ? this.name : `${this.name}-${name}`;
    }

    private get dir(): string {
      return path.join(process.env.COMPOSE_DIR!, this.name);
    }

    private get loops(): boolean {
      return this.extra?.endsWith('crash loop') ?? false;
    }

    private get fixedName(): boolean {
      return this.extra?.startsWith('fixed name') ?? false;
    }

    private command(service: string, runs: Version): string[] {
      if (this.extra === 'fixed name and slow stop' && service !== 'web') return [`    command: ${IGNORES_STOP}`];
      if (this.extra === 'database that starts late' && runs !== 'crash') return [`    command: ${service === 'web' ? NEEDS_DATABASE : LATE_DATABASE}`];
      if (this.extra === 'database that starts late, after the check') return [`    command: ${service === 'web' ? NEEDS_LATER_DATABASE : LATER_DATABASE}`];
      if (service === 'web' && this.loops) return [`    command: ${LOOPS}`];
      if (service === 'web' && this.extra?.includes('restart')) return [];
      return this.git ? [`    command: ${runs === 'crash' ? '["false"]' : STARTS}`] : [];
    }

    private text(name: Name, version: Version): string {
      const service = (key: string, runs: Version) => [
        `  ${key}:`,
        ...(this.extra === 'build of its own'
          ? ['    build: .']
          : [`    image: ${this.git ? (version === 'v1' ? V1 : V2) : BUILT[runs]}`, '    pull_policy: never']),
        `    stop_grace_period: ${this.extra === 'fixed name and slow stop' && key === 'db' ? SLOW_STOP_SECONDS : 1}s`, '    init: true',
        ...this.command(key, runs),
      ];
      const extra = {
        'fixed name': [`    container_name: ${this.name}-web`],
        'restart policy': UNHEALTHY,
        'port and restart': [`    ports: ["${this.port}:80"]`, ...UNHEALTHY],
        // It is created, and fails on its name, while Compose is still stopping the database.
        'fixed name and slow stop': [`    container_name: ${this.name}-web`, '    depends_on: [queue]'],
        // With a restart policy, a version that crashes at once can pass for one that runs.
        'database that starts late': version === 'crash' ? [] : ['    restart: unless-stopped'],
        'database that starts late, after the check': ['    restart: unless-stopped'],
        'fixed name and crash loop': [`    container_name: ${this.name}-web`, '    restart: unless-stopped'],
        'port and crash loop': [`    ports: ["${this.port}:80"]`, '    restart: unless-stopped'],
        'app in the network of another': [],
        'build of its own': [],
      };
      return [
        ...(name === null ? [] : [`name: ${this.project(name)}`]),
        'services:', ...service('web', version), '    volumes: ["data:/data"]', ...(this.extra ? extra[this.extra] : []),
        ...service('db', version === 'crash' ? 'v2' : version),
        ...(this.extra === 'fixed name and slow stop' ? service('queue', version) : []),
        ...(this.extra === 'app in the network of another'
          ? [...service('tunnel', version), ...service('app', version), '    network_mode: "service:tunnel"']
          : []),
        'volumes:', '  data: {}', '',
      ].join('\n');
    }

    async containers(): Promise<Container[]> {
      const format = '{{.ID}} {{.Names}} {{.Label "com.docker.compose.project"}} {{.Label "com.docker.compose.service"}} {{.Image}} {{.State}}';
      const listed = lines(await docker('ps', '-a', '--no-trunc', '--filter', 'label=com.docker.compose.project', '--format', format))
        .map((line) => line.split(' '))
        .filter(([, , project]) => project === this.name || project.startsWith(`${this.name}-`));
      return Promise.all(listed.map(async ([id, name, project, service, , state]) => ({
        id,
        name,
        project,
        service,
        image: await docker('inspect', '--format', '{{.Image}}', id),
        running: state === 'running' || state === 'restarting',
        data: state === 'running' && service === 'web' ? await this.read(id) : null,
      })));
    }

    /** A busy engine can lose the output of an exec, and no answer here is empty. Null when the container stopped meanwhile. */
    private async read(id: string): Promise<string | null> {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        try {
          const data = await docker('exec', id, 'sh', '-c', 'cat /data/marker 2>/dev/null || echo empty');
          if (data) return data;
        } catch (error) {
          if (await docker('inspect', '--format', '{{.State.Status}}', id) === 'running') throw error;
          return null;
        }
      }
      throw new Error(`could not read the volume of ${id}`);
    }

    /** Put a value into every volume that has none, so each project's data can be told apart. */
    private async mark(): Promise<void> {
      if (this.extra === 'database that starts late, after the check') {
        const { id } = (await this.containers()).find((c) => c.running && c.project === this.project(this.files) && c.service === 'web')!;
        const settled = async () => await docker('inspect', '--format', '{{.State.Status}} {{.RestartCount}}', id) === 'running 1';
        await vi.waitFor(async () => expect(await settled()).toBe(true), { timeout: 30_000, interval: 500 });
      }
      for (const { id, project, data } of await this.containers()) {
        if (data === 'empty') await docker('exec', id, 'sh', '-c', `echo ${project} > /data/marker`);
      }
    }

    private capture(all: Container[]): void {
      const before = all.filter((c) => !this.kept.has(c.id));
      const target = this.project(this.files);
      const running = before.filter((c) => c.running);
      const names = before.some((c) => c.project === target)
        ? [target]
        : [...this.deployed].reverse().filter((project) => running.some((c) => c.project === project)).slice(0, 1);
      this.point = {
        target,
        projects: new Set(before.map((c) => c.project)),
        previous: running.filter((c) => names.includes(c.project)),
        recorded: true,
      };
    }

    private remember(project: string): void {
      if (this.deployed.includes(project)) this.deployed.splice(this.deployed.indexOf(project), 1);
      this.deployed.push(project);
    }

    /** `answer` may say that the volumes differ, and must when they do. */
    private async expectComplete(after: Container[], project: string, answer: string): Promise<void> {
      const { previous } = this.point!;
      const otherVolumes = answer.includes('which has its own volumes');
      expect(previous, `nothing ran before: ${answer}`).not.toEqual([]);
      for (const { service, image, data } of previous) {
        const now = after.find((c) => c.running && c.project === project && c.service === service);
        expect(now?.image, `${service} is not back: ${answer}`).toBe(image);
        // After a crash the database can be up again before the web service starts.
        if (this.extra?.startsWith('database that starts late') && this.version !== 'crash' && service === 'web') {
          expect(Number(await docker('inspect', '--format', '{{.RestartCount}}', now!.id)), 'it never had to restart').toBeGreaterThan(0);
        }
        if (!otherVolumes) expect(now?.data, `${service} has other data: ${answer}`).toBe(data);
      }
    }

    private expectListed(running: Container[], answer: string): void {
      const missing = running.filter(({ id }) => !answer.includes(id.slice(0, 12)));
      expect(missing, `still runs, and is not listed: ${answer}`).toEqual([]);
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
      const nameless = !before.some((c) => c.project === project && !this.kept.has(c.id));
      // What a rollback kept of this project makes way, so nothing runs under the name it was set aside with.
      expect(after.filter((c) => c.project === project && this.kept.has(c.id)), answer).toEqual([]);
      if (this.fixedName && body.deployed) expect(await docker('inspect', '--format', '{{.State.Running}}', `${this.name}-web`)).toBe('true');
      this.expectKept(before, after, (c) => c.project === project || (nameless && (c.project === this.name || (this.fixedName && c.service === 'web'))), answer);
      if (this.extra === 'database that starts late' && this.version === 'crash') expect(body.rolledBack, answer).toBe(true);
      if (body.rolledBack === true) await this.expectComplete(after, project, answer);
      if (this.version === 'crash' && this.damaged.has(this.point!.target)) {
        expect(answer).toContain('The rollback did not bring the previous version back.');
        this.expectListed(after.filter((c) => c.running && c.project !== project), answer);
      }
      await this.mark();
    }

    /** Whether a rollback replaces the project of the current files. */
    private get replaces(): boolean {
      const { target, projects, recorded } = this.point!;
      const current = this.project(this.files);
      return recorded && current !== target && current === this.deployed.at(-1) && !projects.has(current);
    }

    /** Whether a rollback only stops that project, because the restored web service restarts after the check. */
    private get keeps(): boolean {
      return this.replaces && (this.extra === 'database that starts late, after the check' || (this.loops && this.damaged.has(this.point!.target)));
    }

    /** The only reasons for a refusal: nothing to go back to, the version still runs, or no record of what may be replaced. */
    private mustRefuse(before: Container[]): boolean {
      const { target, previous, recorded } = this.point!;
      const runs = (project: string) => before.some((c) => c.running && c.project === project);
      const current = this.project(this.files);
      return previous.length === 0
        || previous.some(({ project }) => project !== target && runs(project))
        || (!recorded && current !== target && runs(current));
    }

    /** Whether the previous version cannot start: its data is damaged, or a container that stays holds its port or name. */
    private mustFail(before: Container[]): boolean {
      const { target } = this.point!;
      const current = this.project(this.files);
      const inTheWay = before.filter((c) => c.service === 'web' && c.project !== target && !(this.replaces && c.project === current));
      return (this.damaged.has(target) && !this.loops)
        || (this.extra === 'port and restart' && inTheWay.some((c) => c.running))
        || (this.fixedName && inTheWay.some((c) => !this.kept.has(c.id)));
    }

    private get nameOnDisk(): string {
      return /^name: (.+)$/m.exec(fs.readFileSync(path.join(this.dir, 'compose.yaml'), 'utf8'))?.[1] ?? this.name;
    }

    private async rollback(before: Container[]): Promise<void> {
      const current = this.project(this.files);
      const { target } = this.point!;
      const expected = this.mustRefuse(before) ? 409 : this.mustFail(before) ? 500 : 200;
      const res = await call('post', `/${this.name}/rollback`);
      // The engine can finish creating or stopping a container after the start that asked for it has failed.
      const settle = this.extra === 'fixed name and slow stop' ? (SLOW_STOP_SECONDS + 2) * 1000 : 1000;
      if (expected === 500) await new Promise((resolve) => { setTimeout(resolve, settle); });
      const after = await this.containers();
      const answer = `${res.status} ${JSON.stringify(res.body)}`;
      expect(res.status, answer).toBe(expected);
      const others = after.filter((c) => c.running && c.project !== target);
      if (expected === 409) {
        const states = (list: Container[]) => list.map(({ id, running }) => [id, running]).sort();
        expect(states(after), answer).toEqual(states(before));
        return;
      }
      if (expected === 500) {
        this.expectUndone(before, after, answer);
        // The restored project is then another one than that of the files again.
        const beside = after.filter((c) => c.running && (c.project !== target || c.project !== current));
        this.expectListed(beside.filter((c) => !(this.replaces && c.project === current)), answer);
        expect(answer.includes('were started again'), answer).toBe(this.replaces && before.some((c) => c.running && c.project === current));
        return;
      }
      expect(this.nameOnDisk).toBe(target);
      this.expectKept(before, after, (c) => c.project === target || (this.replaces && c.project === current), answer);
      expect(answer.includes('Sencho kept the stopped containers'), answer).toBe(this.keeps);
      if (this.keeps) {
        const of = (list: Container[]) => list.filter((c) => c.project === current).map((c) => c.id).sort();
        expect(of(after), answer).toEqual(of(before));
        expect(after.filter((c) => c.project === current && (c.running || !answer.includes(c.id.slice(0, 12)))), answer).toEqual([]);
        for (const id of of(after)) {
          const { name } = after.find((c) => c.id === id)!;
          expect(name, answer).toMatch(new RegExp(`-replaced-${id.slice(0, 12)}$`));
          expect(await docker('inspect', '--format', '{{.HostConfig.RestartPolicy.Name}}', id), answer).toBe('no');
          this.kept.add(id);
        }
      } else if (this.replaces) {
        expect(after.filter((c) => c.project === current), answer).toEqual([]);
      }
      expect(after.filter((c) => c.project === target && this.kept.has(c.id)), answer).toEqual([]);
      this.expectListed(others, answer);
      if (others.length > 0) expect(res.body.notRestored, answer).toContain('still run');
      await this.expectComplete(after, target, answer);
      this.files = (['a', 'b', 'c', 'hand', null] as Name[]).find((name) => this.project(name) === target)!;
      this.remember(target);
    }

    private expectUndone(before: Container[], after: Container[], answer: string): void {
      const { target } = this.point!;
      const crashes = (c: Container) => this.damaged.has(target) && c.project === target && c.service === 'web';
      const running = (list: Container[]) => list.filter((c) => c.running && !crashes(c)).map(slot).sort();
      expect(running(after), `runs after a failed rollback: ${answer}`).toEqual(running(before));
      expect(after.map(slot).sort(), `exists after a failed rollback: ${answer}`).toEqual(before.map(slot).sort());
      expect(after.filter((c) => crashes(c) && c.running && !before.some((b) => b.running && slot(b) === slot(c))), answer).toEqual([]);
      const kept = (list: Container[]) => list.filter((c) => c.project !== target).map(({ id, data }) => [id, data]).sort();
      expect(kept(after), answer).toEqual(kept(before));
      expect(this.nameOnDisk).toBe(this.project(this.files));
    }

    private async deployByLabel(before: Container[]): Promise<void> {
      const send = (method: 'post' | 'put', url: string, body: object) => request(app)[method](`/api${url}`).set('Cookie', cookie).send(body);
      if (this.label === null) {
        const created = await send('post', '/labels', { name: this.name, color: 'teal' });
        expect(created.status, JSON.stringify(created.body)).toBe(201);
        this.label = created.body.id as number;
        expect((await send('put', `/stacks/${this.name}/labels`, { labelIds: [this.label] })).status).toBe(200);
      }
      let res = await send('post', `/labels/${this.label}/action`, { action: 'deploy' });
      // A node runs one action by label at a time, and another sequence can hold it.
      for (let wait = 0; res.status === 429 && wait < 60; wait += 1) {
        await new Promise((resolve) => { setTimeout(resolve, 1000); });
        res = await send('post', `/labels/${this.label}/action`, { action: 'deploy' });
      }
      expect(res.body.results, JSON.stringify(res.body)).toEqual([expect.objectContaining({ success: true })]);
      const project = this.project(this.files);
      const nameless = !before.some((c) => c.project === project);
      this.expectKept(
        before,
        await this.containers(),
        (c) => c.project === project || (nameless && (c.project === this.name || (this.fixedName && c.service === 'web'))),
        JSON.stringify(res.body),
      );
      this.remember(project);
      await this.mark();
    }

    private async act(action: 'restart' | 'stop' | 'down', before: Container[]): Promise<void> {
      const res = await call('post', `/${this.name}/${action}`);
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      const after = await this.containers();
      const own = after.filter((c) => c.project === this.project(this.files));
      expect(own.map((c) => c.running), JSON.stringify(own)).toEqual(action === 'down' ? [] : own.map(() => action === 'restart'));
      const others = (list: Container[]) => list.filter((c) => c.project !== this.project(this.files)).map(({ id, name, running }) => [id, name, running]).sort();
      expect(others(after)).toEqual(others(before));
    }

    private async deleteStack(before: Container[]): Promise<void> {
      const refused = await call('delete', `/${this.name}`);
      expect(refused.status, JSON.stringify(refused.body)).toBe(409);
      for (const id of this.kept) expect(refused.body.error).toContain(id.slice(0, 12));
      expect(await this.containers()).toEqual(before);
      await docker('rm', ...this.kept);
      const deleted = await call('delete', `/${this.name}`);
      expect(deleted.status, JSON.stringify(deleted.body)).toBe(200);
      expect(await this.containers()).toEqual([]);
    }

    private async forgetRecords(): Promise<void> {
      const { DatabaseService } = await import('../../services/DatabaseService');
      const db = DatabaseService.getInstance().getDb();
      db.prepare('DELETE FROM stack_deployed_projects WHERE stack_name = ?').run(this.name);
      db.prepare('UPDATE stack_update_recovery_generations SET projects_at_capture = NULL WHERE stack_name = ?').run(this.name);
      this.deployed.length = 0;
      this.point!.recorded = false;
    }

    private async setDamage(name: Name, damaged: boolean): Promise<void> {
      const project = this.project(name);
      await docker('run', '--rm', '-v', `${project}_data:/data`, V1, ...(damaged ? ['touch', '/data/bad'] : ['rm', '/data/bad']));
      if (damaged) this.damaged.add(project);
      else this.damaged.delete(project);
      if (!damaged && this.loops) {
        const web = (await this.containers()).filter((c) => c.project === project && c.service === 'web').map((c) => c.id);
        await docker('restart', '-t', '1', ...web);
      }
    }

    private async applyCommit(step: { commit: Name; version: Version; deploy: boolean }): Promise<void> {
      this.commits += 1;
      const files = {
        // Git refuses a commit without a change, and Compose does not see this one.
        'compose.yaml': `${this.text(step.commit, step.version)}# commit ${this.commits}\n`,
        ...(this.extra === 'build of its own' ? { Dockerfile: `FROM ${V1}\nLABEL version=${step.version}\n` } : {}),
      };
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
      if ('forgetRecords' in step) return this.forgetRecords();
      if ('damage' in step) return this.setDamage(step.damage, true);
      if ('repair' in step) return this.setDamage(step.repair, false);
      const before = await this.containers();
      if ('deploy' in step || 'update' in step) {
        this.capture(before);
        return this.deploy(() => call('post', `/${this.name}/${'deploy' in step ? 'deploy' : 'update'}`), before);
      }
      if ('deployByLabel' in step) return this.deployByLabel(before);
      if ('act' in step) return this.act(step.act, before);
      if ('deleteStack' in step) return this.deleteStack(before);
      if ('rollback' in step) return this.rollback(before);
      if ('removeWeb' in step) {
        await docker('rm', '-f', ...before.filter((c) => c.service === 'web' && c.project === this.project(step.removeWeb)).map((c) => c.id));
        return;
      }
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

  it.concurrent.each(sequences().map(({ git, steps, extra }, index) => (
    [`${git ? 'Git' : 'editor'}${extra ? ` with a ${extra}` : ''}: ${steps.map(show).join(', ')}`, steps, index, git, extra] as const
  )))('%s', async (_title, steps, index, git, extra) => {
    const stack = new Stack(`${RUN}n${String(index).padStart(2, '0')}`, git, PORTS + index, extra);
    try {
      for (const step of steps) await stack.take(step);
    } finally {
      await stack.remove();
    }
  });
});
