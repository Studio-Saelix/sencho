/**
 * A Git stack that builds from its own folder keeps taking changes after Sencho
 * has written its own files there. The Git transport is a stub, `docker` is a
 * script that accepts every command, and the Docker daemon is a server with
 * nothing on it. The pull, the plan, the apply, the recovery capture and the
 * files on disk are real.
 */
import { promises as fsp } from 'fs';
import http from 'http';
import type { AddressInfo } from 'net';
import path from 'path';
import { randomUUID } from 'crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanupTestDb, setupTestDb } from './helpers/setupTestDb';

const { mockFetchAtCommit, mockResolveRef } = vi.hoisted(() => ({
    mockFetchAtCommit: vi.fn(),
    mockResolveRef: vi.fn(),
}));

vi.mock('../services/git/nativeGitTransport', async (original) => ({
    ...(await original<typeof import('../services/git/nativeGitTransport')>()),
    nativeGitTransport: { resolveRef: mockResolveRef, fetchAtCommit: mockFetchAtCommit },
    verifyFastForward: async () => true,
}));

// No registry is asked.
vi.mock('../services/gitops/artifactResolve', async (original) => ({
    ...(await original<typeof import('../services/gitops/artifactResolve')>()),
    resolveAndRecordArtifactSet: async () => undefined,
}));

const DOCKER = `#!/bin/sh
case " $* " in
  *" config "*json*) echo '{"name":"p","services":{"web":{"image":"web:local","build":{"context":"."}}}}' ;;
esac
exit 0
`;

const ROOT_BUILD = 'services:\n  web:\n    image: web:local\n    build: .\n';
const RECOVERY_FILE = /^\.sencho-recovery-[0-9a-f]{12}\.yml$/;

