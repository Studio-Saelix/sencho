/**
 * Docker-backed: a stack acts on the containers and volumes of its Compose
 * project only when they are its own, whatever state they are in.
 *
 * Another project keeps its container, its volume and its data through a deploy,
 * a delete and a delete with volumes. The stack's own containers go through
 * stop, deploy, rollback, take down and delete.
 *
 * Skipped automatically when Docker or the Compose plugin is unavailable.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'child_process';
import { randomUUID } from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import request from 'supertest';
import { setupTestDb, cleanupTestDb, loginAsTestAdmin } from '../helpers/setupTestDb';
import { buildSopsAgeDotenvDocument } from '../helpers/sopsFixtures';
import type { ComposeInputEntry } from '../../types/gitProjectManifest';

function docker(...args: string[]): string {
  return execFileSync('docker', args, { encoding: 'utf8', timeout: 120_000, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function dockerAvailable(): boolean {
  try {
    docker('info');
    docker('compose', 'version');
    return true;
  } catch {
    return false;
  }
}

const IMAGE = 'alpine:3.20';
const compose = (value: string) => [
  'services:',
  '  web:',
  `    image: ${IMAGE}`,
  '    init: true',
  '    command: ["sleep", "600"]',
  '    environment:',
  `      VALUE: ${value}`,
  '    volumes: ["data:/data"]',
  'volumes:',
  '  data:',
  '',
].join('\n');

// A service-scoped update needs a second service. With `init` it stops at once.
const withSide = (yaml: string) => yaml.replace('volumes:\n  data:', `  side:\n    image: ${IMAGE}\n    init: true\n    command: ["sleep", "600"]\nvolumes:\n  data:`);

/** Images a deploy needs besides the service's own. The hook case needs a Compose that knows `pre_start`. */
const EXTRA_IMAGES: Array<[string, string, string]> = [
  ['volume', 'busybox:1.35', '    volumes:\n      - { type: image, source: "busybox:1.35", target: /extra }\n'],
];
const HOOK_IMAGE: [string, string, string] = ['pre_start hook', 'busybox:1.34', '    pre_start:\n      - image: busybox:1.34\n        command: ["true"]\n'];

function composeKnowsHooks(): boolean {
  try {
    execFileSync('docker', ['compose', '-f', '-', 'config', '--quiet'], {
      input: `name: probe\nservices:\n  web:\n    image: ${IMAGE}\n${HOOK_IMAGE[2]}`, stdio: ['pipe', 'ignore', 'ignore'], timeout: 30_000,
    });
    return true;
  } catch {
    return false;
  }
}
if (dockerAvailable() && composeKnowsHooks()) EXTRA_IMAGES.push(HOOK_IMAGE);

