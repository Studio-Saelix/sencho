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
                ?? (await discovery.checkStagedProject(root, ['compose.yaml'], null, new Set(['.env']))).refusal;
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

        describe('with links in its folder', () => {
            const check = (own = ['.env']) => ComposeInputDiscoveryService.getInstance().checkStagedProject(dir, ['compose.yaml'], null, new Set(own));
            const service = (line: string) => `${WEB}    ${line}\n`;

            beforeEach(async () => {
                const beside = `${dir}-beside`;
                await fsp.mkdir(beside);
                await fsp.writeFile(path.join(beside, 'part.yaml'), 'services:\n  part:\n    image: beside\n');
                await fsp.writeFile(path.join(beside, 'app.env'), 'A=1\n');
                await fsp.symlink(beside, path.join(dir, 'beside'));
                await fsp.mkdir(path.join(dir, 'own'));
                await fsp.writeFile(path.join(dir, 'own/part.yaml'), 'services:\n  part:\n    image: own\n');
                await fsp.writeFile(path.join(dir, 'own/app.env'), 'A=1\n');
                await fsp.symlink('own', path.join(dir, 'alias'));
            });

            it('follows one that stays in the folder', async () => {
                await fsp.writeFile(path.join(dir, 'compose.yaml'), `include:\n  - path: alias/part.yaml\n    env_file: alias/app.env\n${service('env_file: alias/app.env')}`);
                expect(await check()).toEqual({ refusal: null, fileKeys: ['env_file'], hostFileKeys: [], runInputs: [] });
            });

            it.each([
                ['an include', `include: [ beside/part.yaml ]\n${WEB}`, 'Included compose file beside/part.yaml is unreadable'],
                ['an extends file', extendsFile('beside/part.yaml'), 'extends.file target beside/part.yaml is unreadable'],
                ['an include env_file', `include:\n  - path: own/part.yaml\n    env_file: beside/app.env\n${WEB}`, 'include env_file in compose.yaml is not a file of the repository'],
            ])('does not read %s through one that leads out of it', async (_name, compose, message) => {
                await fsp.writeFile(path.join(dir, 'compose.yaml'), compose);
                expect((await check()).refusal).toBe(message);
            });

            describe('and the .env that Compose reads by itself', () => {
                const beside = () => path.join(`${dir}-beside`, 'app.env');
                const included = `include: [ own/part.yaml ]\n${WEB}`;

                it('takes one of an included project that stays in the folder', async () => {
                    await fsp.symlink('app.env', path.join(dir, 'own/.env'));
                    await fsp.writeFile(path.join(dir, 'compose.yaml'), included);
                    expect((await check()).refusal).toBeNull();
                });

                it('does not take one of an included project that leads out of it', async () => {
                    const refusal = 'project .env of an include in compose.yaml is not a file of the repository';
                    await fsp.writeFile(path.join(dir, 'compose.yaml'), `include:\n  - path: own/part.yaml\n    project_directory: beside\n${WEB}`);
                    expect((await check()).refusal).toBe(refusal);
                    await fsp.writeFile(path.join(dir, 'compose.yaml'), included);
                    expect((await check()).refusal).toBeNull();
                    await fsp.symlink(beside(), path.join(dir, 'own/.env'));
                    expect((await check()).refusal).toBe(refusal);
                });

                it('does not take one of the project directory that leads out of it', async () => {
                    await fsp.writeFile(path.join(dir, 'compose.yaml'), WEB);
                    await fsp.symlink(beside(), path.join(dir, 'own/.env'));
                    expect((await ComposeInputDiscoveryService.getInstance().checkStagedProject(dir, ['compose.yaml'], 'own', new Set(['.env']))).refusal)
                        .toBe('project .env is not a file of the repository');
                });

                it('takes the one of the stack itself, wherever it leads', async () => {
                    await fsp.writeFile(path.join(dir, 'compose.yaml'), included);
                    await fsp.symlink(beside(), path.join(dir, '.env'));
                    expect((await check()).refusal).toBeNull();
                });
            });

            it('does not read an override file that leads out of it', async () => {
                await fsp.symlink(`${dir}-beside/part.yaml`, path.join(dir, 'compose.override.yaml'));
                expect((await check()).refusal).toBe('Compose path compose.override.yaml goes through a symbolic link that leaves the repository');
            });

            it.each(['env_file', 'label_file'])('counts the %s that leads out of it as one of the host', async (key) => {
                await fsp.writeFile(path.join(dir, 'compose.yaml'), service(`${key}: beside/app.env`));
                expect(await check()).toEqual({ refusal: null, fileKeys: [key], hostFileKeys: [key], runInputs: [] });
            });

            describe.each(['.env', 'stack.env'])('and an env file of the stack itself that leads out of it: %s', (file) => {
                beforeEach(() => fsp.symlink(path.join(`${dir}-beside`, 'app.env'), path.join(dir, file)));

                it('does not count it as one of the host when a service names it', async () => {
                    await fsp.writeFile(path.join(dir, 'compose.yaml'), service(`env_file: [ ./${file}, own/app.env ]`));
                    expect(await check([file])).toEqual({ refusal: null, fileKeys: ['env_file'], hostFileKeys: [], runInputs: [] });
                    expect(await check([])).toMatchObject(file === '.env' ? { refusal: 'project .env is not a file of the repository' } : { hostFileKeys: ['env_file'] });
                });

                it('takes it as the env_file of an include', async () => {
                    await fsp.writeFile(path.join(dir, 'compose.yaml'), `include:\n  - path: own/part.yaml\n    env_file: ${file}\n${WEB}`);
                    expect((await check([file])).refusal).toBeNull();
                    expect((await check(['other.env'])).refusal).toBe('include env_file in compose.yaml is not a file of the repository');
                });

                it('counts it as one of the host when it is named as a label_file', async () => {
                    await fsp.writeFile(path.join(dir, 'compose.yaml'), service(`label_file: ${file}`));
                    expect((await check([file])).hostFileKeys).toEqual(['label_file']);
                });
            });

            it.each([
                ['build', 'build: beside/app', ['build']],
                ['build', 'build: { context: own, dockerfile: ../beside/Dockerfile }', ['build']],
                ['profile', 'security_opt: [ "seccomp:beside/profile.json" ]', ['seccomp']],
                ['build', 'build: { context: alias, dockerfile: ../alias/Dockerfile }', []],
                ['profile', 'security_opt: [ "seccomp:alias/profile.json" ]', []],
            ])('places a %s by where its links lead: %s', async (_name, line, runInputs) => {
                await fsp.writeFile(path.join(dir, 'compose.yaml'), service(line));
                expect(await check()).toEqual({ refusal: null, fileKeys: [], hostFileKeys: [], runInputs });
            });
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
        const staged = vi.spyOn(discovery, 'checkStagedProject').mockResolvedValueOnce({ refusal: null, fileKeys: [], hostFileKeys: [], runInputs: [] });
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

    describe('an env or label file outside the repository', () => {
        const OUTSIDE = '/srv/app/outside.env';
        const QUOTED = 'line-of-the-outside-file';
        type Run = { code: number; stdout: string; stderr: string; notAdmitted?: boolean };
        type Key = 'env_file' | 'label_file';
        const service = (body: string) => `services:\n  web:\n    image: nginx\n${body}`;
        const envFilesUnread = (args: string[]) => args.includes('--no-env-resolution');
        let messages: typeof import('../helpers/gitComposeOutput');
        let logged: string[];

        beforeAll(async () => {
            messages = await import('../helpers/gitComposeOutput');
        });

        beforeEach(() => {
            DatabaseService.getInstance().updateGlobalSetting('developer_mode', '1');
            logged = [];
            for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const) {
                vi.spyOn(console, method).mockImplementation((...args: unknown[]) => { logged.push(args.map(String).join(' ')); });
            }
        });

        afterEach(() => {
            DatabaseService.getInstance().updateGlobalSetting('developer_mode', '0');
        });

        /** Compose fails, in words of its own, and quotes the file unless `answer` says otherwise. */
        function composeAnswers(answer: (args: string[]) => Partial<Run> = () => ({})) {
            return vi.spyOn(
                GitSourceService.getInstance() as unknown as { runDockerCompose: (args: string[]) => Promise<Run> },
                'runDockerCompose',
            ).mockImplementation(async (args) => ({ code: 1, stdout: '', stderr: `zorp <<${QUOTED}>>`, ...answer(args) }));
        }
        const readableWithoutEnvFiles = (args: string[]) => (envFilesUnread(args) ? { code: 0, stderr: '' } : {});
        const createError = () => create(`shape-${counter}`).then(() => '', (e: Error) => e.message);

        function expectNothingKept() {
            const db = DatabaseService.getInstance().getDb();
            const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>;
            expect(JSON.stringify(tables.map(({ name }) => db.prepare(`SELECT * FROM "${name}"`).all()))).not.toContain(QUOTED);
            expect(logged.join('\n')).not.toContain(QUOTED);
        }

        const spellings: Array<{ name: string; tree: (key: Key) => Tree }> = [
            { name: 'a string', tree: (key) => ({ 'compose.yaml': service(`    ${key}: ${OUTSIDE}\n`) }) },
            { name: 'a list', tree: (key) => ({ 'compose.yaml': service(`    ${key}: [${OUTSIDE}]\n`) }) },
            { name: 'a home path', tree: (key) => ({ 'compose.yaml': service(`    ${key}: ~/outside.env\n`) }) },
            { name: 'a path with a variable', tree: (key) => ({ 'compose.yaml': service(`    ${key}: \${DIR}/outside.env\n`) }) },
            { name: 'an alias', tree: (key) => ({ 'compose.yaml': `x-file: &file ${OUTSIDE}\n${service(`    ${key}: *file\n`)}` }) },
            {
                name: 'an extended service',
                tree: (key) => ({
                    'compose.yaml': extendsFile('part.yaml'),
                    'part.yaml': `services:\n  part:\n    image: nginx\n    ${key}: ${OUTSIDE}\n`,
                }),
            },
            { name: 'an override file', tree: (key) => ({ 'compose.yaml': WEB, 'compose.override.yaml': `services:\n  web:\n    ${key}: ${OUTSIDE}\n` }) },
            {
                name: 'an included file',
                tree: (key) => ({ 'compose.yaml': `include: [part.yaml]\n${WEB}`, 'part.yaml': `services:\n  part:\n    image: nginx\n    ${key}: ${OUTSIDE}\n` }),
            },
        ];
        const cases: Array<{ name: string; key: Key; tree: Tree }> = [
            ...spellings.flatMap(({ name, tree }) => (['env_file', 'label_file'] as const).map((key) => ({ name: `${key}, ${name}`, key, tree: tree(key) }))),
            ...(['env_file', 'label_file'] as const).map((key) => ({
                name: `${key}, a path with a backslash that also names a repository file`,
                key,
                tree: { 'compose.yaml': service(`    ${key}: 'a\\b/../../outside.env'\n`), 'outside.env': 'A=1\n' } as Tree,
            })),
            {
                name: 'env_file, an optional path with a backslash',
                key: 'env_file',
                tree: { 'compose.yaml': service("    env_file: [{ path: 'a\\b/../../outside.env', required: false }]\n") },
            },
            { name: 'env_file, the long form', key: 'env_file', tree: { 'compose.yaml': service(`    env_file: [{ path: ${OUTSIDE}, required: false, format: raw }]\n`) } },
        ];

        it.each(cases)('keeps the message of Docker Compose out of create, pull and apply: $name', async ({ key, tree }) => {
            const message = key === 'env_file' ? messages.UNREADABLE_ENV_FILE : messages.UNREADABLE_PROJECT;
            const svc = GitSourceService.getInstance();
            const stackName = `shape-outside-${counter}`;
            commit({ 'compose.yaml': WEB });
            await create(stackName);
            const sha = commit(tree);
            await svc.pull(stackName);

            composeAnswers(readableWithoutEnvFiles);
            await expect(svc.apply(stackName, sha, { requirePlanFingerprint: false, deploy: false })).rejects.toThrow(message);
            const pulled = await svc.pull(stackName);
            expect(pulled.validation).toEqual({ ok: false, error: message });
            expect(JSON.stringify(pulled)).not.toContain(QUOTED);
            expect(await createError()).toContain(message);
            expectNothingKept();
        });

        it.each(['env_file', 'label_file'])('refuses %s in a merged mapping before Docker Compose runs', async (key) => {
            commit({ 'compose.yaml': `x-part: &part { ${key}: ${OUTSIDE} }\n${service('    <<: *part\n')}` });
            const compose = composeAnswers();
            expect(await createError()).toContain(`YAML merge key hides declaration "${key}"`);
            expect(compose).not.toHaveBeenCalled();
        });

        it.each(['env_file', 'label_file'])('says that the check did not finish, not that %s is wrong, when it takes too long', async (key) => {
            commit({ 'compose.yaml': service(`    ${key}: ${OUTSIDE}\n`) });
            const compose = composeAnswers(() => ({ code: -1, stderr: `zorp <<${QUOTED}>>\nValidation timed out.` }));
            expect(await createError()).toContain('Docker Compose did not finish its check of this project (docker compose config timed out after 30s)');
            expect(compose).toHaveBeenCalledTimes(1);
            expectNothingKept();
        });

        it('shows what Docker Compose says once the env files are left unread', async () => {
            commit({ 'compose.yaml': service(`    env_file: ${OUTSIDE}\n`) });
            composeAnswers((args) => (envFilesUnread(args) ? { stderr: 'services.web.ports: invalid value' } : {}));
            expect(await createError()).toContain('services.web.ports: invalid value');
            expectNothingKept();
        });

        it('says nothing of what Docker Compose reports when a label file is outside too', async () => {
            commit({ 'compose.yaml': service(`    env_file: ${OUTSIDE}\n    label_file: ${OUTSIDE}\n`) });
            composeAnswers();
            expect(await createError()).toContain(messages.UNREADABLE_PROJECT);
            expectNothingKept();
        });

        it('gives the reason when Docker Compose was not started', async () => {
            commit({ 'compose.yaml': service(`    label_file: ${OUTSIDE}\n`) });
            composeAnswers(() => ({ code: -1, stderr: 'A restore is in progress', notAdmitted: true }));
            expect(await createError()).toContain('A restore is in progress');
        });

        it('says when the check took too long', async () => {
            commit({ 'compose.yaml': service(`    label_file: ${OUTSIDE}\n`) });
            composeAnswers(() => ({ code: -1, stderr: `Validation timed out ${QUOTED}` }));
            expect(await createError()).toContain('timed out after 30s');
            expectNothingKept();
        });

        it.each(['env_file', 'label_file'])('shows the message of Docker Compose when each %s is a file of the repository', async (key) => {
            commit({ 'compose.yaml': service(`    ${key}: app.env\n`), 'app.env': 'A=1\n' });
            composeAnswers(() => ({ stderr: 'services.web.ports: invalid value' }));
            expect(await createError()).toContain('services.web.ports: invalid value');
        });

        it.each(['env_file', 'label_file'])('accepts a project with a readable %s outside the repository', async (key) => {
            commit({ 'compose.yaml': service(`    ${key}: ${OUTSIDE}\n`) });
            expect((await create(`shape-${counter}`)).source.manifest_state).toBe('active');
        });

        describe('in the stack folder', () => {
            let ComposeService: typeof import('../services/ComposeService').ComposeService;

            const originalPath = process.env.PATH;

            beforeAll(async () => {
                ({ ComposeService } = await import('../services/ComposeService'));
                // Here `docker` accepts no project whose service files it reads, and quotes a file.
                const bin = path.join(tmpDir, 'bin');
                await fsp.mkdir(bin);
                await fsp.writeFile(path.join(bin, 'docker'), [
                    '#!/bin/sh',
                    'case " $* " in *" --no-env-resolution "*) grep -q label_file: *.yaml || exit 0 ;; esac',
                    `echo "zorp <<${QUOTED}>>" >&2; exit 1`,
                    '',
                ].join('\n'), { mode: 0o755 });
                process.env.PATH = `${bin}${path.delimiter}${originalPath}`;
            });

            afterAll(() => {
                process.env.PATH = originalPath;
            });

            /** An apply over a stack that runs `applied`. */
            async function applyOver(applied: string, change?: (stackDir: string) => Promise<void>) {
                const stackName = `shape-applied-${counter}`;
                commit({ 'compose.yaml': applied });
                await create(stackName);
                await change?.(path.join(process.env.COMPOSE_DIR!, stackName));
                const sha = commit({ 'compose.yaml': `# next\n${WEB}` });
                await GitSourceService.getInstance().pull(stackName);
                return GitSourceService.getInstance().apply(stackName, sha, { requirePlanFingerprint: false, deploy: true })
                    .then(() => '', (e: Error) => e.message);
            }

            it.each([
                { name: 'an env_file on the host', applied: service(`    env_file: ${OUTSIDE}\n`), message: 'UNREADABLE_ENV_FILE' as const },
                { name: 'a label_file on the host', applied: service(`    label_file: ${OUTSIDE}\n`), message: 'UNREADABLE_PROJECT' as const },
                {
                    name: 'an optional env_file the repository does not hold',
                    applied: service('    env_file: [{ path: local.env, required: false }]\n'),
                    message: 'UNREADABLE_ENV_FILE' as const,
                },
            ])('keeps the message of Docker Compose out of the rollback capture: $name', async ({ applied, message }) => {
                expect(await applyOver(applied)).toContain(messages[message]);
                expectNothingKept();
            });

            it('keeps the message out of a deploy that reads an override file', async () => {
                const stackName = `shape-deploy-${counter}`;
                commit({ 'compose.yaml': WEB, 'compose.override.yaml': `services:\n  web:\n    env_file: ${OUTSIDE}\n` });
                vi.spyOn(ComposeService.prototype, 'renderConfig').mockResolvedValue({
                    rendered: null, stderr: 'required variable NAME_IN_THE_FILE is missing a value', code: 1, timedOut: false,
                });
                await create(stackName);
                expect(logged.join('\n')).toContain('Composed model not renderable');
                expect(logged.join('\n')).not.toContain('NAME_IN_THE_FILE');
                const nodeId = NodeRegistry.getInstance().getDefaultNodeId();
                await expect(GitSourceService.getInstance().assertDeployFilesReadable(stackName, nodeId))
                    .rejects.toThrow(messages.UNREADABLE_ENV_FILE);
            });

            it('treats a folder it cannot read like one that names both kinds of file', async () => {
                const error = await applyOver(WEB, (dir) => fsp.writeFile(path.join(dir, '.env'), 'COMPOSE_FILE=other.yaml\n'));
                expect(error).toContain(messages.UNREADABLE_PROJECT);
                expectNothingKept();
            });

            it('treats a folder it refuses like one that names both kinds of file', async () => {
                const stackName = `shape-refused-${counter}`;
                commit({ 'compose.yaml': WEB });
                await create(stackName);
                await fsp.writeFile(path.join(process.env.COMPOSE_DIR!, stackName, 'compose.yaml'), utf16le(WEB));
                await expect(GitSourceService.getInstance().assertDeployFilesReadable(stackName, NodeRegistry.getInstance().getDefaultNodeId()))
                    .rejects.toThrow(messages.UNREADABLE_PROJECT);
            });

            it('reads every compose file of the applied project', async () => {
                const stackName = `shape-files-${counter}`;
                commit({ 'compose.yaml': WEB, 'extra.yaml': `services:\n  web:\n    label_file: ${OUTSIDE}\n` });
                await create(stackName, { composePaths: ['compose.yaml', 'extra.yaml'] });
                await expect(GitSourceService.getInstance().assertDeployFilesReadable(stackName, NodeRegistry.getInstance().getDefaultNodeId()))
                    .rejects.toThrow(messages.UNREADABLE_PROJECT);
            });

            it('checks no project that deploys from decrypted files', async () => {
                const stackName = `shape-encrypted-${counter}`;
                commit({ 'compose.yaml': service(`    label_file: ${OUTSIDE}\n`) });
                await create(stackName);
                const exact = vi.spyOn(ComposeService.prototype, 'validateExactComposeInvocation');
                const check = () => GitSourceService.getInstance().assertDeployFilesReadable(stackName, NodeRegistry.getInstance().getDefaultNodeId());
                await expect(check()).rejects.toThrow(messages.UNREADABLE_PROJECT);
                exact.mockClear();
                const { GitProjectManifestService } = await import('../services/GitProjectManifestService');
                const manifests = GitProjectManifestService.getInstance();
                const { repo_url, branch } = DatabaseService.getInstance().getGitSource(stackName)!;
                const manifest = await manifests.readManifest(stackName, repo_url, branch);
                if (manifest === null || 'corrupt' in manifest) throw new Error('no manifest');
                const [input] = manifest.inputs;
                vi.spyOn(manifests, 'readManifest').mockResolvedValue({ ...manifest, inputs: [{ ...input, encryption: 'sops-age' }] });
                await check();
                expect(exact).not.toHaveBeenCalled();
            });

            it('gives the reason of a refusal that Sencho wrote', async () => {
                const stackName = `shape-reasons-${counter}`;
                commit({ 'compose.yaml': service(`    label_file: ${OUTSIDE}\n`) });
                await create(stackName);
                const { DataRestoreFenceError } = await import('../helpers/dataRestoreFenceError');
                const exact = vi.spyOn(ComposeService.prototype, 'validateExactComposeInvocation');
                const nodeId = NodeRegistry.getInstance().getDefaultNodeId();
                const refusal = () => GitSourceService.getInstance().assertDeployFilesReadable(stackName, nodeId).then(() => null, (e: Error) => e);
                for (const own of [new DataRestoreFenceError('data'), new expansionGuard.ComposeExpansionRefusal('too large')]) {
                    exact.mockRejectedValue(own);
                    expect(await refusal()).toBe(own);
                }
                exact.mockRestore();
                const error = await refusal();
                expect(error?.message).toBe(messages.UNREADABLE_PROJECT);
                expect(error?.cause).toBeUndefined();
            });

            it('runs no check of its own when no service names a file', async () => {
                const { StackUpdateRecoveryService } = await import('../services/StackUpdateRecoveryService');
                vi.spyOn(StackUpdateRecoveryService.getInstance(), 'captureCandidate').mockRejectedValue(new Error('the capture was reached'));
                const exact = vi.spyOn(ComposeService.prototype, 'validateExactComposeInvocation');
                expect(await applyOver(WEB)).toContain('the capture was reached');
                expect(exact).not.toHaveBeenCalled();
            });
        });
    });
});
