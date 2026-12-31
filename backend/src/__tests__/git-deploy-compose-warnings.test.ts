/**
 * What Sencho keeps of Compose's output for a Git project. `docker` is a script
 * that reads the env and label files for the commands Compose reads them for.
 * It writes a warning unless it is asked for errors only, and fails every
 * command that is not a check. The Docker daemon is a server with nothing on
 * it, and the Git transport is a stub. Everything between them is real.
 */
import { promises as fsp } from 'fs';
import http from 'http';
import type { AddressInfo } from 'net';
import jwt from 'jsonwebtoken';
import path from 'path';
import { inspect } from 'util';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { generationFixture } from './helpers/gitopsFixtures';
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
/** A line of a build input or a seccomp profile, which Compose prints while it runs the command. */
const RUN_TEXT = 'text_of_the_input';
const DOCKER = `#!/bin/sh
warn=yes
if [ "$1" = --log-level ]; then [ "$2" = error ] && warn=no; shift 2; fi
bin=$(dirname "$0")
echo "$*" >> "$bin/argv"
case " $* " in *" config --quiet"*) kind=check ;; *" config "*json*) kind=render ;; *) kind=other ;; esac
if grep -qs $kind "$bin/hangs"; then echo "zorp <<${NAME}>>" >&2; exec sleep 20; fi
reads=no
grep -qs label_file: compose.yaml && reads=yes
if grep -qs env_file: compose.yaml; then
  case " $* " in
    *" --no-env-resolution "*) ;;
    *" config "*|*" up "*|*" create "*) reads=yes ;;
  esac
fi
[ "$2" = version ] && reads=no
if grep -qs 'services: \\[' compose.yaml; then echo "yaml: not a mapping" >&2; exit 1; fi
# After a render, as when the file changes between the checks and the command.
if grep -qs late "$bin/unreadable"; then case " $* " in *" config "*json*|*" --hash"*) reads=no ;; esac; fi
if [ $reads = yes ] && [ -e "$bin/unreadable" ]; then echo "zorp <<${NAME}>>" >&2; exit 1; fi
name=${OTHER_NAME}
[ $reads = yes ] && name=${NAME}
[ $warn = yes ] && [ ! -e "$bin/says" ] && echo "level=warning msg=\\"The \\\\\\"$name\\\\\\" variable is not set. Defaulting to a blank string.\\"" >&2
case " $* " in *" pull "*|*" ps "*|*" down "*) [ -e "$bin/pulls" ] && exit 0 ;; esac
# The step of a deploy that only fetches and builds. Compose stops it at the volume that its last file names.
case " $* " in
  *" --no-start "*) if [ -e "$bin/stops" ]; then
    echo "#1 RUN cat ${RUN_TEXT}"; [ -e "$bin/says" ] && cat "$bin/says" >&2
    grep -qs clean "$bin/stops" && exit 0
    for arg; do case "$arg" in *image-step.json) volume=$(grep -o 'sencho-image-step-[0-9a-f-]*' "$arg" | head -1) ;; esac; done
    echo "external volume \\"$volume\\" not found" >&2; exit 1
  fi ;;
esac
# These are opened by the command itself, so a check accepts the project. A start without a build quotes the image.
if grep -qsE 'build:|seccomp|include:|extends:' compose.yaml || [ -e "$bin/kept" ]; then
  case " $* " in
    *" config "*|*" pull "*|*" ps "*) ;;
    *) echo "#1 RUN cat ${RUN_TEXT}"; echo "${RUN_TEXT}" >&2; [ -e "$bin/succeeds" ] && exit 0; [ -e "$bin/says" ] && cat "$bin/says" >&2 && exit 1 ;;
  esac
fi
case " $* " in
  *" --profile "*" config "*json*) if [ -e at-odds ]; then echo "services conflict" >&2; exit 1; fi; if [ -e model.json ]; then cat model.json; else echo '{"name":"p","services":{}}'; fi ;;
  *" config "*json*) if [ -e own-model.json ]; then cat own-model.json; else echo '{"name":"p","services":{"web":{"image":"nginx"}}}'; fi ;;
  *" config "*) ;;
  *) echo "${REASON}" >&2; exit 1 ;;
esac
`;
const WEB = 'services:\n  web:\n    image: nginx\n';
const OUTSIDE = '/srv/app/outside.env';
const naming = (key: string) => `${WEB}    ${key}: ${OUTSIDE}\n`;

