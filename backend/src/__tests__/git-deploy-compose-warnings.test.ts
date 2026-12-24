/**
 * What a failed deploy of a Git project keeps of Compose's output. `docker` is
 * a script whose checks pass and whose other commands fail, and which writes a
 * warning unless it is asked for errors only; the Docker daemon is a server with nothing
 * on it, and the Git transport is a stub. Everything between them is real.
 */
import { promises as fsp } from 'fs';
import http from 'http';
import type { AddressInfo } from 'net';
import jwt from 'jsonwebtoken';
import path from 'path';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { signTestSession } from './helpers/sessionToken';
import { cleanupTestDb, setupTestDb, TEST_JWT_SECRET, TEST_USERNAME } from './helpers/setupTestDb';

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
vi.mock('../services/gitops/preflight', async (original) => ({
    ...(await original<typeof import('../services/gitops/preflight')>()),
    isPreflightBlocked: () => false,
}));

const NAME = 'name_in_the_file';
const OTHER_NAME = 'name_in_the_project';
const REASON = 'pull access denied for nginx';
const DOCKER = `#!/bin/sh
warn=yes
if [ "$1" = --log-level ]; then [ "$2" = error ] && warn=no; shift 2; fi
name=${OTHER_NAME}
grep -q _file: compose.yaml && name=${NAME}
[ $warn = yes ] && echo "zorp <<$name>>" >&2
if [ -e "$(dirname "$0")/unreadable" ]; then
  case " $* " in *" --no-env-resolution "*) exit 0 ;; *" config "*) echo "zorp <<${NAME}>>" >&2; exit 1 ;; esac
fi
case " $* " in
  *" config "*json*) echo '{"name":"p","services":{"web":{"image":"nginx"}}}' ;;
  *" config "*) ;;
  *) echo "${REASON}" >&2; exit 1 ;;
esac
`;
const WEB = 'services:\n  web:\n    image: nginx\n';
const OUTSIDE = '/srv/app/outside.env';
const naming = (key: string) => `${WEB}    ${key}: ${OUTSIDE}\n`;

