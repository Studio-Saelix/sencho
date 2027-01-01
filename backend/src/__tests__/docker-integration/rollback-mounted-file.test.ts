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
import net from 'net';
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
const RUN = `rmf${process.pid.toString(36)}`;
const IMAGE = 'mirror.gcr.io/library/busybox:1.36.1';
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Each line names the start it was written in, so a lost one cannot hide behind the same number of an earlier start. */
const APPEND = 'r=$$(cut -d" " -f1 /proc/uptime); i=0; while :; do i=$$((i+1)); echo "$$HOSTNAME-$$r-$$i" >> /state.db; echo "$$HOSTNAME-$$r-$$i" >> /journal/all; usleep 50000; done';
const WRITER = `trap 'exit 0' TERM; ${APPEND}`;
/** Writes nothing until the journal folder holds a file named go. */
const WAITING_WRITER = `trap 'exit 0' TERM; while [ ! -e /journal/go ]; do usleep 20000; done; ${APPEND}`;

function composeText(
  command: string | null,
  version: string,
  { volumes = ['./state.db:/state.db'], journal = './journal', image = IMAGE, more = [] as string[] } = {},
): string {
  return [
    'services:',
    '  web:',
    `    image: ${image}`,
    '    pull_policy: never',
    '    stop_grace_period: 2s',
    `    environment: { APP_VERSION: "${version}" }`,
    ...(command === null ? [] : [`    command: ["sh", "-c", ${JSON.stringify(command)}]`]),
    `    volumes: ${JSON.stringify([...volumes, `${journal}:/journal`])}`,
    ...more,
    '',
  ].join('\n');
}
/** A second service that starts after the app and needs a port of the host. */
const serviceOnPort = (port: number): string[] => [
  '  late:', `    image: ${IMAGE}`, '    pull_policy: never', '    stop_grace_period: 0s', '    command: ["sleep", "3600"]',
  '    depends_on: [web]', `    ports: ["127.0.0.1:${port}:80"]`,
];

