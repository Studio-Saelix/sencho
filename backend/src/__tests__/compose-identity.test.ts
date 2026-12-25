/**
 * Compose identity must be the one Compose itself computes, because a name this
 * reader gets wrong decides which Docker volumes, images, and networks a prune
 * may delete. These tests pin the three inputs that once diverged from Compose:
 * the project `.env` `COMPOSE_FILE` moves the project to, the boolean spelling
 * of `COMPOSE_DISABLE_ENV_FILE`, and the comma delimiter of `COMPOSE_ENV_FILES`.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';

const { fileArgsRef, envArgsRef } = vi.hoisted(() => ({
  fileArgsRef: { current: [] as string[] },
  envArgsRef: { current: [] as string[] },
}));

// The authored invocation is covered by its own tests; here it only supplies
// the flags under test. The env-file reader itself stays real.
vi.mock('../utils/authoredComposeArgs', () => ({
  authoredComposeFileArgs: () => fileArgsRef.current,
  authoredComposeEnvFileArgs: async () => envArgsRef.current,
}));

import { readComposeProjectIdentity } from '../services/composeIdentity';
import { ComposeEnvFiles } from '../utils/composeDotenv';

const TEST_STACK = 'case';
const COMPOSE = 'name: root-project\nservices:\n  web:\n    image: alpine\n';

let roots: string[] = [];

async function fixture(stack: string, files: Record<string, string>): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sencho-compose-identity-'));
  roots.push(dir);
  for (const [name, body] of Object.entries(files)) {
    const file = path.join(dir, stack, name);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, body, 'utf8');
  }
  return dir;
}

beforeEach(() => {
  fileArgsRef.current = [];
  envArgsRef.current = [];
  for (const name of [
    'COMPOSE_PROJECT_NAME',
    'COMPOSE_FILE',
    'COMPOSE_ENV_FILES',
    'COMPOSE_DISABLE_ENV_FILE',
    'COMPOSE_PATH_SEPARATOR',
  ]) {
    vi.stubEnv(name, undefined);
  }
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(roots.map((dir) => fs.rm(dir, { recursive: true, force: true })));
  roots = [];
});

describe('ComposeEnvFiles lower precedence', () => {
  it('adds only names an earlier file or the process environment left unset', () => {
    const files = new ComposeEnvFiles((name) => (name === 'PROCESS' ? 'from-process' : undefined));
    files.read('A=first\nB=from-first\n');
    files.readLowerPrecedence('A=override\nB=second\nC=${B}-suffix\nPROCESS=from-file\n');

    expect(files.lookup('A')).toBe('first');
    expect(files.lookup('B')).toBe('from-first');
    expect(files.lookup('C')).toBe('from-first-suffix');
    expect(files.lookup('PROCESS')).toBe('from-process');
  });

  it('lets the last assignment inside the lower file win for a new name', () => {
    const files = new ComposeEnvFiles(() => undefined);
    files.readLowerPrecedence('LATE=one\nLATE=two\n');

    expect(files.lookup('LATE')).toBe('two');
  });
});

describe('readComposeProjectIdentity - relocated project .env', () => {
  it('reads the .env of the directory COMPOSE_FILE selects', async () => {
    const dir = await fixture('relocated-env', {
      'compose.yaml': COMPOSE,
      '.env': 'COMPOSE_FILE=sub/compose.yaml\n',
      'sub/compose.yaml': COMPOSE,
      'sub/.env': 'COMPOSE_PROJECT_NAME=sub-project\n',
    });

    await expect(readComposeProjectIdentity('relocated-env', 1, dir))
      .resolves.toEqual({ project: 'sub-project', unknown: false });
  });

  it('keeps the stack .env value when the relocated .env names the same variable', async () => {
    const dir = await fixture('relocated-env', {
      'compose.yaml': COMPOSE,
      '.env': 'COMPOSE_FILE=sub/compose.yaml\nCOMPOSE_PROJECT_NAME=root-project\n',
      'sub/compose.yaml': COMPOSE,
      'sub/.env': 'COMPOSE_PROJECT_NAME=sub-project\n',
    });

    await expect(readComposeProjectIdentity('relocated-env', 1, dir))
      .resolves.toEqual({ project: 'root-project', unknown: false });
  });

  it('keeps the process environment above both env files', async () => {
    vi.stubEnv('COMPOSE_PROJECT_NAME', 'process-project');
    const dir = await fixture('relocated-env', {
      'compose.yaml': COMPOSE,
      '.env': 'COMPOSE_FILE=sub/compose.yaml\nCOMPOSE_PROJECT_NAME=root-project\n',
      'sub/compose.yaml': COMPOSE,
      'sub/.env': 'COMPOSE_PROJECT_NAME=sub-project\n',
    });

    await expect(readComposeProjectIdentity('relocated-env', 1, dir))
      .resolves.toEqual({ project: 'process-project', unknown: false });
  });

  it('does not read the relocated .env when an explicit --env-file selected the input', async () => {
    const dir = await fixture('relocated-env', {
      'compose.yaml': COMPOSE,
      '.env': 'COMPOSE_PROJECT_NAME=stack-project\n',
      'chosen.env': 'COMPOSE_FILE=sub/compose.yaml\n',
      'sub/compose.yaml': COMPOSE,
      'sub/.env': 'COMPOSE_PROJECT_NAME=sub-project\n',
    });
    envArgsRef.current = ['--env-file', 'chosen.env'];

    await expect(readComposeProjectIdentity('relocated-env', 1, dir))
      .resolves.toEqual({ project: 'root-project', unknown: false });
  });

  it('reports unknown when the relocated .env cannot be read', async () => {
    const dir = await fixture('relocated-env', {
      'compose.yaml': COMPOSE,
      '.env': 'COMPOSE_FILE=sub/compose.yaml\n',
      'sub/compose.yaml': COMPOSE,
    });
    // A directory where the .env should be is a read error, not a missing file.
    await fs.mkdir(path.join(dir, 'relocated-env', 'sub', '.env'));

    await expect(readComposeProjectIdentity('relocated-env', 1, dir))
      .resolves.toEqual({ project: null, unknown: true });
  });
});

describe('readComposeProjectIdentity - a stack folder that is a link', () => {
  const unnamed = COMPOSE.replace('name: root-project\n', '');

  // The names real Compose gives, with the stack folder as its working directory.
  it.each([
    ['its own file', {}, [], 'target'],
    ['a file next to the target', { COMPOSE_FILE: '../sibling/compose.yaml' }, [], 'sibling'],
    ['a --project-directory', {}, ['--project-directory', 'LINK', '-f', 'LINK/compose.yaml'], 'case'],
  ])('is named as Compose names it for %s', async (_label, env, args, project) => {
    const dir = await fixture('target', { 'compose.yaml': unnamed, '../sibling/compose.yaml': unnamed });
    const base = await fixture('x', { keep: '' });
    const link = path.join(base, TEST_STACK);
    await fs.symlink(path.join(dir, 'target'), link);
    for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
    fileArgsRef.current = args.map((arg) => arg.replace('LINK', link));

    await expect(readComposeProjectIdentity(TEST_STACK, 1, base)).resolves.toEqual({ project, unknown: false });
  });
});

describe('readComposeProjectIdentity - COMPOSE_DISABLE_ENV_FILE', () => {
  it.each(['false', '0', 'f', 'FALSE'])('keeps the project .env for %s, as Compose does', async (value) => {
    vi.stubEnv('COMPOSE_DISABLE_ENV_FILE', value);
    const dir = await fixture(TEST_STACK, {
      'compose.yaml': COMPOSE,
      '.env': 'COMPOSE_PROJECT_NAME=env-project\n',
    });

    await expect(readComposeProjectIdentity(TEST_STACK, 1, dir))
      .resolves.toEqual({ project: 'env-project', unknown: false });
  });

  it.each(['true', '1', 't', 'TRUE'])('skips the project .env for %s, as Compose does', async (value) => {
    vi.stubEnv('COMPOSE_DISABLE_ENV_FILE', value);
    const dir = await fixture(TEST_STACK, {
      'compose.yaml': COMPOSE,
      '.env': 'COMPOSE_PROJECT_NAME=env-project\n',
    });

    await expect(readComposeProjectIdentity(TEST_STACK, 1, dir))
      .resolves.toEqual({ project: 'root-project', unknown: false });
  });

  it.each(['', 'yes', 'enabled'])('reports unknown for a present %j, as Compose does', async (value) => {
    vi.stubEnv('COMPOSE_DISABLE_ENV_FILE', value);
    const dir = await fixture(TEST_STACK, {
      'compose.yaml': COMPOSE,
      '.env': 'COMPOSE_PROJECT_NAME=env-project\n',
    });

    await expect(readComposeProjectIdentity(TEST_STACK, 1, dir))
      .resolves.toEqual({ project: null, unknown: true });
  });

  it('does not validate the disable flag when --env-file selected the input', async () => {
    vi.stubEnv('COMPOSE_DISABLE_ENV_FILE', 'yes');
    envArgsRef.current = ['--env-file', 'chosen.env'];
    const dir = await fixture(TEST_STACK, {
      'compose.yaml': COMPOSE,
      'chosen.env': 'COMPOSE_PROJECT_NAME=chosen-project\n',
    });

    await expect(readComposeProjectIdentity(TEST_STACK, 1, dir))
      .resolves.toEqual({ project: 'chosen-project', unknown: false });
  });

  it('does not validate the disable flag when COMPOSE_ENV_FILES selected the input', async () => {
    vi.stubEnv('COMPOSE_DISABLE_ENV_FILE', 'yes');
    vi.stubEnv('COMPOSE_ENV_FILES', 'chosen.env');
    const dir = await fixture(TEST_STACK, {
      'compose.yaml': COMPOSE,
      'chosen.env': 'COMPOSE_PROJECT_NAME=chosen-project\n',
    });

    await expect(readComposeProjectIdentity(TEST_STACK, 1, dir))
      .resolves.toEqual({ project: 'chosen-project', unknown: false });
  });
});

describe('readComposeProjectIdentity - env file selection', () => {
  it('splits COMPOSE_ENV_FILES on commas, not the path separator', async () => {
    vi.stubEnv('COMPOSE_ENV_FILES', 'first.env,second.env');
    vi.stubEnv('COMPOSE_PATH_SEPARATOR', ';');
    const dir = await fixture(TEST_STACK, {
      'compose.yaml': COMPOSE,
      'first.env': 'COMPOSE_PROJECT_NAME=first-project\n',
      'second.env': 'COMPOSE_PROJECT_NAME=second-project\n',
    });

    await expect(readComposeProjectIdentity(TEST_STACK, 1, dir))
      .resolves.toEqual({ project: 'second-project', unknown: false });
  });

  it('keeps COMPOSE_FILE on the path separator', async () => {
    const dir = await fixture(TEST_STACK, {
      'compose.yaml': COMPOSE,
      '.env': 'COMPOSE_PATH_SEPARATOR=;\nCOMPOSE_FILE=a.yaml;b.yaml\n',
      'a.yaml': COMPOSE,
      'b.yaml': COMPOSE.replace('root-project', 'last-project'),
    });

    await expect(readComposeProjectIdentity(TEST_STACK, 1, dir))
      .resolves.toEqual({ project: 'last-project', unknown: false });
  });

  it.each(['a.yaml ', ' a.yaml'])('takes the COMPOSE_FILE name "%s" with its space', async (file) => {
    const dir = await fixture(TEST_STACK, {
      'compose.yaml': COMPOSE,
      '.env': `COMPOSE_FILE="${file}"\n`,
      'a.yaml': COMPOSE,
      [file]: COMPOSE.replace('root-project', 'spaced-project'),
    });

    await expect(readComposeProjectIdentity(TEST_STACK, 1, dir))
      .resolves.toEqual({ project: 'spaced-project', unknown: false });
  });

  it('reports unknown when a listed COMPOSE_ENV_FILES entry is missing', async () => {
    vi.stubEnv('COMPOSE_ENV_FILES', 'first.env,missing.env');
    const dir = await fixture(TEST_STACK, {
      'compose.yaml': COMPOSE,
      'first.env': 'COMPOSE_PROJECT_NAME=first-project\n',
    });

    await expect(readComposeProjectIdentity(TEST_STACK, 1, dir))
      .resolves.toEqual({ project: null, unknown: true });
  });

  it('reads no folder outside the compose folder, however the stack is named', async () => {
    const dir = await fixture(TEST_STACK, { 'compose.yaml': COMPOSE });
    const elsewhere = await fixture('outside', { 'compose.yaml': COMPOSE });

    for (const stack of [path.join('..', path.basename(elsewhere), 'outside'), '..', '.']) {
      await expect(readComposeProjectIdentity(stack, 1, dir), stack)
        .resolves.toEqual({ project: null, unknown: true });
    }
  });
});