describe('the files Sencho writes into the folder of a Git stack', () => {
    let tmpDir: string;
    let daemon: http.Server;
    const original = { PATH: process.env.PATH, DOCKER_HOST: process.env.DOCKER_HOST };
    let service: import('../services/GitSourceService').GitSourceService;
    let db: import('../services/DatabaseService').DatabaseService;
    let recovery: import('../services/StackUpdateRecoveryService').StackUpdateRecoveryService;
    let nodeId: number;
    let counter = 0;

    beforeAll(async () => {
        tmpDir = await setupTestDb();
        const bin = path.join(tmpDir, 'bin');
        await fsp.mkdir(bin);
        await fsp.writeFile(path.join(bin, 'docker'), DOCKER, { mode: 0o755 });
        process.env.PATH = `${bin}${path.delimiter}${original.PATH}`;
        daemon = http.createServer((req, res) => {
            const known = /\/(containers\/json|images\/json|networks|volumes|info|version|_ping)(\?|$)/.exec(req.url ?? '')?.[1];
            const body = known === undefined ? { message: 'not found' }
                : known === 'volumes' ? { Volumes: [] }
                    : /json|networks/.test(known) ? [] : {};
            res.writeHead(known === undefined ? 404 : 200, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
        });
        await new Promise<void>((resolve) => { daemon.listen(0, '127.0.0.1', resolve); });
        process.env.DOCKER_HOST = `tcp://127.0.0.1:${(daemon.address() as AddressInfo).port}`;
        service = (await import('../services/GitSourceService')).GitSourceService.getInstance();
        db = (await import('../services/DatabaseService')).DatabaseService.getInstance();
        recovery = (await import('../services/StackUpdateRecoveryService')).StackUpdateRecoveryService.getInstance();
        nodeId = (await import('../services/NodeRegistry')).NodeRegistry.getInstance().getDefaultNodeId();
    });

    beforeEach(() => {
        for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const) {
            vi.spyOn(console, method).mockImplementation(() => {});
        }
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    afterAll(() => {
        for (const [key, value] of Object.entries(original)) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
        daemon.close();
        cleanupTestDb(tmpDir);
    });

    function commit(files: Record<string, string>): string {
        const sha = (++counter).toString(16).padStart(40, '0');
        mockResolveRef.mockResolvedValue({ commitSha: sha, kind: 'branch', ref: 'main' });
        mockFetchAtCommit.mockImplementation(async (req: { workspaceRoot: string }) => {
            const dir = path.join(req.workspaceRoot, 'repo');
            for (const [file, content] of Object.entries(files)) {
                await fsp.mkdir(path.dirname(path.join(dir, file)), { recursive: true });
                await fsp.writeFile(path.join(dir, file), content);
            }
            return { commitSha: sha, dir };
        });
        return sha;
    }

    const inStack = (stackName: string, rel: string) => path.join(process.env.COMPOSE_DIR!, stackName, rel);

    async function create(files: Record<string, string>, layout: { composePaths?: string[]; contextDir?: string } = {}): Promise<string> {
        commit(files);
        const stackName = `own-files-${counter}`;
        await service.createStackFromGit({
            stackName, repoUrl: 'https://github.com/example/repo.git', branch: 'main',
            composePaths: layout.composePaths ?? ['compose.yaml'],
            contextDir: layout.contextDir ?? null, syncEnv: false, envPath: null, authType: 'none', token: null,
            autoApplyOnWebhook: false, autoDeployOnApply: false,
        });
        return stackName;
    }

    /** What a Deploy leaves in the folder: a recovery point and its file. */
    async function capture(stackName: string): Promise<string> {
        const before = await recoveryFiles(stackName);
        await recovery.captureCandidate({ nodeId, stackName, createdBy: 'test', operationKind: 'deployment' });
        const added = (await recoveryFiles(stackName)).filter((name) => !before.includes(name));
        expect(added).toHaveLength(1);
        return added[0];
    }

    async function recoveryFiles(stackName: string): Promise<string[]> {
        return (await fsp.readdir(inStack(stackName, ''))).filter((name) => RECOVERY_FILE.test(name));
    }

    async function pullPlan(stackName: string) {
        const pulled = await service.pull(stackName);
        expect(pulled.plan).not.toBeNull();
        return pulled.plan!;
    }

    const blockers = (plan: { operations: Array<{ op: string; path: string | null }> }) => plan.operations
        .filter((op) => !['add', 'modify', 'delete', 'rename', 'invocation'].includes(op.op))
        .map((op) => `${op.op} ${op.path}`);

    it('takes a second change after a Deploy when the build folder is the stack folder', async () => {
        const stackName = await create({ 'compose.yaml': ROOT_BUILD, Dockerfile: 'FROM scratch\n', 'app.txt': 'one\n' });
        for (const text of ['two\n', 'three\n']) {
            const sha = commit({ 'compose.yaml': ROOT_BUILD, Dockerfile: 'FROM scratch\n', 'app.txt': text });
            const plan = await pullPlan(stackName);
            expect(blockers(plan)).toEqual([]);
            expect(plan.blocked).toBe(false);
            await service.apply(stackName, sha, { requirePlanFingerprint: false, deploy: true, actor: 'test' });
            expect(await fsp.readFile(inStack(stackName, 'app.txt'), 'utf8')).toBe(text);
        }
        expect((await recoveryFiles(stackName)).length).toBeGreaterThan(0);
    });

    const layouts: Array<[string, Record<string, string>, { composePaths?: string[]; contextDir?: string }]> = [
        ['one compose file that builds the stack folder', { 'compose.yaml': ROOT_BUILD, Dockerfile: 'FROM scratch\n' }, {}],
        ['a build folder below the stack folder', {
            'compose.yaml': ROOT_BUILD.replace('build: .', 'build: ./app'), 'app/Dockerfile': 'FROM scratch\n',
        }, {}],
        ['several compose files, one of which builds the stack folder', {
            'compose.yaml': 'services:\n  db:\n    image: db:local\n', 'compose.build.yaml': ROOT_BUILD, Dockerfile: 'FROM scratch\n',
        }, { composePaths: ['compose.yaml', 'compose.build.yaml'] }],
        ['a project directory that builds the stack folder above it', {
            'compose.yaml': ROOT_BUILD.replace('build: .', 'build: ..'), 'project/readme.txt': 'x\n', Dockerfile: 'FROM scratch\n',
        }, { contextDir: 'project' }],
    ];

    it.each(layouts)('applies a change over the recovery files of earlier deploys, and keeps them: %s', async (_name, files, layout) => {
        const stackName = await create({ ...files, 'notes.txt': 'one\n' }, layout);
        const written = [await capture(stackName), await capture(stackName)];
        const contents = await Promise.all(written.map((name) => fsp.readFile(inStack(stackName, name), 'utf8')));
        const dockerfile = Object.keys(files).find((file) => file.endsWith('Dockerfile'))!;
        const sha = commit({ ...files, [dockerfile]: 'FROM scratch\nLABEL change=two\n' });
        const plan = await pullPlan(stackName);
        expect(blockers(plan)).toEqual([]);
        expect(plan.operations.map((op) => op.path)).toContain(dockerfile);
        await service.apply(stackName, sha, { requirePlanFingerprint: false, deploy: false, actor: 'test' });
        expect(await fsp.readFile(inStack(stackName, dockerfile), 'utf8')).toContain('change=two');
        expect(await Promise.all(written.map((name) => fsp.readFile(inStack(stackName, name), 'utf8')))).toEqual(contents);
    });

    const FILES = { 'compose.yaml': ROOT_BUILD, Dockerfile: 'FROM scratch\n' };
    /** What a rollback that is cut short can leave beside a recovery file. */
    const unfinished = (recoveryFile: string) => `${recoveryFile}.${randomUUID()}.new`;

    /** The plan of a pull of a change, for a stack that builds its own folder. */
    async function planWith(prepare: (stackName: string) => Promise<void>, files: Record<string, string> = FILES) {
        const stackName = await create(FILES);
        await prepare(stackName);
        const sha = commit({ ...files, 'added.txt': 'x\n' });
        const plan = await pullPlan(stackName);
        return { stackName, sha, plan };
    }

    it('does not block on the files a rollback kept, and still does when the operator put a file beside them', async () => {
        const kept = async (name: string) => {
            await fsp.mkdir(inStack(name, 'rollback-kept/20260102T030405Z-undone/data'), { recursive: true });
            await fsp.writeFile(inStack(name, 'rollback-kept/20260102T030405Z-undone/data/state.db'), 'newer\n');
        };
        expect((await planWith(kept)).plan.blocked).toBe(false);
        const { plan } = await planWith(async (name) => {
            await kept(name);
            await fsp.writeFile(inStack(name, 'rollback-kept/notes.txt'), 'mine\n');
        });
        expect(plan.blocked).toBe(true);
    });

    it('still compares a file from the repository that is in the folder for kept files', async () => {
        const tracked = 'rollback-kept/20260102T030405Z/app.txt';
        const files = { 'compose.yaml': ROOT_BUILD, Dockerfile: 'FROM scratch\n', [tracked]: 'one\n' };
        const stackName = await create(files);
        await fsp.writeFile(inStack(stackName, tracked), 'edited here\n');
        commit({ ...files, Dockerfile: 'FROM scratch\n# two\n' });
        expect((await pullPlan(stackName)).blocked).toBe(true);
    });

    it('does not block on the unfinished next version of a recovery file, and still does on names like it', async () => {
        const leave = (...names: Array<(own: string) => string>) => async (stackName: string) => {
            const own = await capture(stackName);
            for (const name of names) await fsp.writeFile(inStack(stackName, name(own)), 'services: {}\n');
        };
        expect(blockers((await planWith(leave(unfinished))).plan)).toEqual([]);
        const { plan } = await planWith(leave(
            (own) => `${own}.new`,
            (own) => `${own}.mine.new`,
            (own) => `${unfinished(own)}.bak`,
            () => unfinished('.sencho-recovery-0123456789ab.yml'),
        ));
        expect(blockers(plan)).toHaveLength(4);
    });

    it.each([
        ['a recovery name with an id Sencho does not know', '.sencho-recovery-0123456789ab.yml', 'services: {}\n'],
        ['a recovery name that is not an id', '.sencho-recovery-mine.yml', 'services: {}\n'],
        ['a Blueprint marker Sencho did not write', '.blueprint.json', '{"blueprintId": 1, "revision": 1, "owner": "me"}\n'],
        ['a name like that of a temporary file of Sencho', 'Dockerfile.sencho-tmp-mine', 'x\n'],
    ])('still blocks on a file of the operator: %s', async (_name, file, content) => {
        const { stackName, sha, plan } = await planWith((name) => fsp.writeFile(inStack(name, file), content));
        expect(plan.blocked).toBe(true);
        expect(blockers(plan)).toEqual([`unmanaged-collision ${file}`]);
        await expect(service.apply(stackName, sha, { requirePlanFingerprint: false, deploy: false, actor: 'test' })).rejects.toThrow();
        expect(await fsp.readFile(inStack(stackName, file), 'utf8')).toBe(content);
    });

    it('still blocks on a recovery file of another stack, in a folder below, or replaced by a link', async () => {
        const other = await create(FILES);
        const foreign = await capture(other);
        const { plan } = await planWith(async (name) => {
            const own = await capture(name);
            await fsp.writeFile(inStack(name, foreign), 'services: {}\n');
            await fsp.mkdir(inStack(name, 'below'));
            await fsp.rename(inStack(name, own), inStack(name, `below/${own}`));
            await fsp.symlink('Dockerfile', inStack(name, own));
        });
        expect(blockers(plan).map((line) => line.replace(/-[0-9a-f]{12}/, '-ID')).sort()).toEqual([
            'type-changed .sencho-recovery-ID.yml',
            'unmanaged-collision .sencho-recovery-ID.yml',
            'unmanaged-collision below/.sencho-recovery-ID.yml',
        ]);
    });

    it('does not overwrite or take over a recovery file when the repository ships its name', async () => {
        const stackName = await create(FILES);
        const own = await capture(stackName);
        const content = await fsp.readFile(inStack(stackName, own), 'utf8');
        const sha = commit({ ...FILES, [own]: 'services: {web: {image: other}}\n' });
        const plan = await pullPlan(stackName);
        expect(blockers(plan)).toEqual([`unmanaged-collision ${own}`]);
        await expect(service.apply(stackName, sha, { requirePlanFingerprint: false, deploy: false, actor: 'test' })).rejects.toThrow();
        expect(await fsp.readFile(inStack(stackName, own), 'utf8')).toBe(content);
    });

    it('does not count recovery files towards the scan limit', async () => {
        const stackName = await create(FILES);
        await capture(stackName);
        await capture(stackName);
        const { GitProjectManifestService } = await import('../services/GitProjectManifestService');
        const manifests = GitProjectManifestService.getInstance();
        const manifest = await manifests.readManifest(stackName, 'https://github.com/example/repo.git', 'main');
        if (manifest === null || 'corrupt' in manifest) throw new Error('no manifest');
        const [context] = manifest.buildContexts;
        const entries = (await fsp.readdir(inStack(stackName, ''))).length;
        expect(await manifests.verifyContextOnDisk(stackName, context, new Set(['compose.yaml']), { ...manifests.boundsConfig(), maxFiles: entries - 2 })).toEqual([]);
    });

    it('takes a change next to the marker of a Blueprint', async () => {
        const { plan } = await planWith((name) => fsp.writeFile(
            inStack(name, '.blueprint.json'),
            JSON.stringify({ blueprintId: 7, revision: 2, lastApplied: 1700000000000, applicationId: 'app' }, null, 2),
        ));
        expect(blockers(plan)).toEqual([]);
    });

    it('takes a change next to the work directory of a recorded restore, and not of another', async () => {
        const recorded = randomUUID();
        const unknown = randomUUID();
        const raw = db.getDb();
        raw.pragma('foreign_keys = OFF');
        raw.prepare(`INSERT INTO recovery_restore_intents (id, operation_id, point_id, target_mode, target_volume, phase, actor, process_epoch, created_at, updated_at)
            VALUES (?, 'op', 'point', 'staged_overwrite', 'fs:data', 'completion_unknown', 'test', 'epoch', 1, 1)`).run(recorded);
        raw.pragma('foreign_keys = ON');
        const { plan } = await planWith(async (name) => {
            for (const id of [recorded, unknown]) {
                await fsp.mkdir(inStack(name, `data/.sencho-restore-${id}`), { recursive: true });
                await fsp.writeFile(inStack(name, `data/.sencho-restore-${id}/plan.json`), '{}');
            }
        });
        expect(blockers(plan)).toEqual([`unmanaged-collision data/.sencho-restore-${unknown}/plan.json`]);
    });
});