/** A local image that runs `script` when the Compose file names no command. */
function appImage(tag: string, script: string): string {
  const id = docker(['create', '--name', `${RUN}-build`, IMAGE]);
  docker(['commit', '--change', `CMD ${JSON.stringify(['sh', '-c', script])}`, id, tag]);
  docker(['rm', id]);
  return tag;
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

  afterAll(() => {
    const images = docker(['images', '--format', '{{.Repository}}:{{.Tag}}']).split('\n').filter((name) => name.startsWith(RUN));
    if (images.length > 0) docker(['rmi', '-f', ...images]);
    cleanupTestDb(tmpDir);
  });

  const call = async (method: 'get' | 'post' | 'put', url: string, body: object = {}) => (
    request(app)[method](`/api/stacks${url}`).set('Cookie', cookie).send(body)
  );
  const inStack = (stack: string, ...rel: string[]) => path.join(process.env.COMPOSE_DIR!, stack, ...rel);
  const linesOf = (file: string) => fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
  const container = (stack: string) => docker([
    'ps', '-q', '--no-trunc', '--filter', `label=com.docker.compose.project=${stack}`, '--filter', 'label=com.docker.compose.service=web',
  ]);

  async function save(stack: string, content: string): Promise<void> {
    const res = await call('put', `/${stack}`, { content });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
  }

  async function deploy(stack: string): Promise<void> {
    const res = await call('post', `/${stack}/deploy`);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
  }

  /** Deployed twice, so there is a version to go back to; the app has the file open for its whole life. */
  async function deployedTwice(name: string, command = WRITER, options: Parameters<typeof composeText>[2] = {}, files: string[] = []): Promise<string> {
    const stack = `${RUN}${name}`;
    expect((await call('post', '', { stackName: stack })).status).toBe(200);
    fs.mkdirSync(inStack(stack, 'journal'));
    for (const file of ['state.db', ...files]) fs.writeFileSync(inStack(stack, file), 'seed\n');
    await save(stack, composeText(command, '1', options));
    await deploy(stack);
    await save(stack, composeText(command, '2', options));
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

  /** Stop the app, then look for every line it wrote. `alsoIn` is a file the user saved. */
  function expectNothingLost(stack: string, journalFolder = inStack(stack, 'journal'), alsoIn: string[] = []): void {
    const id = container(stack);
    if (id) docker(['stop', id]);
    const held = new Set([inStack(stack, 'state.db'), ...alsoIn, ...keptCopies(stack).map((rel) => inStack(stack, rel))].flatMap(linesOf));
    const journal = linesOf(path.join(journalFolder, 'all'));
    expect(journal.length).toBeGreaterThan(5);
    expect(journal.filter((line) => !held.has(line))).toEqual([]);
  }

  const inode = (file: string) => fs.statSync(file).ino;

  /** The running app has the file in the stack folder open, and what it writes now goes there. */
  async function expectUsesStackFile(stack: string): Promise<void> {
    const file = inStack(stack, 'state.db');
    expect(docker(['exec', container(stack), 'stat', '-c', '%i', '/state.db'])).toBe(String(inode(file)));
    const before = linesOf(file).length;
    await pause(400);
    expect(linesOf(file).length).toBeGreaterThan(before);
  }

  /** What Docker says of the app's container; any start, stop or pause changes it. */
  const runOf = (stack: string) => docker(['inspect', '-f', '{{.Id}} {{.State.StartedAt}} {{.State.Status}} {{.RestartCount}}', container(stack)]);

  /** The message of the one alert that holds `text`. */
  async function alertWith(text: string): Promise<string> {
    const res = await request(app).get('/api/notifications').set('Cookie', cookie);
    const found = (res.body as Array<{ message: string }>).filter(({ message }) => message.includes(text));
    expect(found, JSON.stringify(res.body)).toHaveLength(1);
    return found[0].message;
  }

  const MAY_STILL_WRITE = 'Containers that were running may still be writing to the kept files, so do not delete them.';

  /** After a failed rollback: the app still writes to the one kept file, and `text` names it and says so. */
  async function expectWritesToKept(stack: string, text: string): Promise<string> {
    const copies = keptCopies(stack);
    expect(copies).toHaveLength(1);
    const [kept] = copies;
    expect(text).toContain(`"${kept}"`);
    expect(text).toContain(MAY_STILL_WRITE);
    if (kept.includes('-undone/')) expect(text).not.toContain('content that the rollback replaced');
    const before = linesOf(inStack(stack, kept)).length;
    await pause(400);
    expect(linesOf(inStack(stack, kept)).length).toBeGreaterThan(before);
    return kept;
  }

  /** Do what the message says: stop, save a copy of the file in its place, copy the kept file over it, start. */
  async function followTheMessage(stack: string, kept: string): Promise<void> {
    const [file, saved] = [inStack(stack, 'state.db'), inStack(stack, 'journal', 'saved.db')];
    const stop = await call('post', `/${stack}/stop`);
    expect(stop.status, JSON.stringify(stop.body)).toBe(200);
    const written = linesOf(inStack(stack, kept));
    if (fs.existsSync(file)) fs.copyFileSync(file, saved);
    fs.copyFileSync(inStack(stack, kept), file);
    const start = await call('post', `/${stack}/start`);
    expect(start.status, JSON.stringify(start.body)).toBe(200);
    await expectUsesStackFile(stack);
    expect(linesOf(file).slice(0, written.length)).toEqual(written);
    expectNothingLost(stack, undefined, fs.existsSync(saved) ? [saved] : []);
  }

  const services = async () => ({
    compose: (await import('../../services/ComposeService')).ComposeService,
    recovery: (await import('../../services/StackUpdateRecoveryService')).StackUpdateRecoveryService.getInstance(),
    files: (await import('../../services/FileSystemService')).FileSystemService.getInstance(),
  });

  /** Run `step` once the files are restored and before Compose acts, while the app still runs. */
  async function beforeRestoredUp(step: () => Promise<unknown>): Promise<void> {
    const { compose } = await services();
    const real = compose.prototype.composeUpWithRecoveryOverride;
    vi.spyOn(compose.prototype, 'composeUpWithRecoveryOverride').mockImplementation(async function (this: InstanceType<typeof compose>, ...args) {
      await step();
      return real.apply(this, args);
    });
  }

  function expectNamed(stack: string, body: { message?: string; keptFiles?: string[] }): string[] {
    const kept = keptCopies(stack);
    expect(kept.length).toBeGreaterThan(0);
    expect([...(body.keptFiles ?? [])].sort()).toEqual(kept);
    for (const file of kept) expect(body.message).toContain(`"${file}"`);
    return kept;
  }

  it('keeps what the app wrote to a mounted file before and during a rollback, and names the copy', async () => {
    const stack = await deployedTwice('a');
    await beforeRestoredUp(() => pause(400));
    const writer = container(stack);

    const res = await call('post', `/${stack}/rollback`);

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(container(stack)).not.toBe(writer);
    expectNothingLost(stack);
    expect(expectNamed(stack, res.body)).toHaveLength(1);
  });

  it('keeps both copies when Rollback is pressed twice, and starts the app on the restored file each time', async () => {
    const stack = await deployedTwice('b');
    const first = await call('post', `/${stack}/rollback`);
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    await pause(400);
    const between = container(stack);

    const second = await call('post', `/${stack}/rollback`);

    expect(second.status, JSON.stringify(second.body)).toBe(200);
    expect(container(stack)).not.toBe(between);
    expect(keptCopies(stack)).toEqual([...first.body.keptFiles, ...second.body.keptFiles].sort());
    await pause(300);
    expect(docker(['exec', container(stack), 'stat', '-c', '%i', '/state.db'])).toBe(String(inode(inStack(stack, 'state.db'))));
    expectNothingLost(stack);
  });

  it('leaves a file with the captured content in place, so what the app writes during the rollback stays in it', async () => {
    const stack = await deployedTwice('c', WAITING_WRITER);
    const before = inode(inStack(stack, 'state.db'));
    await beforeRestoredUp(async () => {
      fs.writeFileSync(inStack(stack, 'journal', 'go'), '');
      await pause(500);
    });

    const res = await call('post', `/${stack}/rollback`);

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.keptFiles).toBeUndefined();
    expect(keptCopies(stack)).toEqual([]);
    expect(inode(inStack(stack, 'state.db'))).toBe(before);
    expectNothingLost(stack);
  });

  it('puts the same file back when the rollback is refused after the files moved', async () => {
    const stack = await deployedTwice('d');
    const before = inode(inStack(stack, 'state.db'));
    const { compose } = await services();
    const { ComposeProjectClaimError } = await import('../../services/ComposeService');
    const up = vi.spyOn(compose.prototype, 'composeUpWithRecoveryOverride').mockImplementation(async () => {
      await pause(400);
      throw new ComposeProjectClaimError('Another folder uses this project.');
    });

    const res = await call('post', `/${stack}/rollback`);
    up.mockRestore();

    expect(res.status, JSON.stringify(res.body)).toBe(409);
    expect(inode(inStack(stack, 'state.db'))).toBe(before);
    expect(fs.existsSync(inStack(stack, 'rollback-kept'))).toBe(false);
    await pause(300);
    execFileSync('docker', ['compose', '-p', stack, 'up', '-d', '--force-recreate'], { cwd: inStack(stack), stdio: 'pipe' });
    await pause(300);
    expectNothingLost(stack);
  });

  it('keeps the restored file when the app restarted by itself on it before the rollback was refused', async () => {
    const stack = await deployedTwice('s', WAITING_WRITER);
    fs.appendFileSync(inStack(stack, 'state.db'), 'newer\n');
    const before = inode(inStack(stack, 'state.db'));
    const { ComposeProjectClaimError } = await import('../../services/ComposeService');
    const { compose } = await services();
    let run = '';
    vi.spyOn(compose.prototype, 'composeUpWithRecoveryOverride').mockImplementation(async () => {
      docker(['restart', container(stack)]);
      run = runOf(stack);
      throw new ComposeProjectClaimError('Another folder uses this project.');
    });

    const res = await call('post', `/${stack}/rollback`);

    expect(res.status, JSON.stringify(res.body)).toBe(409);
    expect(inode(inStack(stack, 'state.db'))).toBe(before);
    expect(runOf(stack)).toBe(run);
    fs.writeFileSync(inStack(stack, 'journal', 'go'), '');
    await pause(400);
    await followTheMessage(stack, await expectWritesToKept(stack, res.body.error));
  });

  it('keeps what the restored version wrote when the check after the start fails', async () => {
    const stack = await deployedTwice('e');
    const before = inode(inStack(stack, 'state.db'));
    const { recovery } = await services();
    let run = '';
    vi.spyOn(recovery, 'probeRecoveredStack').mockImplementation(async () => {
      await pause(600);
      run = runOf(stack);
      return false;
    });

    const res = await call('post', `/${stack}/rollback`);

    expect(res.status, JSON.stringify(res.body)).toBe(500);
    expect(res.body.code).toBe('RECOVERY_PROBE_FAILED');
    expect(inode(inStack(stack, 'state.db'))).toBe(before);
    expect(runOf(stack)).toBe(run);
    const kept = await expectWritesToKept(stack, res.body.error);
    expect(await alertWith(`"${kept}"`)).toContain(MAY_STILL_WRITE);
    await followTheMessage(stack, kept);
  });

  /** Deployed twice with a second service, whose port something else has taken since. */
  async function withPortTaken(name: string): Promise<string> {
    const server = net.createServer();
    await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
    const { port } = server.address() as net.AddressInfo;
    await new Promise((resolve) => { server.close(resolve); });
    const stack = await deployedTwice(name, WRITER, { more: serviceOnPort(port) });
    docker(['stop', '-t', '0', `${stack}-late-1`]);
    docker(['run', '-d', '--name', `${RUN}-taken-${name}`, '-p', `127.0.0.1:${port}:80`, IMAGE, 'sleep', '3600']);
    return stack;
  }

  it('names the file the app writes to when the start fails after the app was started', async () => {
    const stack = await withPortTaken('p');
    const [before, writer] = [inode(inStack(stack, 'state.db')), container(stack)];

    const res = await call('post', `/${stack}/rollback`);

    expect(res.status, JSON.stringify(res.body)).toBe(500);
    expect(container(stack)).not.toBe(writer);
    expect(inode(inStack(stack, 'state.db'))).toBe(before);
    await expectWritesToKept(stack, res.body.error);
    expectNothingLost(stack);
  });

  it('leaves the app running when the update had deleted the original, and the steps in the message bring the file back', async () => {
    const stack = await deployedTwice('q');
    fs.rmSync(inStack(stack, 'state.db'));
    const { recovery } = await services();
    vi.spyOn(recovery, 'probeRecoveredStack').mockResolvedValue(false);

    const res = await call('post', `/${stack}/rollback`);

    expect(res.status, JSON.stringify(res.body)).toBe(500);
    expect(fs.existsSync(inStack(stack, 'state.db'))).toBe(false);
    const kept = await expectWritesToKept(stack, res.body.error);
    const journal = linesOf(inStack(stack, 'journal', 'all')).length;
    await call('post', `/${stack}/stop`);
    fs.copyFileSync(inStack(stack, kept), inStack(stack, 'state.db'));
    expect((await call('post', `/${stack}/start`)).status).toBe(200);
    await expectUsesStackFile(stack);
    expect(linesOf(inStack(stack, 'journal', 'all')).length).toBeGreaterThan(journal);
  });

  /** Leave the stack as a Sencho that is stopped once the restored version runs, and answer what its next start does. */
  async function senchoStoppedInRollback(stack: string): Promise<() => Promise<void>> {
    const { recovery } = await services();
    const { resolveComposeProjectContextForGeneration } = await import('../../services/composeProjectContext');
    const { NodeRegistry } = await import('../../services/NodeRegistry');
    const nodeId = NodeRegistry.getInstance().getDefaultNodeId();
    const context = await resolveComposeProjectContextForGeneration(nodeId, stack, recovery.getCurrent(nodeId, stack)!.content_path!);
    await context.restoreFromContext();
    await pause(300);
    execFileSync('docker', ['compose', '-p', stack, 'up', '-d', '--force-recreate'], { cwd: inStack(stack), stdio: 'pipe' });
    await pause(400);
    // A new process does not know this restore as one of its own.
    const { RollbackGenerationStore } = await import('../../services/RollbackGenerationStore');
    vi.spyOn(RollbackGenerationStore, 'isRestoreInFlight').mockReturnValue(false);
    return async () => {
      const { StackUpdateRecoveryService } = await import('../../services/StackUpdateRecoveryService');
      StackUpdateRecoveryService.resetForTests();
      await StackUpdateRecoveryService.getInstance().reconcileInterruptedRestoresAtStartup();
    };
  }

  it('loses nothing when Sencho stops after the files moved and starts again', async () => {
    const stack = await deployedTwice('f');
    const before = inode(inStack(stack, 'state.db'));
    const startSencho = await senchoStoppedInRollback(stack);
    docker(['pause', container(stack)]);
    const run = runOf(stack);

    await startSencho();

    expect(runOf(stack)).toBe(run);
    docker(['unpause', container(stack)]);
    const alert = await alertWith(`Sencho undid a rollback of ${stack} that had not finished.`);
    expect(inode(inStack(stack, 'state.db'))).toBe(before);
    await followTheMessage(stack, await expectWritesToKept(stack, alert));
  });

  it('says nothing untrue when the disk was full in the rollback and in its undo', async () => {
    const stack = await deployedTwice('w');
    const before = inode(inStack(stack, 'state.db'));
    const { FileSystemService } = await import('../../services/FileSystemService');
    // The undo writes only what the rollback changed, so the Compose file has to differ, and its restore has to land first.
    fs.appendFileSync(inStack(stack, 'compose.yaml'), '# edited\n');
    const write = FileSystemService.prototype.writeStackFile;
    let isFull = false;
    const full = vi.spyOn(FileSystemService.prototype, 'writeStackFile').mockImplementation(async function (this: InstanceType<typeof FileSystemService>, ...args) {
      if (args[1] !== 'compose.yaml') return write.apply(this, args);
      if (!isFull) await write.apply(this, args);
      isFull = true;
      throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
    });
    const failed = await call('post', `/${stack}/rollback`);
    full.mockRestore();
    expect(failed.status, JSON.stringify(failed.body)).toBe(500);
    expect(failed.body.error).toContain('A later try can put a kept file back');
    expect(keptCopies(stack)).toHaveLength(1);

    await (await services()).recovery.reconcileInterruptedRestoresAtStartup();

    expect(inode(inStack(stack, 'state.db'))).toBe(before);
    expect(keptCopies(stack)).toEqual([]);
    expect(fs.readFileSync(inStack(stack, 'compose.yaml'), 'utf8')).toContain('# edited');
    const alerts = (await request(app).get('/api/notifications').set('Cookie', cookie)).body as Array<{ stack_name: string; category: string }>;
    expect(alerts.filter((alert) => alert.stack_name === stack && alert.category === 'deploy_failure')).toHaveLength(1);
    expectNothingLost(stack);
  });

  it('undoes a failed rollback that starts while the alert about the undo before it is still being delivered', async () => {
    const stack = await deployedTwice('x');
    const before = inode(inStack(stack, 'state.db'));
    const startSencho = await senchoStoppedInRollback(stack);
    const { NotificationService } = await import('../../services/NotificationService');
    const dispatch = NotificationService.prototype.dispatchAlert;
    let deliver = (): void => undefined;
    let isFirst = true;
    const delivered = new Promise<void>((resolve) => { deliver = resolve; });
    vi.spyOn(NotificationService.prototype, 'dispatchAlert').mockImplementation(async function (this: typeof NotificationService.prototype, ...args) {
      const isSlow = isFirst && args[2].startsWith('Sencho undid');
      if (isSlow) isFirst = false;
      const result = await dispatch.apply(this, args);
      if (isSlow) await delivered;
      return result;
    });
    const undid = `Sencho undid a rollback of ${stack} that had not finished.`;
    const started = startSencho();
    await vi.waitFor(() => alertWith(undid), { timeout: 10_000 });
    vi.mocked((await import('../../services/RollbackGenerationStore')).RollbackGenerationStore.isRestoreInFlight).mockRestore();
    vi.spyOn((await services()).recovery, 'probeRecoveredStack').mockImplementation(async () => {
      deliver();
      await started;
      return false;
    });

    const failed = await call('post', `/${stack}/rollback`);

    expect(failed.body.code, JSON.stringify(failed.body)).toBe('RECOVERY_PROBE_FAILED');
    expect(inode(inStack(stack, 'state.db'))).toBe(before);
    await (await services()).recovery.reconcileInterruptedRestoresAtStartup();
    await alertWith(undid);
    expectNothingLost(stack);
  });

  it('finishes the undo when the user followed the steps before it was done, and keeps both files', async () => {
    const stack = await deployedTwice('v', WRITER, { volumes: ['./state.db:/state.db', './z.db:/z.db'] }, ['z.db']);
    const [file, other] = [inStack(stack, 'state.db'), inStack(stack, 'z.db')];
    fs.appendFileSync(other, 'newer\n');
    // The newer version deleted its file. It writes to the open one until the rollback replaces it.
    const deleted = path.join(tmpDir, 'deleted.db');
    fs.linkSync(file, deleted);
    fs.rmSync(file);
    const startSencho = await senchoStoppedInRollback(stack);
    fs.renameSync(other, path.join(tmpDir, 'moved.db'));
    fs.mkdirSync(path.join(other, 'in-the-way'), { recursive: true });

    await expect(startSencho()).rejects.toThrow('Unresolved interrupted restore intent');
    const [first] = keptCopies(stack).filter((kept) => kept.endsWith('-undone/state.db'));
    const warning = await alertWith(`Sencho could not undo all of a rollback of ${stack}`);
    expect(warning).toContain(`"${first}"`);
    expect(warning).toContain('can move a copy that you made in the normal place to a new kept name');
    const id = container(stack);
    docker(['stop', id]);
    fs.copyFileSync(inStack(stack, first), file);
    fs.rmSync(other, { recursive: true });
    fs.renameSync(path.join(tmpDir, 'moved.db'), other);
    docker(['start', id]);
    await expectUsesStackFile(stack);

    await startSencho();

    const alert = await alertWith(`Sencho undid a rollback of ${stack} that had not finished.`);
    const second = first.replace('-undone/', '-undone-2/');
    expect(keptCopies(stack).filter((kept) => kept.endsWith('/state.db'))).toEqual([second, first].sort());
    expect(alert).toContain(`"${first}"`);
    expect(alert.split(`"${second}"`)[0]).not.toContain(first);
    expect(alert).toContain('the name with the highest number after "-undone" is the latest version');
    expect(fs.existsSync(file)).toBe(false);
    expect(linesOf(other)).toEqual(['seed', 'newer']);
    const written = linesOf(inStack(stack, second)).length;
    await pause(400);
    expect(linesOf(inStack(stack, second)).length).toBeGreaterThan(written);
    await call('post', `/${stack}/stop`);
    fs.copyFileSync(inStack(stack, second), file);
    expect((await call('post', `/${stack}/start`)).status).toBe(200);
    await expectUsesStackFile(stack);
    expectNothingLost(stack, undefined, [deleted]);
    await startSencho();
    await alertWith(`Sencho undid a rollback of ${stack} that had not finished.`);
  });

  it('keeps the file when a failed deploy is rolled back, and says so in its error', async () => {
    const stack = `${RUN}g`;
    expect((await call('post', '', { stackName: stack })).status).toBe(200);
    fs.mkdirSync(inStack(stack, 'journal'));
    fs.writeFileSync(inStack(stack, 'state.db'), 'seed\n');
    const running = appImage(`${RUN}app:1`, WRITER.replaceAll('$$', '$'));
    await save(stack, composeText(null, '1', { image: running }));
    await deploy(stack);
    await pause(300);
    await save(stack, composeText(null, '1', { image: appImage(`${RUN}app:2`, 'echo broken >> /state.db; exit 3') }));

    const res = await call('post', `/${stack}/deploy`);

    expect(res.status, JSON.stringify(res.body)).toBe(500);
    expect(res.body.rolledBack, JSON.stringify(res.body)).toBe(true);
    const kept = keptCopies(stack);
    expect(kept).toHaveLength(1);
    expect(res.body.error).toContain(`"${kept[0]}"`);
    expect(linesOf(inStack(stack, kept[0]))).toContain('broken');
    await pause(300);
    expectNothingLost(stack);
  });

  it.skipIf(process.getuid?.() === 0)('refuses the rollback and changes nothing when the copy cannot be made', async () => {
    const stack = await deployedTwice('h');
    fs.mkdirSync(inStack(stack, 'rollback-kept'), { mode: 0o500 });
    const [before, writer] = [inode(inStack(stack, 'state.db')), container(stack)];
    const compose = fs.readFileSync(inStack(stack, 'compose.yaml'), 'utf8');

    const res = await call('post', `/${stack}/rollback`);

    expect(res.status, JSON.stringify(res.body)).toBe(409);
    expect(res.body).toMatchObject({ code: 'rollback_copy_failed', failureClass: 'pre_mutation' });
    expect(res.body.error).toContain('"state.db"');
    expect(res.body.error).toContain('Sencho may not write there. No files were changed.');
    expect([inode(inStack(stack, 'state.db')), container(stack)]).toEqual([before, writer]);
    expect(fs.readFileSync(inStack(stack, 'compose.yaml'), 'utf8')).toBe(compose);
    expectNothingLost(stack);

    fs.chmodSync(inStack(stack, 'rollback-kept'), 0o700);
    expect((await call('post', `/${stack}/rollback`)).status).toBe(200);
  });

  describe('a mounted file that the files of the stack only name as an env file', () => {
    const LINES = 'trap "exit 0" TERM; i=0; while :; do i=$((i+1)); echo "L_${HOSTNAME}_$i=1" >> /state.db; echo "L_${HOSTNAME}_$i=1" >> /journal/all; usleep 50000; done';
    const IDLE = 'trap "exit 0" TERM; while :; do usleep 50000; done';

    const envFileText = (image: string, version: string, folder: string, isMounted: boolean) => (
      composeText(null, version, { image, volumes: isMounted ? [`./${folder}/app.env:/state.db`] : [] })
        .replace('    volumes:', `    env_file: [./${folder}/app.env]\n    volumes:`)
    );

    async function created(name: string, folder?: string): Promise<{ stack: string; folder: string }> {
      const stack = `${RUN}${name}`;
      const dir = folder ?? stack;
      expect((await call('post', '', { stackName: stack })).status).toBe(200);
      for (const made of ['journal', dir]) fs.mkdirSync(inStack(stack, made));
      fs.writeFileSync(inStack(stack, dir, 'app.env'), 'SEED=1\n');
      return { stack, folder: dir };
    }

    /** The lines this container wrote that are in no file any more. */
    function lostLines(stack: string, folder: string, writer: string): string[] {
      const held = new Set([inStack(stack, folder, 'app.env'), ...keptCopies(stack).map((rel) => inStack(stack, rel))].flatMap(linesOf));
      const written = linesOf(inStack(stack, 'journal', 'all')).filter((line) => line.includes(writer.slice(0, 12)));
      expect(written.length).toBeGreaterThan(5);
      return written.filter((line) => !held.has(line));
    }

    async function writingThenEdited(name: string, nextImage: string): Promise<{ stack: string; folder: string; writer: string }> {
      const { stack, folder } = await created(name, 'conf');
      await save(stack, envFileText(appImage(`${RUN}lines:1`, LINES), '1', folder, true));
      await deploy(stack);
      await pause(500);
      const writer = container(stack);
      await save(stack, envFileText(nextImage, '2', folder, false));
      return { stack, folder, writer };
    }

    it('is kept by a rollback after an update dropped the mount', async () => {
      const { stack, folder, writer } = await writingThenEdited('m', appImage(`${RUN}idle:1`, IDLE));
      await deploy(stack);

      const res = await call('post', `/${stack}/rollback`);

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expectNamed(stack, res.body);
      expect(lostLines(stack, folder, writer)).toEqual([]);
    });

    it('is kept when the update that dropped the mount fails and is rolled back', async () => {
      const { stack, folder, writer } = await writingThenEdited('n', appImage(`${RUN}broken:1`, 'exit 3'));

      const res = await call('post', `/${stack}/deploy`);

      expect(res.status, JSON.stringify(res.body)).toBe(500);
      expect(res.body.rolledBack, JSON.stringify(res.body)).toBe(true);
      expect(keptCopies(stack)).toHaveLength(1);
      expect(res.body.error).toContain(`"${keptCopies(stack)[0]}"`);
      expect(lostLines(stack, folder, writer)).toEqual([]);
    });

    it('is kept when another container mounts it from a folder with the name of the stack', async () => {
      const { stack, folder } = await created('o');
      const image = appImage(`${RUN}idle:2`, IDLE);
      for (const version of ['1', '2']) {
        await save(stack, envFileText(image, version, folder, false));
        await deploy(stack);
      }
      const other = docker([
        'run', '-d', '--name', `${RUN}-other`, '-v', `${inStack(stack, folder, 'app.env')}:/state.db`,
        '-v', `${inStack(stack, 'journal')}:/journal`, IMAGE, 'sh', '-c', LINES,
      ]);
      await pause(500);

      const res = await call('post', `/${stack}/rollback`);
      docker(['stop', other]);

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expectNamed(stack, res.body);
      expect(lostLines(stack, folder, other)).toEqual([]);
    });
  });

  describe('from a file backup without a recovery point', () => {
    const MOUNTED_ENV = ['./.env:/state.db'];

    async function withFileBackup(name: string): Promise<string> {
      const stack = `${RUN}${name}`;
      expect((await call('post', '', { stackName: stack })).status).toBe(200);
      fs.mkdirSync(inStack(stack, 'journal'));
      fs.writeFileSync(inStack(stack, '.env'), 'APP=1\n');
      await save(stack, composeText(WAITING_WRITER, '1', { volumes: MOUNTED_ENV }));
      const { files } = await services();
      await files.backupStackFiles(stack);
      await deploy(stack);
      const { DatabaseService } = await import('../../services/DatabaseService');
      DatabaseService.getInstance().getDb().prepare('DELETE FROM stack_update_recovery_generations WHERE stack_name = ?').run(stack);
      return stack;
    }
    const linesLost = (stack: string) => {
      docker(['stop', container(stack)]);
      const files = [inStack(stack, '.env'), ...keptCopies(stack).map((rel) => inStack(stack, rel))];
      const held = new Set(files.filter((file) => fs.existsSync(file)).flatMap(linesOf));
      const journal = linesOf(inStack(stack, 'journal', 'all'));
      expect(journal.length).toBeGreaterThan(5);
      return journal.filter((line) => !held.has(line));
    };

    it('keeps the replaced file and names it', async () => {
      const stack = await withFileBackup('i');
      fs.writeFileSync(inStack(stack, 'journal', 'go'), '');
      await pause(400);
      const writer = container(stack);

      const res = await call('post', `/${stack}/rollback`);

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(container(stack)).not.toBe(writer);
      expectNamed(stack, res.body);
      await pause(300);
      expect(linesLost(stack)).toEqual([]);
    });

    it('says that the app may still write to the kept file when Compose fails before it replaces the container', async () => {
      const stack = await withFileBackup('r');
      fs.writeFileSync(inStack(stack, 'journal', 'go'), '');
      await pause(400);
      const run = runOf(stack);
      const { compose } = await services();
      vi.spyOn(compose.prototype, 'deployStack').mockImplementation(async (_stack, _ws, _atomic, context) => {
        await context?.beforeUp?.();
        throw new Error('no space left on device');
      });

      const res = await call('post', `/${stack}/rollback`);

      expect(res.status, JSON.stringify(res.body)).toBe(500);
      expect(runOf(stack)).toBe(run);
      await expectWritesToKept(stack, res.body.error);
      expect(linesLost(stack)).toEqual([]);
    });

    it('puts the same file back when the deploy is refused before Compose runs', async () => {
      const stack = await withFileBackup('j');
      fs.writeFileSync(inStack(stack, 'journal', 'go'), '');
      await pause(400);
      const before = inode(inStack(stack, '.env'));
      const { compose } = await services();
      vi.spyOn(compose.prototype, 'deployStack').mockImplementation(async () => {
        await pause(400);
        throw new Error('a required variable is not set');
      });

      const res = await call('post', `/${stack}/rollback`);

      expect(res.status, JSON.stringify(res.body)).toBe(500);
      expect(res.body.failureClass).toBe('pre_mutation');
      expect(inode(inStack(stack, '.env'))).toBe(before);
      expect(keptCopies(stack)).toEqual([]);
      expect(linesLost(stack)).toEqual([]);
    });

    it.each([
      { name: 't', was: 'replaced', change: (env: string) => fs.appendFileSync(env, 'NEWER=1\n') },
      { name: 'u', was: 'added', change: (env: string) => fs.rmSync(env) },
    ])('keeps the file it $was when the app restarted by itself before the refusal', async ({ name, change }) => {
      const stack = await withFileBackup(name);
      const env = inStack(stack, '.env');
      change(env);
      const before = fs.existsSync(env) ? inode(env) : null;
      const { compose } = await services();
      vi.spyOn(compose.prototype, 'deployStack').mockImplementation(async () => {
        docker(['restart', container(stack)]);
        throw new Error(`a required variable is not set for ${stack}`);
      });

      const res = await call('post', `/${stack}/rollback`);

      expect(res.status, JSON.stringify(res.body)).toBe(500);
      expect(res.body.failureClass).toBe('pre_mutation');
      expect(fs.existsSync(env) ? inode(env) : null).toBe(before);
      const run = runOf(stack);
      fs.writeFileSync(inStack(stack, 'journal', 'go'), '');
      await pause(400);
      const kept = await expectWritesToKept(stack, res.body.error);
      expect(kept).toMatch(/^rollback-kept\/[^/]+-undone\/\.env$/);
      expect(await alertWith(`not set for ${stack}`)).toContain(`"${kept}"`);
      expect(runOf(stack)).toBe(run);
      expect(linesLost(stack)).toEqual([]);
    });
  });

  describe('from Git', () => {
    let repo: HttpsGitRepo | null = null;
    afterEach(async () => {
      await repo?.close();
      repo = null;
    });
    // Git holds every file a service mounts by a relative path, so the journal is outside the stack.
    const journalOf = (stack: string) => path.join(tmpDir, `journal-${stack}`);
    const project = (stack: string, version: string, color: string, env?: string): Record<string, string> => ({
      'compose.yaml': composeText(WAITING_WRITER, version, {
        volumes: ['./state.db:/state.db', './app.conf:/app.conf:ro'], journal: journalOf(stack),
      }),
      'state.db': 'seed\n',
      'app.conf': `color=${color}\n`,
      ...(env === undefined ? {} : { '.env': env }),
    });

    async function gitStack(stack: string, files: Record<string, string>): Promise<void> {
      const root = path.join(tmpDir, `git-${stack}`);
      fs.mkdirSync(root, { recursive: true });
      fs.mkdirSync(journalOf(stack));
      repo = await startHttpsGitRepo(root);
      repo.commit(files);
      const syncEnv = '.env' in files;
      const res = await call('post', '/from-git', {
        stack_name: stack, repo_url: repo.url, branch: 'main', compose_path: 'compose.yaml', auth_type: 'none', ca_bundle: repo.caPem,
        sync_env: syncEnv, env_path: syncEnv ? '.env' : undefined, deploy_now: true, skip_scan: true,
      });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.body.deployed, JSON.stringify(res.body)).toBe(true);
    }

    async function applyCommit(stack: string, files: Record<string, string>): Promise<void> {
      const commitSha = repo!.commit(files);
      const pull = await call('post', `/${stack}/git-source/pull`);
      expect(pull.status, JSON.stringify(pull.body)).toBe(200);
      const res = await call('post', `/${stack}/git-source/apply`, {
        commitSha, planFingerprint: pull.body.planFingerprint ?? pull.body.plan?.fingerprint, deploy: true,
      });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.body.deployed, JSON.stringify(res.body)).toBe(true);
    }

    /** The app writes to its data file, then the stack goes back to the version with the blue config file. */
    async function expectRolledBack(stack: string): Promise<void> {
      fs.writeFileSync(path.join(journalOf(stack), 'go'), '');
      await pause(400);

      const res = await call('post', `/${stack}/rollback`);

      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(docker(['exec', container(stack), 'cat', '/app.conf'])).toBe('color=blue');
      const kept = expectNamed(stack, res.body);
      expect(kept.map((file) => path.basename(file)).sort()).toEqual(['app.conf', 'state.db']);
      const conf = kept.find((file) => file.endsWith('/app.conf'))!;
      expect(fs.readFileSync(inStack(stack, conf), 'utf8')).toBe('color=red\n');
      await pause(300);
      expectNothingLost(stack, journalOf(stack));
    }

    it('rolls a mounted config file and a data file back, and keeps what both held', async () => {
      const stack = `${RUN}k`;
      await gitStack(stack, project(stack, '1', 'blue'));
      await applyCommit(stack, project(stack, '2', 'red'));

      await expectRolledBack(stack);
    });

    it('does the same for a stack with encrypted values', async () => {
      const stack = `${RUN}l`;
      const age = await import('age-encryption');
      const identity = await age.generateIdentity();
      const recipient = await age.identityToRecipient(identity);
      const env = (value: string) => buildSopsAgeDotenvDocument({ values: { APP_VALUE: value }, identity, recipient });
      await gitStack(stack, project(stack, '0', 'grey', 'APP_VALUE=plain\n'));
      expect((await call('post', `/${stack}/git-source/sops-identities/import`, { identity })).status).toBe(201);
      await applyCommit(stack, project(stack, '1', 'blue', await env('one')));
      await applyCommit(stack, project(stack, '2', 'red', await env('two')));
      const mounted = docker(['inspect', '--format', '{{range .Mounts}}{{println .Source}}{{end}}', container(stack)]).split('\n');
      expect(mounted).toContain(inStack(stack, 'state.db'));

      await expectRolledBack(stack);
    });
  });
});
