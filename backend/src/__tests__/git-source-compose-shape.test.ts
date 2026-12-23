/**
 * Compose file shape checks for a Git source, through the create, pull and
 * apply operations. The transport is a stub that writes the committed bytes,
 * and `docker compose config` is stubbed; everything between them is real.
 */
import { promises as fsp } from 'fs';
import path from 'path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanupTestDb, setupTestDb } from './helpers/setupTestDb';

const { mockFetchAtCommit, mockResolveRef } = vi.hoisted(() => ({
    mockFetchAtCommit: vi.fn(),
    mockResolveRef: vi.fn(),
}));

vi.mock('../services/git/nativeGitTransport', () => ({
    nativeGitTransport: {
        resolveRef: mockResolveRef,
        fetchAtCommit: mockFetchAtCommit,
    },
    verifyFastForward: async () => true,
}));

type Tree = Record<string, string | Buffer>;

const WEB = 'services:\n  web:\n    image: nginx\n';
const utf16le = (text: string) => Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')]);
const utf16be = (text: string) => utf16le(text).swap16();
const extendsFile = (file: string) => `services:\n  web:\n    extends:\n      file: ${file}\n      service: part\n`;

describe('Git source compose file shape', () => {
    let tmpDir: string;
    let GitSourceService: typeof import('../services/GitSourceService').GitSourceService;
    let ComposeInputDiscoveryService: typeof import('../services/ComposeInputDiscoveryService').ComposeInputDiscoveryService;
    let NodeRegistry: typeof import('../services/NodeRegistry').NodeRegistry;
    let DatabaseService: typeof import('../services/DatabaseService').DatabaseService;
    let expansionGuard: typeof import('../helpers/composeExpansionGuard');
    let counter = 0;

    beforeAll(async () => {
        tmpDir = await setupTestDb();
        ({ GitSourceService } = await import('../services/GitSourceService'));
        ({ ComposeInputDiscoveryService } = await import('../services/ComposeInputDiscoveryService'));
        ({ NodeRegistry } = await import('../services/NodeRegistry'));
        ({ DatabaseService } = await import('../services/DatabaseService'));
        expansionGuard = await import('../helpers/composeExpansionGuard');
    });

    beforeEach(() => {
        vi.spyOn(
            GitSourceService.getInstance() as unknown as { runDockerCompose: () => Promise<{ code: number; stdout: string; stderr: string }> },
            'runDockerCompose',
        ).mockResolvedValue({ code: 0, stdout: '', stderr: '' });
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    afterAll(() => {
        cleanupTestDb(tmpDir);
    });

    /** Serve one committed tree as the tip of the branch. */
    function commit(tree: Tree): string {
        const sha = (++counter).toString(16).padStart(40, '0');
        mockResolveRef.mockResolvedValue({ commitSha: sha, kind: 'branch', ref: 'main' });
        mockFetchAtCommit.mockImplementation(async (req: { workspaceRoot: string }) => {
            const dir = path.join(req.workspaceRoot, 'repo');
            for (const [rel, content] of Object.entries(tree)) {
                await fsp.mkdir(path.dirname(path.join(dir, rel)), { recursive: true });
                await fsp.writeFile(path.join(dir, rel), content);
            }
            return { commitSha: sha, dir };
        });
        return sha;
    }

    function create(stackName: string, opts: { composePaths?: string[]; contextDir?: string } = {}) {
        return GitSourceService.getInstance().createStackFromGit({
            stackName,
            repoUrl: 'https://github.com/example/repo.git',
            branch: 'main',
            composePaths: opts.composePaths ?? ['compose.yaml'],
            contextDir: opts.contextDir ?? null,
            syncEnv: false,
            envPath: null,
            authType: 'none',
            token: null,
            autoApplyOnWebhook: false,
            autoDeployOnApply: false,
        });
    }

    const refused: Array<{ name: string; tree: Tree; message: RegExp; opts?: Parameters<typeof create>[1] }> = [
        { name: 'a UTF-16 little-endian compose file', tree: { 'compose.yaml': utf16le(WEB) }, message: /compose\.yaml is not UTF-8 text/ },
        { name: 'a UTF-16 big-endian compose file', tree: { 'compose.yaml': utf16be(WEB) }, message: /compose\.yaml is not UTF-8 text/ },
        {
            name: 'a UTF-16 override file',
            tree: { 'compose.yaml': WEB, 'compose.override.yaml': utf16le(WEB) },
            message: /compose\.override\.yaml is not UTF-8 text/,
        },
        {
            name: 'a UTF-16 included file',
            tree: { 'compose.yaml': `include: [part.yaml]\n${WEB}`, 'part.yaml': utf16le(WEB) },
            message: /part\.yaml is not UTF-8 text/,
        },
        {
            name: 'a UTF-16 additional file',
            tree: { 'compose.yaml': WEB, 'extra.yaml': utf16le(WEB) },
            opts: { composePaths: ['compose.yaml', 'extra.yaml'] },
            message: /extra\.yaml is not UTF-8 text/,
        },
        { name: 'a compose file that is a list', tree: { 'compose.yaml': '- web\n' }, message: /compose\.yaml must contain a YAML mapping/ },
        { name: 'a compose file that is plain text', tree: { 'compose.yaml': 'web\n' }, message: /compose\.yaml must contain a YAML mapping/ },
        { name: 'an extends file that is not text', tree: { 'compose.yaml': extendsFile('true') }, message: /extends\.file in compose\.yaml must be text/ },
        {
            name: 'a key with a tag that is not on the list',
            tree: { 'compose.yaml': `!<tag:yaml.org,2002:bin%61ry> ${Buffer.from('include').toString('base64')}: [part.yaml]\n${WEB}` },
            message: /compose\.yaml uses the YAML tag !!bin%61ry/,
        },
        {
            name: 'a reset beside a merge key',
            tree: { 'compose.yaml': 'x-a: &a { extends: { file: part.yaml, service: part } }\nservices:\n  web:\n    <<: *a\n    image: nginx\n    extends: !reset {}\n' },
            message: /compose\.yaml uses !reset in a mapping that also has a merge key/,
        },
        {
            name: 'a reset inside include',
            tree: { 'compose.yaml': `include: [{ path: s/part.yaml, project_directory: !reset d }]\n${WEB}`, 's/part.yaml': 'services: {}\n' },
            message: /compose\.yaml uses the YAML tag !reset inside include/,
        },
        {
            name: 'an include key that is not on the list',
            tree: { 'compose.yaml': `include: [{ path: s/part.yaml, Project_Directory: d }]\n${WEB}`, 's/part.yaml': 'services: {}\n' },
            message: /compose\.yaml has a key inside include other than path/,
        },
        {
            name: 'an unquoted number as include project_directory',
            tree: { 'compose.yaml': `include: [{ path: s/part.yaml, project_directory: 010 }]\n${WEB}`, 's/part.yaml': 'services: {}\n' },
            message: /compose\.yaml has an include project_directory that must be in quotes/,
        },
        ...['/dev/zero', '../shared.env', 'https://example.com/../../../shared.env', '"${DIR}/shared.env"'].map((env) => ({
            name: `the include env_file ${env}`,
            tree: { 'compose.yaml': `include: [{ path: part.yaml, env_file: ${env} }]\n${WEB}`, 'part.yaml': 'services: {}\n' },
            message: /include env_file in compose\.yaml (is outside the project|names a remote location|holds a \$)/,
        })),
        {
            name: 'an include path that ends in a slash',
            tree: { 'compose.yaml': `include: [part.yaml/]\n${WEB}`, 'part.yaml': 'services: {}\n' },
            message: /include path part\.yaml\/ in compose\.yaml does not end in a file name/,
        },
        {
            name: 'an include path that holds $',
            tree: { 'compose.yaml': `include: [pa$$rt.yaml]\n${WEB}`, 'pa$$rt.yaml': WEB },
            message: /include path pa\$\$rt\.yaml in compose\.yaml holds a \$/,
        },
        {
            name: 'an extends file that holds $',
            tree: { 'compose.yaml': extendsFile('$\u017fub.yaml'), '$\u017fub.yaml': 'services:\n  part: { image: nginx }\n', '.env': 'SUB=part\n' },
            message: /extends path \$\u017fub\.yaml in compose\.yaml holds a \$/,
        },
        {
            name: 'an include path with a backslash',
            tree: { 'compose.yaml': `include: ['s\\part.yaml']\n${WEB}`, 's/part.yaml': 'services: {}\n' },
            message: /include path s\\part\.yaml in compose\.yaml holds a backslash/,
        },
        {
            name: 'an include path that is not a repository path',
            tree: { 'compose.yaml': `include: [github.com/example/part.yaml]\n${WEB}`, 'github.com/example/part.yaml': 'services: {}\n' },
            message: /include path github\.com\/example\/part\.yaml in compose\.yaml names a remote location/,
        },
        {
            name: 'an .env that sets COMPOSE_FILE',
            tree: { 'compose.yaml': WEB, 'other.yaml': WEB, '.env': 'TAG=1\nexport COMPOSE_FILE=other.yaml\n' },
            message: /\.env sets COMPOSE_FILE; remove it and list the compose files in the Git source/,
        },
        {
            name: 'an include of a missing file',
            tree: { 'compose.yaml': `# web\rinclude: [part.yaml]\n${WEB}` },
            message: /part\.yaml/,
        },
        {
            name: 'an include project_directory outside the project',
            tree: { 'dep/compose.yaml': `include:\n  - path: part.yaml\n    project_directory: /srv/shared\n${WEB}`, 'dep/part.yaml': 'services: {}\n' },
            opts: { composePaths: ['dep/compose.yaml'], contextDir: 'dep' },
            message: /project_directory \/srv\/shared in dep\/compose\.yaml escapes its base/,
        },
    ];

    it.each(refused)('refuses to create a stack from $name', async ({ tree, message, opts }) => {
        commit(tree);
        const stackName = `shape-${counter}`;
        await expect(create(stackName, opts)).rejects.toThrow(message);
        await expect(fsp.access(path.join(process.env.COMPOSE_DIR!, stackName))).rejects.toThrow();
    });

    // Four parts, so that each one stays well inside the test timeout.
    it.each([0, 1, 2, 3])('refuses the same files on a pull and keeps the applied files, part %i', async (part) => {
        commit({ 'compose.yaml': WEB });
        await create(`shape-pull-${part}`);
        const live = path.join(process.env.COMPOSE_DIR!, `shape-pull-${part}`, 'compose.yaml');
        for (const { tree, message } of refused.filter((c) => !c.opts).filter((_, i) => i % 4 === part)) {
            commit(tree);
            const error = await GitSourceService.getInstance().pull(`shape-pull-${part}`)
                .then((result) => result.validation.error, (e: Error) => e.message);
            expect(error).toMatch(message);
        }
        expect(await fsp.readFile(live, 'utf8')).toBe(WEB);
    });

    it('names an included file that is not UTF-8 once', async () => {
        commit({ 'compose.yaml': `include: [part.yaml]\n${WEB}`, 'part.yaml': utf16le(WEB) });
        await expect(create(`shape-${counter}`)).rejects.toThrow(
            /^Cannot materialize the complete project: Compose file part\.yaml is not UTF-8 text; save it as UTF-8$/,
        );
    });

    it.each(['https://token@example.com/$X.yaml', 'token@example.com:$X.yaml'])('does not repeat the include path %s', async (file) => {
        commit({ 'compose.yaml': `include: ['${file}']\n${WEB}` });
        const error = await create(`shape-${counter}`).then(() => '', (e: Error) => e.message);
        expect(error).toMatch(/include path in compose\.yaml holds a \$/);
        expect(error).not.toContain('token');
    });

    it.each<{ name: string; tree: Tree; opts: Parameters<typeof create>[1] }>([
        { name: 'a commented COMPOSE_FILE', tree: { 'compose.yaml': WEB, '.env': '# COMPOSE_FILE=other.yaml\nTAG=1\n' }, opts: {} },
        {
            name: 'COMPOSE_FILE beside a list of compose files',
            tree: { 'compose.yaml': WEB, 'extra.yaml': WEB, '.env': 'COMPOSE_FILE=other.yaml\n' },
            opts: { composePaths: ['compose.yaml', 'extra.yaml'] },
        },
    ])('accepts $name', async ({ tree, opts }) => {
        commit(tree);
        const result = await create(`shape-${counter}`, opts);
        expect(result.source.manifest_state).toBe('active');
    });

    it.each([
        { from: 'the stack folder', inRepository: false, validation: { ok: true } },
        {
            from: 'the repository',
            inRepository: true,
            validation: { ok: false, error: 'app.env sets COMPOSE_FILE; remove it and list the compose files in the Git source' },
        },
    ])('checks a project env file from $from for COMPOSE_FILE', async ({ inRepository, validation }) => {
        const stackName = `shape-project-env-${inRepository}`;
        const text = 'COMPOSE_FILE=other.yaml\n';
        commit({ 'compose.yaml': WEB });
        await create(stackName);
        const local = path.join(process.env.COMPOSE_DIR!, stackName, 'app.env');
        await fsp.writeFile(local, text);
        const nodeId = NodeRegistry.getInstance().getDefaultNodeId();
        DatabaseService.getInstance().setStackProjectEnvFiles(nodeId, stackName, ['app.env']);
        commit(inRepository
            ? { 'compose.yaml': `${WEB}    env_file: app.env\n`, 'app.env': text }
            : { 'compose.yaml': `# next\n${WEB}` });
        const compose = vi.spyOn(GitSourceService.getInstance() as unknown as { runDockerCompose: (args: string[]) => unknown }, 'runDockerCompose');
        const pulled = await GitSourceService.getInstance().pull(stackName);
        expect(pulled.validation).toEqual(validation);
        // The accepted case reached Compose with the file of the stack folder.
        if (!inRepository) expect(compose.mock.calls.at(-1)?.[0]).toEqual(expect.arrayContaining(['--env-file', local]));
    });

    describe('a staged project', () => {
        let dir: string;
        const refusal = async (root = dir, envFiles: string[] = []) => {
            const discovery = ComposeInputDiscoveryService.getInstance();
            return await discovery.composeFileVariableRefusal(root, ['compose.yaml'], null, envFiles)
                ?? discovery.stagedProjectRefusal(root, ['compose.yaml'], null);
        };

        beforeEach(async () => {
            dir = await fsp.mkdtemp(path.join(tmpDir, 'staged-'));
            await fsp.writeFile(path.join(dir, 'compose.yaml'), WEB);
        });

        it('reads one override file', async () => {
            await fsp.writeFile(path.join(dir, 'compose.override.yml'), WEB);
            await fsp.writeFile(path.join(dir, 'compose.override.yaml'), utf16le(WEB));
            expect(await refusal()).toBeNull();
            await fsp.rm(path.join(dir, 'compose.override.yml'));
            expect(await refusal()).toMatch(/compose\.override\.yaml is not UTF-8 text/);
        });

        it('refuses a folder named like an override file', async () => {
            await fsp.mkdir(path.join(dir, 'compose.override.yml'));
            expect(await refusal()).toBe('Compose path compose.override.yml is a folder, not a file');
        });

        it('names the file and path of an include outside the project', async () => {
            await fsp.writeFile(path.join(dir, 'compose.yaml'), `include: [../part.yaml]\n${WEB}`);
            expect(await refusal()).toBe('include path ../part.yaml in compose.yaml is not a file of the repository');
            await fsp.writeFile(path.join(dir, 'compose.yaml'), extendsFile('../part.yaml'));
            expect(await refusal()).toBe('extends path ../part.yaml in compose.yaml is not a file of the repository');
        });

        it('refuses an include URL without repeating it', async () => {
            await fsp.writeFile(path.join(dir, 'compose.yaml'), `include: ['https://token@example.com/part.yaml']\n${WEB}`);
            expect(await refusal()).toBe('An include path in compose.yaml is a URL; remote files are not fetched');
        });

        it.each(['/srv/$X.yaml', '~/${X}.yaml', 'https://example.com/$X.yaml'])('refuses the include and extends path %s', async (file) => {
            for (const compose of [`include: ['${file}']\n${WEB}`, extendsFile(`'${file}'`)]) {
                await fsp.writeFile(path.join(dir, 'compose.yaml'), compose);
                expect(await refusal()).toMatch(/^(include|extends) path.* in compose\.yaml holds a \$; write the path out$/);
            }
        });

        it('refuses an .env past the env file limits', async () => {
            const doubling = Array.from({ length: 40 }, (_, i) => `A${i + 1}=\${A${i}}\${A${i}}\n`).join('');
            await fsp.writeFile(path.join(dir, '.env'), `A0=xxxxxxxx\n${doubling}COMPOSE_FILE=other.yaml\n`);
            expect(await refusal()).toMatch(/^\.env mentions COMPOSE_FILE and cannot be read/);
        });

        it('refuses an .env that mentions COMPOSE_FILE and cannot be read', async () => {
            await fsp.writeFile(path.join(dir, '.env'), 'A="open\nCOMPOSE_FILE=other.yaml\n');
            expect(await refusal()).toMatch(/^\.env mentions COMPOSE_FILE and cannot be read the way Compose reads it/);
        });

        it('checks the env files it is run with, through a linked data folder', async () => {
            await fsp.mkdir(path.join(dir, 'conf'));
            await fsp.writeFile(path.join(dir, 'conf/app.env'), 'COMPOSE_FILE=other.yaml\n');
            const linked = `${dir}-link`;
            await fsp.symlink(dir, linked);
            const env = await fsp.realpath(path.join(dir, 'conf/app.env'));
            expect(await refusal(linked, [env])).toMatch(/^conf\/app\.env sets COMPOSE_FILE/);
        });
    });

    it('stops reading compose files that are not UTF-8 after a few megabytes', async () => {
        const large = Buffer.alloc(5 * 1024 * 1024, 0xff);
        const names = ['a.yaml', 'b.yaml', 'c.yaml', 'd.yaml'];
        commit({ 'compose.yaml': `include: [${names.join(', ')}]\n${WEB}`, ...Object.fromEntries(names.map((n) => [n, large])) });
        const error = await create(`shape-${counter}`).then(() => '', (e: Error) => e.message);
        expect(error.match(/is not UTF-8 text/g)).toHaveLength(2);
    });

    // The expansion limits have a message of their own for /dev/zero, so the
    // second case also shows that the staged files are checked first.
    it.each<{ name: string; tree: Tree; message: RegExp }>([
        { name: 'an extends file that is not text', tree: { 'compose.yaml': extendsFile('true') }, message: /extends\.file in compose\.yaml must be text/ },
        {
            name: 'an include env_file outside the project',
            tree: { 'compose.yaml': `include: [{ path: part.yaml, env_file: /dev/zero }]\n${WEB}`, 'part.yaml': 'services: {}\n' },
            message: /include env_file in compose\.yaml is outside the project/,
        },
    ])('checks a staged pull again when it is applied: $name', async ({ tree, message }) => {
        const stackName = `shape-apply-${counter}`;
        commit({ 'compose.yaml': WEB });
        await create(stackName);
        const live = path.join(process.env.COMPOSE_DIR!, stackName, 'compose.yaml');
        // Only the later steps run the checks here.
        const sha = commit(tree);
        const limits = vi.spyOn(expansionGuard, 'assertComposeInputsWithinExpansionLimits').mockResolvedValue(undefined);
        const discovery = ComposeInputDiscoveryService.getInstance();
        const real = discovery.discoverFromClone.bind(discovery);
        vi.spyOn(discovery, 'discoverFromClone').mockImplementation(async (params) => ({ ...(await real(params)), refusals: [] }));
        const staged = vi.spyOn(discovery, 'stagedProjectRefusal').mockResolvedValueOnce(null);
        await GitSourceService.getInstance().pull(stackName);
        staged.mockRestore();
        limits.mockRestore();

        await expect(GitSourceService.getInstance().prepareRegistryDeliveryFromPending(stackName)).rejects.toThrow(message);
        await expect(
            GitSourceService.getInstance().apply(stackName, sha, { requirePlanFingerprint: false, deploy: false }),
        ).rejects.toThrow(message);
        expect(await fsp.readFile(live, 'utf8')).toBe(WEB);
    });

    it.each([
        { name: 'an empty override', content: '' },
        { name: 'a comments-only override', content: '# nothing yet\n\n  # still nothing\n' },
        { name: 'an override with a byte order mark and comments', content: '\ufeff# nothing yet\n' },
    ])('accepts $name, as Docker Compose does', async ({ content }) => {
        commit({ 'compose.yaml': WEB, 'compose.override.yaml': content });
        const result = await create(`shape-${counter}`);
        expect(result.source.manifest_state).toBe('active');
    });

    it('accepts a UTF-8 byte order mark, Windows line endings and merged projects in subfolders', async () => {
        commit({
            'compose.yaml': `\ufeffinclude:\r\n  - path: [apps/a.yaml, apps/b.yaml]\r\n    project_directory: apps\r\nservices:\r\n  web:\r\n    image: nginx\r\n`,
            'apps/a.yaml': 'services:\n  a:\n    image: nginx\n    env_file: a.env\n',
            'apps/b.yaml': '# overrides\n',
            'apps/a.env': 'A=1\n',
        });
        const result = await create(`shape-${counter}`);
        expect(result.source.manifest_state).toBe('active');
    });
});
