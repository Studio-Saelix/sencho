/**
 * Environment inputs a Git-managed Blueprint rollout carries to its targets.
 *
 * The rollout used to read only compose.yaml from the accepted generation, so a
 * stack's .env never reached a target and services started on compose
 * defaults. These tests pin what the delivery bundle reads from the applied
 * generation and the path and size rules both sides of the hop share.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash, randomUUID } from 'crypto';
import { promises as fsPromises } from 'fs';
import path from 'path';
import { setupTestDb, cleanupTestDb } from './helpers/setupTestDb';
import { directApplicationFixture } from './helpers/gitopsFixtures';
import type { GitOpsApplicationRow, GitOpsGenerationRow } from '../services/gitops/types';

let tmpDir: string;
let GitOpsStore: typeof import('../services/gitops/store').GitOpsStore;
let stackManagedRoot: typeof import('../services/gitops/directApplication').stackManagedRoot;
let envInputs: typeof import('../services/gitops/blueprintEnvInputs');

beforeAll(async () => {
  tmpDir = await setupTestDb();
  ({ GitOpsStore } = await import('../services/gitops/store'));
  ({ stackManagedRoot } = await import('../services/gitops/directApplication'));
  envInputs = await import('../services/gitops/blueprintEnvInputs');
});

afterAll(() => cleanupTestDb(tmpDir));

beforeEach(() => {
  GitOpsStore.resetForTests();
});

const sha256 = (value: string | Buffer): string => createHash('sha256').update(value).digest('hex');

/** A flattened SOPS dotenv store with one throwaway age recipient. Synthetic. */
const SOPS_DOTENV = [
  'DB_PASSWORD=ENC[AES256_GCM,data:Zm9v,iv:YmFy,tag:YmF6,type:str]',
  'sops_age__list_0__map_recipient=age1qyqszqgpqyqszqgpqyqszqgpqyqszqgpqyqszqgpqyqszqgpqyqs3290gq',
  'sops_mac=ENC[AES256_GCM,data:bWFj,iv:aXY=,tag:dGFn,type:str]',
  'sops_version=3.9.0',
  '',
].join('\n');

function appAndGeneration(secretCapability: unknown = null): { app: GitOpsApplicationRow; gen: GitOpsGenerationRow } {
  const applicationId = `app-${randomUUID().slice(0, 8)}`;
  const stackName = `src-${applicationId}`;
  const sha = randomUUID().replace(/-/g, '').padEnd(40, 'a').slice(0, 40);
  const app: GitOpsApplicationRow = {
    ...directApplicationFixture(applicationId, stackName),
    target_mode: 'blueprint',
    stack_name: null,
    configured_source_stack_name: stackName,
  };
  const gen = {
    id: `gen-${randomUUID().slice(0, 8)}`,
    application_id: applicationId,
    commit_sha: sha,
    applied_dir: `generations/applied-${sha}-1`,
    candidate_dir: `generations/candidate-${sha}`,
    compose_inputs_json: '{"composeFileOrder":["compose.yaml"]}',
    secret_capability_json: secretCapability === null ? null : JSON.stringify(secretCapability),
  } as GitOpsGenerationRow;
  return { app, gen };
}

async function writeApplied(
  app: GitOpsApplicationRow,
  gen: GitOpsGenerationRow,
  files: Record<string, string>,
): Promise<string> {
  const dir = path.join(stackManagedRoot(app.configured_source_stack_name!), gen.applied_dir);
  await fsPromises.mkdir(dir, { recursive: true });
  await fsPromises.writeFile(path.join(dir, '.candidate-complete'), gen.commit_sha, 'utf8');
  for (const [rel, content] of Object.entries(files)) {
    await fsPromises.mkdir(path.dirname(path.join(dir, rel)), { recursive: true });
    await fsPromises.writeFile(path.join(dir, rel), content, 'utf8');
  }
  return dir;
}

