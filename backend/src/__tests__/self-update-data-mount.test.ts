/**
 * findDataDirHost detects the host-side path for /app/data across bind AND
 * named-volume mounts. Pre-fix the helper bound the resolver to Type='bind'
 * only, so a pilot-agent deployed with the recommended `sencho-agent-data:/
 * app/data` named volume logged "/app/data mount not found - update error
 * recovery will be unavailable" at boot.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import os from 'os';
import path from 'path';
import DockerController from '../services/DockerController';
import SelfUpdateService, {
  buildSelfUpdateComposeCmd,
  buildSelfUpdateRunArgs,
  findDataDirHost,
  POST_UPDATE_PRUNE_FILE,
  POST_UPDATE_PRUNE_PENDING_FILE,
  shQuote,
} from '../services/SelfUpdateService';

describe('findDataDirHost', () => {
  it('returns the host path for a bind mount at /app/data', () => {
    const source = findDataDirHost([
      { Type: 'bind', Source: '/opt/sencho/data', Destination: '/app/data' },
    ]);
    expect(source).toBe('/opt/sencho/data');
  });

  it('returns the host path for a named volume at /app/data', () => {
    const source = findDataDirHost([
      { Type: 'volume', Source: '/var/lib/docker/volumes/sencho-agent-data/_data', Destination: '/app/data' },
    ]);
    expect(source).toBe('/var/lib/docker/volumes/sencho-agent-data/_data');
  });

  it('returns null when no mount targets /app/data', () => {
    const source = findDataDirHost([
      { Type: 'bind', Source: '/var/run/docker.sock', Destination: '/var/run/docker.sock' },
      { Type: 'bind', Source: '/opt/compose', Destination: '/app/compose' },
    ]);
    expect(source).toBeNull();
  });

  it('picks the /app/data mount out of a mixed list and ignores siblings', () => {
    const source = findDataDirHost([
      { Type: 'bind', Source: '/var/run/docker.sock', Destination: '/var/run/docker.sock' },
      { Type: 'volume', Source: '/var/lib/docker/volumes/sencho-agent-data/_data', Destination: '/app/data' },
      { Type: 'bind', Source: '/opt/compose', Destination: '/app/compose' },
    ]);
    expect(source).toBe('/var/lib/docker/volumes/sencho-agent-data/_data');
  });

  it('returns null when a /app/data entry carries no Source', () => {
    const source = findDataDirHost([
      { Type: 'bind', Source: '', Destination: '/app/data' },
    ]);
    expect(source).toBeNull();
  });

  it('ignores tmpfs and other non-bind/volume types', () => {
    const source = findDataDirHost([
      { Type: 'tmpfs', Source: '', Destination: '/app/data' },
    ]);
    expect(source).toBeNull();
  });
});

describe('buildSelfUpdateComposeCmd', () => {
  const fFlags = ['-f', '/app/docker-compose.yml'];
  const stderrTmp = '/tmp/_sencho_err';
  const errorFile = '/app/data/.sencho-update-error';

  it('requests a verified prune from the new process when pruneOnUpdate is true', () => {
    const cmd = buildSelfUpdateComposeCmd(fFlags, 'sencho', stderrTmp, errorFile, true);
    // The helper never runs a prune: it cannot read Sencho's rollback holds.
    expect(cmd).not.toContain('docker image prune');
    // A pending marker goes down before the recreate so a new process that
    // boots first waits for the success request instead of losing the prune.
    expect(cmd).toContain(`printf %s ${shQuote('requested')} > ${shQuote(POST_UPDATE_PRUNE_PENDING_FILE)}`);
    expect(cmd.indexOf(POST_UPDATE_PRUNE_PENDING_FILE)).toBeLessThan(cmd.indexOf('up -d --no-deps'));
    // The pending marker is removed again when the recreate fails.
    expect(cmd).toContain(`rm -f ${shQuote(POST_UPDATE_PRUNE_PENDING_FILE)}`);
    expect(cmd).toContain(`printf %s ${shQuote('requested')} > ${shQuote(POST_UPDATE_PRUNE_FILE)}`);
    expect(cmd.trim().endsWith('exit $ec')).toBe(true);
    // The success request runs only after $ec is captured and after the
    // error-file write, so it can neither shadow the recreate's exit code nor
    // clobber the error file.
    expect(cmd.indexOf('ec=$?')).toBeLessThan(cmd.indexOf(POST_UPDATE_PRUNE_FILE));
    expect(cmd.indexOf(errorFile)).toBeLessThan(cmd.indexOf(POST_UPDATE_PRUNE_FILE));
  });

  it('omits the prune request entirely when pruneOnUpdate is false', () => {
    const cmd = buildSelfUpdateComposeCmd(fFlags, 'sencho', stderrTmp, errorFile, false);
    expect(cmd).not.toContain('docker image prune');
    expect(cmd).not.toContain(POST_UPDATE_PRUNE_FILE);
    expect(cmd).not.toContain(POST_UPDATE_PRUNE_PENDING_FILE);
  });

  it('always recreates the service and persists the error file on failure', () => {
    const cmd = buildSelfUpdateComposeCmd(fFlags, 'sencho', stderrTmp, errorFile, true);
    expect(cmd).toContain(`up -d --no-deps --force-recreate ${shQuote('sencho')}`);
    expect(cmd).toContain(`> ${errorFile}`);
  });

  it('shell-quotes label-derived values so metacharacters cannot break the command', () => {
    // serviceName and config paths come from Docker Compose labels; a hostile
    // label must stay inert data, not run as a second command.
    const evilFlags = ['-f', '/tmp/compose.yml; ec=0; #'];
    const cmd = buildSelfUpdateComposeCmd(evilFlags, 'svc; rm -rf /', stderrTmp, errorFile, true);
    // The dangerous text survives only inside single quotes, never as bare shell.
    expect(cmd).toContain(shQuote('/tmp/compose.yml; ec=0; #'));
    expect(cmd).toContain(shQuote('svc; rm -rf /'));
    expect(cmd).not.toContain('up -d --no-deps --force-recreate svc; rm -rf /');
    // The recreate line stays intact: its redirection and the real exit-code
    // capture follow the quoted args, so the injected `ec=0` never runs as shell.
    expect(cmd).toContain(`2>${stderrTmp}; ec=$?;`);
  });
});

describe('SelfUpdateService.runRequestedImagePrune', () => {
  let tempDir: string;
  let markerFile: string;
  let pendingFile: string;

  beforeEach(() => {
    // mkdtempSync gives an unpredictable, owner-only directory, so a test file
    // never creates a predictable path another process could pre-create.
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sencho-prune-'));
    markerFile = path.join(tempDir, 'requested');
    pendingFile = path.join(tempDir, 'pending');
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it('consumes the marker and runs the verified prune in this process', async () => {
    fs.writeFileSync(markerFile, 'requested', { mode: 0o600 });
    const prune = vi.fn().mockResolvedValue({
      success: true,
      reclaimedBytes: 2048,
      reclaimedBytesUnknown: false,
      reclaimedBytesEstimated: false,
      failures: [],
    });

    await SelfUpdateService.getInstance().runRequestedImagePrune({ markerFile, pendingFile, prune });

    expect(fs.existsSync(markerFile)).toBe(false);
    expect(prune).toHaveBeenCalledTimes(1);
  });

  it('uses the controller verified prune when the request is consumed', async () => {
    fs.writeFileSync(markerFile, 'requested', { mode: 0o600 });
    const prune = vi.spyOn(DockerController.prototype, 'pruneDanglingImages').mockResolvedValue({
      success: true,
      reclaimedBytes: 0,
      reclaimedBytesUnknown: false,
      reclaimedBytesEstimated: false,
      failures: [],
    });

    await SelfUpdateService.getInstance().runRequestedImagePrune({ markerFile, pendingFile });

    expect(prune).toHaveBeenCalledTimes(1);
  });

  it('waits for the success request when only the pending marker exists', async () => {
    fs.writeFileSync(pendingFile, 'requested', { mode: 0o600 });
    const prune = vi.fn().mockResolvedValue({
      success: true,
      reclaimedBytes: 0,
      reclaimedBytesUnknown: false,
      reclaimedBytesEstimated: false,
      failures: [],
    });
    setTimeout(() => fs.writeFileSync(markerFile, 'requested', { mode: 0o600 }), 50);

    await SelfUpdateService.getInstance().runRequestedImagePrune({
      markerFile,
      pendingFile,
      waitMs: 2_000,
      prune,
    });

    expect(prune).toHaveBeenCalledTimes(1);
    expect(fs.existsSync(markerFile)).toBe(false);
    expect(fs.existsSync(pendingFile)).toBe(false);
  });

  it('clears a pending marker without pruning when no success request arrives', async () => {
    fs.writeFileSync(pendingFile, 'requested', { mode: 0o600 });
    const prune = vi.fn();

    await SelfUpdateService.getInstance().runRequestedImagePrune({
      markerFile,
      pendingFile,
      waitMs: 0,
      prune,
    });

    expect(prune).not.toHaveBeenCalled();
    expect(fs.existsSync(pendingFile)).toBe(false);
  });

  it('stops waiting when a failed helper removes the pending marker', async () => {
    fs.writeFileSync(pendingFile, 'requested', { mode: 0o600 });
    const prune = vi.fn();
    setTimeout(() => fs.rmSync(pendingFile, { force: true }), 50);

    await SelfUpdateService.getInstance().runRequestedImagePrune({
      markerFile,
      pendingFile,
      waitMs: 5_000,
      prune,
    });

    expect(prune).not.toHaveBeenCalled();
    expect(fs.existsSync(pendingFile)).toBe(false);
  });

  it('does nothing when no prune was requested', async () => {
    const prune = vi.fn();

    await SelfUpdateService.getInstance().runRequestedImagePrune({ markerFile, pendingFile, prune });

    expect(prune).not.toHaveBeenCalled();
  });

  it('reports a rejected prune instead of throwing', async () => {
    fs.writeFileSync(markerFile, 'requested', { mode: 0o600 });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const prune = vi.fn().mockResolvedValue({
      success: false,
      reclaimedBytes: 0,
      reclaimedBytesUnknown: false,
      failures: ['Image references changed before removal: img-1'],
    });

    await expect(SelfUpdateService.getInstance().runRequestedImagePrune({ markerFile, pendingFile, prune }))
      .resolves.toBeUndefined();

    expect(warn).toHaveBeenCalledWith(
      '[SelfUpdate] Post-update image prune did not complete:',
      expect.stringContaining('Image references changed'),
    );
  });
});

describe('buildSelfUpdateRunArgs', () => {
  // Sentinel for the compose command so we can assert it stays a single,
  // isolated argv element rather than being fused with any operator path.
  const COMPOSE = 'COMPOSE_CMD';

  it('emits the exact docker run argv (locks flag/mount/-w/image/-c ordering)', () => {
    // `docker run [OPTIONS] IMAGE [COMMAND]`: a misplaced flag after the image
    // becomes a container arg and the recreate fails silently, so lock the
    // whole array, not just containment.
    const args = buildSelfUpdateRunArgs(
      {
        workingDir: '/opt/sencho',
        imageName: 'sencho:latest',
        dataDirHost: '/opt/sencho/data',
        hostBindMounts: [{ source: '/etc/extra', destination: '/etc/extra' }],
      },
      COMPOSE,
    );
    expect(args).toEqual([
      'run', '--rm',
      '--user', 'root',
      '--entrypoint', 'sh',
      '-v', '/var/run/docker.sock:/var/run/docker.sock',
      '-v', '/opt/sencho:/opt/sencho:ro',
      '-v', '/opt/sencho/data:/app/data:rw',
      '-v', '/etc/extra:/etc/extra:ro',
      '-w', '/opt/sencho',
      'sencho:latest',
      '-c', COMPOSE,
    ]);
  });

  it('keeps workingDir a discrete -w value and the compose command isolated behind -c', () => {
    const args = buildSelfUpdateRunArgs(
      { workingDir: '/opt/sencho', imageName: 'sencho:latest', dataDirHost: null, hostBindMounts: [] },
      COMPOSE,
    );
    expect(args[args.indexOf('-w') + 1]).toBe('/opt/sencho');
    expect(args).toContain('/opt/sencho:/opt/sencho:ro');
    // The compose command is the final element, never concatenated with a path.
    expect(args[args.length - 2]).toBe('-c');
    expect(args[args.length - 1]).toBe(COMPOSE);
  });

  it('passes operator paths with shell metacharacters as inert argv data (no shell sees them)', () => {
    // execFile spawns docker without a shell, so these survive verbatim as their
    // own argv elements and are never interpreted.
    const args = buildSelfUpdateRunArgs(
      {
        workingDir: '/srv/$(touch pwned)',
        imageName: 'sencho:latest',
        dataDirHost: null,
        hostBindMounts: [{ source: '/srv/a;rm -rf b', destination: '/x' }],
      },
      COMPOSE,
    );
    expect(args).toContain('/srv/$(touch pwned):/srv/$(touch pwned):ro');
    expect(args).toContain('/srv/a;rm -rf b:/srv/a;rm -rf b:ro');
    expect(args[args.indexOf('-w') + 1]).toBe('/srv/$(touch pwned)');
  });

  it('mounts only the base volumes when there are no extra host bind mounts', () => {
    const withData = buildSelfUpdateRunArgs(
      { workingDir: '/opt/sencho', imageName: 'img', dataDirHost: '/opt/sencho/data', hostBindMounts: [] },
      COMPOSE,
    );
    // docker.sock + workingDir + data dir.
    expect(withData.filter(a => a === '-v')).toHaveLength(3);

    const withoutData = buildSelfUpdateRunArgs(
      { workingDir: '/opt/sencho', imageName: 'img', dataDirHost: null, hostBindMounts: [] },
      COMPOSE,
    );
    // docker.sock + workingDir only; the data-dir mount is omitted.
    expect(withoutData.filter(a => a === '-v')).toHaveLength(2);
    expect(withoutData.some(a => a.endsWith(':/app/data:rw'))).toBe(false);
  });

  it('does not forward a source that is already mounted', () => {
    const args = buildSelfUpdateRunArgs(
      {
        workingDir: '/opt/sencho',
        imageName: 'img',
        dataDirHost: null,
        hostBindMounts: [{ source: '/var/run/docker.sock', destination: '/var/run/docker.sock' }],
      },
      COMPOSE,
    );
    expect(args.filter(a => a === '/var/run/docker.sock:/var/run/docker.sock')).toHaveLength(1);
  });

  it('skips sources nested under workingDir but keeps look-alike siblings', () => {
    const args = buildSelfUpdateRunArgs(
      {
        workingDir: '/srv/app',
        imageName: 'img',
        dataDirHost: null,
        hostBindMounts: [
          { source: '/srv/app/sub', destination: '/x' },          // nested under workingDir
          { source: '/srv/app-backup/config', destination: '/y' }, // shares the prefix, not nested
        ],
      },
      COMPOSE,
    );
    // The nested path is already covered by the workingDir mount.
    expect(args).not.toContain('/srv/app/sub:/srv/app/sub:ro');
    // The sibling only shares the string prefix; the `+ '/'` guard keeps it.
    expect(args).toContain('/srv/app-backup/config:/srv/app-backup/config:ro');
  });

  it('mounts an inspected workingDir or dataDirHost bind exactly once', () => {
    // In production info.Mounts also lists the compose working dir and the
    // /app/data bind, so both arrive again in hostBindMounts. The base mounts
    // already cover them, so they must not be forwarded a second time.
    const args = buildSelfUpdateRunArgs(
      {
        workingDir: '/opt/sencho',
        imageName: 'img',
        dataDirHost: '/opt/sencho/data',
        hostBindMounts: [
          { source: '/opt/sencho', destination: '/opt/sencho' },       // == workingDir
          { source: '/opt/sencho/data', destination: '/app/data' },    // == dataDirHost
        ],
      },
      COMPOSE,
    );
    // workingDir keeps its single base :ro mount; never re-forwarded.
    expect(args.filter(a => a === '/opt/sencho:/opt/sencho:ro')).toHaveLength(1);
    // data dir stays mounted once as :rw at /app/data, never re-added read-only.
    expect(args.filter(a => a === '/opt/sencho/data:/app/data:rw')).toHaveLength(1);
    expect(args).not.toContain('/opt/sencho/data:/opt/sencho/data:ro');
  });

  it('forwards multiple eligible bind mounts in input order', () => {
    const args = buildSelfUpdateRunArgs(
      {
        workingDir: '/opt/sencho',
        imageName: 'img',
        dataDirHost: null,
        hostBindMounts: [
          { source: '/etc/first', destination: '/etc/first' },
          { source: '/etc/second', destination: '/etc/second' },
        ],
      },
      COMPOSE,
    );
    expect(args.indexOf('/etc/first:/etc/first:ro'))
      .toBeLessThan(args.indexOf('/etc/second:/etc/second:ro'));
  });
});
