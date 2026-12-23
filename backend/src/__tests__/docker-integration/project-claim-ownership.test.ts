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

  const call = async (method: 'post' | 'delete', url: string) => {
    CacheService.getInstance().flush();
    return request(app)[method](`/api/stacks/${url}`).set('Cookie', cookie);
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

    // Another project under the same name, from a folder Sencho cannot see.
    const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), 'elsewhere-'));
    fs.writeFileSync(path.join(elsewhere, 'compose.yaml'), compose('theirs'));
    docker('compose', '--project-directory', elsewhere, '-p', stack, 'up', '-d');
    fs.rmSync(elsewhere, { recursive: true });
    const theirs = only(stack);
    writeData(theirs, 'theirs');
    docker('stop', '-t', '1', theirs);

    await expectRefused(stack, /a stopped container \(.+-web-1\) from a folder that no longer exists .* check that it does not belong to another project.*data inside the container and in anonymous volumes is lost/);
    expect(only(stack)).toBe(theirs);
    expect(readData(stack)).toBe('theirs');

    // Once its owner is confirmed, a take down lets go of it and keeps the volume.
    const down = await call('post', `${stack}/down`);
    expect(down.status, JSON.stringify(down.body)).toBe(200);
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
    expect(refused.body.error).toMatch(/a running container \(.+-web-1\) from a folder that no longer exists/);
    const stopped = await call('post', `${after}/stop`);
    expect(stopped.status, JSON.stringify(stopped.body)).toBe(200);
    expect(docker('inspect', '-f', '{{.State.Running}}', old)).toBe('false');
    expect((await call('post', `${after}/deploy`)).status).toBe(409);
    expect((await call('delete', after)).status).toBe(409);

    const down = await call('post', `${after}/down`);
    expect(down.status, JSON.stringify(down.body)).toBe(200);
    expect((await call('post', `${after}/deploy`)).status).toBe(200);
    expect(only(before)).not.toBe(old);
    expect(readData(before)).toBe('mine');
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
    expect((await call('post', `${stack}/down`)).status).toBe(200);
    await apply('four');
    expect(value()).toBe('four');
    expect(readData(stack)).toBe('data');
    const deleted = await call('delete', `${stack}?pruneVolumes=true`);
    expect(deleted.status, JSON.stringify(deleted.body)).toBe(200);
    expect(ids(stack)).toEqual([]);
    expect(volumeExists(stack)).toBe(false);
  });
});