describe('readAppliedDeliveryBundle', () => {
  it('carries the stack-root .env a compose file only interpolates', async () => {
    const { app, gen } = appAndGeneration();
    const env = 'DUMMY_DB_PASSWORD=dummy-db-pass\n';
    await writeApplied(app, gen, {
      'compose.yaml': 'services:\n  web:\n    image: alpine:3.20\n    environment:\n      DB_PASSWORD: ${DUMMY_DB_PASSWORD:-DEFAULT}\n',
      '.env': env,
    });

    const bundle = await envInputs.readAppliedDeliveryBundle(app, gen);

    expect(bundle.composeContent).toContain('alpine:3.20');
    expect(bundle.envInputs).toEqual([{
      path: '.env',
      encryption: 'none',
      recipients: [],
      contentBase64: Buffer.from(env).toString('base64'),
      sha256: sha256(env),
    }]);
    expect(bundle.problems).toEqual([]);
    expect(bundle.otherInputs).toEqual([]);
  });

  it('carries every env_file the compose file names, in short and long form', async () => {
    const { app, gen } = appAndGeneration();
    await writeApplied(app, gen, {
      'compose.yaml': [
        'services:',
        '  web:',
        '    image: alpine:3.20',
        '    env_file: ./config/web.env',
        '  worker:',
        '    image: alpine:3.20',
        '    env_file:',
        '      - path: worker.env',
        '        required: true',
        '',
      ].join('\n'),
      'config/web.env': 'A=1\n',
      'worker.env': 'B=2\n',
    });

    const bundle = await envInputs.readAppliedDeliveryBundle(app, gen);

    expect(bundle.envInputs.map((input) => input.path).sort()).toEqual(['config/web.env', 'worker.env']);
    expect(bundle.problems).toEqual([]);
  });

  it('classifies a SOPS dotenv store from its bytes and keeps its recipients', async () => {
    const { app, gen } = appAndGeneration();
    await writeApplied(app, gen, {
      'compose.yaml': 'services:\n  web:\n    image: alpine:3.20\n',
      '.env': SOPS_DOTENV,
    });

    const bundle = await envInputs.readAppliedDeliveryBundle(app, gen);

    expect(bundle.envInputs).toHaveLength(1);
    expect(bundle.envInputs[0].encryption).toBe('sops-age');
    expect(bundle.envInputs[0].recipients).toEqual([
      'age1qyqszqgpqyqszqgpqyqszqgpqyqszqgpqyqszqgpqyqszqgpqyqs3290gq',
    ]);
  });

  it('reports a required env_file the generation does not hold as missing', async () => {
    const { app, gen } = appAndGeneration();
    await writeApplied(app, gen, {
      'compose.yaml': 'services:\n  web:\n    image: alpine:3.20\n    env_file: app.env\n',
    });

    const bundle = await envInputs.readAppliedDeliveryBundle(app, gen);

    expect(bundle.envInputs).toEqual([]);
    expect(bundle.problems).toEqual([{ path: 'app.env', kind: 'input_missing' }]);
  });

  it('ignores an optional env_file the generation does not hold', async () => {
    const { app, gen } = appAndGeneration();
    await writeApplied(app, gen, {
      'compose.yaml': 'services:\n  web:\n    image: alpine:3.20\n    env_file:\n      - path: app.env\n        required: false\n',
    });

    const bundle = await envInputs.readAppliedDeliveryBundle(app, gen);

    expect(bundle.envInputs).toEqual([]);
    expect(bundle.problems).toEqual([]);
  });

  it('leaves a required env_file the repository cannot hold to the node, neither delivered nor required', async () => {
    for (const hostPath of ['../shared.env', '/etc/app/app.env', '~/app.env', '${APP_ENV_FILE}', '${APP_ENV_FILE:-/etc/app.env}', '$APP_ENV']) {
      const { app, gen } = appAndGeneration();
      await writeApplied(app, gen, {
        'compose.yaml': `services:\n  web:\n    image: alpine:3.20\n    env_file: ${JSON.stringify(hostPath)}\n`,
      });

      const bundle = await envInputs.readAppliedDeliveryBundle(app, gen);

      expect(bundle.problems, hostPath).toEqual([]);
      expect(bundle.envInputs, hostPath).toEqual([]);
      expect(envInputs.isHostOwnedEnvFilePath(hostPath), hostPath).toBe(true);
    }
  });

  it('still refuses a required env_file inside the repository that the rollout cannot write', async () => {
    const { app, gen } = appAndGeneration();
    await writeApplied(app, gen, {
      'compose.yaml': 'services:\n  web:\n    image: alpine:3.20\n    env_file: compose.yaml\n',
    });

    const bundle = await envInputs.readAppliedDeliveryBundle(app, gen);

    expect(bundle.problems).toEqual([{ path: 'compose.yaml', kind: 'invalid_path' }]);
    for (const repoPath of ['app.env', './conf/app.env', 'conf/../app.env']) {
      expect(envInputs.isHostOwnedEnvFilePath(repoPath), repoPath).toBe(false);
    }
  });

  it('delivers a repository env_file under its clean spelling, and names a backslash path truly', async () => {
    const cleaned: Array<[string, string]> = [
      ['./config/../app.env', 'app.env'],
      ['config/./app.env', 'config/app.env'],
      ['config//app.env', 'config/app.env'],
      ['./config/../.env', '.env'],
      // Compose drops a trailing slash when it cleans the path.
      ['app.env/', 'app.env'],
      ['config/app.env//', 'config/app.env'],
      ['./config/../app.env/', 'app.env'],
      // A space at either end is part of the name, as Compose reads it.
      [' app.env ', ' app.env '],
      [' ./config/../app.env ', ' ./app.env '],
    ];
    for (const [spelled, clean] of cleaned) {
      expect(envInputs.normalizeEnvInputPath(spelled), spelled).toBe(clean);
    }
    const none = [
      'config/../../x.env', '..', '.', './', '/', '', '   ', '/etc/x.env', '.\\config\\app.env', 'a\0.env',
      'compose.yaml', './compose.yaml', 'compose.yaml/',
      // Host-owned as written, even though cleaning would leave a plain name.
      '${VAR}/../app.env', '$VAR/../app.env', '~/../app.env', 'config\\..\\..\\x.env',
    ];
    for (const spelled of none) {
      expect(envInputs.normalizeEnvInputPath(spelled), spelled).toBeNull();
    }
    expect(envInputs.isHostOwnedEnvFilePath('config/../../x.env')).toBe(true);

    const { app, gen } = appAndGeneration();
    await writeApplied(app, gen, {
      'compose.yaml': 'services:\n  web:\n    image: alpine:3.20\n    env_file: ".\\\\config\\\\app.env"\n',
    });
    const bundle = await envInputs.readAppliedDeliveryBundle(app, gen);
    expect(bundle.problems).toEqual([{ path: '.\\config\\app.env', kind: 'invalid_path' }]);
    const { envInputProblemSentence } = await import('../services/gitops/preflight');
    expect(envInputProblemSentence('invalid_path', '.\\config\\app.env')).toMatch(/backslash, which Compose on Linux reads as part of one file name/);
  });

  it('names the true cause of a path the rollout cannot deliver', async () => {
    const { envInputProblemSentence } = await import('../services/gitops/preflight');
    expect(envInputProblemSentence('invalid_path', 'a\0.env')).toMatch(/^"a\\0\.env" holds a NUL character, which no file name can hold/);
    expect(envInputProblemSentence('invalid_path', 'a\0.env')).not.toMatch(/link|backslash|reserve|writes itself/);
    expect(envInputProblemSentence('invalid_path', 'config\\app.env')).toMatch(/has a backslash/);
    expect(envInputProblemSentence('invalid_path', './')).toMatch(/names the stack directory, not a file/);
    expect(envInputProblemSentence('invalid_path', 'compose.yaml')).toMatch(/link or a directory in the repository, or has the name of a file Sencho writes itself \(compose\.yaml, \.blueprint\.json, \.candidate-complete\)/);
    expect(envInputProblemSentence('invalid_path', '.candidate-complete')).toMatch(/has the name of a file Sencho writes itself/);
    for (const ws of ['\tapp.env', 'app.env\n', ' app.env ']) {
      expect(envInputProblemSentence('input_missing', ws), JSON.stringify(ws)).toMatch(/whitespace at the start or end of an env_file path is part of the name/);
    }
    expect(envInputProblemSentence('input_missing', 'app.env')).not.toMatch(/whitespace/);

    const { app, gen } = appAndGeneration();
    await writeApplied(app, gen, {
      'compose.yaml': 'services:\n  web:\n    image: alpine:3.20\n    env_file: "a\\0.env"\n',
    });
    const bundle = await envInputs.readAppliedDeliveryBundle(app, gen);
    expect(bundle.problems).toEqual([{ path: 'a\0.env', kind: 'invalid_path' }]);
    expect(envInputs.bundleProblemReason(bundle.problems)).toMatch(/holds a NUL character/);
  });

  it('reads a space at either end of an env_file path as part of the name, as Compose does', async () => {
    const { app, gen } = appAndGeneration();
    await writeApplied(app, gen, {
      'compose.yaml': 'services:\n  web:\n    image: alpine:3.20\n    env_file:\n      - " app.env "\n      - " ./config/../app.env "\n',
      'app.env': 'A=1\n',
    });

    const bundle = await envInputs.readAppliedDeliveryBundle(app, gen);

    // The repository's app.env is not the file either entry names.
    expect(bundle.envInputs.map((input) => input.path)).not.toContain('app.env');
    expect(bundle.problems).toEqual([
      { path: ' ./app.env ', kind: 'input_missing' },
      { path: ' app.env ', kind: 'input_missing' },
    ]);
    expect(envInputs.bundleProblemReason(bundle.problems)).toMatch(/whitespace at the start or end/);
  });

  it('delivers a file whose name has a space at its end when the repository holds that name', async () => {
    const { app, gen } = appAndGeneration();
    await writeApplied(app, gen, {
      'compose.yaml': 'services:\n  web:\n    image: alpine:3.20\n    env_file: "app.env "\n',
      'app.env ': 'A=1\n',
    });

    const bundle = await envInputs.readAppliedDeliveryBundle(app, gen);

    expect(bundle.problems).toEqual([]);
    expect(bundle.envInputs.map((input) => input.path)).toEqual(['app.env ']);
  });

  it('leaves a backslash path that leads out of the directory to the node, as discovery does, and refuses any other', async () => {
    for (const [spelled, hostOwned] of [['config\\..\\..\\x.env', true], ['..\\x.env', true], ['config\\..\\x.env', false], ['config\\x.env', false]] as const) {
      expect(envInputs.isHostOwnedEnvFilePath(spelled), spelled).toBe(hostOwned);
      const { app, gen } = appAndGeneration();
      await writeApplied(app, gen, {
        'compose.yaml': `services:\n  web:\n    image: alpine:3.20\n    env_file: ${JSON.stringify(spelled)}\n`,
      });
      const bundle = await envInputs.readAppliedDeliveryBundle(app, gen);
      expect(bundle.problems, spelled).toEqual(hostOwned ? [] : [{ path: spelled, kind: 'invalid_path' }]);
    }
  });

  it('does not count a host path that cleans to a kept file as Compose reading that file', () => {
    for (const hostPath of ['${APP_DIR}/../app.env', '$APP_DIR/../app.env', '~/../app.env']) {
      const compose = `services:\n  web:\n    image: alpine:3.20\n    env_file: ${JSON.stringify(hostPath)}\n`;
      expect(envInputs.composeReadsEnvFile(compose, 'app.env'), hostPath).toBe(false);
    }
    expect(envInputs.composeReadsEnvFile('services:\n  web:\n    image: alpine:3.20\n    env_file: app.env/\n', 'app.env')).toBe(true);
  });

  it('leaves an optional env_file outside the stack directory to the node, without refusing', async () => {
    const { app, gen } = appAndGeneration();
    await writeApplied(app, gen, {
      'compose.yaml': 'services:\n  web:\n    image: alpine:3.20\n    env_file:\n      - path: ../shared.env\n        required: false\n',
    });

    const bundle = await envInputs.readAppliedDeliveryBundle(app, gen);

    expect(bundle.envInputs).toEqual([]);
    expect(bundle.problems).toEqual([]);
  });

  it('refuses an env input that is a symlink', async () => {
    const { app, gen } = appAndGeneration();
    const dir = await writeApplied(app, gen, {
      'compose.yaml': 'services:\n  web:\n    image: alpine:3.20\n',
      'real.env': 'A=1\n',
    });
    await fsPromises.symlink(path.join(dir, 'real.env'), path.join(dir, '.env'));

    const bundle = await envInputs.readAppliedDeliveryBundle(app, gen);

    expect(bundle.envInputs.map((input) => input.path)).not.toContain('.env');
    expect(bundle.problems).toContainEqual({ path: '.env', kind: 'invalid_path' });
  });

  it('refuses an env input larger than the per-file cap', async () => {
    const { app, gen } = appAndGeneration();
    await writeApplied(app, gen, {
      'compose.yaml': 'services:\n  web:\n    image: alpine:3.20\n',
      '.env': `A=${'x'.repeat(envInputs.ENV_INPUT_FILE_CAP_BYTES)}\n`,
    });

    const bundle = await envInputs.readAppliedDeliveryBundle(app, gen);

    expect(bundle.envInputs).toEqual([]);
    expect(bundle.problems).toEqual([{ path: '.env', kind: 'input_too_large' }]);
  });

  it('refuses a file that grows past the cap after its size was checked, reading no more than the cap', async () => {
    const { app, gen } = appAndGeneration();
    await writeApplied(app, gen, {
      'compose.yaml': 'services:\n  web:\n    image: alpine:3.20\n',
      '.env': `A=${'x'.repeat(envInputs.ENV_INPUT_FILE_CAP_BYTES * 2)}\n`,
    });
    // Every size check reports a small file, as if the file grew right after
    // it: the descriptor's stat (what the reader uses) and an lstat by path (so
    // a reader that sized the file by path would be fooled and fail this test).
    const small = <T extends { size: number }>(stat: T): T => Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, { size: 10 });
    const realLstat = fsPromises.lstat.bind(fsPromises);
    vi.spyOn(fsPromises, 'lstat').mockImplementation(async (target, opts) => {
      const stat = await realLstat(target, opts as never);
      return String(target).endsWith('.env') ? small(stat) : stat;
    });
    const realOpen = fsPromises.open.bind(fsPromises);
    vi.spyOn(fsPromises, 'open').mockImplementation(async (target, flags, mode) => {
      const handle = await realOpen(target, flags, mode);
      if (String(target).endsWith('.env')) {
        const realStat = handle.stat.bind(handle);
        handle.stat = (async (opts?: never) => small(await realStat(opts))) as typeof handle.stat;
      }
      return handle;
    });
    try {
      const bundle = await envInputs.readAppliedDeliveryBundle(app, gen);

      expect(bundle.envInputs).toEqual([]);
      expect(bundle.problems).toEqual([{ path: '.env', kind: 'input_too_large' }]);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('refuses env inputs whose total exceeds the total cap', async () => {
    const { app, gen } = appAndGeneration();
    const half = 'x'.repeat(envInputs.ENV_INPUT_FILE_CAP_BYTES - 16);
    await writeApplied(app, gen, {
      'compose.yaml': 'services:\n  a:\n    image: alpine\n    env_file: [a.env, b.env, c.env]\n',
      'a.env': `A=${half}\n`,
      'b.env': `B=${half}\n`,
      'c.env': `C=${half}\n`,
    });

    const bundle = await envInputs.readAppliedDeliveryBundle(app, gen);

    expect(bundle.problems.map((problem) => problem.kind)).toContain('input_too_large');
  });

  it('lists materialized files that are not environment inputs separately', async () => {
    const { app, gen } = appAndGeneration();
    await writeApplied(app, gen, {
      'compose.yaml': 'services:\n  web:\n    image: alpine:3.20\n',
      'config/app.yml': 'a: 1\n',
    });

    const bundle = await envInputs.readAppliedDeliveryBundle(app, gen);

    expect(bundle.otherInputs).toEqual(['config/app.yml']);
  });

  it('treats an env-role input the generation recorded as declared, missing or not', async () => {
    const { app, gen } = appAndGeneration({
      policy: 'allow_plaintext',
      inputs: [{ role: 'env', encryption: 'none', recipientIds: [], sourcePath: 'deploy/prod.env', materializedPath: 'deploy/prod.env' }],
      ready: true,
      requiredRecipients: [],
    });
    await writeApplied(app, gen, { 'compose.yaml': 'services:\n  web:\n    image: alpine:3.20\n' });

    const bundle = await envInputs.readAppliedDeliveryBundle(app, gen);

    expect(bundle.problems).toEqual([{ path: 'deploy/prod.env', kind: 'input_missing' }]);
  });
});

describe('a large applied directory', () => {
  it('still delivers the environment files and lists a bounded set of the rest', async () => {
    const { app, gen } = appAndGeneration();
    const dir = await writeApplied(app, gen, {
      'compose.yaml': 'services:\n  web:\n    image: alpine:3.20\n',
      '.env': 'A=1\n',
    });
    await fsPromises.mkdir(path.join(dir, 'data'), { recursive: true });
    for (let i = 0; i < envInputs.OTHER_INPUTS_LIST_LIMIT + 5; i += 1) {
      await fsPromises.writeFile(path.join(dir, 'data', `f${i}.txt`), 'x');
    }

    const bundle = await envInputs.readAppliedDeliveryBundle(app, gen);

    expect(bundle.envInputs.map((input) => input.path)).toEqual(['.env']);
    expect(bundle.otherInputs.length).toBe(envInputs.OTHER_INPUTS_LIST_LIMIT);
    expect(bundle.otherInputsTruncated).toBe(true);
  });
});

describe('envInputsDigest', () => {
  it('is order independent and null for an empty set', () => {
    const a = { path: '.env', sha256: 'a'.repeat(64) };
    const b = { path: 'x.env', sha256: 'b'.repeat(64) };
    expect(envInputs.envInputsDigest([])).toBeNull();
    expect(envInputs.envInputsDigest([a, b])).toBe(envInputs.envInputsDigest([b, a]));
    expect(envInputs.envInputsDigest([a])).not.toBe(envInputs.envInputsDigest([b]));
  });
});

describe('parseEnvInputsBody', () => {
  const file = (overrides: Record<string, unknown> = {}) => {
    const content = 'A=1\n';
    return {
      path: '.env',
      encryption: 'none',
      contentBase64: Buffer.from(content).toString('base64'),
      sha256: sha256(content),
      ...overrides,
    };
  };

  it('accepts a well-formed body', () => {
    const parsed = envInputs.parseEnvInputsBody({ contractVersion: 1, files: [file()] });
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.files).toEqual([{ path: '.env', encryption: 'none', content: Buffer.from('A=1\n'), sha256: sha256('A=1\n') }]);
    }
  });

  it.each([
    ['an absolute path', { path: '/etc/passwd' }],
    ['a parent segment', { path: '../x.env' }],
    ['a NUL byte', { path: 'a\0.env' }],
    ['the compose file', { path: 'compose.yaml' }],
    ['the Blueprint marker', { path: '.blueprint.json' }],
    ['a sha that does not match the bytes', { sha256: 'f'.repeat(64) }],
  ])('refuses %s', (_label, overrides) => {
    const parsed = envInputs.parseEnvInputsBody({ contractVersion: 1, files: [file(overrides)] });
    expect(parsed.ok).toBe(false);
  });

  it('refuses an unknown contract version', () => {
    expect(envInputs.parseEnvInputsBody({ contractVersion: 2, files: [file()] }).ok).toBe(false);
  });

  it('refuses a duplicate path', () => {
    expect(envInputs.parseEnvInputsBody({ contractVersion: 1, files: [file(), file()] }).ok).toBe(false);
  });

  it('refuses a file over the per-file cap', () => {
    const big = `A=${'x'.repeat(envInputs.ENV_INPUT_FILE_CAP_BYTES)}`;
    const parsed = envInputs.parseEnvInputsBody({
      contractVersion: 1,
      files: [file({ contentBase64: Buffer.from(big).toString('base64'), sha256: sha256(big) })],
    });
    expect(parsed.ok).toBe(false);
  });
});