describe('the output of Docker Compose for a Git project', () => {
    let tmpDir: string;
    let daemon: http.Server;
    const original = { PATH: process.env.PATH, DOCKER_HOST: process.env.DOCKER_HOST };
    let app: import('express').Express;
    let GitSourceService: typeof import('../services/GitSourceService').GitSourceService;
    let messages: typeof import('../helpers/gitComposeOutput');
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
        ({ GitSourceService } = await import('../services/GitSourceService'));
        messages = await import('../helpers/gitComposeOutput');
        ({ ComposeService } = await import('../services/ComposeService'));
        ({ BlueprintService } = await import('../services/BlueprintService'));
        ({ DatabaseService } = await import('../services/DatabaseService'));
        nodeId = (await import('../services/NodeRegistry')).NodeRegistry.getInstance().getDefaultNodeId();
    });

    beforeEach(() => {
        logged = [];
        for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const) {
            vi.spyOn(console, method).mockImplementation((...args: unknown[]) => { logged.push(args.map((arg) => (typeof arg === 'string' ? arg : inspect(arg))).join(' ')); });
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

    function commit(compose: string, others: Record<string, string> = {}, composePath = 'compose.yaml'): string {
        const sha = (++counter).toString(16).padStart(40, '0');
        mockResolveRef.mockResolvedValue({ commitSha: sha, kind: 'branch', ref: 'main' });
        mockFetchAtCommit.mockImplementation(async (req: { workspaceRoot: string }) => {
            const dir = path.join(req.workspaceRoot, 'repo');
            for (const [file, content] of Object.entries({ ...others, [composePath]: compose })) {
                await fsp.mkdir(path.dirname(path.join(dir, file)), { recursive: true });
                await fsp.writeFile(path.join(dir, file), content);
            }
            return { commitSha: sha, dir };
        });
        return sha;
    }

    /** Run `fn` while Compose cannot parse the env and label files. */
    function unreadable<T>(fn: () => Promise<T>, when: 'always' | 'late' = 'always'): Promise<T> {
        return withFlag('unreadable', when, fn);
    }

    /** Run `fn` while the script finds this file next to it. */
    async function withFlag<T>(name: string, content: string, fn: () => Promise<T>): Promise<T> {
        const flag = path.join(tmpDir, 'bin', name);
        await fsp.writeFile(flag, content);
        try {
            return await fn();
        } finally {
            await fsp.rm(flag);
        }
    }

    function kept(): string {
        const db = DatabaseService.getInstance().getDb();
        const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>;
        return JSON.stringify(tables.map(({ name }) => db.prepare(`SELECT * FROM "${name}"`).all())) + logged.join('\n');
    }

    async function applied(compose: string, others?: Record<string, string>): Promise<{ stackName: string; result: unknown }> {
        const stackName = `warn-${counter}`;
        commit(WEB);
        await GitSourceService.getInstance().createStackFromGit({
            stackName, repoUrl: 'https://github.com/example/repo.git', branch: 'main', composePaths: ['compose.yaml'],
            contextDir: null, syncEnv: false, envPath: null, authType: 'none', token: null,
            autoApplyOnWebhook: false, autoDeployOnApply: false,
        });
        const sha = commit(compose, others);
        expect((await GitSourceService.getInstance().pull(stackName)).validation).toEqual({ ok: true });
        const result = await GitSourceService.getInstance().apply(stackName, sha, { requirePlanFingerprint: false, deploy: true, actor: 'test' });
        return { stackName, result };
    }

    async function blueprintOutcome(compose: string, application: { applicationId?: string } = { applicationId: 'app' }): Promise<unknown> {
        const service = BlueprintService.getInstance();
        const db = DatabaseService.getInstance();
        const blueprint = db.createBlueprint({
            name: `warn-bp-${++counter}`, description: null, compose_content: WEB, selector: { type: 'nodes', ids: [nodeId] },
            drift_mode: 'observe', classification: 'stateless', classification_reasons: [], enabled: true, created_by: null,
        });
        const outcome = await service.deployAuthorizedMaterialization({
            blueprint, node: db.getNode(nodeId)!, composeContent: compose, auditPath: '/api/blueprints/test/rollout',
            marker: { blueprintId: blueprint.id, revision: 1, lastApplied: 1, ...application },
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
        await unreadable(async () => {
            expect(await blueprintOutcome(naming('env_file'))).toEqual({ status: 'failed', error: messages.UNREADABLE_ENV_FILE, code: undefined });
            const remote = await applyLocal(`warn-remote-${counter}`, naming('env_file'), { allowGitManagedContent: true });
            expect(remote.body.error).toBe(messages.UNREADABLE_ENV_FILE);
            expect(kept()).not.toContain(NAME);
        });
    });

    /** A stack of an earlier rollout that names a host file. */
    async function earlierRollout(application: { applicationId?: string } = { applicationId: 'app' }): Promise<{ stackName: string; dir: string }> {
        const stackName = `warn-replaced-${++counter}`;
        const dir = path.join(process.env.COMPOSE_DIR!, stackName);
        await fsp.mkdir(dir);
        await fsp.writeFile(path.join(dir, 'compose.yaml'), naming('env_file'));
        await fsp.writeFile(path.join(dir, '.blueprint.json'), JSON.stringify({ blueprintId: 9000 + counter, revision: 1, lastApplied: 1, ...application }));
        return { stackName, dir };
    }

    it('leaves warnings out when a failed rollout brings back the project before it', async () => {
        const { stackName } = await earlierRollout();
        const remote = await withFlag('stops', '', () => applyLocal(stackName, WEB, { allowGitManagedContent: true, captureRecovery: true }));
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
        await unreadable(async () => {
            const remote = await applyLocal(stackName, WEB, { allowGitManagedContent: true, captureRecovery: true });
            expect(remote.body.error).toBe(messages.UNREADABLE_ENV_FILE);
            expect(kept()).not.toContain(NAME);
            expect(await fsp.readFile(path.join(dir, 'compose.yaml'), 'utf8')).toBe(naming('env_file'));
        });
    });

    it('shows warnings when the project names no env or label file', async () => {
        const { result } = await applied(`# next\n${WEB}`);
        expect(JSON.stringify(result)).toContain(REASON);
        expect(JSON.stringify(result)).toContain(OTHER_NAME);
    });

    /** Call a stack route as an admin. */
    function call(method: 'get' | 'post', stackName: string, route: string) {
        const token = signTestSession({ username: TEST_USERNAME, role: 'admin' }, TEST_JWT_SECRET, { expiresIn: '5m' });
        return request(app)[method](`/api/stacks/${stackName}/${route}`).set('Authorization', `Bearer ${token}`).send(method === 'post' ? {} : undefined);
    }

    /** A stack folder that no Git source and no rollout put there. */
    async function localStack(compose: string): Promise<string> {
        const stackName = `warn-local-${++counter}`;
        const dir = path.join(process.env.COMPOSE_DIR!, stackName);
        await fsp.mkdir(dir);
        await fsp.writeFile(path.join(dir, 'compose.yaml'), compose);
        return stackName;
    }

    const unreadableMessage = (key: string) => (key === 'env_file' ? messages.UNREADABLE_ENV_FILE : messages.UNREADABLE_PROJECT);

    it.each(keys)('says what to check when an action reads a host %s that Compose cannot parse', async (key) => {
        const { stackName } = await applied(naming(key));
        await unreadable(async () => {
            const deploy = await call('post', stackName, 'deploy');
            expect(deploy.body.error).toContain(unreadableMessage(key));
            const answers = [JSON.stringify(deploy.body)];
            for (const route of [
                'update', 'pull-images', 'services/web/update', 'down', 'restart', 'stop', 'start', 'rollback', 'backup',
                'update-preview', 'preflight/run', 'drift/recheck',
            ]) {
                const res = await call('post', stackName, route);
                expect(res.text, route).not.toContain('Cannot ');
                answers.push(res.text);
            }
            for (const route of ['env-inventory', 'update-readiness', 'rollback-readiness', 'update-preview', 'preflight']) {
                const res = await call('get', stackName, route);
                expect(res.text, route).not.toContain('Cannot ');
                answers.push(res.text);
            }
            for (const answer of answers) expect(answer).not.toContain(NAME);
        });
        expect(kept()).not.toContain(NAME);
    });

    it.each(keys)('says so in the progress stream when it leaves out what Compose writes about a host %s', async (key) => {
        const { stackName } = await applied(naming(key));
        const sent: string[] = [];
        const ws = { readyState: WebSocket.OPEN, send: (text: string) => { sent.push(text); } } as unknown as WebSocket;
        await unreadable(() => expect(ComposeService.getInstance(nodeId).deployStack(stackName, ws)).rejects.toThrow(unreadableMessage(key)), 'late');
        const stream = sent.join('');
        expect(stream.split(messages.LEFT_OUT_STREAM.refused)).toHaveLength(2);
        expect(stream).toContain(unreadableMessage(key));
        expect(stream).not.toContain(NAME);
    });

    it.each(keys)('says what to check when the project itself is validated: %s', async (key) => {
        const { stackName } = await applied(naming(key));
        await unreadable(() => expect(ComposeService.getInstance(nodeId).validateExactComposeInvocation(stackName))
            .rejects.toThrow(unreadableMessage(key)));
    });

    it('checks the services that the command names', async () => {
        const { stackName } = await applied(naming('env_file'));
        const argv = path.join(tmpDir, 'bin', 'argv');
        await fsp.rm(argv);
        await expect(ComposeService.getInstance(nodeId).updateService(stackName, 'web', false)).rejects.toThrow(REASON);
        expect(await fsp.readFile(argv, 'utf8')).toMatch(/config --quiet web\n/);
    });

    it('shows what Compose writes about a stack that is not from Git', async () => {
        const stackName = await localStack(naming('env_file'));
        await unreadable(async () => {
            const sent: string[] = [];
            const ws = { readyState: WebSocket.OPEN, send: (text: string) => { sent.push(text); } } as unknown as WebSocket;
            await expect(ComposeService.getInstance(nodeId).deployStack(stackName, ws)).rejects.toThrow(NAME);
            expect(sent.join('')).toContain(NAME);
            await expect(ComposeService.getInstance(nodeId).validateExactComposeInvocation(stackName)).rejects.toThrow(NAME);
        }, 'late');
    });

    /** A project whose compose file names a variable without a value, and, with a default, the one in the host file. */
    const withVariable = (compose: string) => compose.replace('image: nginx\n', `image: nginx\n    command: \${${OTHER_NAME}} \${${NAME}:-default}\n`);

    interface Report {
        findings: Array<{ ruleId: string; title: string }>;
        coverage: { state: string; skipped: Array<{ ruleId: string; missing: string[] }> };
    }
    async function preflight(stackName: string) {
        const res = await call('post', stackName, 'preflight/run');
        expect(res.status).toBe(200);
        const report = res.body as Report;
        const gaps = report.coverage.skipped.filter(({ missing }) => missing.includes('env-file-variables')).map(({ ruleId }) => ruleId);
        return { unset: report.findings.filter(({ ruleId }) => ruleId === 'env-unset'), gaps, state: report.coverage.state };
    }

    it('leaves the variables in a host env_file out of Compose Doctor, and says so', async () => {
        const { stackName } = await applied(withVariable(naming('env_file')));
        const { unset, gaps, state } = await preflight(stackName);
        // The compose files are still checked.
        expect(unset.map(({ title }) => title)).toEqual([`Unset variable ${OTHER_NAME}`]);
        expect(gaps).toEqual(['env-unset', 'env-literal-dollar']);
        expect(state).toBe('partial');
    });

    it('checks no variables in Compose Doctor when the project reads a label file, and says so', async () => {
        const { stackName } = await applied(withVariable(naming('label_file')));
        const { unset, gaps, state } = await preflight(stackName);
        expect(unset).toEqual([]);
        expect(gaps).toEqual(['env-unset', 'env-literal-dollar']);
        expect(state).toBe('partial');
    });

    it('checks every variable in Compose Doctor when a Git project names no such file, or the stack is not from Git', async () => {
        const { stackName } = await applied(withVariable(`# next\n${WEB}`));
        for (const name of [stackName, await localStack(withVariable(WEB))]) {
            const { unset, gaps } = await preflight(name);
            expect(JSON.stringify(unset)).toContain(OTHER_NAME);
            expect(gaps).toEqual([]);
        }
        const { gaps } = await preflight(await localStack(naming('env_file')));
        expect(gaps).toEqual([]);
    });

    it.each(keys)('counts only a variable of the compose files as missing in the environment inventory: %s', async (key) => {
        const { stackName } = await applied(withVariable(naming(key)));
        const res = await call('get', stackName, 'env-inventory');
        const items = (res.body as { items: Array<{ key: string; status: string }> }).items;
        expect(items.filter((item) => item.status === 'missing').map((item) => item.key)).toEqual([OTHER_NAME]);
    });

    it('says what to check when the project a rollback replaces cannot be read', async () => {
        const { stackName } = await earlierRollout();
        const { StackUpdateRecoveryService } = await import('../services/StackUpdateRecoveryService');
        const { restoreTargetToGeneration } = await import('../services/gitops/rolloutRecovery');
        const recovery = StackUpdateRecoveryService.getInstance();
        const candidate = await recovery.captureCandidate({
            nodeId, stackName, createdBy: 'blueprint-rollout', operationKind: 'deployment',
            gitopsBinding: { gitops_generation_id: 'earlier', gitops_artifact_set_id: null, gitops_source_acceptance_ref: null },
        });
        vi.spyOn(recovery, 'getCurrent').mockReturnValue({ ...candidate, gitops_generation_id: 'earlier' });
        await unreadable(async () => {
            const local = await restoreTargetToGeneration({
                app: { id: 'app' } as never, stackName, nodeId, generationId: 'earlier', actor: 'test', role: 'admin', scopedActions: [],
            });
            const route = await call('post', stackName, 'rollback');
            for (const text of [JSON.stringify(local), route.text]) {
                expect(text).toContain(messages.UNREADABLE_ENV_FILE);
                expect(text).not.toContain(NAME);
            }
        });
        expect(kept()).not.toContain(NAME);
    });

    /** A progress stream that keeps what it is sent. */
    function progress(): { ws: WebSocket; text: () => string } {
        const sent: string[] = [];
        const ws = { readyState: WebSocket.OPEN, send: (text: string) => { sent.push(text); } } as unknown as WebSocket;
        return { ws, text: () => sent.join('') };
    }

    const building = (build: string) => `services:\n  web:\n    image: nginx\n    build: ${build}\n`;
    const HOST_BUILD = building('{ context: ., dockerfile: /srv/app/Dockerfile }');
    const outsideInputs: Array<[string, string]> = [
        ['a host context', building('/srv/app')],
        ['a host Dockerfile', HOST_BUILD],
        ['a host additional context', building('{ context: ., additional_contexts: { conf: /srv/conf } }')],
        ['a build path with a variable', building('{ context: "${SRC:-.}" }')],
        ['a build path with a backslash', building(`{ context: '..\\\\app' }`)],
        ['a host seccomp profile', `${WEB}    security_opt: [ "seccomp:/srv/profile.json" ]\n`],
    ];

    it.each(outsideInputs)('leaves out the output of a deploy that opens %s', async (_name, compose) => {
        const { stackName, result } = await applied(compose);
        const retried = await GitSourceService.getInstance().retry(stackName, { actor: 'test' });
        const deploy = await call('post', stackName, 'deploy');
        for (const text of [JSON.stringify(result), JSON.stringify(retried), deploy.text]) {
            expect(text).toContain(messages.RUN_INPUT_FAILURE);
            expect(text).not.toContain(RUN_TEXT);
        }
        const { ws, text } = progress();
        await expect(ComposeService.getInstance(nodeId).deployStack(stackName, ws)).rejects.toThrow(messages.RUN_INPUT_FAILURE);
        expect(text().split(messages.LEFT_OUT_STREAM['run-input'])).toHaveLength(2);
        expect(text() + kept()).not.toContain(RUN_TEXT);
    });

    it('leaves out the output of a build that works', async () => {
        const { stackName } = await applied(HOST_BUILD);
        const { ws, text } = progress();
        await withFlag('succeeds', '', async () => {
            await ComposeService.getInstance(nodeId).deployStack(stackName, ws);
            expect(text()).toContain(messages.LEFT_OUT_STREAM['run-input']);
            expect(text() + kept()).not.toContain(RUN_TEXT);
        });
    });

    it('leaves out the output of the step that builds before the containers are replaced, and goes on to replace them', async () => {
        const { stackName } = await applied(HOST_BUILD);
        const { ws, text } = progress();
        const argvFile = path.join(tmpDir, 'bin', 'argv');
        const before = (await fsp.readFile(argvFile, 'utf8')).length;
        await withFlag('stops', '', () => withFlag('succeeds', '', () => ComposeService.getInstance(nodeId).deployStack(stackName, ws)));
        const ups = (await fsp.readFile(argvFile, 'utf8')).slice(before).split('\n').filter((line) => / up /.test(line));
        expect(ups).toHaveLength(2);
        expect(ups[0]).toContain('--no-start --no-recreate');
        expect(ups[1]).toContain('--pull never --no-build');
        expect(text()).toContain(messages.LEFT_OUT_STREAM['run-input']);
        expect(text() + kept()).not.toContain(RUN_TEXT);
        expect(text() + kept()).not.toContain('sencho-image-step');
    });

    it('leaves out the output of a build when a stack is created with a deploy, updated, or rolled out', async () => {
        commit(HOST_BUILD);
        const token = signTestSession({ username: TEST_USERNAME, role: 'admin' }, TEST_JWT_SECRET, { expiresIn: '5m' });
        const created = await request(app).post('/api/stacks/from-git').set('Authorization', `Bearer ${token}`).send({
            stack_name: `warn-new-${counter}`, repo_url: 'https://github.com/example/repo.git', branch: 'main',
            compose_path: 'compose.yaml', auth_type: 'none', deploy_now: true, skip_scan: true,
        });
        expect(created.body.deployError).toContain(messages.RUN_INPUT_FAILURE);
        const { stackName } = await applied(HOST_BUILD);
        const updates = await withFlag('pulls', '', async () => [
            (await call('post', stackName, 'update')).text,
            await ComposeService.getInstance(nodeId).updateService(stackName, 'web', false).then(() => '', (e: Error) => e.message),
        ]);
        const answers = [
            created.text,
            ...updates,
            JSON.stringify(await blueprintOutcome(HOST_BUILD)),
            (await applyLocal(`warn-remote-${counter}`, HOST_BUILD, { allowGitManagedContent: true })).text,
        ];
        for (const answer of answers) expect(answer).toContain(messages.RUN_INPUT_FAILURE);
        expect(answers.join('') + kept()).not.toContain(RUN_TEXT);
    });

    it('leaves out the output of a build when a failed rollout brings back the project before it', async () => {
        const { stackName, dir } = await earlierRollout();
        await fsp.writeFile(path.join(dir, 'compose.yaml'), HOST_BUILD);
        const remote = await withFlag('stops', '', () => applyLocal(stackName, WEB, { allowGitManagedContent: true, captureRecovery: true }));
        expect(remote.body.error).toContain(messages.RUN_INPUT_FAILURE);
        expect(logged.join('\n')).toContain('Compensation failed');
        expect(kept()).not.toContain(RUN_TEXT);
    });

    it.each([['build', 'restart', HOST_BUILD], ['build', 'start', HOST_BUILD], ['seccomp profile', 'restart', outsideInputs[5][1]], ['seccomp profile', 'start', outsideInputs[5][1]]] as const)(
        'leaves out what Compose writes about a host %s when it runs %s', async (_name, action, compose) => {
            const { stackName } = await applied(compose);
            const { ws, text } = progress();
            await expect(ComposeService.getInstance(nodeId).runCommand(stackName, action, ws)).rejects.toThrow(messages.RUN_INPUT_FAILURE);
            expect(text()).toContain(messages.LEFT_OUT_STREAM['run-input']);
            expect(text() + kept()).not.toContain(RUN_TEXT);
        },
    );

    it.each([['build', HOST_BUILD], ['seccomp profile', outsideInputs[5][1]]])(
        'leaves out the output of an action after the repository stops naming a host %s', async (_name, compose) => {
            const { stackName } = await applied(compose);
            await fsp.writeFile(path.join(process.env.COMPOSE_DIR!, stackName, 'compose.yaml'), WEB);
            // The image and the container of the earlier deploy still hold the text.
            await withFlag('kept', '', async () => {
                expect((await call('post', stackName, 'deploy')).text).toContain(messages.RUN_INPUT_FAILURE);
                const { ws, text } = progress();
                await expect(ComposeService.getInstance(nodeId).deployStack(stackName, ws)).rejects.toThrow(messages.RUN_INPUT_FAILURE);
                expect(text()).toContain(messages.LEFT_OUT_STREAM['run-input']);
                expect(text() + kept()).not.toContain(RUN_TEXT);
            });
        },
    );

    const stackDir = (stackName: string) => path.join(process.env.COMPOSE_DIR!, stackName);
    const write = (stackName: string, compose: string) => fsp.writeFile(path.join(stackDir(stackName), 'compose.yaml'), compose);
    /** What Sencho has stored about the inputs of a stack. */
    const recorded = (stackName: string) => DatabaseService.getInstance().getSystemState(`git_outside_inputs:${nodeId}:${stackName}`);
    const OWN_BUILD = building('.');

    /** Compose follows this path. Sencho does not. */
    const UNREADABLE_BY_SENCHO = `include: [ "\${PART:-part}.yaml" ]\n${WEB}`;

    it.each(['stack', 'decrypted'])('remembers what the model names of a project that only Compose can read when a command creates from it, not when a view does: %s folder', async (folder) => {
        const { stackName } = await applied(WEB);
        await write(stackName, UNREADABLE_BY_SENCHO);
        await fsp.writeFile(path.join(stackDir(stackName), 'model.json'), JSON.stringify({ services: { web: { build: { context: HOST_FOLDER }, label_file: ['/srv/app.labels'] } } }));
        await call('get', stackName, 'env-inventory');
        expect(recorded(stackName)).toBeNull();
        const deploy = () => ComposeService.getInstance(nodeId).deployStack(stackName).then(() => '', (e: Error) => e.message);
        const { runWithDecryptedComposeOutput } = await import('../helpers/decryptedComposeOutput');
        const message = await (folder === 'decrypted' ? runWithDecryptedComposeOutput({ stackName, nodeId }, deploy) : deploy());
        expect(message).not.toContain(RUN_TEXT);
        expect(recorded(stackName)).toBe('label_file,build,unread');
        // The containers hold what the project named, also after it changes.
        await write(stackName, WEB);
        await fsp.rm(path.join(stackDir(stackName), 'model.json'));
        await withFlag('kept', '', async () => {
            expect(await deploy()).toContain(messages.WAS_UNREAD_FAILURE);
            await withFlag('succeeds', '', () => folder === 'decrypted' ? runWithDecryptedComposeOutput({ stackName, nodeId }, deploy) : deploy());
            // The image that the project built is still there.
            expect(recorded(stackName)).toBe('label_file,build');
            expect(await deploy()).toContain(messages.RUN_INPUT_FAILURE);
        });
        expect(kept()).not.toContain(RUN_TEXT);
    });

    /** Compose accepts a project whose image takes its tag from a file that the repository does not hold. */
    async function unreadStack(): Promise<string> {
        const { stackName } = await applied(WEB);
        await write(stackName, 'include: [ { path: part.yaml, env_file: ../outside.env } ]\n');
        await fsp.writeFile(path.join(stackDir(stackName), 'part.yaml'), 'services:\n  web:\n    image: "nginx:${TAG}"\n');
        return stackName;
    }
    /** Run `fn` while a command that fails writes the name of that image. */
    const saysImage = <T>(fn: () => Promise<T>) => withFlag('says', `Image nginx:${NAME} Error`, fn);
    const pullByName = async (stackName: string) => {
        const { ws, text } = progress();
        await expect(saysImage(() => ComposeService.getInstance(nodeId).deployStack(stackName, ws, false, undefined, { pullServices: [], pullRefs: [{ ref: `nginx:${NAME}` }] })))
            .rejects.toThrow();
        return text();
    };

    it('leaves out all output of the commands on a project that only Compose can read, in the answer, the stream and what is kept', async () => {
        const stackName = await unreadStack();
        const { ws, text } = progress();
        const answers: string[] = [];
        await saysImage(async () => {
            const compose = ComposeService.getInstance(nodeId);
            await expect(compose.deployStack(stackName, ws)).rejects.toThrow(messages.UNREAD_PROJECT_FAILURE);
            await expect(compose.updateStack(stackName, ws)).rejects.toThrow(messages.UNREAD_PROJECT_FAILURE);
            await expect(compose.updateService(stackName, 'web', false)).rejects.toThrow(messages.UNREAD_PROJECT_FAILURE);
            for (const action of ['stop', 'restart', 'down'] as const) {
                await expect(compose.runCommand(stackName, action, ws), action).rejects.toThrow(messages.UNREAD_PROJECT_FAILURE);
            }
            for (const route of ['deploy', 'update', 'pull-images']) answers.push((await call('post', stackName, route)).text);
        });
        for (const answer of answers) expect(answer).toContain(messages.UNREAD_PROJECT_FAILURE);
        expect(text()).toContain(messages.LEFT_OUT_STREAM.unread);
        const pulled = await pullByName(stackName);
        expect(pulled).toContain(messages.LEFT_OUT_STREAM.unread);
        for (const shown of [...answers, text(), pulled, kept()]) {
            for (const left of [NAME, RUN_TEXT]) expect(shown).not.toContain(left);
        }
        // The model names no input, so only the project itself is remembered.
        expect(recorded(stackName)).toBe('unread');
    });

    it('asks Compose nothing about a pull by name in the folder for decrypted files, whose output is never shown', async () => {
        const stackName = await unreadStack();
        const argv = path.join(tmpDir, 'bin', 'argv');
        const before = await fsp.readFile(argv, 'utf8');
        const { runWithDecryptedComposeOutput } = await import('../helpers/decryptedComposeOutput');
        const args = ['pull', 'nginx'];
        const rule = await runWithDecryptedComposeOutput({ stackName, nodeId }, () => messages.gitComposeCommand(args, stackDir(stackName), nodeId));
        expect(rule).toEqual({ spawnArgs: args, fileKeys: [], runInputs: [] });
        expect(await fsp.readFile(argv, 'utf8')).toBe(before);
    });

    it('remembers a host profile that only a container of pre_start names, and leaves out the output', async () => {
        const { stackName } = await applied(WEB);
        const hook = { command: ['true'], security_opt: ['seccomp:/srv/profile.json'] };
        await write(stackName, JSON.stringify({ services: { web: { image: 'nginx', pre_start: [hook] } } }));
        await fsp.writeFile(path.join(stackDir(stackName), 'model.json'), JSON.stringify({ services: { web: { image: 'nginx', pre_start: [hook] } } }));
        await withFlag('kept', '', async () => expect((await call('post', stackName, 'deploy')).text).toContain(messages.UNREAD_PROJECT_FAILURE));
        expect(recorded(stackName)).toBe('seccomp,unread');
        expect(kept()).not.toContain(RUN_TEXT);
    });

    const included = (build: string) => ({ 'compose.yaml': 'include: [ a/b/c/part.yaml ]\n', 'a/b/c/part.yaml': building(build) });
    const HOST_FOLDER = '/srv/app';
    /** What Compose 5.8 renders for forms that the compose files do not show plainly. DIR is the stack folder. */
    const rendered: Array<[string, string, Record<string, string>, object]> = [
        ['a seccomp profile behind a merge key', 'seccomp',
            { 'compose.yaml': 'x-a: &a\n  security_opt: [ "seccomp:../profile.json" ]\nservices:\n  web:\n    <<: *a\n    image: nginx\n' },
            { security_opt: ['seccomp:../profile.json'] }],
        ['a seccomp profile in the home folder behind a merge key', 'seccomp',
            { 'compose.yaml': 'x-a: &a\n  security_opt: [ "seccomp:~/profile.json" ]\nservices:\n  web:\n    <<: *a\n    image: nginx\n' },
            { security_opt: ['seccomp:~/profile.json'] }],
        ['an SSH agent', 'build', { 'compose.yaml': building('{ context: ., ssh: [ default ] }') }, { build: { context: 'DIR', dockerfile: 'Dockerfile', ssh: ['default'] } }],
        ['a context that is reset', 'build',
            { 'compose.yaml': building('{ context: !reset x, dockerfile: ../Dockerfile }') },
            { build: { context: 'DIR', dockerfile: '../Dockerfile' } }],
        ['a context that an override file resets', 'build',
            { 'compose.yaml': building('{ context: x, dockerfile: ../Dockerfile }'), 'compose.override.yaml': 'services:\n  web:\n    build:\n      context: !reset x\n' },
            { build: { context: 'DIR', dockerfile: '../Dockerfile' } }],
        ['an empty context in an included file', 'build', included('{ context: "", dockerfile: ../Dockerfile }'), { build: { dockerfile: '../Dockerfile' } }],
        ...['github.com', 'git@x', 'service:x'].map((name): [string, string, Record<string, string>, object] => [
            `an included folder that starts with ${name}`, 'build',
            included(`{ context: "${name}/../../../../.." }`), { build: { context: `${name}/../../../../..`, dockerfile: 'Dockerfile' } }]),
        ...['http', 'https', 'git', 'ssh'].map((scheme): [string, string, Record<string, string>, object] => [
            `a folder that is spelled like a URL, ${scheme}://`, 'build',
            { 'compose.yaml': building(`"${scheme}://x/../../.."`) }, { build: { context: `${scheme}://x/../../..`, dockerfile: 'Dockerfile' } }]),
        ['an extended folder that starts with github.com', 'build',
            { 'compose.yaml': 'services:\n  web:\n    extends: { file: a/part.yaml, service: web }\n', 'a/part.yaml': building('{ context: "github.com/../../.." }') },
            { build: { context: 'github.com/../../..', dockerfile: 'Dockerfile' } }],
        ['an additional context that is only a variable', 'build',
            { 'compose.yaml': building('{ context: ., additional_contexts: [ "${SOURCES}" ] }') },
            { build: { context: 'DIR', dockerfile: 'Dockerfile', additional_contexts: { conf: HOST_FOLDER } } }],
    ];

    it.each(rendered)('leaves out the output of a deploy with %s, and remembers the %s', async (_name, input, files, service) => {
        const { stackName } = await applied(WEB);
        for (const [file, content] of Object.entries(files)) {
            const target = path.join(stackDir(stackName), file);
            await fsp.mkdir(path.dirname(target), { recursive: true });
            await fsp.writeFile(target, content);
        }
        await fsp.writeFile(path.join(stackDir(stackName), 'model.json'), JSON.stringify({ name: 'p', services: { web: { image: 'nginx', ...service } } })
            .replaceAll('"DIR"', JSON.stringify(stackDir(stackName))));
        // An update of Sencho itself runs outside this process, so it has only this answer.
        expect(await messages.namesQuotableFile(stackName, nodeId)).toBe(true);
        const { ws, text } = progress();
        await expect(ComposeService.getInstance(nodeId).deployStack(stackName, ws)).rejects.toThrow(messages.RUN_INPUT_FAILURE);
        const deploy = await call('post', stackName, 'deploy');
        expect(deploy.text).toContain(messages.RUN_INPUT_FAILURE);
        expect(deploy.text + text() + kept()).not.toContain(RUN_TEXT);
        expect(recorded(stackName)?.split(',')).toContain(input);
    });

    it.each<[string, string, string, object]>([
        ['build folder', 'build', building('shared/app'), { build: { context: 'DIR/shared/app', dockerfile: 'Dockerfile' } }],
        ['Dockerfile', 'build', building('{ context: ., dockerfile: shared/Dockerfile }'), { build: { context: 'DIR', dockerfile: 'shared/Dockerfile' } }],
        ['seccomp profile', 'seccomp', `${WEB}    security_opt: [ "seccomp:shared/profile.json" ]\n`, { security_opt: ['seccomp:shared/profile.json'] }],
    ])('leaves out the output of a deploy with a %s behind a link that leads out of the stack folder', async (_name, input, content, service) => {
        const { stackName } = await applied(WEB);
        const dir = stackDir(stackName);
        await fsp.writeFile(path.join(dir, 'compose.yaml'), content);
        await fsp.writeFile(path.join(dir, 'model.json'), JSON.stringify({ name: 'p', services: { web: { image: 'nginx', ...service } } }).replaceAll('DIR', dir));
        await fsp.symlink(path.join(tmpDir, 'beside'), path.join(dir, 'shared'));
        expect(await messages.namesQuotableFile(stackName, nodeId)).toBe(true);
        const deploy = await call('post', stackName, 'deploy');
        expect(deploy.text).toContain(messages.RUN_INPUT_FAILURE);
        expect(deploy.text + kept()).not.toContain(RUN_TEXT);
        expect(recorded(stackName)?.split(',')).toContain(input);
    });

    it.each(['not a model', '[]', '{"name":"p"}', '{"services":[]}'])('takes everything as named when Compose accepts a project whose model cannot be read: %s', async (answer) => {
        const { stackName } = await applied(WEB);
        for (const file of ['model.json', 'own-model.json']) await fsp.writeFile(path.join(stackDir(stackName), file), answer);
        expect(await messages.namesQuotableFile(stackName, nodeId)).toBe(true);
        const ruleOf = (...action: string[]) => messages.gitComposeCommand(['compose', ...action], stackDir(stackName), nodeId);
        expect((await ruleOf('start')).runInputs).toEqual(['build', 'seccomp']);
        expect(recorded(stackName)).toBeNull();
        expect((await ruleOf('up', '-d')).runInputs).toEqual(['build', 'seccomp']);
        expect(recorded(stackName)).toBe('build,seccomp');
    });

    it('finds what the command itself uses when the profiles of a project are at odds', async () => {
        const { stackName } = await applied(WEB);
        await fsp.writeFile(path.join(stackDir(stackName), 'at-odds'), '');
        await fsp.writeFile(path.join(stackDir(stackName), 'own-model.json'), JSON.stringify({ services: { web: { build: { context: HOST_FOLDER } } } }));
        const { ws, text } = progress();
        await withFlag('kept', '', () => expect(ComposeService.getInstance(nodeId).deployStack(stackName, ws)).rejects.toThrow(messages.RUN_INPUT_FAILURE));
        expect(text() + kept()).not.toContain(RUN_TEXT);
        expect(recorded(stackName)).toBe('build');
        await messages.gitComposeCommand(['compose', '-p', 'x', 'build', 'web'], stackDir(stackName), nodeId);
        expect(await fsp.readFile(path.join(tmpDir, 'bin', 'argv'), 'utf8')).toMatch(/compose -p x config --format json --no-env-resolution web\n/);
    });

    it('does not run a command on a project that neither Sencho nor a model says anything about, unless Compose refuses it', async () => {
        const { stackName } = await applied(WEB);
        const rule = () => messages.gitComposeCommand(['compose', 'down'], stackDir(stackName), nodeId);
        await write(stackName, 'services: [\n');
        expect((await rule()).fileKeys).toEqual(['env_file', 'label_file']);
        await write(stackName, UNREADABLE_BY_SENCHO);
        for (const file of ['model.json', 'own-model.json']) await fsp.writeFile(path.join(stackDir(stackName), file), '[]');
        await expect(rule()).rejects.toThrow(messages.UNREAD_PROVIDER_REFUSAL);
        await hanging('check', () => expect(rule()).rejects.toThrow(messages.UNREAD_PROVIDER_REFUSAL));
        expect(recorded(stackName)).toBe('unread');
    });

    describe('with a service that names a program', () => {
        const PROVIDER = 'services:\n  web:\n    provider: { type: sh }\n';
        const MODEL = JSON.stringify({ name: 'p', services: { web: { image: 'nginx', provider: { type: 'sh' } } } });
        const argv = () => fsp.readFile(path.join(tmpDir, 'bin', 'argv'), 'utf8');
        /** The commands that Compose ran, without the ones that only read. */
        const ran = async (before: string) => (await argv()).slice(before.length).split('\n').filter((line) => line !== '' && !/ (config|version|ps|images) ?/.test(`${line} `));

        it.each([
            ['provider', PROVIDER],
            ['pre_start', `x-hook: &hook { env_file: [ ${OUTSIDE} ] }\n${WEB}    pre_start: [ { <<: *hook, command: [ 'true' ] } ]\n`],
        ])('refuses to create, pull or apply it, or a file that a container of its own names: %s', async (key, refused) => {
            commit(refused);
            const service = GitSourceService.getInstance();
            const stackName = `warn-refused-${counter}`;
            await expect(service.createStackFromGit({
                stackName, repoUrl: 'https://github.com/example/repo.git', branch: 'main', composePaths: ['compose.yaml'],
                contextDir: null, syncEnv: false, envPath: null, authType: 'none', token: null,
                autoApplyOnWebhook: false, autoDeployOnApply: false,
            })).rejects.toThrow(`"${key}"`);
            const { stackName: existing } = await applied(WEB);
            const before = await argv();
            const sha = commit(refused);
            const pulled = await service.pull(existing).then((result) => JSON.stringify(result.validation), (e: Error) => e.message);
            expect(pulled).toContain(key);
            expect(pulled).not.toContain('"ok":true');
            await expect(service.apply(existing, sha, { requirePlanFingerprint: false, deploy: true, actor: 'test' })).rejects.toThrow();
            expect(await fsp.readFile(path.join(stackDir(existing), 'compose.yaml'), 'utf8')).toBe(WEB);
            expect(await ran(before)).toEqual([]);
        });

        it.each(['model.json', 'own-model.json'])('runs no command on a project whose model has one: %s', async (file) => {
            const { stackName } = await applied(WEB);
            await fsp.writeFile(path.join(stackDir(stackName), file), MODEL);
            if (file === 'own-model.json') await fsp.writeFile(path.join(stackDir(stackName), 'at-odds'), '');
            const compose = ComposeService.getInstance(nodeId);
            const before = await argv();
            const { runWithDecryptedComposeOutput } = await import('../helpers/decryptedComposeOutput');
            for (const run of [
                () => compose.deployStack(stackName), () => compose.runCommand(stackName, 'stop'), () => compose.runCommand(stackName, 'restart'),
                () => runWithDecryptedComposeOutput({ stackName, nodeId }, () => compose.deployStack(stackName)),
            ]) await expect(run()).rejects.toThrow(messages.PROVIDER_REFUSAL);
            const deploy = await call('post', stackName, 'deploy');
            expect(deploy.body.error).toContain(messages.PROVIDER_REFUSAL);
            expect(await ran(before)).toEqual([]);
        });

        it.each([{}, { removeVolumes: true }, { allowUnverifiedRender: true }])('takes no stack down whose model has one: %j', async (options) => {
            const { stackName } = await applied(WEB);
            for (const file of ['model.json', 'own-model.json']) await fsp.writeFile(path.join(stackDir(stackName), file), MODEL);
            const before = await argv();
            await expect(ComposeService.getInstance(nodeId).downStack(stackName, options)).rejects.toThrow(messages.PROVIDER_REFUSAL);
            expect(await ran(before)).toEqual([]);
        });

        it('removes no confirmed container when it refuses a take down', async () => {
            const { stackName } = await applied(WEB);
            for (const file of ['model.json', 'own-model.json']) await fsp.writeFile(path.join(stackDir(stackName), file), MODEL);
            const { default: DockerController } = await import('../services/DockerController');
            const id = 'a'.repeat(64);
            vi.spyOn(DockerController.prototype, 'teardownProjectClaim').mockResolvedValue({ safe: true, accepted: [id] });
            const remove = vi.spyOn(DockerController.prototype, 'removeConfirmedContainers').mockResolvedValue();
            const before = await argv();
            await expect(ComposeService.getInstance(nodeId).runDown(stackName, { confirmContainers: [id] })).rejects.toThrow(messages.PROVIDER_REFUSAL);
            expect(remove).not.toHaveBeenCalled();
            expect(await ran(before)).toEqual([]);
        });

        it('leaves a stack that is not from Git as it is', async () => {
            const stackName = await localStack(PROVIDER);
            for (const file of ['model.json', 'own-model.json']) await fsp.writeFile(path.join(stackDir(stackName), file), MODEL);
            const before = await argv();
            await expect(ComposeService.getInstance(nodeId).runCommand(stackName, 'stop')).rejects.toThrow(REASON);
            await expect(ComposeService.getInstance(nodeId).deployStack(stackName)).rejects.toThrow(REASON);
            await ComposeService.getInstance(nodeId).downStack(stackName).catch(() => undefined);
            expect((await ran(before)).map((line) => / (stop|up|down)( |$)/.exec(line)?.[1])).toEqual(['stop', 'up', 'down']);
        });
    });

    it.each([
        ['invalid mount config for type "bind": bind source path does not exist: /srv/data', 500, 'bind_path_missing', 'Create the missing host path'],
        ['failed to resolve reference "registry.example.com/app:1"', 500, 'image_pull_failed', 'Check the image name and tag'],
        ['Cannot connect to the Docker daemon at unix:///var/run/docker.sock.', 503, 'node_unreachable', 'Check that Docker is running'],
        ['the step failed', 500, 'unknown', 'Run the same action with Docker Compose in the stack folder'],
    ])('keeps the kind of a failure whose output is left out: %s', async (said, status, reason, suggestion) => {
        const { stackName } = await applied(HOST_BUILD);
        await withFlag('pulls', '', () => withFlag('says', said, async () => {
            for (const action of ['deploy', 'update']) {
                const res = await call('post', stackName, action);
                expect(res.status, action).toBe(status);
                expect(res.body.error, action).toContain(messages.RUN_INPUT_FAILURE);
                expect(res.body.failure, action).toMatchObject({ reason, suggestion: expect.stringContaining(suggestion) });
                expect(res.text, action).not.toContain(RUN_TEXT);
            }
        }));
        expect(kept()).not.toContain(RUN_TEXT);
        expect(kept()).not.toContain(said);
    });

    it('still says that the image held for a recovery is gone when the output is left out', async () => {
        const { stackName } = await applied(HOST_BUILD);
        const { StackUpdateRecoveryService } = await import('../services/StackUpdateRecoveryService');
        const recovery = StackUpdateRecoveryService.getInstance();
        const compensate = async () => {
            const candidate = await recovery.captureCandidate({ nodeId, stackName, createdBy: 'test', operationKind: 'deployment' });
            return recovery.compensateWithCandidate(candidate.id, (overridePath, invocation, overlay) =>
                ComposeService.getInstance(nodeId).composeUpWithRecoveryOverride(stackName, overridePath, undefined, invocation, overlay));
        };
        await withFlag('says', 'Error response from daemon: No such image: sencho-rb/x/web:hold', () =>
            expect(compensate()).rejects.toMatchObject({ code: 'HELD_IMAGE_MISSING' }));
        expect(await compensate()).toBe(false);
        expect(kept()).not.toContain(RUN_TEXT);
    });

    it('shows the output of a build that stays in the repository, and of an action that opens no build input', async () => {
        const own = await applied(building('{ context: ., dockerfile: docker/Dockerfile }'));
        expect(JSON.stringify(own.result)).toContain(REASON);
        const { ws, text } = progress();
        await expect(ComposeService.getInstance(nodeId).deployStack(own.stackName, ws)).rejects.toThrow(REASON);
        expect(text()).toContain(RUN_TEXT);

        const { stackName } = await applied(HOST_BUILD);
        expect((await call('post', stackName, 'pull-images')).text).toContain(REASON);
    });

    it('shows the output of a build of a stack that is not from Git', async () => {
        const { ws, text } = progress();
        await expect(ComposeService.getInstance(nodeId).deployStack(await localStack(HOST_BUILD), ws)).rejects.toThrow(REASON);
        expect(text()).toContain(RUN_TEXT);
    });

    async function expectVisibleError(stackName: string): Promise<void> {
        const { ws, text } = progress();
        await expect(ComposeService.getInstance(nodeId).deployStack(stackName, ws)).rejects.toThrow(REASON);
        expect(text()).toContain(RUN_TEXT);
        expect((await call('post', stackName, 'deploy')).text).toContain(REASON);
        expect(recorded(stackName)).toBeNull();
    }

    it('knows whether a command outside Sencho can quote a file of a project', async () => {
        const names = async (compose: string) => messages.namesQuotableFile((await applied(compose)).stackName, nodeId);
        expect(await names(OWN_BUILD)).toBe(false);
        expect(await names(HOST_BUILD)).toBe(true);
        expect(await names(naming('env_file'))).toBe(true);
        expect(await messages.namesQuotableFile(await localStack(HOST_BUILD), nodeId)).toBe(false);
        const { stackName } = await applied(OWN_BUILD);
        await write(stackName, 'services: [\n');
        expect(await messages.namesQuotableFile(stackName, nodeId)).toBe(true);
        expect(recorded(stackName)).toBeNull();
    });

    /** A stack whose applied project counts as one that only Compose can read, until a pull replaces it. */
    async function appliedUnread(): Promise<string> {
        const mark = '# only Compose can read this';
        const { stackName } = await applied(`${mark}\n${WEB}`);
        const read = GitSourceService.prototype.liveProjectReads;
        vi.spyOn(GitSourceService.prototype, 'liveProjectReads').mockImplementation(async function (this: import('../services/GitSourceService').GitSourceService, name, node) {
            return (await fsp.readFile(path.join(stackDir(name), 'compose.yaml'), 'utf8')).includes(mark) ? messages.UNREAD_PROJECT : read.call(this, name, node);
        });
        expect(recorded(stackName)).toBeNull();
        return stackName;
    }
    /** Run `fn` while Compose writes the name of a container that is there already. */
    const saysContainer = <T>(fn: () => Promise<T>) => withFlag('kept', '', () => withFlag('says', `Container n-${NAME} Recreate`, fn));

    it.each(['a pull', 'an edit after a deploy'])('leaves out the names of the containers after %s corrects a project that only Compose could read, until a deploy replaces them', async (how) => {
        const compose = ComposeService.getInstance(nodeId);
        const { ws, text } = progress();
        const shown: string[] = [];
        let stackName: string;
        if (how === 'a pull') {
            stackName = await appliedUnread();
            const sha = commit(WEB);
            expect((await GitSourceService.getInstance().pull(stackName)).validation).toEqual({ ok: true });
            shown.push(JSON.stringify(await saysContainer(() => GitSourceService.getInstance().apply(stackName, sha, { requirePlanFingerprint: false, deploy: true, actor: 'test' }))));
        } else {
            stackName = await unreadStack();
            await saysContainer(() => call('post', stackName, 'deploy'));
            await write(stackName, WEB);
            shown.push((await saysContainer(() => call('post', stackName, 'deploy'))).text);
        }
        expect(shown[0]).toContain(messages.WAS_UNREAD_FAILURE);
        expect((await messages.gitProjectReads(stackName, nodeId)).unread).toBeUndefined();
        // An update of Sencho itself can write the names too, and pulls the image that it runs from.
        expect(await messages.hidesPulls(stackName, nodeId)).toBe(true);
        expect(await messages.namesQuotableFile(stackName, nodeId)).toBe(true);

        await saysContainer(async () => {
            const failing: Array<[string, () => Promise<unknown>]> = [
                ['deploy', () => compose.deployStack(stackName, ws)],
                ['atomic deploy', () => compose.deployStack(stackName, ws, true)],
                ['update', () => withFlag('pulls', '', () => compose.updateStack(stackName, ws))],
                ['service update', () => withFlag('pulls', '', () => compose.updateService(stackName, 'web', false, ws))],
                ['stop', () => compose.runCommand(stackName, 'stop', ws)],
                ['restart', () => compose.runCommand(stackName, 'restart', ws)],
                ['down', () => compose.runCommand(stackName, 'down', ws)],
                ['pull', () => compose.deployStack(stackName, ws, false, undefined, { pullServices: [], pullRefs: [{ ref: `nginx:${NAME}` }] })],
            ];
            for (const [name, run] of failing) {
                const error = await run().then(() => null, (e: Error) => e);
                expect(error?.message, name).toContain(messages.WAS_UNREAD_FAILURE);
            }
            for (const route of ['deploy', 'update', 'rollback']) shown.push((await call('post', stackName, route)).text);
        });
        expect(text()).toContain(messages.LEFT_OUT_STREAM['was-unread']);
        for (const out of [...shown, text(), kept()]) expect(out).not.toContain(NAME);

        // Images that are ready replace no container, however that step ends.
        for (const stops of ['at the volume', 'clean']) {
            const failed = progress();
            await saysContainer(() => withFlag('stops', stops, () => expect(compose.deployStack(stackName, failed.ws)).rejects.toThrow(messages.WAS_UNREAD_FAILURE)));
            expect(failed.text() + kept()).not.toContain(NAME);
            expect(recorded(stackName)).toBe('unread');
        }

        // One service is not the whole stack.
        await withFlag('kept', '', () => withFlag('succeeds', '', () => withFlag('pulls', '', () => compose.updateService(stackName, 'web', false).catch(() => undefined))));
        expect(recorded(stackName)).toBe('unread');
        await withFlag('kept', '', () => withFlag('succeeds', '', () => compose.deployStack(stackName)));
        expect(recorded(stackName)).toBeNull();
        const after = progress();
        await saysContainer(() => expect(compose.deployStack(stackName, after.ws)).rejects.toThrow(`n-${NAME}`));
        expect(after.text()).toContain(`n-${NAME}`);
        expect(await pullByName(stackName)).toContain(`=== Pulling nginx:${NAME} ===`);
    });

    it('still says what Compose does not accept about a corrected project', async () => {
        const stackName = await unreadStack();
        await call('post', stackName, 'deploy');
        await write(stackName, WEB);
        expect(recorded(stackName)).toBe('unread');
        const command = { args: ['compose', 'up', '-d'], cwd: stackDir(stackName), nodeId };
        const rule = await messages.gitComposeCommand(command.args, command.cwd, nodeId);
        expect(await messages.leftOutMessage(command, rule, 'was-unread')).toBe(messages.WAS_UNREAD_FAILURE);
        await write(stackName, 'services: [\n');
        expect(await messages.leftOutMessage(command, rule, 'was-unread')).toContain('yaml: not a mapping');
        // A command that only reads says nothing about the containers.
        await write(stackName, WEB);
        expect((await messages.gitComposeCommand(['compose', 'config'], command.cwd, nodeId)).wasUnread).toBeUndefined();
    });

    it('remembers no project from before its Git source was applied', async () => {
        const stackName = await unreadStack();
        DatabaseService.getInstance().getDb().prepare('UPDATE stack_git_sources SET last_applied_commit_sha = NULL WHERE stack_name = ?').run(stackName);
        await ComposeService.getInstance(nodeId).validateExactComposeInvocation(stackName);
        await expect(ComposeService.getInstance(nodeId).deployStack(stackName)).rejects.toThrow(messages.UNREAD_PROJECT_FAILURE);
        expect(recorded(stackName)).toBeNull();
        await write(stackName, OWN_BUILD);
        await expectVisibleError(stackName);
    });

    it('shows the output again once a mistake in the compose file is fixed', async () => {
        const { stackName } = await applied(OWN_BUILD);
        await write(stackName, 'services: [\n');
        await call('get', stackName, 'env-inventory');
        expect((await call('post', stackName, 'deploy')).status).not.toBe(200);
        expect(recorded(stackName)).toBeNull();
        await write(stackName, OWN_BUILD);
        await expectVisibleError(stackName);
    });

    it('still shows the output of a project whose profiles are at odds with each other', async () => {
        const { stackName } = await applied(OWN_BUILD);
        await fsp.writeFile(path.join(stackDir(stackName), 'at-odds'), '');
        expect(await messages.namesQuotableFile(stackName, nodeId)).toBe(false);
        await expectVisibleError(stackName);
    });

    it('shows the output of a build whose Dockerfile is in another folder of the repository', async () => {
        const { stackName } = await applied(building('{ context: ./api, dockerfile: ../docker/api.Dockerfile }'), { 'api/app.txt': '', 'docker/api.Dockerfile': 'FROM nginx\n' });
        await fsp.writeFile(path.join(stackDir(stackName), 'model.json'), JSON.stringify({ services: { web: { build: { context: path.join(stackDir(stackName), 'api'), dockerfile: '../docker/api.Dockerfile' } } } }));
        await expectVisibleError(stackName);
    });

    it('shows the output of a build whose compose file is in a subfolder and builds the folder above it', async () => {
        const stackName = `warn-sub-${counter}`;
        commit(building('{ context: .. }'), { Dockerfile: 'FROM nginx\n' }, 'deploy/compose.yaml');
        await GitSourceService.getInstance().createStackFromGit({
            stackName, repoUrl: 'https://github.com/example/repo.git', branch: 'main', composePaths: ['deploy/compose.yaml'],
            contextDir: 'deploy', syncEnv: false, envPath: null, authType: 'none', token: null,
            autoApplyOnWebhook: false, autoDeployOnApply: false,
        });
        expect((await messages.gitProjectReads(stackName, nodeId)).unread).toBeUndefined();
        await fsp.writeFile(path.join(stackDir(stackName), 'model.json'), JSON.stringify({ services: { web: { build: { context: stackDir(stackName), dockerfile: 'Dockerfile' } } } }));
        await expectVisibleError(stackName);
    });

    it('shows the output of a build in the repository when the compose folder is a link', async () => {
        const { stackName } = await applied(OWN_BUILD);
        const real = await fsp.realpath(process.env.COMPOSE_DIR!);
        const linked = path.join(tmpDir, 'linked');
        await fsp.symlink(real, linked);
        const { NodeRegistry } = await import('../services/NodeRegistry');
        vi.spyOn(NodeRegistry.getInstance(), 'getComposeDir').mockReturnValue(linked);
        // Compose can write the folder with its links resolved.
        await fsp.writeFile(path.join(real, stackName, 'model.json'), JSON.stringify({ services: { web: { build: { context: path.join(real, stackName), dockerfile: 'Dockerfile' } } } }));
        const command = await messages.gitComposeCommand(['compose', 'up', '-d'], path.join(linked, stackName), nodeId);
        expect(command.runInputs).toEqual([]);
    });

    it('shows the output of a new stack with the name of a deleted one that built from outside', async () => {
        const { stackName } = await applied(HOST_BUILD);
        expect(recorded(stackName)).toBe('build');
        const before = Date.now();
        const token = signTestSession({ username: TEST_USERNAME, role: 'admin' }, TEST_JWT_SECRET, { expiresIn: '5m' });
        const deleted = await withFlag('succeeds', '', () => withFlag('pulls', '', () =>
            request(app).delete(`/api/stacks/${stackName}`).set('Authorization', `Bearer ${token}`)));
        expect(deleted.status, deleted.text).toBe(200);
        expect(recorded(stackName)).toBeNull();
        const deletedAt = Date.parse(DatabaseService.getInstance().getSystemState(`git_outside_images:${nodeId}:${stackName}`)!);
        expect(deletedAt).toBeGreaterThanOrEqual(before);
        expect(deletedAt).toBeLessThanOrEqual(Date.now());
        commit(OWN_BUILD);
        await GitSourceService.getInstance().createStackFromGit({
            stackName, repoUrl: 'https://github.com/example/repo.git', branch: 'main', composePaths: ['compose.yaml'],
            contextDir: null, syncEnv: false, envPath: null, authType: 'none', token: null,
            autoApplyOnWebhook: false, autoDeployOnApply: false,
        });
        await expectVisibleError(stackName);
    });

    /** Run `fn` while each check or render hangs, with its time limit cut short. */
    function hanging<T>(kind: 'check' | 'render', fn: () => Promise<T>): Promise<T> {
        const limit = kind === 'check' ? 30_000 : 20_000;
        const wait = globalThis.setTimeout;
        const timer = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((callback: () => void, ms?: number, ...rest: []) =>
            wait(callback, ms === limit ? 300 : ms, ...rest)) as typeof setTimeout);
        return withFlag('hangs', kind, fn).finally(() => timer.mockRestore());
    }

    it.each(keys)('says that the check did not finish when it cannot tell whether a host %s is readable', async (key) => {
        const { stackName } = await applied(naming(key));
        const { ws, text } = progress();
        await hanging('check', () => expect(ComposeService.getInstance(nodeId).deployStack(stackName, ws))
            .rejects.toThrow(messages.UNCHECKED_PROJECT));
        expect(text()).toContain(messages.LEFT_OUT_STREAM.unchecked);
        expect(text()).not.toContain(REASON);
        expect(text()).not.toContain(NAME);
    });

    it.each(keys)('leaves out what Compose wrote before a render of a project with a host %s took too long', async (key) => {
        const { stackName } = await applied(naming(key));
        const render = await hanging('render', () => ComposeService.getInstance(nodeId).renderConfig(stackName));
        expect(render).toMatchObject({ rendered: null, timedOut: true, stderr: 'docker compose config timed out' });
        const local = await localStack(naming(key));
        expect((await hanging('render', () => ComposeService.getInstance(nodeId).renderConfig(local))).stderr).toContain(NAME);
    });

    it('knows a finished rollout by its marker', async () => {
        const { stackName, dir } = await earlierRollout({});
        const deploy = () => ComposeService.getInstance(nodeId).deployStack(stackName).then(() => '', (e: Error) => e.message);
        await unreadable(async () => {
            expect(await deploy()).toContain(NAME);
            await fsp.writeFile(path.join(dir, '.blueprint.json'), JSON.stringify({ blueprintId: 1, revision: 1, lastApplied: 1, applicationId: 'app' }));
            expect(await deploy()).toContain(messages.UNREADABLE_ENV_FILE);
        });
    });

    // Last: what these keep of the output would show in the checks above.
    describe('a Blueprint that does not come from Git', () => {
        /** A recovery point that names a generation of an Inline Blueprint. */
        async function inlinePoint(compose: string, model?: object) {
            const stackName = await localStack(compose);
            if (model) await fsp.writeFile(path.join(process.env.COMPOSE_DIR!, stackName, 'model.json'), JSON.stringify(model));
            const { inlineBlueprintSource } = await import('../services/gitops/generationSource');
            const { GitOpsStore } = await import('../services/gitops/store');
            GitOpsStore.getInstance().insertGeneration({ ...generationFixture(`inline-${counter}`, 'app-inline'), repo_url: inlineBlueprintSource(counter) });
            const { StackUpdateRecoveryService } = await import('../services/StackUpdateRecoveryService');
            const recovery = StackUpdateRecoveryService.getInstance();
            const point = await recovery.captureCandidate({
                nodeId, stackName, createdBy: 'test', operationKind: 'deployment',
                gitopsBinding: { gitops_generation_id: `inline-${counter}`, gitops_artifact_set_id: null, gitops_source_acceptance_ref: null },
            });
            const restore = () => recovery.compensateWithCandidate(point.id, (overridePath, invocation, overlay) =>
                ComposeService.getInstance(nodeId).composeUpWithRecoveryOverride(stackName, overridePath, undefined, invocation, overlay));
            return { stackName, recovery, point, restore };
        }
        const remembered = (stackName: string) => DatabaseService.getInstance().getSystemState(`git_outside_inputs:${nodeId}:${stackName}`);

        it('shows the output of a rollback', async () => {
            const { stackName, restore } = await inlinePoint(HOST_BUILD);
            expect(await restore()).toBe(false);
            expect(logged.join('\n')).toContain(RUN_TEXT);
            expect(logged.join('\n')).not.toContain(messages.RUN_INPUT_FAILURE);
            expect(remembered(stackName)).toBeNull();
        });

        it('does not refuse a rollback for a service that uses a provider', async () => {
            const { restore } = await inlinePoint(WEB, { name: 'p', services: { web: { provider: { type: 'x' } } } });
            expect(await restore()).toBe(false);
            expect(logged.join('\n')).toContain(REASON);
            expect(logged.join('\n')).not.toContain(messages.PROVIDER_REFUSAL);
        });

        it('answers a refused rollback request with what Compose says', async () => {
            const { stackName, recovery, point } = await inlinePoint(naming('env_file'));
            vi.spyOn(recovery, 'getCurrent').mockReturnValue(point);
            await unreadable(async () => {
                expect((await call('post', stackName, 'rollback')).text).not.toContain(messages.UNREADABLE_ENV_FILE);
            });
        });

        it('shows the output when Enforce puts it back', async () => {
            const outcome = JSON.stringify(await blueprintOutcome(HOST_BUILD, {}));
            expect(outcome).toContain(RUN_TEXT);
            expect(remembered(`warn-bp-${counter}`)).toBeNull();
        });
    });
});
