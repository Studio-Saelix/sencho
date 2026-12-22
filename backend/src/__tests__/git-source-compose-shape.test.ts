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
const binary = (text: string) => `!!binary ${Buffer.from(text).toString('base64')}`;
const utf16le = (text: string) => Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')]);
const utf16be = (text: string) => utf16le(text).swap16();
const extendsFile = (file: string) => `services:\n  web:\n    extends:\n      file: ${file}\n      service: part\n`;

describe('Git source compose file shape', () => {
    let tmpDir: string;
    let GitSourceService: typeof import('../services/GitSourceService').GitSourceService;
    let ComposeInputDiscoveryService: typeof import('../services/ComposeInputDiscoveryService').ComposeInputDiscoveryService;
    let counter = 0;

    beforeAll(async () => {
        tmpDir = await setupTestDb();
        ({ GitSourceService } = await import('../services/GitSourceService'));
        ({ ComposeInputDiscoveryService } = await import('../services/ComposeInputDiscoveryService'));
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
        { name: 'an extends file that is not text', tree: { 'compose.yaml': extendsFile(binary('part.yaml')) }, message: /extends\.file in compose\.yaml must be text/ },
        {
            name: 'a key that is not text',
            tree: { 'compose.yaml': `${binary('include')}: [part.yaml]\n${WEB}` },
            message: /compose\.yaml has a mapping key that is not text/,
        },
        {
            name: 'an include of a missing file after a carriage return',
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

    it('refuses the same files on a pull and keeps the applied files', async () => {
        commit({ 'compose.yaml': WEB });
        await create('shape-pull');
        const live = path.join(process.env.COMPOSE_DIR!, 'shape-pull', 'compose.yaml');
        for (const { tree, message } of refused.filter((c) => !c.opts)) {
            commit(tree);
            await expect(GitSourceService.getInstance().pull('shape-pull')).rejects.toThrow(message);
        }
        expect(await fsp.readFile(live, 'utf8')).toBe(WEB);
    });

    it('stops reading compose files that are not UTF-8 after a few megabytes', async () => {
        const large = Buffer.alloc(5 * 1024 * 1024, 0xff);
        const names = ['a.yaml', 'b.yaml', 'c.yaml', 'd.yaml'];
        commit({ 'compose.yaml': `include: [${names.join(', ')}]\n${WEB}`, ...Object.fromEntries(names.map((n) => [n, large])) });
        const error = await create(`shape-${counter}`).then(() => '', (e: Error) => e.message);
        expect(error.match(/is not UTF-8 text/g)).toHaveLength(2);
    });

    it('checks a staged pull again when it is applied', async () => {
        commit({ 'compose.yaml': WEB });
        await create('shape-apply');
        const live = path.join(process.env.COMPOSE_DIR!, 'shape-apply', 'compose.yaml');
        // Stage a pull without the fetch-time check, so the apply makes the
        // only one.
        const sha = commit({ 'compose.yaml': extendsFile(binary('part.yaml')) });
        const discovery = ComposeInputDiscoveryService.getInstance();
        const real = discovery.discoverFromClone.bind(discovery);
        vi.spyOn(discovery, 'discoverFromClone').mockImplementation(async (params) => ({ ...(await real(params)), refusals: [] }));
        const staged = vi.spyOn(discovery, 'stagedProjectRefusal').mockResolvedValueOnce(null);
        await GitSourceService.getInstance().pull('shape-apply');
        staged.mockRestore();

        await expect(
            GitSourceService.getInstance().apply('shape-apply', sha, { requirePlanFingerprint: false, deploy: false }),
        ).rejects.toThrow(/extends\.file in compose\.yaml must be text/);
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