describe('writing delivered environment files', () => {
  it('surfaces the write failure, not the undo failure, when putting files back also fails', async () => {
    const disk = new Map<string, Buffer>([['.env', Buffer.from('A=1\n')]]);
    const writeFailure = new Error('disk full');
    const fakeFs = {
      readRegularStackFile: async (_stack: string, rel: string) => {
        const bytes = disk.get(rel);
        return bytes ? { status: 'ok' as const, bytes } : { status: 'absent' as const };
      },
      writeStackFile: async (_stack: string, rel: string, content: string | Buffer) => {
        if (rel === 'second.env') throw writeFailure;
        if (disk.has('.env') && rel === '.env' && Buffer.from(content).toString() === 'A=1\n') throw new Error('undo cannot write');
        disk.set(rel, Buffer.from(content));
      },
      removeRegularStackFile: async () => undefined,
      removeDeliveredStackFile: async () => 'absent' as const,
    };
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const file = (rel: string, content: string) => ({
      path: rel, encryption: 'none' as const, content: Buffer.from(content), sha256: sha256(content),
    });

    await expect(envInputs.writeDeliveredEnvInputs(
      fakeFs as never,
      'stack',
      [file('.env', 'A=2\n'), file('second.env', 'B=1\n')],
      null,
    )).rejects.toBe(writeFailure);
    expect(logged.mock.calls.some((call) => String(call[0]).includes('Could not put back environment files'))).toBe(true);
    logged.mockRestore();
  });
});

