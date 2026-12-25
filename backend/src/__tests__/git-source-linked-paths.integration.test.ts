/**
 * Path handling for a Git source whose repository commits symbolic links,
 * through the real flow: a real git server, a real clone, and the create and
 * pull operations. Only `docker compose config` is stubbed.
 *
 * A generation contains files of the cloned revision. A folder link that stays
 * inside the repository is followed; a path through one that leaves it is
 * refused with a message that depends only on the repository.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { cleanupTestDb, setupTestDb } from './helpers/setupTestDb';
import { buildBareRepo, commitToBareRepo, serveRepo } from './__helpers__/gitFixture';
import { requireGitBinary } from './__helpers__/externalDeps';

const CA_PEM = fs.readFileSync(path.resolve(__dirname, '..', '..', '..', 'e2e', 'fixtures', 'git-ca.pem'), 'utf8');
const OTHER_VALUE = 'OTHER_FOLDER_VALUE';

/** One committed tree: file contents, and link targets with OTHER and RELATIVE standing for the folder next to the clone. */
interface Tree {
    files?: Record<string, string>;
    links?: Record<string, string>;
}

const ENV_FILE_COMPOSE = (file: string) => `services:\n  web:\n    image: nginx\n    env_file: ${file}\n`;

describe.skipIf(process.platform === 'win32' || !requireGitBinary())('Git source paths through committed links (real git)', () => {
    let tmpDir: string;
    let otherDir: string;
    let GitSourceService: typeof import('../services/GitSourceService').GitSourceService;
    const closers: Array<() => void> = [];
    const dirs: string[] = [];
    let counter = 0;

    beforeAll(async () => {
        tmpDir = await setupTestDb();
        ({ GitSourceService } = await import('../services/GitSourceService'));
        vi.spyOn(
            GitSourceService.getInstance() as unknown as { runDockerCompose: () => Promise<{ code: number; stdout: string; stderr: string }> },
            'runDockerCompose',
        ).mockResolvedValue({ code: 0, stdout: '', stderr: '' });
        otherDir = fs.mkdtempSync(path.join(os.tmpdir(), 'linked-paths-other-'));
        dirs.push(otherDir);
        const write = (rel: string, content: string) => {
            fs.mkdirSync(path.dirname(path.join(otherDir, rel)), { recursive: true });
            fs.writeFileSync(path.join(otherDir, rel), content);
        };
        write('app.env', `VALUE=${OTHER_VALUE}\n`);
        write('.env', `VALUE=${OTHER_VALUE}\n`);
        write('sub/app.env', `VALUE=${OTHER_VALUE}\n`);
        write('part.yaml', `services:\n  part:\n    image: ${OTHER_VALUE.toLowerCase()}\n`);
        write('compose.yaml', `services:\n  web:\n    image: ${OTHER_VALUE.toLowerCase()}\n`);
        write('Dockerfile', `FROM scratch\n# ${OTHER_VALUE}\n`);
        write('app/Dockerfile', `FROM scratch\n# ${OTHER_VALUE}\n`);
        write('ignore', '*.txt\n');
    });

    afterEach(() => {
        for (const close of closers.splice(0)) close();
    });

    afterAll(() => {
        for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
        cleanupTestDb(tmpDir);
    });

    /** Write a tree into a checkout; its links name `otherDir`. */
    function applyTree(dir: string, tree: Tree): void {
        for (const [rel, content] of Object.entries(tree.files ?? {})) {
            fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
            fs.writeFileSync(path.join(dir, rel), content);
        }
        for (const [rel, to] of Object.entries(tree.links ?? {})) {
            fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
            fs.symlinkSync(to.replace('OTHER', otherDir).replace('RELATIVE', `../../${path.basename(otherDir)}`), path.join(dir, rel));
        }
    }

    async function serveTree(tree: Tree): Promise<{ url: string; bareDir: string }> {
        const bareDir = buildBareRepo({ srcPrefix: 'linked-paths-src-', barePrefix: 'linked-paths-bare-' });
        dirs.push(path.dirname(bareDir));
        commitToBareRepo(bareDir, (dir) => {
            fs.writeFileSync(path.join(dir, 'README.md'), 'fixture\n');
            applyTree(dir, tree);
        });
        const served = await serveRepo(bareDir);
        closers.push(served.close);
        return { url: served.url, bareDir };
    }

    interface SourceOptions { composePaths?: string[]; contextDir?: string | null; envPath?: string | null }

    function createStack(stackName: string, repoUrl: string, opts: SourceOptions = {}) {
        return GitSourceService.getInstance().createStackFromGit({
            stackName,
            repoUrl,
            branch: 'main',
            composePaths: opts.composePaths ?? ['compose.yaml'],
            contextDir: opts.contextDir ?? null,
            syncEnv: Boolean(opts.envPath),
            envPath: opts.envPath ?? null,
            authType: 'none',
            token: null,
            caBundle: CA_PEM,
            autoApplyOnWebhook: false,
            autoDeployOnApply: false,
        });
    }

    /** Every file under the managed area and the stack directory of one stack. */
    function storedFiles(stackName: string): Record<string, string> {
        const out: Record<string, string> = {};
        const walk = (dir: string): void => {
            if (!fs.existsSync(dir)) return;
            for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
                const abs = path.join(dir, entry.name);
                if (entry.isDirectory()) walk(abs);
                else out[path.relative(tmpDir, abs)] = fs.readFileSync(abs, 'utf8');
            }
        };
        const managed = path.join(tmpDir, 'git-managed');
        if (fs.existsSync(managed)) for (const node of fs.readdirSync(managed)) walk(path.join(managed, node, stackName));
        walk(path.join(tmpDir, 'compose', stackName));
        return out;
    }

    async function refusalFor(tree: Tree, opts: SourceOptions = {}): Promise<string> {
        const stackName = `linked-${++counter}`;
        const { url } = await serveTree(tree);
        const outcome = await createStack(stackName, url, opts).then(() => null, (e: unknown) => e);
        const stored = Object.values(storedFiles(stackName)).join('\n').toUpperCase();
        expect(stored).not.toContain(OTHER_VALUE);
        expect(outcome).toBeInstanceOf(Error);
        return (outcome as Error).message;
    }

    const refused: Array<{ name: string; tree: Tree; opts?: SourceOptions; expected?: string }> = [
        {
            name: 'an env_file through a linked folder',
            tree: { files: { 'compose.yaml': ENV_FILE_COMPOSE('settings/app.env') }, links: { settings: 'OTHER' } },
        },
        {
            name: 'an env_file through a link nested below a real folder',
            tree: { files: { 'compose.yaml': ENV_FILE_COMPOSE('conf/live/sub/app.env'), 'conf/keep': '' }, links: { 'conf/live': 'OTHER' } },
        },
        {
            name: 'an env_file through a chain of links',
            tree: { files: { 'compose.yaml': ENV_FILE_COMPOSE('one/app.env') }, links: { one: 'nested/two', 'nested/two': '../three', three: 'OTHER' } },
        },
        {
            name: 'an env_file through a relative link that points outside the repository',
            tree: { files: { 'compose.yaml': ENV_FILE_COMPOSE('settings/app.env') }, links: { settings: 'RELATIVE' } },
        },
        {
            name: 'an optional env_file through a linked folder',
            tree: {
                files: { 'compose.yaml': 'services:\n  web:\n    image: nginx\n    env_file:\n      - path: settings/app.env\n        required: false\n' },
                links: { settings: 'OTHER' },
            },
        },
        {
            name: 'a label_file through a linked folder',
            tree: { files: { 'compose.yaml': 'services:\n  web:\n    image: nginx\n    label_file: settings/app.env\n' }, links: { settings: 'OTHER' } },
        },
        {
            name: 'a config file through a linked folder',
            tree: { files: { 'compose.yaml': 'services:\n  web:\n    image: nginx\n    configs: [c]\nconfigs:\n  c:\n    file: settings/app.env\n' }, links: { settings: 'OTHER' } },
        },
        {
            name: 'a secret file through a linked folder',
            tree: { files: { 'compose.yaml': 'services:\n  web:\n    image: nginx\n    secrets: [s]\nsecrets:\n  s:\n    file: settings/app.env\n' }, links: { settings: 'OTHER' } },
        },
        {
            name: 'an include through a linked folder',
            tree: { files: { 'compose.yaml': 'include:\n  - parts/part.yaml\nservices:\n  web:\n    image: nginx\n' }, links: { parts: 'OTHER' } },
        },
        {
            name: 'an env_file of an include through a linked folder',
            tree: {
                files: { 'compose.yaml': 'include:\n  - path: part.yaml\n    env_file: settings/app.env\n', 'part.yaml': 'services:\n  part:\n    image: nginx\n' },
                links: { settings: 'OTHER' },
            },
            expected: '[redacted] goes through a symbolic link that leaves the repository (include env_file in compose.yaml)',
        },
        {
            name: 'an include path through a linked folder that ends in a slash',
            tree: { files: { 'compose.yaml': 'include:\n  - parts/part.yaml/\nservices:\n  web:\n    image: nginx\n' }, links: { parts: 'OTHER' } },
            expected: 'include path parts/part.yaml/ in compose.yaml does not end in a file name',
        },
        {
            name: 'an include path that is a linked folder and ends in a slash',
            tree: { files: { 'compose.yaml': 'include:\n  - parts/\nservices:\n  web:\n    image: nginx\n' }, links: { parts: 'OTHER' } },
            expected: 'include path parts/ in compose.yaml does not end in a file name',
        },
        {
            name: 'an include that is itself a link',
            tree: { files: { 'compose.yaml': 'include:\n  - part.yaml\nservices:\n  web:\n    image: nginx\n' }, links: { 'part.yaml': 'OTHER/part.yaml' } },
            expected: 'part.yaml is a symbolic link',
        },
        {
            name: 'an extends file through a linked folder',
            tree: { files: { 'compose.yaml': 'services:\n  web:\n    extends:\n      file: parts/part.yaml\n      service: part\n' }, links: { parts: 'OTHER' } },
        },
        {
            name: 'a build context through a linked folder',
            tree: { files: { 'compose.yaml': 'services:\n  web:\n    build: vendor/app\n' }, links: { vendor: 'OTHER' } },
        },
        {
            name: 'a build context that is itself a link',
            tree: { files: { 'compose.yaml': 'services:\n  web:\n    build: vendor\n' }, links: { vendor: 'OTHER/app' } },
            expected: 'Build context vendor is a symbolic link',
        },
        {
            name: 'an additional build context through a linked folder',
            tree: {
                files: {
                    'compose.yaml': 'services:\n  web:\n    build:\n      context: web\n      additional_contexts:\n        shared: vendor/app\n',
                    'web/Dockerfile': 'FROM scratch\n',
                },
                links: { vendor: 'OTHER' },
            },
        },
        {
            name: 'a Dockerfile outside its context through a linked folder',
            tree: {
                files: { 'compose.yaml': 'services:\n  web:\n    build:\n      context: web\n      dockerfile: ../docker/Dockerfile\n', 'web/index.js': '' },
                links: { docker: 'OTHER' },
            },
        },
        {
            name: 'an ignore file that is a link',
            tree: {
                files: { 'compose.yaml': 'services:\n  web:\n    build: web\n', 'web/Dockerfile': 'FROM scratch\n', 'web/a.txt': 'a\n' },
                links: { 'web/.dockerignore': 'OTHER/ignore' },
            },
            expected: 'Docker ignore file web/.dockerignore goes through a symbolic link',
        },
        {
            name: 'a Dockerfile-specific ignore file that is a link',
            tree: {
                files: { 'compose.yaml': 'services:\n  web:\n    build:\n      context: web\n      dockerfile: Dockerfile\n', 'web/Dockerfile': 'FROM scratch\n' },
                links: { 'web/Dockerfile.dockerignore': 'OTHER/ignore' },
            },
            expected: 'Docker ignore file web/Dockerfile.dockerignore goes through a symbolic link',
        },
        {
            name: 'a compose file whose own folder is a link',
            tree: { links: { deploy: 'OTHER' } },
            opts: { composePaths: ['deploy/compose.yaml'] },
        },
        {
            name: 'an additional compose file through a linked folder',
            tree: { links: { deploy: 'OTHER' } },
            opts: { composePaths: ['compose.yaml', 'deploy/part.yaml'] },
        },
        {
            name: 'a Project directory that is a link',
            tree: { links: { project: 'OTHER' } },
            opts: { contextDir: 'project' },
        },
        {
            name: 'a project .env that is a link',
            tree: { links: { '.env': 'OTHER/.env' } },
            expected: '[redacted] is a symbolic link (project .env)',
        },
        {
            name: 'a synced env file through a linked folder',
            tree: { links: { settings: 'OTHER' } },
            opts: { envPath: 'settings/app.env' },
        },
    ];

    it.each(refused)('refuses $name', async ({ tree, opts, expected }) => {
        const message = await refusalFor(tree, opts);
        expect(message).toContain(expected ?? 'goes through a symbolic link that leaves the repository');
        expect(message).not.toContain(otherDir);
    });

    it('names the declaration when the path itself is redacted', async () => {
        expect(await refusalFor(refused[0].tree)).toBe(
            'Cannot materialize the complete project: [redacted] goes through a symbolic link that leaves the repository (env_file in compose.yaml)',
        );
    });

    it('keeps following folder links that stay inside the repository', async () => {
        const { url } = await serveTree({
            files: {
                'real/app.env': 'VALUE=inside\n',
                'real/part.yaml': 'services:\n  part:\n    image: redis\n',
                'real/web/Dockerfile': 'FROM scratch\n',
                'real/web/run.sh': '#!/bin/sh\n',
                'real/.env': 'PROJECT=inside\n',
                'real/compose.yaml': 'include:\n  - ../alias/part.yaml\nservices:\n  web:\n    build: ../alias/web\n    env_file: ../chain/app.env\n',
            },
            links: { alias: 'real', chain: 'nested/again', 'nested/again': '../alias' },
        });
        await createStack('linked-inside', url, { composePaths: ['alias/compose.yaml'], contextDir: 'alias' });
        const stored = storedFiles('linked-inside');
        const stackFile = (rel: string) => stored[path.join('compose', 'linked-inside', rel)];
        expect(stackFile('compose.yaml')).toContain('../chain/app.env');
        expect(stackFile('chain/app.env')).toBe('VALUE=inside\n');
        expect(stackFile('alias/part.yaml')).toContain('redis');
        expect(stackFile('alias/web/Dockerfile')).toBe('FROM scratch\n');
        expect(stackFile('alias/.env')).toBe('PROJECT=inside\n');
    });

    it('refuses a pull that adds a linked folder and leaves the applied generation as it was', async () => {
        const { url, bareDir } = await serveTree({
            files: { 'compose.yaml': ENV_FILE_COMPOSE('settings/app.env'), 'settings/app.env': 'VALUE=inside\n' },
        });
        await createStack('linked-pull', url);
        const before = storedFiles('linked-pull');
        commitToBareRepo(bareDir, (dir) => {
            fs.rmSync(path.join(dir, 'settings'), { recursive: true });
            fs.symlinkSync(otherDir, path.join(dir, 'settings'));
        });
        await expect(GitSourceService.getInstance().pull('linked-pull')).rejects.toThrow(/symbolic link/);
        expect(storedFiles('linked-pull')).toEqual(before);
    });

    // Only the ignore file that applies to the outer context leaves the inner one out.
    it.each([
        ['one ignore file', {}],
        ['a second ignore file that does not apply', { 'Dockerfile.dockerignore': 'node_modules\n' }],
    ])('keeps a manifest that later pulls and a recovery capture can read when one build context holds another: %s', async (_name, extra) => {
        const { GitProjectManifestService } = await import('../services/GitProjectManifestService');
        const { StackUpdateRecoveryService } = await import('../services/StackUpdateRecoveryService');
        const { resolveRollbackInventory } = await import('../services/rollbackInventory');
        const stackName = `linked-nested-${++counter}`;
        const { url, bareDir } = await serveTree({
            files: {
                'compose.yaml': 'services:\n  api:\n    build: .\n  web:\n    build: web\n',
                Dockerfile: 'FROM scratch\n', 'src/main.txt': 'v1\n', '.dockerignore': 'web\n',
                'web/Dockerfile': 'FROM scratch\n', 'web/index.html': 'w\n', ...extra,
            },
        });
        await createStack(stackName, url);
        // An apply captures a recovery point first, which asks Docker for the containers.
        // The part of it that reads the manifest runs below.
        const recovery = StackUpdateRecoveryService.getInstance();
        const capture = vi.spyOn(recovery, 'captureCandidate').mockResolvedValue({ id: '' } as Awaited<ReturnType<typeof recovery.captureCandidate>>);
        const ownedFiles = async () => {
            const manifest = await GitProjectManifestService.getInstance().readManifest(stackName, url, 'main');
            if (manifest === null || 'corrupt' in manifest) throw new Error(`expected a manifest, got ${JSON.stringify(manifest)}`);
            return manifest.buildContexts.flatMap((c) => (c.files ?? []).map((f) => path.posix.join(c.repoPath, f.path))).sort();
        };
        const expected = ['.dockerignore', 'Dockerfile', ...Object.keys(extra), 'README.md', 'src/main.txt', 'web/Dockerfile', 'web/index.html'].sort();
        expect(await ownedFiles()).toEqual(expected);
        for (const version of ['v2', 'v3']) {
            commitToBareRepo(bareDir, (dir) => fs.writeFileSync(path.join(dir, 'src', 'main.txt'), `${version}\n`));
            const { commitSha } = await GitSourceService.getInstance().pull(stackName);
            await GitSourceService.getInstance().apply(stackName, commitSha, { requirePlanFingerprint: false, deploy: false });
            expect(await ownedFiles()).toEqual(expected);
            expect(storedFiles(stackName)[path.join('compose', stackName, 'src/main.txt')]).toBe(`${version}\n`);
            const inventory = await resolveRollbackInventory(1, stackName);
            expect(inventory.coverageRefusal).toBeNull();
            expect(inventory.git?.commitSha).toBe(commitSha);
        }
        capture.mockRestore();
    });

    it.each(['env file', 'build context'])('rechecks paths at copy time when a folder has changed type (%s)', async (shape) => {
        const { GitProjectManifestService } = await import('../services/GitProjectManifestService');
        const manifest = GitProjectManifestService.getInstance();
        const original = manifest.buildCandidate.bind(manifest);
        const spy = vi.spyOn(manifest, 'buildCandidate').mockImplementation(async (...args) => {
            const settings = path.join(args[2], 'settings');
            fs.rmSync(settings, { recursive: true });
            fs.symlinkSync(otherDir, settings);
            return original(...args);
        });
        const stackName = `linked-swap-${shape.replace(' ', '-')}`;
        try {
            const { url } = await serveTree(shape === 'env file'
                ? { files: { 'compose.yaml': ENV_FILE_COMPOSE('settings/app.env'), 'settings/app.env': 'VALUE=inside\n' } }
                : { files: { 'compose.yaml': 'services:\n  web:\n    build: settings\n', 'settings/Dockerfile': 'FROM scratch\n' } });
            await expect(createStack(stackName, url)).rejects.toThrow(/Not a regular file of the repository/);
            expect(spy).toHaveBeenCalled();
            expect(Object.values(storedFiles(stackName)).join('\n')).not.toContain(OTHER_VALUE);
        } finally {
            spy.mockRestore();
        }
    });
});