describe.skipIf(!dockerAvailable())('ownership of a shared Compose project', () => {
  let tmpDir: string;
  let composeDir: string;
  let app: import('express').Express;
  let cookie: string;
  let ComposeService: typeof import('../../services/ComposeService').ComposeService;
  let GitOpsDecryptOverlay: typeof import('../../services/gitops/sops/overlay').GitOpsDecryptOverlay;
  let DatabaseService: typeof import('../../services/DatabaseService').DatabaseService;
  let CacheService: typeof import('../../services/CacheService').CacheService;
  let nodeId: number;
  const projects: string[] = [];

  const ids = (project: string) => docker('ps', '-aq', '--no-trunc', '--filter', `label=com.docker.compose.project=${project}`)
    .split('\n').filter(Boolean);
  const only = (project: string) => {
    const found = ids(project);
    expect(found).toHaveLength(1);
    return found[0];
  };
  const writeData = (id: string, value: string) => docker('exec', id, 'sh', '-c', `echo ${value} > /data/f`);
  const readData = (project: string) => docker('run', '--rm', '--network', 'none', '-v', `${project}_data:/data`, IMAGE, 'cat', '/data/f');
  const volumeExists = (project: string) => docker('volume', 'ls', '-q', '--filter', `name=^${project}_data$`) !== '';

  const call = async (method: 'post' | 'delete', url: string, body?: object) => {
    CacheService.getInstance().flush();
    return request(app)[method](`/api/stacks/${url}`).set('Cookie', cookie).send(body);
  };
  // What the operator does: Take down lists the containers it needs an answer
  // about and touches nothing, then removes exactly the confirmed ones.
  const takeDownConfirming = async (stack: string, expected: string[]) => {
    const asked = await call('post', `${stack}/down`);
    expect(asked.status, JSON.stringify(asked.body)).toBe(409);
    expect(asked.body.code).toBe('project_claim_conflict');
    const listed = asked.body.confirmContainers.map((c: { id: string }) => c.id);
    expect(listed.sort()).toEqual([...expected].sort());
    for (const id of expected) expect(docker('inspect', '-f', '{{.State.Running}}', id)).toBe('false');
    const down = await call('post', `${stack}/down`, { confirmContainers: listed });
    expect(down.status, JSON.stringify(down.body)).toBe(200);
  };
  // Another project under the same name, from a folder Sencho cannot see.
  const startElsewhere = (project: string, yaml: string) => {
    const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), 'elsewhere-'));
    fs.writeFileSync(path.join(elsewhere, 'compose.yaml'), yaml);
    docker('compose', '--project-directory', elsewhere, '-p', project, 'up', '-d');
    fs.rmSync(elsewhere, { recursive: true });
  };
  // A container of the project with the Compose folder labels given here.
  const startLabelled = (project: string, name: string, labels: Record<string, string>) => {
    const all: Record<string, string> = {
      'com.docker.compose.project': project,
      'com.docker.compose.service': 'web',
      'com.docker.compose.container-number': '1',
      'com.docker.compose.oneoff': 'False',
      ...labels,
    };
    return docker('run', '-d', '--init', '--name', name, '-v', `${project}_data:/data`,
      ...Object.entries(all).flatMap(([key, value]) => ['--label', `${key}=${value}`]), IMAGE, 'sleep', '600');
  };
  const newProject = (prefix: string) => {
    const name = `${prefix}${randomUUID().slice(0, 8)}`;
    projects.push(name);
    return name;
  };
  const expectRefused = async (stack: string, needle: RegExp) => {
    for (const [method, url] of [
      ['post', `${stack}/deploy`],
      ['delete', stack],
      ['delete', `${stack}?pruneVolumes=true`],
      ['post', `${stack}/down?removeVolumes=true`],
    ] as const) {
      const res = await call(method, url);
      expect(res.status, `${method} ${url}: ${JSON.stringify(res.body)}`).toBe(409);
      expect(res.body.code).toBe('project_claim_conflict');
      expect(res.body.error).toMatch(needle);
    }
  };

  beforeAll(async () => {
    docker('pull', '-q', IMAGE);
    tmpDir = await setupTestDb();
    composeDir = process.env.COMPOSE_DIR!;
    ({ app } = await import('../../index'));
    ({ ComposeService } = await import('../../services/ComposeService'));
    ({ GitOpsDecryptOverlay } = await import('../../services/gitops/sops/overlay'));
    ({ DatabaseService } = await import('../../services/DatabaseService'));
    ({ CacheService } = await import('../../services/CacheService'));
    nodeId = DatabaseService.getInstance().getNodes()[0].id;
    cookie = await loginAsTestAdmin(app);
  });

  afterEach(() => {
    for (const project of projects.splice(0)) {
      const left = ids(project);
      if (left.length > 0) docker('rm', '-f', ...left);
      if (volumeExists(project)) docker('volume', 'rm', '-f', `${project}_data`);
      const network = docker('network', 'ls', '-q', '--filter', `label=com.docker.compose.project=${project}`);
      if (network) docker('network', 'rm', ...network.split('\n'));
    }
  });

  afterAll(() => cleanupTestDb(tmpDir));

  it('leaves the stopped container and volume of a project from an unseen folder alone', async () => {
    const stack = newProject('claimplain');
    const stackDir = path.join(composeDir, stack);
    fs.mkdirSync(stackDir);
    fs.writeFileSync(path.join(stackDir, 'compose.yaml'), compose('mine'));

    startElsewhere(stack, compose('theirs'));
    const theirs = only(stack);
    writeData(theirs, 'theirs');
    docker('stop', '-t', '1', theirs);

    await expectRefused(stack, /a stopped container \(.+-web-1\) from a folder Sencho cannot find .* \(container ids: [0-9a-f]{12}\)\. .*check that it does not belong to another project.*data inside the containers and in anonymous volumes is lost/);
    expect(only(stack)).toBe(theirs);
    expect(readData(stack)).toBe('theirs');

    // A take down nobody confirmed (a schedule runs both of these) leaves it.
    expect((await call('post', `${stack}/down`)).status).toBe(409);
    await expect(ComposeService.getInstance(nodeId).runCommand(stack, 'down')).rejects.toThrow(/a stopped container/);
    expect(only(stack)).toBe(theirs);

    // Once its owner is confirmed, a take down lets go of it and keeps the volume.
    await takeDownConfirming(stack, [theirs]);
    expect((await call('post', `${stack}/deploy`)).status).toBe(200);
    expect(only(stack)).not.toBe(theirs);
    expect(readData(stack)).toBe('theirs');
  });

  it('lets a stack whose folder moved stop, take down and deploy again with its named volume', async () => {
    const before = newProject('claimmoved');
    const after = `${before}-new`;
    fs.mkdirSync(path.join(composeDir, before));
    fs.writeFileSync(path.join(composeDir, before, 'compose.yaml'), `name: ${before}\n${compose('mine')}`);
    expect((await call('post', `${before}/deploy`)).status).toBe(200);
    const old = only(before);
    writeData(old, 'mine');
    fs.renameSync(path.join(composeDir, before), path.join(composeDir, after));

    const refused = await call('post', `${after}/deploy`);
    expect(refused.status, JSON.stringify(refused.body)).toBe(409);
    expect(refused.body.error).toMatch(/a running container \(.+-web-1\) from a folder Sencho cannot find/);
    const stopped = await call('post', `${after}/stop`);
    expect(stopped.status, JSON.stringify(stopped.body)).toBe(200);
    expect(docker('inspect', '-f', '{{.State.Running}}', old)).toBe('false');
    expect((await call('post', `${after}/deploy`)).status).toBe(409);
    expect((await call('delete', after)).status).toBe(409);

    await takeDownConfirming(after, [old]);
    expect((await call('post', `${after}/deploy`)).status).toBe(200);
    expect(only(before)).not.toBe(old);
    expect(readData(before)).toBe('mine');
  });

  it('clears one-off containers and services the file no longer declares, then deploys', async () => {
    const before = newProject('claimleft');
    const after = `${before}-new`;
    const yaml = `name: ${before}\n${compose('mine')}`;
    fs.mkdirSync(path.join(composeDir, before));
    fs.writeFileSync(path.join(composeDir, before, 'compose.yaml'), yaml);
    expect((await call('post', `${before}/deploy`)).status).toBe(200);
    const web = only(before);
    writeData(web, 'mine');
    docker('compose', '--project-directory', path.join(composeDir, before), 'run', '-d', '--name', `${before}-job`, 'web');
    const left = ids(before);
    expect(left).toHaveLength(2);

    // The folder moves and its only service is renamed.
    fs.renameSync(path.join(composeDir, before), path.join(composeDir, after));
    fs.writeFileSync(path.join(composeDir, after, 'compose.yaml'), yaml.replace('  web:', '  app:'));
    expect((await call('post', `${after}/deploy`)).status).toBe(409);
    expect((await call('post', `${after}/stop`)).status).toBe(200);

    // Confirming one of them is not an answer for the other.
    const partial = await call('post', `${after}/down`, { confirmContainers: [web] });
    expect(partial.status, JSON.stringify(partial.body)).toBe(409);
    expect(ids(before).sort()).toEqual([...left].sort());

    await takeDownConfirming(after, left);
    expect(ids(before)).toEqual([]);
    const deployed = await call('post', `${after}/deploy`);
    expect(deployed.status, JSON.stringify(deployed.body)).toBe(200);
    expect(readData(before)).toBe('mine');
  });

  it('asks about the stopped one-off container another stack left under the project name', async () => {
    const [stack, other] = [newProject('claimjob'), newProject('claimjobber')];
    for (const name of [stack, other]) {
      fs.mkdirSync(path.join(composeDir, name));
      fs.writeFileSync(path.join(composeDir, name, 'compose.yaml'), compose('mine'));
    }
    docker('compose', '--project-directory', path.join(composeDir, other), '-p', stack, 'run', '--name', `${stack}-job`, 'web', 'sh', '-c', 'echo theirs > /kept');
    const job = only(stack);
    const kept = () => docker('cp', `${job}:/kept`, '-');

    await expectRefused(stack, /one-off container \(.+-job\) started from another stack folder/);
    await expect(ComposeService.getInstance(nodeId).runCommand(stack, 'down')).rejects.toThrow(/a stopped one-off container/);
    expect(only(stack)).toBe(job);
    expect(kept()).toContain('theirs');

    await takeDownConfirming(stack, [job]);
    expect(ids(stack)).toEqual([]);
    const deleted = await call('delete', stack);
    expect(deleted.status, JSON.stringify(deleted.body)).toBe(200);
  });

  it('leaves the same-named container of another project alone on a service update and restore', async () => {
    const stack = newProject('claimsvc');
    fs.mkdirSync(path.join(composeDir, stack));
    fs.writeFileSync(path.join(composeDir, stack, 'compose.yaml'), withSide(compose('mine')));
    startElsewhere(stack, compose('theirs'));
    const theirs = only(stack);
    writeData(theirs, 'theirs');

    const res = await call('post', `${stack}/services/web/update`);
    expect(res.status, JSON.stringify(res.body)).toBe(409);
    expect(res.body.code).toBe('project_claim_conflict');
    await expect(ComposeService.getInstance(nodeId).recreateServiceFromLocal(stack, 'web')).rejects.toThrow(/a running container/);
    expect(only(stack)).toBe(theirs);
    expect(docker('inspect', '-f', '{{.State.Running}}', theirs)).toBe('true');
  });

  const WINDOWS = {
    'com.docker.compose.project.working_dir': 'C:\\Users\\me\\proj',
    'com.docker.compose.project.config_files': 'C:\\Users\\me\\proj\\compose.yaml',
  };
  it.each([
    ['is a Windows path', () => WINDOWS, /whose recorded Compose folder is not a path on this host/],
    ['is missing', () => ({}), /that records no Compose folder/],
    ['disagrees with the config file', (own: string, other: string) => ({
      'com.docker.compose.project.working_dir': path.join(composeDir, own),
      'com.docker.compose.project.config_files': path.join(composeDir, other, 'compose.yaml'),
    }), /whose Compose labels name the folders of more than one stack/],
    ['comes with a Compose v1 file name', (own: string) => ({
      'com.docker.compose.project.working_dir': path.join(composeDir, own),
      'com.docker.compose.project.config_files': '../docker-compose.yml',
      'com.docker.compose.version': '1.29.2',
    }), /whose labels do not tell which Compose files started it/],
  ])('keeps a container whose folder label %s until it is stopped and confirmed', async (_label, labels, reason) => {
    const [stack, other] = [newProject('claimlabel'), newProject('claimother')];
    for (const name of [stack, other]) {
      fs.mkdirSync(path.join(composeDir, name));
      fs.writeFileSync(path.join(composeDir, name, 'compose.yaml'), withSide(compose('mine')));
    }
    const kept = startLabelled(stack, `${stack}-web-1`, labels(stack, other));
    writeData(kept, 'kept');

    for (const state of ['running', 'stopped']) {
      if (state === 'stopped') {
        const statuses = await request(app).get('/api/stacks/statuses').set('Cookie', cookie);
        expect(statuses.body[stack]).toMatchObject({ status: 'running' });
        const stopped = await call('post', `${stack}/stop`);
        expect(stopped.status, JSON.stringify(stopped.body)).toBe(200);
      }
      expect(docker('inspect', '-f', '{{.State.Running}}', kept)).toBe(String(state === 'running'));
      await expectRefused(stack, new RegExp(`a ${state} container \\(${stack}-web-1\\) ${reason.source}.* \\(container ids: ${kept.slice(0, 12)}\\)\\. .*stop the stack, then take it down with volumes kept`));
      const service = await call('post', `${stack}/services/web/update`);
      expect(service.status, JSON.stringify(service.body)).toBe(409);
      const down = await call('post', `${stack}/down`, { confirmContainers: state === 'running' ? [kept] : [] });
      expect(down.status, JSON.stringify(down.body)).toBe(409);
      expect(only(stack)).toBe(kept);
      expect(readData(stack)).toBe('kept');
    }

    await takeDownConfirming(stack, [kept]);
    const deployed = await call('post', `${stack}/deploy`);
    expect(deployed.status, JSON.stringify(deployed.body)).toBe(200);
    expect(ids(stack)).toHaveLength(2);
    expect(ids(stack)).not.toContain(kept);
    expect(readData(stack)).toBe('kept');
  });

  it('removes nothing on a confirmation while a container it did not list is there', async () => {
    const stack = newProject('claimlist');
    fs.mkdirSync(path.join(composeDir, stack));
    fs.writeFileSync(path.join(composeDir, stack, 'compose.yaml'), compose('mine'));
    startElsewhere(stack, compose('theirs'));
    const listed = only(stack);
    docker('stop', '-t', '1', listed);
    const asked = await call('post', `${stack}/down`);
    expect(asked.body.confirmContainers.map((c: { id: string }) => c.id)).toEqual([listed]);

    const unlisted = startLabelled(stack, `${stack}-web-9`, WINDOWS);
    const answered = await call('post', `${stack}/down`, { confirmContainers: [listed] });
    expect(answered.status, JSON.stringify(answered.body)).toBe(409);
    expect(ids(stack).sort()).toEqual([listed, unlisted].sort());
    expect(docker('inspect', '-f', '{{.State.Running}}', unlisted)).toBe('true');
  });

  it.each(['deploy', 'update', 'services/web/update'])('leaves a project alone that starts while the image of a %s is built', async (action) => {
    const stack = newProject('claimlate');
    fs.mkdirSync(path.join(composeDir, stack));
    fs.writeFileSync(path.join(composeDir, stack, 'compose.yaml'), withSide(compose('mine'))
      .replace(`    image: ${IMAGE}`, `    build:\n      context: .\n      dockerfile_inline: |\n        FROM ${IMAGE}\n        RUN sleep 12 && echo ${stack}`));

    const pending = Promise.resolve(call('post', `${stack}/${action}`));
    await new Promise((resolve) => setTimeout(resolve, 5000));
    startElsewhere(stack, compose('theirs'));
    const theirs = only(stack);
    // Still building, so the check before the build found nothing.
    expect(docker('image', 'ls', '-q', `${stack}-web`)).toBe('');
    const res = await pending;

    expect(res.status, JSON.stringify(res.body)).toBe(409);
    expect(res.body.code).toBe('project_claim_conflict');
    expect(docker('image', 'ls', '-q', `${stack}-web`)).not.toBe('');
    expect(only(stack)).toBe(theirs);
    expect(docker('inspect', '-f', '{{.State.Running}}', theirs)).toBe('true');
    docker('image', 'rm', '-f', `${stack}-web`);

    // With the name free again the same stack deploys.
    docker('rm', '-f', theirs);
    const deployed = await call('post', `${stack}/deploy`);
    expect(deployed.status, JSON.stringify(deployed.body)).toBe(200);
    docker('image', 'rm', '-f', `${stack}-web`);
  });

  it('uses the project name Compose resolves when COMPOSE_PROJECT_NAME is empty', async () => {
    const stack = newProject('claimempty');
    fs.mkdirSync(path.join(composeDir, stack));
    fs.writeFileSync(path.join(composeDir, stack, 'compose.yaml'), compose('mine'));
    fs.writeFileSync(path.join(composeDir, stack, '.env'), 'COMPOSE_PROJECT_NAME=\n');
    startElsewhere(stack, compose('theirs'));
    const theirs = only(stack);

    for (const action of ['deploy', 'update']) {
      const res = await call('post', `${stack}/${action}`);
      expect(res.status, `${action}: ${JSON.stringify(res.body)}`).toBe(409);
      expect(res.body.code).toBe('project_claim_conflict');
    }
    expect(only(stack)).toBe(theirs);

    // The way out the message names works for this stack too.
    docker('stop', '-t', '1', theirs);
    await takeDownConfirming(stack, [theirs]);
    const deployed = await call('post', `${stack}/deploy`);
    expect(deployed.status, JSON.stringify(deployed.body)).toBe(200);
    // A stack whose name Sencho cannot read stands in the way of other deletes.
    expect((await call('delete', stack)).status).toBe(200);
  });

  it('deploys a service whose image is built because no registry has it, and keeps that image on the next deploy', async () => {
    const stack = newProject('claimbuilt');
    const image = `localhost:1/${stack}:dev`;
    const file = path.join(composeDir, stack, 'compose.yaml');
    fs.mkdirSync(path.dirname(file));
    const yaml = compose('one').replace(`    image: ${IMAGE}`, `    image: ${image}\n    build:\n      context: .\n      dockerfile_inline: |\n        FROM ${IMAGE}`);
    fs.writeFileSync(file, yaml);
    const deployed = await call('post', `${stack}/deploy`);
    expect(deployed.status, JSON.stringify(deployed.body)).toBe(200);
    const built = docker('image', 'inspect', '-f', '{{.Id}}', image);

    fs.writeFileSync(file, yaml.replace('VALUE: one', 'VALUE: two').replace(`FROM ${IMAGE}`, `FROM ${IMAGE}\n        RUN echo ${stack}`));
    expect((await call('post', `${stack}/deploy`)).status).toBe(200);
    expect(docker('exec', only(stack), 'printenv', 'VALUE')).toBe('two');
    expect(docker('image', 'inspect', '-f', '{{.Id}}', image)).toBe(built);
    docker('rm', '-f', only(stack));
    docker('image', 'rm', '-f', image);
  });

  it('deploys a service that uses an image another service builds, first, after a prune and on a new tag', async () => {
    const stack = newProject('claimshared');
    const file = path.join(composeDir, stack, 'compose.yaml');
    const image = (tag: string) => `localhost:1/${stack}:${tag}`;
    const yaml = (tag: string) => [
      'services:',
      '  worker:', `    image: ${image(tag)}`, '    command: ["sleep", "600"]',
      '  web:', `    image: ${image(tag)}`, '    command: ["sleep", "600"]',
      '    build:', '      context: .', `      dockerfile_inline: "FROM ${IMAGE}"`, '',
    ].join('\n');
    fs.mkdirSync(path.dirname(file));
    for (const [tag, prune] of [['v1', false], ['v1', true], ['v2', false]] as const) {
      if (prune) {
        docker('rm', '-f', ...ids(stack));
        docker('image', 'rm', '-f', image('v1'));
      }
      fs.writeFileSync(file, yaml(tag));
      const deployed = await call('post', `${stack}/deploy`);
      expect(deployed.status, `${tag} ${prune}: ${JSON.stringify(deployed.body)}`).toBe(200);
      expect(ids(stack).map((id) => docker('inspect', '-f', '{{.State.Running}} {{.Config.Image}}', id)))
        .toEqual([`true ${image(tag)}`, `true ${image(tag)}`]);
    }
    docker('rm', '-f', ...ids(stack));
    docker('image', 'rm', '-f', image('v1'), image('v2'));
  });

  it.each([['this node', ''], ['the service', '    platform: linux/amd64\n']])('builds only the platform of %s for a build that lists more', async (_label, platform) => {
    const stack = newProject('claimplatforms');
    fs.mkdirSync(path.join(composeDir, stack));
    // No node runs s390x and the native platform, so the RUN fails for one of them.
    fs.writeFileSync(path.join(composeDir, stack, 'compose.yaml'), compose('mine').replace(`    image: ${IMAGE}\n`, () => [
      platform, '    build:\n', '      context: .\n', '      platforms: ["linux/amd64", "linux/arm64", "linux/s390x"]\n',
      '      args: { PRICE: "$$5" }\n',
      '      dockerfile_inline: |\n', `        FROM ${IMAGE}\n`, '        ARG PRICE\n', '        RUN echo "$${PRICE}" > /built\n',
    ].join('')));
    const deployed = await call('post', `${stack}/deploy`);
    expect(deployed.status, JSON.stringify(deployed.body)).toBe(200);
    expect(docker('exec', only(stack), 'cat', '/built')).toBe('$5');
    docker('rm', '-f', only(stack));
    docker('image', 'rm', '-f', `${stack}-web`);
  });

  it('builds a service that is built on every deploy once', async () => {
    const stack = newProject('claimonce');
    fs.mkdirSync(path.join(composeDir, stack));
    fs.writeFileSync(path.join(composeDir, stack, 'compose.yaml'), compose('mine').replace(`    image: ${IMAGE}\n`, [
      '    pull_policy: build', '    build:', '      context: .', '      no_cache: true',
      '      dockerfile_inline: |', `        FROM ${IMAGE}`, '        RUN sleep 4 && cat /proc/uptime > /built', '',
    ].join('\n')));
    const pending = Promise.resolve(call('post', `${stack}/deploy`));
    const builtId = () => docker('image', 'ls', '-q', '--no-trunc', `${stack}-web`);
    while (builtId() === '') await new Promise((resolve) => setTimeout(resolve, 200));
    const first = builtId();
    const deployed = await pending;
    expect(deployed.status, JSON.stringify(deployed.body)).toBe(200);
    expect(builtId()).toBe(first);
    expect((await call('post', `${stack}/deploy`)).status).toBe(200);
    expect(builtId()).not.toBe(first);
    docker('rm', '-f', only(stack));
    docker('image', 'rm', '-f', `${stack}-web`);
  });

  it.each([
    ['always', true], ['every_1s', true], ['daily', false], ['missing', false], ['never', false],
  ])('fetches an image that is here for pull policy %s: %s', async (policy, fetched) => {
    const stack = newProject('claimpolicy');
    const other = 'busybox:1.36';
    fs.mkdirSync(path.join(composeDir, stack));
    fs.writeFileSync(path.join(composeDir, stack, 'compose.yaml'),
      compose('mine').replace(`image: ${IMAGE}`, `image: ${other}\n    pull_policy: ${policy}`));
    // Another image under the tag, so a fetch shows.
    docker('image', 'rm', '-f', other);
    docker('tag', IMAGE, other);
    await new Promise((resolve) => setTimeout(resolve, 1100));
    const id = (ref: string) => docker('image', 'inspect', '-f', '{{.Id}}', ref);
    const deployed = await call('post', `${stack}/deploy`);
    expect(deployed.status, JSON.stringify(deployed.body)).toBe(200);
    expect(id(other) !== id(IMAGE)).toBe(fetched);
    docker('rm', '-f', only(stack));
    docker('image', 'rm', '-f', other);
  });

  /** How often `image` was pulled while `run` went on. */
  const pullsDuring = async (image: string, run: () => Promise<void>): Promise<number> => {
    const since = (Date.now() / 1000).toFixed(3);
    await run();
    return docker('events', '--since', since, '--until', (Date.now() / 1000).toFixed(3),
      '--filter', 'type=image', '--filter', 'event=pull', '--format', '{{.Actor.ID}}').split('\n').filter((ref) => ref === image).length;
  };

  it('fetches nothing for a service that never pulls when its platform is not here', async () => {
    const stack = newProject('claimnever');
    const other = 'busybox:1.33';
    docker('image', 'rm', '-f', other);
    docker('pull', '-q', other);
    fs.mkdirSync(path.join(composeDir, stack));
    fs.writeFileSync(path.join(composeDir, stack, 'compose.yaml'),
      compose('mine').replace(`image: ${IMAGE}`, `image: ${other}\n    platform: linux/386\n    pull_policy: never`));
    const pulled = await pullsDuring(other, async () => {
      expect((await call('post', `${stack}/deploy`)).status).toBe(500);
    });
    expect(pulled).toBe(0);
    docker('image', 'rm', '-f', other);
  });

  // Compose 5.8 uses that image. Compose 5.1 asks the registry for it, so an up fails there, and so does a deploy.
  it('uses the image that is here for the platform a service asks for on every deploy, as a plain up does', async () => {
    const stack = newProject('claimheld');
    const [source, image] = ['busybox:1.32', `localhost:1/${stack}:1`];
    docker('pull', '-q', source);
    docker('pull', '-q', '--platform', 'linux/386', source);
    docker('tag', source, image);
    const yaml = compose('mine').replace(`image: ${IMAGE}`, `image: ${image}\n    platform: linux/386`);
    const plain = newProject('claimplain');
    let runs = true;
    try {
      startElsewhere(plain, yaml);
    } catch (error) {
      expect(String(error)).toContain(`failed to resolve reference "${image}"`);
      runs = false;
    }
    fs.mkdirSync(path.join(composeDir, stack));
    fs.writeFileSync(path.join(composeDir, stack, 'compose.yaml'), yaml);
    const pulled = await pullsDuring(image, async () => {
      for (let i = 0; i < 2; i += 1) {
        const deployed = await call('post', `${stack}/deploy`);
        expect(deployed.status, JSON.stringify(deployed.body)).toBe(runs ? 200 : 500);
      }
    });
    expect(pulled).toBe(0);
    expect(ids(stack)).toHaveLength(runs ? 1 : 0);
    const started = [...ids(plain), ...ids(stack)];
    if (started.length > 0) docker('rm', '-f', ...started);
    docker('image', 'rm', '-f', image, source);
  });

  it.each([
    ['one platform', ''],
    ['several platforms', '      platforms: ["linux/amd64", "linux/arm64", "linux/s390x"]\n'],
  ])('gives a build for %s the secret of the selected env file', async (_label, platforms) => {
    const stack = newProject('claimsecret');
    fs.mkdirSync(path.join(composeDir, stack));
    fs.writeFileSync(path.join(composeDir, stack, 'prod.env'), 'BUILD_VALUE=selected\n');
    fs.writeFileSync(path.join(composeDir, stack, '.env'), 'BUILD_VALUE=other\n');
    fs.writeFileSync(path.join(composeDir, stack, 'compose.yaml'), `${compose('mine').replace(`    image: ${IMAGE}\n`, [
      '    build:\n', '      context: .\n', platforms, '      no_cache: true\n', '      secrets: [value]\n',
      '      dockerfile_inline: |\n', `        FROM ${IMAGE}\n`, '        RUN --mount=type=secret,id=value cat /run/secrets/value > /built\n',
    ].join(''))}secrets:\n  value:\n    environment: BUILD_VALUE\n`);
    DatabaseService.getInstance().setStackProjectEnvFiles(nodeId, stack, ['prod.env']);
    const deployed = await call('post', `${stack}/deploy`);
    expect(deployed.status, JSON.stringify(deployed.body)).toBe(200);
    expect(docker('exec', only(stack), 'cat', '/built')).toBe('selected');
    docker('rm', '-f', only(stack));
    docker('image', 'rm', '-f', `${stack}-web`);
  });

  it('keeps a running service and its image when a new service is built on top of it', async () => {
    const stack = newProject('claimbase');
    const file = path.join(composeDir, stack, 'compose.yaml');
    const base = (text: string) => compose('mine').replace('  web:', '  base:').replace(`    image: ${IMAGE}\n`,
      `    build:\n      context: .\n      dockerfile_inline: "FROM ${IMAGE}\\nRUN echo ${text} > /built"\n`);
    fs.mkdirSync(path.dirname(file));
    fs.writeFileSync(file, base('first'));
    expect((await call('post', `${stack}/deploy`)).status).toBe(200);
    const container = only(stack);
    const image = () => docker('image', 'inspect', '-f', '{{.Id}}', `${stack}-base`);
    const before = image();

    fs.writeFileSync(file, base('second').replace('services:\n', [
      'services:', '  app:', '    init: true', '    command: ["sleep", "600"]', '    build:', '      context: .',
      '      additional_contexts: { b: "service:base" }', '      dockerfile_inline: "FROM b\\nRUN echo app >> /built"', '',
    ].join('\n')));
    const deployed = await call('post', `${stack}/deploy`);
    expect(deployed.status, JSON.stringify(deployed.body)).toBe(200);

    expect(image()).toBe(before);
    expect(ids(stack)).toHaveLength(2);
    expect(ids(stack)).toContain(container);
    expect(docker('exec', container, 'cat', '/built')).toBe('first');
    docker('rm', '-f', ...ids(stack));
    docker('image', 'rm', '-f', `${stack}-base`, `${stack}-app`);
  });

  it('applies the rules for a stack from Git and the ones for its containers in the same actions', async () => {
    const stack = newProject('claimgit');
    const stackDir = path.join(composeDir, stack);
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'outside-'));
    const sent: string[] = [];
    const ws = { readyState: 1, send: (text: string) => { sent.push(text); } } as unknown as import('ws').WebSocket;
    fs.writeFileSync(path.join(outside, 'Dockerfile'), `FROM ${IMAGE}\nRUN echo text_of_the_file > /built && cat /built\n`);
    fs.writeFileSync(path.join(outside, 'outside.env'), 'FROM_FILE=$name_in_the_file\n');
    const built = compose('mine').replace(`    image: ${IMAGE}\n`,
      `    build: { context: "${outside}" }\n    env_file: ["${outside}/outside.env"]\n`);
    fs.mkdirSync(stackDir);
    fs.writeFileSync(path.join(stackDir, 'compose.yaml'), built);
    // What a rollout from Git leaves in the folder.
    fs.writeFileSync(path.join(stackDir, '.blueprint.json'), JSON.stringify({ blueprintId: 9001, revision: 1, lastApplied: 1, applicationId: 'app' }));

    // Another project's container refuses the deploy and is named, as for any stack.
    startElsewhere(stack, compose('theirs'));
    const theirs = only(stack);
    docker('stop', '-t', '1', theirs);
    await expectRefused(stack, /a stopped container \(.+-web-1\) from a folder Sencho cannot find/);
    expect(only(stack)).toBe(theirs);

    // A take down that cannot run removes nothing that was confirmed for it.
    fs.writeFileSync(path.join(stackDir, 'compose.yaml'), `${built.replace('volumes:\n  data:', '  tool:\n    provider: { type: sh }\nvolumes:\n  data:')}`);
    const refused = await call('post', `${stack}/down`, { confirmContainers: [theirs] });
    expect(refused.status, JSON.stringify(refused.body)).toBeGreaterThanOrEqual(400);
    expect(refused.body.error).toContain('uses "provider"');
    expect(only(stack)).toBe(theirs);
    fs.writeFileSync(path.join(stackDir, 'compose.yaml'), built);
    await takeDownConfirming(stack, [theirs]);

    // The images are prepared and the containers replaced, with the output left out of both.
    await ComposeService.getInstance(nodeId).deployStack(stack, ws);
    const mine = only(stack);
    expect(docker('exec', mine, 'cat', '/built')).toBe('text_of_the_file');
    const stream = sent.join('');
    expect(stream).toContain('=== Preparing images ===');
    expect(stream).toContain('The output of Docker Compose is left out');
    expect(stream).not.toMatch(/text_of_the_file|name_in_the_file|sencho-image-step/);

    // A build that fails there replaces nothing, and its text is left out too.
    fs.writeFileSync(path.join(outside, 'Dockerfile'), `FROM ${IMAGE}\nRUN echo text_of_the_file && false\n`);
    docker('image', 'rm', '-f', `${stack}-web`);
    const failed = await call('post', `${stack}/deploy`);
    expect(failed.status).toBe(500);
    expect(failed.body.error).toContain('Its message is left out');
    expect(failed.text).not.toContain('text_of_the_file');
    expect(only(stack)).toBe(mine);

    const deleted = await call('delete', `${stack}?pruneVolumes=true`);
    expect(deleted.status, JSON.stringify(deleted.body)).toBe(200);
    expect(ids(stack)).toEqual([]);
    expect(volumeExists(stack)).toBe(false);
    fs.rmSync(outside, { recursive: true });
  });

  it('deploys a stack with a line that starts with COMPOSE_FILE= inside another variable', async () => {
    const stack = newProject('claimnote');
    fs.mkdirSync(path.join(composeDir, stack));
    fs.writeFileSync(path.join(composeDir, stack, 'compose.yaml'), compose('mine'));
    fs.writeFileSync(path.join(composeDir, stack, '.env'), 'NOTE="first\nCOMPOSE_FILE=nope.yaml\nlast"\n');
    const deployed = await call('post', `${stack}/deploy`);
    expect(deployed.status, JSON.stringify(deployed.body)).toBe(200);
    docker('rm', '-f', only(stack));
  });

  it('builds what the files COMPOSE_FILE selects ask for', async () => {
    const stack = newProject('claimselect');
    const dir = path.join(composeDir, stack);
    fs.mkdirSync(path.join(dir, 'sub'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.env'), `COMPOSE_FILE=sub/base.yaml:compose.yaml\nCOMPOSE_PROJECT_NAME=${stack}\nWHICH=stack\nNOTE="first\nCOMPOSE_FILE=nope.yaml\nlast"\n`);
    fs.writeFileSync(path.join(dir, 'sub', '.env'), 'WHICH=sub\n');
    fs.writeFileSync(path.join(dir, 'sub', 'base.yaml'), compose('mine'));
    fs.writeFileSync(path.join(dir, 'compose.yaml'), [
      'services:', '  web:', `    image: localhost:1/${stack}:1`, '    build:', '      context: .',
      `      dockerfile_inline: "FROM ${IMAGE}\\nRUN echo \${WHICH} > /built"`, '',
    ].join('\n'));
    const deployed = await call('post', `${stack}/deploy`);
    expect(deployed.status, JSON.stringify(deployed.body)).toBe(200);
    expect(docker('exec', only(stack), 'cat', '/built')).toBe('stack');
    docker('rm', '-f', only(stack));
    docker('image', 'rm', '-f', `localhost:1/${stack}:1`);
  });

  it.each(EXTRA_IMAGES)('deploys a service whose %s uses an image that is not here', async (_what, extra, lines) => {
    const stack = newProject('claimextra');
    fs.mkdirSync(path.join(composeDir, stack));
    docker('image', 'rm', '-f', extra);
    fs.writeFileSync(path.join(composeDir, stack, 'compose.yaml'),
      compose('mine').replace('    volumes: ["data:/data"]\n', lines));
    const deployed = await call('post', `${stack}/deploy`);
    expect(deployed.status, JSON.stringify(deployed.body)).toBe(200);
    expect(docker('image', 'inspect', '-f', '{{index .RepoTags 0}}', extra)).toBe(extra);
    expect(docker('ps', '-q', '--filter', `name=${stack}-web-1`)).not.toBe('');
    docker('rm', '-f', ...ids(stack));
    docker('image', 'rm', '-f', extra);
  });

  it.each(['deploy', 'update'])('leaves the container of another stack that holds a name on %s, and removes its own', async (action) => {
    const [stack, other] = [newProject('claimname'), newProject('claimnamed')];
    for (const name of [stack, other]) fs.mkdirSync(path.join(composeDir, name));
    fs.writeFileSync(path.join(composeDir, stack, 'compose.yaml'), withSide(compose('mine')).replace('    init: true', `    init: true\n    container_name: ${stack}-fixed`));
    fs.writeFileSync(path.join(composeDir, other, 'compose.yaml'), 'services:\n  web:\n    environment: { EXTRA: "1" }\n');
    fs.writeFileSync(path.join(composeDir, other, '.env'), `COMPOSE_FILE=../${stack}/compose.yaml:compose.yaml\nCOMPOSE_PROJECT_NAME=${other}\n`);
    const composeIn = (cwd: string, ...args: string[]) => execFileSync('docker', ['compose', ...args], { cwd, stdio: 'pipe', timeout: 120_000 });
    composeIn(path.join(composeDir, other), 'up', '-d', 'web');
    const theirs = only(other);

    const res = await call('post', `${stack}/${action}`);
    expect(res.status, JSON.stringify(res.body)).toBe(500);
    expect(res.body.error).toContain(`${stack}-fixed`);
    expect(only(other)).toBe(theirs);
    expect(docker('inspect', '-f', '{{.State.Running}}', theirs)).toBe('true');
    docker('rm', '-f', theirs, ...ids(stack));

    // Started from this stack's own file under another project name.
    composeIn(composeDir, '-f', path.join(composeDir, stack, 'compose.yaml'), '-p', other, 'up', '-d', 'web');
    const again = await call('post', `${stack}/${action}`);
    expect(again.status, JSON.stringify(again.body)).toBe(200);
    expect(ids(other)).toEqual([]);
    expect(ids(stack)).toHaveLength(2);
  });

  it('checks a stack folder that is a link under the name Compose gives its project', async () => {
    const [link, target] = [newProject('claimlink'), newProject('claimtarget')];
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'outside-'));
    fs.mkdirSync(path.join(outside, target));
    fs.writeFileSync(path.join(outside, target, 'compose.yaml'), compose('mine'));
    fs.symlinkSync(path.join(outside, target), path.join(composeDir, link));
    startElsewhere(target, compose('theirs'));
    const theirs = only(target);
    writeData(theirs, 'theirs');

    await expectRefused(link, /a running container/);
    expect((await call('post', `${link}/down`)).status).toBe(409);
    expect(only(target)).toBe(theirs);
    expect(readData(target)).toBe('theirs');

    // The project started from the folder the link leads to is the stack's own.
    docker('rm', '-f', theirs);
    docker('volume', 'rm', `${target}_data`);
    docker('compose', '--project-directory', path.join(outside, target), 'up', '-d');
    const down = await call('post', `${link}/down?removeVolumes=true`);
    expect(down.status, JSON.stringify(down.body)).toBe(200);
    expect(ids(target)).toEqual([]);
    expect(volumeExists(target)).toBe(false);
    fs.rmSync(path.join(composeDir, link));
    fs.rmSync(outside, { recursive: true });
  });

  it('checks the project of a rollback that has no rendered model', async () => {
    const stack = newProject('claimrollback');
    fs.mkdirSync(path.join(composeDir, stack));
    // Compose reads service env files for a render and not for a down.
    fs.writeFileSync(path.join(composeDir, stack, 'compose.yaml'), compose('mine').replace('    init: true', '    init: true\n    env_file: broken.env'));
    fs.writeFileSync(path.join(composeDir, stack, 'broken.env'), 'A="open\n');
    startElsewhere(stack, compose('theirs'));
    const theirs = only(stack);
    CacheService.getInstance().flush();
    const rollback = () => ComposeService.getInstance(nodeId).downStack(stack, { allowUnverifiedRender: true });
    await expect(rollback()).rejects.toThrow(/a running container .*Nothing was stopped/);
    expect(only(stack)).toBe(theirs);
    docker('rm', '-f', theirs);
    await rollback();
  });

  it('leaves a project alone that lives in a folder inside the stack folder', async () => {
    const stack = newProject('claimnested');
    const nested = path.join(composeDir, stack, stack);
    fs.mkdirSync(nested, { recursive: true });
    fs.writeFileSync(path.join(composeDir, stack, 'compose.yaml'), compose('mine'));
    fs.writeFileSync(path.join(nested, 'compose.yaml'), compose('theirs').replace('  web:', '  db:'));
    docker('compose', '--project-directory', nested, 'up', '-d');
    const theirs = only(stack);
    writeData(theirs, 'theirs');

    await expectRefused(stack, /a running container \(.+-db-1\) from another folder/);
    expect((await call('post', `${stack}/update`)).status).toBe(409);
    expect((await call('post', `${stack}/down`)).status).toBe(409);
    docker('stop', '-t', '1', theirs);
    await expectRefused(stack, /a stopped container \(.+-db-1\) from another folder/);
    expect((await call('post', `${stack}/down`)).body).not.toHaveProperty('confirmContainers');
    expect(only(stack)).toBe(theirs);
    expect(readData(stack)).toBe('theirs');
  });

  // Compose v1 writes a file name as it was given, relative to the folder it was run in.
  it.each([
    ['a folder outside the stacks folder with an override from the stack', (stackDir: string, elsewhere: string) => ({
      dir: elsewhere, files: `${elsewhere}/a.yml,${path.relative(path.join(elsewhere, 'x', 'y'), stackDir)}/over.yml`,
    })],
    ['a folder inside the stack folder, run from a folder below it', (stackDir: string) => ({
      dir: path.join(stackDir, 'ext'), files: '../docker-compose.yml',
    })],
  ])('leaves a Compose v1 project alone from %s', async (_label, record) => {
    const stack = newProject('claimv1');
    const stackDir = path.join(composeDir, stack);
    const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), 'elsewhere-'));
    fs.mkdirSync(path.join(stackDir, 'ext'), { recursive: true });
    fs.writeFileSync(path.join(stackDir, 'compose.yaml'), compose('mine'));
    const { dir, files } = record(stackDir, elsewhere);
    const theirs = startLabelled(stack, `${stack}_web_1`, {
      'com.docker.compose.project.working_dir': dir,
      'com.docker.compose.project.config_files': files,
      'com.docker.compose.version': '1.29.2',
    });
    writeData(theirs, 'theirs');
    try {
      await expectRefused(stack, /from another folder/);
      docker('stop', '-t', '1', theirs);
      await expectRefused(stack, /from another folder/);
      expect((await call('post', `${stack}/down`)).body).not.toHaveProperty('confirmContainers');
      expect(only(stack)).toBe(theirs);
      expect(readData(stack)).toBe('theirs');
    } finally {
      fs.rmSync(elsewhere, { recursive: true });
    }
  });

  // Compose lists a container's files with commas between them and escapes none.
  it.each([
    ['ext,db', 'its own folder'], ['ext,db', 'the stack folder'],
    ['ext,/db', 'its own folder'], ['ext,/db', 'the stack folder'],
  ])('leaves a project alone that lives in the folder %s of the stack folder and runs with %s as project directory', async (folder, projectDir) => {
    const stack = newProject('claimcomma');
    const stackDir = path.join(composeDir, stack);
    const nested = path.join(stackDir, folder);
    fs.mkdirSync(nested, { recursive: true });
    fs.writeFileSync(path.join(stackDir, 'compose.yaml'), compose('mine'));
    fs.writeFileSync(path.join(nested, 'compose.yaml'), compose('theirs').replace('  web:', '  db:'));
    docker('compose', '--project-directory', projectDir === 'its own folder' ? nested : stackDir,
      '-f', path.join(nested, 'compose.yaml'), '-p', stack, 'up', '-d');
    const theirs = only(stack);
    writeData(theirs, 'theirs');

    await expectRefused(stack, /a running container \(.+-db-1\) from another folder/);
    for (const url of ['update', 'down']) expect((await call('post', `${stack}/${url}`)).status, url).toBe(409);
    expect(only(stack)).toBe(theirs);
    expect(docker('inspect', '-f', '{{.State.Running}}', theirs)).toBe('true');
    expect(readData(stack)).toBe('theirs');
  });

  it.each([
    ['a comma in the name of its Compose file', '', 'sub/a,b.yaml'],
    ['a space at the end of the name of its Compose file', '', 'sub/a.yaml '],
    ['a comma at the end of the name of a folder above it', 'a,/stacks', null],
  ])('acts on its own containers with %s', async (_label, above, selected) => {
    const stack = newProject('claimcommaown');
    const base = path.join(composeDir, above);
    const stackDir = path.join(base, stack);
    fs.mkdirSync(path.join(stackDir, 'sub'), { recursive: true });
    fs.writeFileSync(path.join(stackDir, 'compose.yaml'), withSide(compose('plain')));
    if (selected) {
      fs.writeFileSync(path.join(stackDir, selected), `name: ${stack}\n${withSide(compose('selected'))}`);
      fs.writeFileSync(path.join(stackDir, '.env'), `COMPOSE_FILE="${selected}"\n`);
    }
    const before = DatabaseService.getInstance().getNode(nodeId)!.compose_dir;
    DatabaseService.getInstance().updateNode(nodeId, { compose_dir: base });
    try {
      for (const action of ['deploy', 'update', 'services/web/update', 'down', 'deploy']) {
        const res = await call('post', `${stack}/${action}`);
        expect(res.status, `${action}: ${JSON.stringify(res.body)}`).toBe(200);
      }
      expect(ids(stack).map((id) => docker('inspect', '-f', '{{.Config.Env}}', id)).join()).toContain(`VALUE=${selected ? 'selected' : 'plain'}`);
      const deleted = await call('delete', `${stack}?pruneVolumes=true`);
      expect(deleted.status, JSON.stringify(deleted.body)).toBe(200);
      expect(ids(stack)).toEqual([]);
      expect(volumeExists(stack)).toBe(false);
    } finally {
      DatabaseService.getInstance().updateNode(nodeId, { compose_dir: before });
      if (above) fs.rmSync(path.join(composeDir, above.split('/')[0]), { recursive: true, force: true });
    }
  });

  it('keeps a stack\'s containers its own when COMPOSE_FILE moves to another folder in it', async () => {
    const stack = newProject('claimselect');
    const stackDir = path.join(composeDir, stack);
    fs.mkdirSync(stackDir);
    fs.writeFileSync(path.join(stackDir, 'compose.yaml'), compose('unused'));
    for (const env of ['dev', 'prod']) {
      fs.mkdirSync(path.join(stackDir, env));
      fs.writeFileSync(path.join(stackDir, env, 'compose.yaml'), `name: ${stack}\n${compose(env)}`);
    }
    for (const env of ['dev', 'prod', 'dev']) {
      fs.writeFileSync(path.join(stackDir, '.env'), `COMPOSE_FILE=${env}/compose.yaml\n`);
      const deployed = await call('post', `${stack}/deploy`);
      expect(deployed.status, JSON.stringify(deployed.body)).toBe(200);
      expect(docker('exec', only(stack), 'printenv', 'VALUE')).toBe(env);
    }
    const deleted = await call('delete', `${stack}?pruneVolumes=true`);
    expect(deleted.status, JSON.stringify(deleted.body)).toBe(200);
    expect(ids(stack)).toEqual([]);
    expect(volumeExists(stack)).toBe(false);
  });

  it('acts on a stack whose COMPOSE_FILE goes through a folder link, and not on a project run from the shared folder', async () => {
    const stack = newProject('claimlinked');
    const stackDir = path.join(composeDir, stack);
    const shared = path.join(composeDir, `${stack}-files`);
    fs.mkdirSync(stackDir);
    fs.mkdirSync(shared);
    fs.writeFileSync(path.join(stackDir, 'compose.yaml'), withSide(compose('plain')));
    fs.writeFileSync(path.join(shared, 'a.yaml'), `name: ${stack}\n${withSide(compose('shared'))}`);
    fs.symlinkSync(`../${stack}-files`, path.join(stackDir, 'lnk'));
    const select = (file: string) => fs.writeFileSync(path.join(stackDir, '.env'), `COMPOSE_FILE=${file}\n`);
    const ok = async (method: 'post' | 'delete', url: string) => {
      const res = await call(method, url);
      expect(res.status, `${method} ${url}: ${JSON.stringify(res.body)}`).toBe(200);
    };
    const values = () => ids(stack).map((id) => docker('inspect', '-f', '{{.Config.Env}}', id)).join();
    try {
      select('lnk/a.yaml');
      for (const action of ['deploy', 'deploy', 'update', 'services/web/update', 'down', 'deploy']) await ok('post', `${stack}/${action}`);
      expect(values()).toContain('VALUE=shared');
      select('compose.yaml');
      await ok('post', `${stack}/deploy`);
      expect(values()).toContain('VALUE=plain');
      select('lnk/a.yaml');
      await ok('post', `${stack}/deploy`);
      select('compose.yaml');
      await ok('delete', `${stack}?pruneVolumes=true`);
      expect(ids(stack)).toEqual([]);
      expect(volumeExists(stack)).toBe(false);

      // The same file, run from its own folder by hand.
      fs.mkdirSync(stackDir);
      fs.writeFileSync(path.join(stackDir, 'compose.yaml'), withSide(compose('plain')));
      fs.symlinkSync(`../${stack}-files`, path.join(stackDir, 'lnk'));
      docker('compose', '-f', path.join(shared, 'a.yaml'), 'up', '-d');
      const theirs = ids(stack).sort();
      for (const file of ['lnk/a.yaml', path.join(shared, 'a.yaml')]) {
        select(file);
        await expectRefused(stack, /from another folder/);
        for (const url of ['update', 'down', 'services/web/update']) expect((await call('post', `${stack}/${url}`)).status, url).toBe(409);
      }
      expect(ids(stack).sort()).toEqual(theirs);
      expect(volumeExists(stack)).toBe(true);
    } finally {
      // A stack left without its shared file could own any project, which refuses the later cases.
      for (const dir of [stackDir, shared]) fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('deletes the volumes of a stack and keeps and names those of a project that is down', async () => {
    const stack = newProject('claimvolumes');
    const stackDir = path.join(composeDir, stack);
    fs.mkdirSync(stackDir);
    // One service that is gone from the file and one of a profile that is off.
    const withService = (yaml: string, name: string, extra = '') => yaml.replace(/^volumes:\n/m,
      `  ${name}:\n    image: ${IMAGE}\n${extra}    init: true\n    command: ["sleep", "600"]\n    volumes: ["${name}:/data"]\nvolumes:\n  ${name}:\n`);
    const file = path.join(stackDir, 'compose.yaml');
    fs.writeFileSync(file, withService(withService(compose('mine'), 'gone'), 'batch', '    profiles: ["batch"]\n'));
    expect((await call('post', `${stack}/deploy`)).status).toBe(200);
    docker('compose', '--project-directory', stackDir, '--profile', 'batch', 'up', '-d');
    docker('compose', '--project-directory', stackDir, '--profile', 'batch', 'rm', '--stop', '--force', 'batch');
    fs.writeFileSync(file, withService(compose('mine'), 'batch', '    profiles: ["batch"]\n'));
    // Another project with the same name, started after the stack and taken down.
    const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), 'elsewhere-'));
    fs.writeFileSync(path.join(elsewhere, 'compose.yaml'), withService(compose('theirs'), 'extdb').replace('  web:', '  other:'));
    docker('compose', '--project-directory', elsewhere, '-p', stack, 'up', '-d', '--no-deps', 'extdb');
    docker('exec', docker('ps', '-q', '--filter', `label=com.docker.compose.project=${stack}`, '--filter', 'label=com.docker.compose.service=extdb'), 'sh', '-c', 'echo theirs > /data/f');
    docker('compose', '--project-directory', elsewhere, '-p', stack, 'rm', '--stop', '--force', 'extdb');
    const volumes = () => docker('volume', 'ls', '-q', '--filter', `label=com.docker.compose.project=${stack}`).split('\n').filter(Boolean).sort();
    try {
      expect(volumes()).toEqual(['batch', 'data', 'extdb', 'gone'].map((name) => `${stack}_${name}`));

      const deleted = await call('delete', `${stack}?pruneVolumes=true`);
      expect(deleted.status, JSON.stringify(deleted.body)).toBe(200);
      expect(deleted.body).toEqual({ success: true, keptVolumes: [`${stack}_extdb`] });
      expect(fs.existsSync(stackDir)).toBe(false);
      expect(volumes()).toEqual([`${stack}_extdb`]);
      expect(docker('run', '--rm', '--network', 'none', '-v', `${stack}_extdb:/data`, IMAGE, 'cat', '/data/f')).toBe('theirs');
    } finally {
      fs.rmSync(elsewhere, { recursive: true, force: true });
      for (const name of volumes()) docker('volume', 'rm', '-f', name);
    }
  });

  it('takes a stack through stop, deploy, take down and delete with its own containers', async () => {
    const stack = newProject('claimown');
    const stackDir = path.join(composeDir, stack);
    fs.mkdirSync(stackDir);
    fs.writeFileSync(path.join(stackDir, 'compose.yaml'), compose('one'));

    expect((await call('post', `${stack}/deploy`)).status).toBe(200);
    writeData(only(stack), 'mine');
    expect((await call('post', `${stack}/stop`)).status).toBe(200);
    fs.writeFileSync(path.join(stackDir, 'compose.yaml'), compose('two'));
    expect((await call('post', `${stack}/deploy`)).status).toBe(200);
    expect(docker('exec', only(stack), 'printenv', 'VALUE')).toBe('two');
    expect(readData(stack)).toBe('mine');

    expect((await call('post', `${stack}/stop`)).status).toBe(200);
    const deleted = await call('delete', `${stack}?pruneVolumes=true`);
    expect(deleted.status, JSON.stringify(deleted.body)).toBe(200);
    expect(ids(stack)).toEqual([]);
    expect(volumeExists(stack)).toBe(false);
  });

  it('asks the decrypt folder record whose a deployed or rolled-back container is', async () => {
    const stack = newProject('claimgit');
    const stackDir = path.join(composeDir, stack);
    const age = await import('age-encryption');
    const identity = await age.generateIdentity();
    const recipient = await age.identityToRecipient(identity);
    const input: ComposeInputEntry = {
      sourcePath: '.env', materializedPath: '.env', role: 'env', dependencyKind: 'env_file', ownership: 'managed',
      provenance: 'fetch', sensitivity: 'high', contentSha256: null, sizeBytes: null, state: 'present',
      deletionAuthority: 'sencho', note: null, encryption: 'sops-age', sopsRecipients: [recipient],
    };
    fs.mkdirSync(stackDir);
    fs.writeFileSync(path.join(stackDir, 'compose.yaml'), compose('${SECRET}'));
    const override = path.join(stackDir, '.sencho-recovery-test.yml');

    const inOverlay = async (secret: string, run: (overlayDir: string, binding: { operationId: string }) => Promise<unknown>) => {
      fs.writeFileSync(path.join(stackDir, '.env'), await buildSopsAgeDotenvDocument({ values: { SECRET: secret }, identity, recipient }));
      const binding = { applicationId: 'app', commitSha: 'c', generationId: 'g', operationId: randomUUID(), stackName: stack, nodeId };
      const overlay = GitOpsDecryptOverlay.getInstance();
      const overlayDir = await overlay.buildFromTree({ sourceRoot: stackDir, binding, inputs: [input], identityByRecipient: new Map([[recipient, identity]]) });
      CacheService.getInstance().flush();
      try {
        await run(overlayDir, binding);
      } finally {
        await overlay.destroy(nodeId, stack, binding.operationId);
      }
    };
    const apply = (secret: string) => inOverlay(secret, (overlayDir) => ComposeService.getInstance(nodeId)
      .deployStack(stack, undefined, false, { source: 'git_apply', actor: 'test', overlayDir }));
    const restore = (secret: string) => inOverlay(secret, (overlayDir) => {
      fs.writeFileSync(override, `services:\n  web:\n    image: ${IMAGE}\n    labels: { restored: "${secret}" }\n`);
      return ComposeService.getInstance(nodeId).composeUpWithRecoveryOverride(stack, override, undefined, null, { overlayDir });
    });
    const stop = () => docker('stop', '-t', '1', only(stack));
    const value = () => docker('inspect', '-f', '{{range .Config.Env}}{{println .}}{{end}}', only(stack)).match(/VALUE=(.*)/)?.[1];

    // The stack's own: every folder is recorded.
    await apply('one');
    writeData(only(stack), 'data');
    stop();
    await apply('two');
    expect(value()).toBe('two');
    await restore('one');
    expect(docker('inspect', '-f', '{{index .Config.Labels "com.docker.compose.project.config_files"}}', only(stack))).toContain(override);
    stop();
    await apply('three');
    expect(value()).toBe('three');
    await restore('two');

    // The same container for an installation that has no record of the folder.
    DatabaseService.getInstance().deleteStackDecryptOverlays(nodeId, stack);
    const kept = only(stack);
    for (const state of ['running', 'stopped']) {
      if (state === 'stopped') stop();
      const reason = new RegExp(`a ${state} container from a decrypt folder this installation has no record of creating`);
      await expect(apply('other')).rejects.toThrow(reason);
      await expect(restore('other')).rejects.toThrow(reason);
      for (const url of [stack, `${stack}?pruneVolumes=true`]) {
        const res = await call('delete', url);
        expect(res.status, `${state} ${url}: ${JSON.stringify(res.body)}`).toBe(409);
        expect(res.body.error).toMatch(reason);
      }
      expect(only(stack)).toBe(kept);
      expect(readData(stack)).toBe('data');
    }

    // Once its owner is confirmed: take down, then the next apply runs.
    await takeDownConfirming(stack, [kept]);
    await apply('four');
    expect(value()).toBe('four');
    expect(readData(stack)).toBe('data');
    const deleted = await call('delete', `${stack}?pruneVolumes=true`);
    expect(deleted.status, JSON.stringify(deleted.body)).toBe(200);
    expect(ids(stack)).toEqual([]);
    expect(volumeExists(stack)).toBe(false);
  });

  it('judges a container by the record when its decrypt folder was left behind, cleaned up at startup, or goes with the stack', async () => {
    const stack = newProject('claimleftover');
    const stackDir = path.join(composeDir, stack);
    fs.mkdirSync(stackDir);
    fs.writeFileSync(path.join(stackDir, 'compose.yaml'), compose('mine'));
    const db = DatabaseService.getInstance();
    // A deploy whose process ends before it can remove the folder. Another value
    // each time, so Compose recreates the container from the new folder.
    const deployAndLeave = async (value: string) => {
      fs.writeFileSync(path.join(stackDir, 'compose.yaml'), compose(value));
      const binding = { applicationId: 'app', commitSha: 'c', generationId: 'g', operationId: randomUUID(), stackName: stack, nodeId };
      const overlayDir = await GitOpsDecryptOverlay.getInstance()
        .buildFromTree({ sourceRoot: stackDir, binding, inputs: [], identityByRecipient: new Map() });
      CacheService.getInstance().flush();
      await ComposeService.getInstance(nodeId).deployStack(stack, undefined, false, { source: 'git_apply', actor: 'test', overlayDir });
      GitOpsDecryptOverlay.resetForTests();
      expect(docker('inspect', '-f', '{{index .Config.Labels "com.docker.compose.project.working_dir"}}', only(stack))).toBe(overlayDir);
      return overlayDir;
    };

    // Recorded: its own with the folder there and once startup removed it.
    const first = await deployAndLeave('one');
    writeData(only(stack), 'mine');
    expect(fs.existsSync(first)).toBe(true);
    const second = await deployAndLeave('two');
    expect(await GitOpsDecryptOverlay.getInstance().sweepLeftovers()).toMatchObject({ status: 'swept', removed: 2, failed: 0 });
    expect(fs.existsSync(second)).toBe(false);
    expect((await call('post', `${stack}/deploy`)).status).toBe(200);

    // Not recorded, folder still there: no action takes the container and a
    // refused delete leaves the folder.
    const third = await deployAndLeave('three');
    db.deleteStackDecryptOverlays(nodeId, stack);
    const kept = only(stack);
    docker('stop', '-t', '1', kept);
    for (const [method, url] of [['post', `${stack}/down`], ['post', `${stack}/deploy`], ['delete', stack]] as const) {
      const res = await call(method, url);
      expect(res.status, `${method} ${url}: ${JSON.stringify(res.body)}`).toBe(409);
      expect(res.body.error).toMatch(/a decrypt folder this installation has no record of creating/);
      expect(res.body.confirmContainers).toBeUndefined();
    }
    expect(only(stack)).toBe(kept);
    expect(fs.existsSync(third)).toBe(true);

    // Startup removes the folder, not the need to ask whose the container is.
    expect(await GitOpsDecryptOverlay.getInstance().sweepLeftovers()).toMatchObject({ status: 'swept', removed: 1, failed: 0 });
    expect((await call('delete', stack)).status).toBe(409);
    expect(only(stack)).toBe(kept);
    await takeDownConfirming(stack, [kept]);

    // A delete of the stack's own container takes the folder and the record along.
    const last = await deployAndLeave('four');
    expect(readData(stack)).toBe('mine');
    const deleted = await call('delete', stack);
    expect(deleted.status, JSON.stringify(deleted.body)).toBe(200);
    expect(ids(stack)).toEqual([]);
    expect(fs.existsSync(last)).toBe(false);
    expect(db.hasStackDecryptOverlay(nodeId, stack, path.basename(last))).toBe(false);
  });
});