describe('the write phase refuses a file that grew past the cap', () => {
  it('refuses before writing it, and puts back what it already wrote', async () => {
    const disk = new Map<string, Buffer>([['a.env', Buffer.from('A=orig\n')], ['b.env', Buffer.from('B=orig\n')]]);
    const written: string[] = [];
    const fakeFs = {
      readRegularStackFile: async (_stack: string, rel: string) => {
        // b.env grew after the apply's pre-check: only this read sees it too large.
        if (rel === 'b.env') return { status: 'too_large' as const, resolvedRel: rel };
        const bytes = disk.get(rel);
        return bytes ? { status: 'ok' as const, bytes, resolvedRel: rel } : { status: 'absent' as const, resolvedRel: rel };
      },
      writeStackFile: async (_stack: string, rel: string, content: string | Buffer) => {
        written.push(rel);
        disk.set(rel, Buffer.from(content));
      },
      removeRegularStackFile: async () => undefined,
      removeDeliveredStackFile: async () => 'absent' as const,
    };
    const file = (rel: string, content: string) => ({
      path: rel, encryption: 'none' as const, content: Buffer.from(content), sha256: sha256(content),
    });

    await expect(envInputs.writeDeliveredEnvInputs(
      fakeFs as never,
      'stack',
      [file('a.env', 'A=new\n'), file('b.env', 'B=new\n')],
      null,
    )).rejects.toBeInstanceOf(envInputs.EnvInputRestoreTooLargeError);

    expect(disk.get('a.env')?.toString()).toBe('A=orig\n');
    expect(disk.get('b.env')?.toString()).toBe('B=orig\n');
    expect(written.filter((rel) => rel === 'b.env')).toEqual([]);
  });
});