describe('a deploy of a Git project that fails after its check passed', () => {
    let tmpDir: string;
    let daemon: http.Server;
    const original = { PATH: process.env.PATH, DOCKER_HOST: process.env.DOCKER_HOST };
    let app: import('express').Express;
    let GitSourceService: typeof import('../services/GitSourceService').GitSourceService;
    let UNREADABLE_ENV_FILE: string;
    let ComposeService: typeof import('../services/ComposeService').ComposeService;
    let BlueprintService: typeof import('../services/BlueprintService').BlueprintService;
    let DatabaseService: typeof import('../services/DatabaseService').DatabaseService;
    let nodeId: number;
    let logged: string[];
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
        ({ app } = await import('../index'));
        ({ GitSourceService, UNREADABLE_ENV_FILE } = await import('../services/GitSourceService'));
        ({ ComposeService } = await import('../services/ComposeService'));
        ({ BlueprintService } = await import('../services/BlueprintService'));
        ({ DatabaseService } = await import('../services/DatabaseService'));
        nodeId = (await import('../services/NodeRegistry')).NodeRegistry.getInstance().getDefaultNodeId();
    });

    beforeEach(() => {
        logged = [];
        for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const) {
            vi.spyOn(console, method).mockImplementation((...args: unknown[]) => { logged.push(args.map(String).join(' ')); });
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

    function commit(compose: string): string {
        const sha = (++counter).toString(16).padStart(40, '0');
        mockResolveRef.mockResolvedValue({ commitSha: sha, kind: 'branch', ref: 'main' });
        mockFetchAtCommit.mockImplementation(async (req: { workspaceRoot: string }) => {
            const dir = path.join(req.workspaceRoot, 'repo');
            await fsp.mkdir(dir, { recursive: true });
            await fsp.writeFile(path.join(dir, 'compose.yaml'), compose);
            return { commitSha: sha, dir };
        });
        return sha;
    }

    function kept(): string {
        const db = DatabaseService.getInstance().getDb();
        const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>;
        return JSON.stringify(tables.map(({ name }) => db.prepare(`SELECT * FROM "${name}"`).all())) + logged.join('\n');
    }

    async function applied(compose: string): Promise<{ stackName: string; result: unknown }> {
        const stackName = `warn-${counter}`;
        commit(WEB);
        await GitSourceService.getInstance().createStackFromGit({
            stackName, repoUrl: 'https://github.com/example/repo.git', branch: 'main', composePaths: ['compose.yaml'],
            contextDir: null, syncEnv: false, envPath: null, authType: 'none', token: null,
            autoApplyOnWebhook: false, autoDeployOnApply: false,
        });
        const sha = commit(compose);
        expect((await GitSourceService.getInstance().pull(stackName)).validation).toEqual({ ok: true });
        const result = await GitSourceService.getInstance().apply(stackName, sha, { requirePlanFingerprint: false, deploy: true, actor: 'test' });
        return { stackName, result };
    }

    async function blueprintOutcome(compose: string): Promise<unknown> {
        const service = BlueprintService.getInstance();
        const db = DatabaseService.getInstance();
        const blueprint = db.createBlueprint({
            name: `warn-bp-${++counter}`, description: null, compose_content: WEB, selector: { type: 'nodes', ids: [nodeId] },
            drift_mode: 'observe', classification: 'stateless', classification_reasons: [], enabled: true, created_by: null,
        });
        const outcome = await service.deployAuthorizedMaterialization({
            blueprint, node: db.getNode(nodeId)!, composeContent: compose, auditPath: '/api/blueprints/test/rollout',
            marker: { blueprintId: blueprint.id, revision: 1, lastApplied: 1 },
        });
        expect(db.getDeployment(blueprint.id, nodeId)?.last_error).toBeTruthy();
        return outcome;
    }

    /** The body of a remote rollout, as the control instance sends it. */
    function applyLocal(stackName: string, compose: string, extra: object) {
        const token = jwt.sign({ scope: 'node_proxy' }, TEST_JWT_SECRET, { expiresIn: '1m' });
        return request(app).post('/api/blueprints/apply-local').set('Authorization', `Bearer ${token}`).send({
            stackName, composeContent: compose, markerContent: JSON.stringify({ blueprintId: 9000 + counter, revision: 1, lastApplied: 1 }), ...extra,
        });
    }

    const keys = ['env_file', 'label_file'];

    it.each(keys)('gives the cause and no warning when a stack that names a host %s is applied, and when the deploy is retried', async (key) => {
        const { stackName, result } = await applied(naming(key));
        expect(JSON.stringify(result)).toContain(REASON);
        const retried = await GitSourceService.getInstance().retry(stackName, { actor: 'test' });
        expect(JSON.stringify(retried)).toContain(REASON);
        expect(JSON.stringify([result, retried])).not.toContain(NAME);
        expect(kept()).toContain(REASON);
        expect(kept()).not.toContain(NAME);
    });

    it.each(keys)('gives the cause and no warning when a stack that names a host %s is created with a deploy', async (key) => {
        commit(naming(key));
        const token = signTestSession({ username: TEST_USERNAME, role: 'admin' }, TEST_JWT_SECRET, { expiresIn: '5m' });
        const res = await request(app).post('/api/stacks/from-git').set('Authorization', `Bearer ${token}`).send({
            stack_name: `warn-new-${counter}`, repo_url: 'https://github.com/example/repo.git', branch: 'main',
            compose_path: 'compose.yaml', auth_type: 'none', deploy_now: true, skip_scan: true,
        });
        expect(res.body.deployError).toContain(REASON);
        expect(JSON.stringify(res.body)).not.toContain(NAME);
        expect(kept()).not.toContain(NAME);
    });

    it('leaves warnings out of the progress stream of a deploy', async () => {
        const { stackName } = await applied(naming('env_file'));
        const sent: string[] = [];
        const ws = { readyState: WebSocket.OPEN, send: (text: string) => { sent.push(text); } } as unknown as WebSocket;
        await expect(ComposeService.getInstance(nodeId).deployStack(stackName, ws)).rejects.toThrow(REASON);
        expect(sent.join('')).toContain(REASON);
        expect(sent.join('')).not.toContain(NAME);
    });

    it.each(keys)('gives the cause and no warning when a rollout names a host %s', async (key) => {
        const outcome = await blueprintOutcome(naming(key));
        const remote = await applyLocal(`warn-remote-${counter}`, naming(key), { allowGitManagedContent: true });
        for (const text of [JSON.stringify(outcome), JSON.stringify(remote.body)]) {
            expect(text).toContain(REASON);
            expect(text).not.toContain(NAME);
        }
        expect(kept()).not.toContain(NAME);
    });

    it('checks a rollout on the node that deploys it', async () => {
        await fsp.writeFile(path.join(tmpDir, 'bin', 'unreadable'), '');
        try {
            expect(await blueprintOutcome(naming('env_file'))).toEqual({ status: 'failed', error: UNREADABLE_ENV_FILE, code: undefined });
            const remote = await applyLocal(`warn-remote-${counter}`, naming('env_file'), { allowGitManagedContent: true });
            expect(remote.body.error).toBe(UNREADABLE_ENV_FILE);
            expect(kept()).not.toContain(NAME);
        } finally {
            await fsp.rm(path.join(tmpDir, 'bin', 'unreadable'));
        }
    });

    /** A stack of an earlier rollout that names a host file. */
    async function earlierRollout(): Promise<{ stackName: string; dir: string }> {
        const stackName = `warn-replaced-${++counter}`;
        const dir = path.join(process.env.COMPOSE_DIR!, stackName);
        await fsp.mkdir(dir);
        await fsp.writeFile(path.join(dir, 'compose.yaml'), naming('env_file'));
        await fsp.writeFile(path.join(dir, '.blueprint.json'), JSON.stringify({ blueprintId: 9000 + counter, revision: 1, lastApplied: 1 }));
        return { stackName, dir };
    }

    it('leaves warnings out when a failed rollout brings back the project before it', async () => {
        const { stackName } = await earlierRollout();
        const remote = await applyLocal(stackName, WEB, { allowGitManagedContent: true, captureRecovery: true });
        expect(remote.body.error).toContain(REASON);
        expect(logged.join('\n')).toContain('Compensation failed');
        expect(kept()).not.toContain(NAME);
    });

    it('leaves warnings out when a rollout is rolled back', async () => {
        const { stackName } = await earlierRollout();
        const { StackUpdateRecoveryService } = await import('../services/StackUpdateRecoveryService');
        const recovery = StackUpdateRecoveryService.getInstance();
        const candidate = await recovery.captureCandidate({
            nodeId, stackName, createdBy: 'blueprint-rollout', operationKind: 'deployment',
            gitopsBinding: { gitops_generation_id: 'earlier', gitops_artifact_set_id: null, gitops_source_acceptance_ref: null },
        });
        const restored = await recovery.compensateWithCandidate(candidate.id, (overridePath, invocation, overlay) =>
            ComposeService.getInstance(nodeId).composeUpWithRecoveryOverride(stackName, overridePath, undefined, invocation, overlay));
        expect(restored).toBe(false);
        expect(logged.join('\n')).toContain(REASON);
        expect(kept()).not.toContain(NAME);
    });

    it('checks the project a rollout replaces before it is captured', async () => {
        const { stackName, dir } = await earlierRollout();
        await fsp.writeFile(path.join(tmpDir, 'bin', 'unreadable'), '');
        try {
            const remote = await applyLocal(stackName, WEB, { allowGitManagedContent: true, captureRecovery: true });
            expect(remote.body.error).toBe(UNREADABLE_ENV_FILE);
            expect(kept()).not.toContain(NAME);
            expect(await fsp.readFile(path.join(dir, 'compose.yaml'), 'utf8')).toBe(naming('env_file'));
        } finally {
            await fsp.rm(path.join(tmpDir, 'bin', 'unreadable'));
        }
    });

    it('shows warnings when the project names no env or label file', async () => {
        const { result } = await applied(`# next\n${WEB}`);
        expect(JSON.stringify(result)).toContain(REASON);
        expect(JSON.stringify(result)).toContain(OTHER_NAME);
    });
});
