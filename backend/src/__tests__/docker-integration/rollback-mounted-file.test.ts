/**
 * Docker-backed: a rollback must not lose what a running app wrote to a file
 * that it mounts from the stack folder. The app here appends a numbered line
 * every 50 ms to the mounted file and then to a journal that no rollback
 * touches, so every journal line must be in the live file or in a kept copy.
 * Skipped when Docker is unavailable.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import type { Express } from 'express';
import request from 'supertest';
import '../helpers/allowLoopbackTargets';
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
const RUN = `rmf${process.pid.toString(36)}`;
const IMAGE = 'mirror.gcr.io/library/busybox:1.36.1';
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const APPEND = 'i=0; while :; do i=$$((i+1)); echo "$$HOSTNAME-$$i" >> /state.db; echo "$$HOSTNAME-$$i" >> /journal/all; usleep 50000; done';
const WRITER = `trap 'exit 0' TERM; ${APPEND}`;
/** Writes nothing until the journal folder holds a file named go. */
const WAITING_WRITER = `trap 'exit 0' TERM; while [ ! -e /journal/go ]; do usleep 20000; done; ${APPEND}`;

function composeText(command: string, version: string, volumes = ['./state.db:/state.db']): string {
  return [
    'services:',
    '  web:',
    `    image: ${IMAGE}`,
    '    pull_policy: never',
    '    stop_grace_period: 2s',
    `    environment: { APP_VERSION: "${version}" }`,
    `    command: ["sh", "-c", ${JSON.stringify(command)}]`,
    `    volumes: ${JSON.stringify([...volumes, './journal:/journal'])}`,
    '',
  ].join('\n');
}

describe.skipIf(!hasDocker)('rollback of a stack that mounts a file from its own folder', () => {
  let tmpDir: string;
  let app: Express;
  let cookie: string;

  beforeAll(async () => {
    tmpDir = await setupTestDb();
    ({ app } = await import('../../index'));
    cookie = await loginAsTestAdmin(app);
    docker(['pull', '-q', IMAGE]);
  }, 300_000);

  afterEach(() => {
    vi.restoreAllMocks();
    const ids = docker(['ps', '-aq', '--filter', `name=${RUN}`]).split('\n').filter(Boolean);
    if (ids.length > 0) docker(['rm', '-f', ...ids]);
    const networks = docker(['network', 'ls', '--format', '{{.Name}}']).split('\n').filter((name) => name.startsWith(RUN));
    if (networks.length > 0) docker(['network', 'rm', ...networks]);
  });

  afterAll(() => cleanupTestDb(tmpDir));

  const call = async (method: 'get' | 'post' | 'put', url: string, body: object = {}) => (
    request(app)[method](`/api/stacks${url}`).set('Cookie', cookie).send(body)
  );
  const inStack = (stack: string, ...rel: string[]) => path.join(process.env.COMPOSE_DIR!, stack, ...rel);
  const linesOf = (file: string) => fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
  const container = (stack: string) => docker(['ps', '-q', '--no-trunc', '--filter', `label=com.docker.compose.project=${stack}`]);

  async function save(stack: string, content: string): Promise<void> {
    const res = await call('put', `/${stack}`, { content });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
  }

  async function deploy(stack: string): Promise<void> {
    const res = await call('post', `/${stack}/deploy`);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
  }

  /** Deployed twice, so there is a version to go back to; the app has the file open for its whole life. */
  async function deployedTwice(name: string, command = WRITER): Promise<string> {
    const stack = `${RUN}${name}`;
    expect((await call('post', '', { stackName: stack })).status).toBe(200);
    fs.mkdirSync(inStack(stack, 'journal'));
    fs.writeFileSync(inStack(stack, 'state.db'), 'seed\n');
    await save(stack, composeText(command, '1'));
    await deploy(stack);
    await save(stack, composeText(command, '2'));
    await deploy(stack);
    await pause(400);
    return stack;
  }

  /** Every copy a rollback kept, relative to the stack folder. */
  function keptCopies(stack: string): string[] {
    const root = inStack(stack, 'rollback-kept');
    if (!fs.existsSync(root)) return [];
    return (fs.readdirSync(root, { recursive: true, withFileTypes: true }))
      .filter((entry) => entry.isFile())
      .map((entry) => path.relative(inStack(stack), path.join(entry.parentPath, entry.name)))
      .sort();
  }

  /** Stop the app, then look for every line it wrote. */
  function expectNothingLost(stack: string): void {
    const id = container(stack);
    if (id) docker(['stop', id]);
    const held = new Set([inStack(stack, 'state.db'), ...keptCopies(stack).map((rel) => inStack(stack, rel))].flatMap(linesOf));
    const journal = linesOf(inStack(stack, 'journal', 'all'));
    expect(journal.length).toBeGreaterThan(5);
    expect(journal.filter((line) => !held.has(line))).toEqual([]);
  }

  it('keeps what the app wrote to a mounted file before and during a rollback, and names the copy', async () => {
    const stack = await deployedTwice('a');
    const res = await call('post', `/${stack}/rollback`);

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expectNothingLost(stack);
    const kept = keptCopies(stack);
    expect(kept).toHaveLength(1);
    expect(res.body.keptFiles).toEqual(kept);
    expect(res.body.message).toContain(kept[0]);
  });
});
void WAITING_WRITER;