describe('undo after a failed write', () => {
  it('puts back every copy it can when one restore fails, and names the one that did not', async () => {
    const disk = new Map<string, Buffer>([['a.env', Buffer.from('A=orig\n')], ['b.env', Buffer.from('B=orig\n')]]);
    let restoringB = false;
    const fakeFs = {
      readRegularStackFile: async (_stack: string, rel: string) => {
        const bytes = disk.get(rel);
        return bytes ? { status: 'ok' as const, bytes, resolvedRel: rel } : { status: 'absent' as const, resolvedRel: rel };
      },
      writeStackFile: async (_stack: string, rel: string, content: string | Buffer) => {
        if (rel === 'c.env') { restoringB = true; throw new Error('disk full'); }
        if (rel === 'b.env' && restoringB) throw Object.assign(new Error('read-only'), { code: 'EROFS' });
        disk.set(rel, Buffer.from(content));
      },
      removeRegularStackFile: async () => undefined,
      removeDeliveredStackFile: async () => 'absent' as const,
    };
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const file = (rel: string, content: string) => ({
      path: rel, encryption: 'none' as const, content: Buffer.from(content), sha256: sha256(content),
    });

    await expect(envInputs.writeDeliveredEnvInputs(
      fakeFs as never,
      'stack',
      [file('a.env', 'A=new\n'), file('b.env', 'B=new\n'), file('c.env', 'C=new\n')],
      null,
    )).rejects.toThrow('disk full');

    expect(disk.get('a.env')?.toString()).toBe('A=orig\n');
    const lines = logged.mock.calls.map((call) => call.map(String).join(' '));
    expect(lines.some((line) => line.includes('Could not put back') && line.includes('b.env') && line.includes('EROFS'))).toBe(true);
    expect(lines.some((line) => line.includes('B=orig') || line.includes('B=new'))).toBe(false);
    logged.mockRestore();
  });
});

describe('the kept-file message', () => {
  it('says why the file was kept, and what clears the hold', async () => {
    const { keptEnvFileMessage } = await import('../services/gitops/envInputEvidence');
    expect(keptEnvFileMessage('.env', 'modified')).toMatch(/was edited on this node/);
    const notRegular = keptEnvFileMessage('.env', 'not_regular');
    expect(notRegular).toMatch(/is no longer a regular file/);
    expect(notRegular).not.toMatch(/edited/);
    expect(keptEnvFileMessage('../x.env', 'invalid_path')).toMatch(/not a plain stack-relative path, or no longer resolves inside the stack/);
    for (const reason of ['modified', 'not_regular', 'invalid_path'] as const) {
      expect(keptEnvFileMessage('.env', reason)).toMatch(/the rollout of the next commit you push to the source then clears this/);
    }
    // A change in Git can replace an edited file, not a link or a directory
    // at its path: that stops the next rollout before it writes anything.
    expect(keptEnvFileMessage('.env', 'modified')).toMatch(/Delete it on the node, or put the change in Git;/);
    expect(keptEnvFileMessage('.env', 'not_regular')).toMatch(/Delete it on the node; the rollout/);
    expect(keptEnvFileMessage('.env', 'not_regular')).not.toMatch(/Git;/);
  });
});

describe('envInputAbsence keeps every look inside the stack', () => {
  async function root(): Promise<{ base: string; stack: string }> {
    const base = await fsPromises.mkdtemp(path.join(tmpDir, 'absence-root-'));
    await fsPromises.mkdir(path.join(base, 'app', 'conf'), { recursive: true });
    await fsPromises.writeFile(path.join(base, 'app', '.env'), 'A=1\n');
    await fsPromises.writeFile(path.join(base, 'app', 'conf', 'app.env'), 'B=2\n');
    return { base, stack: path.join(base, 'app') };
  }

  it('refuses a stack name that leaves the compose root, without looking', async () => {
    const { envInputAbsence } = await import('../services/gitops/blueprintEnvInputs');
    const { base } = await root();
    const realpath = vi.spyOn(fsPromises, 'realpath');
    try {
      for (const name of ['..', '../app', '.', '', '/etc', path.join(path.dirname(base), 'elsewhere')]) {
        await expect(envInputAbsence(base, name, ['.env']), JSON.stringify(name)).rejects.toMatchObject({ code: 'INVALID_PATH' });
      }
      expect(realpath).not.toHaveBeenCalled();
    } finally {
      realpath.mockRestore();
    }
  });

  it('reads a file that leaves the stack, or sits under a link out of it, as not a regular file', async () => {
    const { envInputAbsence } = await import('../services/gitops/blueprintEnvInputs');
    const { base, stack } = await root();
    const outside = await fsPromises.mkdtemp(path.join(tmpDir, 'absence-outside-'));
    await fsPromises.writeFile(path.join(outside, 'x.env'), 'X=1\n');
    expect(await envInputAbsence(base, 'app', ['.env', 'conf/app.env'])).toBeNull();
    expect(await envInputAbsence(base, 'app', ['../x.env'])).toEqual({ path: '../x.env', state: 'not_regular' });
    expect(await envInputAbsence(base, 'app', ['conf/../../x.env'])).toEqual({ path: 'conf/../../x.env', state: 'not_regular' });
    // Its directory is inside the stack, but the name is the stack itself.
    expect(await envInputAbsence(base, 'app', ['conf/..'])).toEqual({ path: 'conf/..', state: 'not_regular' });

    await fsPromises.rm(path.join(stack, 'conf'), { recursive: true });
    await fsPromises.symlink(outside, path.join(stack, 'conf'));
    expect(await envInputAbsence(base, 'app', ['conf/x.env'])).toEqual({ path: 'conf/x.env', state: 'not_regular' });

    await fsPromises.symlink(path.join(stack, 'gone.env'), path.join(stack, 'dangling.env'));
    expect(await envInputAbsence(base, 'app', ['dangling.env'])).toEqual({ path: 'dangling.env', state: 'not_regular' });
    expect(await envInputAbsence(base, 'missing-stack', ['.env'])).toEqual({ path: '.env', state: 'absent' });
  });

  it('reads a directory replaced by a file, or a link loop on the path, as not a regular file rather than failing', async () => {
    const { envInputAbsence } = await import('../services/gitops/blueprintEnvInputs');
    const { base, stack } = await root();
    await fsPromises.rm(path.join(stack, 'conf'), { recursive: true });
    await fsPromises.writeFile(path.join(stack, 'conf'), 'not a directory\n');
    expect(await envInputAbsence(base, 'app', ['conf/app.env'])).toEqual({ path: 'conf/app.env', state: 'not_regular' });

    await fsPromises.rm(path.join(stack, 'conf'));
    await fsPromises.symlink(path.join(stack, 'loop'), path.join(stack, 'conf'));
    await fsPromises.symlink(path.join(stack, 'conf'), path.join(stack, 'loop'));
    expect(await envInputAbsence(base, 'app', ['conf/app.env'])).toEqual({ path: 'conf/app.env', state: 'not_regular' });
  });
});
