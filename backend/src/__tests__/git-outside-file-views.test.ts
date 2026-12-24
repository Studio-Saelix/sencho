/**
 * What the views show of a stack from Git that names an env or label file, or a
 * build input, outside the repository. `docker` is a script that prints one
 * rendered model per kind of render, and the Docker daemon is a server that
 * lists what a test puts on it. Everything between them is real.
 */
import { promises as fsp } from 'fs';
import http from 'http';
import type { AddressInfo } from 'net';
import path from 'path';
import { inspect } from 'util';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { signTestSession } from './helpers/sessionToken';
import { cleanupTestDb, setupTestDb, TEST_JWT_SECRET, TEST_USERNAME } from './helpers/setupTestDb';

const { mockFetchAtCommit, mockResolveRef } = vi.hoisted(() => ({ mockFetchAtCommit: vi.fn(), mockResolveRef: vi.fn() }));
vi.mock('../services/git/nativeGitTransport', async (original) => ({
    ...(await original<typeof import('../services/git/nativeGitTransport')>()),
    nativeGitTransport: { resolveRef: mockResolveRef, fetchAtCommit: mockFetchAtCommit },
    verifyFastForward: async () => true,
}));

const DOCKER = `#!/bin/sh
bin=$(dirname "$0")
for arg; do case "$arg" in *sencho-shown-model-*) override=$arg ;; esac; done
case " $* " in
  *" config "*json*)
    if [ -n "$override" ]; then
      cp "$override" "$bin/override"
      [ -e "$bin/refuses" ] && exit 1
      cat own.json
    else
      case " $* " in *" --no-env-resolution "*) cat listing.json ;; *) cat full.json ;; esac
    fi ;;
  *" config "*) ;;
  *) exit 1 ;;
esac
`;
const LABEL_FILE = '/srv/app/outside.labels';
const ENV_FILE = '/srv/app/outside.env';
const OUTSIDE_TEXT = /canary/i;
const OUTSIDE_LABELS = { 'canary.name': 'canary-value', 'traefik.http.routers.canary.rule': 'Host(`canary.example.com`)' };
const OWN_LABELS = { 'own.inline': 'inline-value', 'own.file': 'cost $$5' };
const IMAGE_ID = `sha256:${'a'.repeat(64)}`;

const compose = (lines: string[]) => ['services:', '  web:', '    image: nginx', ...lines.map((line) => `    ${line}`), ''].join('\n');
const NAMING = compose([`label_file: [ ${LABEL_FILE}, ./own.labels ]`, `env_file: [ ${ENV_FILE}, ./own.env ]`, 'labels: { own.inline: inline-value }']);
const HOST_BUILD = compose(['build: { context: ., dockerfile: /srv/app/Dockerfile }']);
const HOST_PROFILE = compose(['security_opt: [ "seccomp:/srv/app/profile.json" ]']);
const OWN_BUILD = compose(['build: .']);

describe('the views of a stack that names files outside the repository', () => {
    let tmpDir: string;
    let bin: string;
    let daemon: http.Server;
    const original = { PATH: process.env.PATH, DOCKER_HOST: process.env.DOCKER_HOST };
    let app: import('express').Express;
    let ComposeService: typeof import('../services/ComposeService').ComposeService;
    let GitSourceService: typeof import('../services/GitSourceService').GitSourceService;
    let nodeId: number;
    let containers: Array<{ Id: string; ImageID: string; Labels: Record<string, string> }> = [];
    let imageLabels: Record<string, string> = {};
    let inspectFails = false;
    let logged: string[] = [];
    let counter = 0;

    beforeAll(async () => {
        tmpDir = await setupTestDb();
        bin = path.join(tmpDir, 'bin');
        await fsp.mkdir(bin);
        await fsp.writeFile(path.join(bin, 'docker'), DOCKER, { mode: 0o755 });
        process.env.PATH = `${bin}${path.delimiter}${original.PATH}`;
        daemon = http.createServer((req, res) => {
            const url = (req.url ?? '').replace(/^\/v[\d.]+/, '').split('?')[0];
            if (/^\/containers\/[^/]+\/(re)?start$/.test(url)) {
                res.writeHead(500, { 'Content-Type': 'application/json' }).end(JSON.stringify({ message: 'unable to find user canary-user' }));
                return;
            }
            if (inspectFails && /^\/containers\/[^/]+\/json$/.test(url)) {
                res.writeHead(500, { 'Content-Type': 'application/json' }).end(JSON.stringify({ message: 'no answer' }));
                return;
            }
            const container = containers.find(({ Id }) => url === `/containers/${Id}/json`);
            const image = { Id: IMAGE_ID, Config: { Labels: imageLabels, Cmd: ['canary-command'], Env: ['A=canary'] } };
            const body: unknown = container ? { Id: container.Id, Image: container.ImageID, Config: { Labels: container.Labels }, State: {} }
                : url === '/containers/json' ? containers
                    : /^\/images\/.+\/json$/.test(url) ? image
                        : /^\/images\/.+\/history$/.test(url) ? [{ Id: IMAGE_ID, CreatedBy: 'RUN canary-step', Comment: 'canary', Size: 1 }]
                            : url === '/volumes' ? { Volumes: [] }
                                : ['/images/json', '/networks'].includes(url) ? [] : {};
            res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
        });
        await new Promise<void>((resolve) => { daemon.listen(0, '127.0.0.1', resolve); });
        process.env.DOCKER_HOST = `tcp://127.0.0.1:${(daemon.address() as AddressInfo).port}`;
        ({ app } = await import('../index'));
        ({ ComposeService } = await import('../services/ComposeService'));
        ({ GitSourceService } = await import('../services/GitSourceService'));
        nodeId = (await import('../services/NodeRegistry')).NodeRegistry.getInstance().getDefaultNodeId();
    });

    beforeEach(() => {
        containers = [];
        imageLabels = {};
        inspectFails = false;
        logged = [];
        for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const) {
            vi.spyOn(console, method).mockImplementation((...args: unknown[]) => { logged.push(args.map((arg) => (typeof arg === 'string' ? arg : inspect(arg))).join(' ')); });
        }
    });

    afterEach(() => { vi.restoreAllMocks(); });

    afterAll(() => {
        for (const [key, value] of Object.entries(original)) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
        daemon.close();
        cleanupTestDb(tmpDir);
    });

    const stackDir = (stackName: string) => path.join(process.env.COMPOSE_DIR!, stackName);

    /** Put the compose file in the folder of a stack, with the models that Compose renders for it. */
    async function write(stackName: string, content: string, models: { labels: object; ownLabels: object; environment: object; ownEnvironment: object; files?: object }) {
        const dir = stackDir(stackName);
        await fsp.mkdir(dir, { recursive: true });
        const model = (service: object) => JSON.stringify({ name: stackName, services: { web: { image: 'nginx', ...service } } });
        await fsp.writeFile(path.join(dir, 'compose.yaml'), content);
        await fsp.writeFile(path.join(dir, 'own.labels'), 'own.file=cost $5\n');
        await fsp.writeFile(path.join(dir, 'own.env'), 'OWN_FILE=1\n');
        await fsp.writeFile(path.join(dir, 'full.json'), model({ labels: models.labels, environment: models.environment }));
        await fsp.writeFile(path.join(dir, 'listing.json'), model({ labels: models.labels, ...models.files }));
        await fsp.writeFile(path.join(dir, 'own.json'), model({ labels: models.ownLabels, environment: models.ownEnvironment }));
    }

    const writeNaming = (stackName: string) => write(stackName, NAMING, {
        labels: { ...OWN_LABELS, ...OUTSIDE_LABELS },
        ownLabels: OWN_LABELS,
        environment: { OWN_FILE: '1', CANARY_VARIABLE: 'canary-value' },
        ownEnvironment: { OWN_FILE: '1' },
        files: {
            label_file: [LABEL_FILE, path.join(stackDir(stackName), 'own.labels')],
            env_file: [{ path: ENV_FILE, required: true }, { path: path.join(stackDir(stackName), 'own.env'), required: true }],
        },
    });
    const writePlain = (stackName: string, content: string) => write(stackName, content, {
        labels: { 'own.inline': 'inline-value' }, ownLabels: {}, environment: {}, ownEnvironment: {},
    });

    async function gitStack(put: (stackName: string) => Promise<void>): Promise<string> {
        const stackName = `views-${++counter}`;
        const sha = counter.toString(16).padStart(40, '0');
        mockResolveRef.mockResolvedValue({ commitSha: sha, kind: 'branch', ref: 'main' });
        mockFetchAtCommit.mockImplementation(async (req: { workspaceRoot: string }) => {
            const dir = path.join(req.workspaceRoot, 'repo');
            await fsp.mkdir(dir, { recursive: true });
            await fsp.writeFile(path.join(dir, 'compose.yaml'), compose([]));
            return { commitSha: sha, dir };
        });
        await GitSourceService.getInstance().createStackFromGit({
            stackName, repoUrl: 'https://github.com/example/repo.git', branch: 'main', composePaths: ['compose.yaml'],
            contextDir: null, syncEnv: false, envPath: null, authType: 'none', token: null,
            autoApplyOnWebhook: false, autoDeployOnApply: false,
        });
        await put(stackName);
        return stackName;
    }

    async function localStack(put: (stackName: string) => Promise<void>): Promise<string> {
        const stackName = `views-${++counter}`;
        await put(stackName);
        return stackName;
    }

    /** A container of the stack, as Compose created it from the full model. */
    function run(stackName: string, extra: Record<string, string> = {}): void {
        containers = [{
            Id: 'c'.repeat(64), ImageID: IMAGE_ID, Names: ['/web'], Image: 'nginx', Command: 'canary-command', State: 'running', Status: 'Up', Created: 1,
            Labels: {
                'com.docker.compose.project': stackName, 'com.docker.compose.service': 'web',
                'com.docker.compose.project.working_dir': stackDir(stackName),
                'com.docker.compose.project.config_files': path.join(stackDir(stackName), 'compose.yaml'),
                ...OUTSIDE_LABELS, 'own.inline': 'inline-value', 'own.file': 'cost $5', 'image.label': 'image-value', ...extra,
            },
        } as (typeof containers)[number]];
        imageLabels = { 'image.label': 'image-value' };
    }

    async function read(route: string, method: 'get' | 'post' = 'get'): Promise<{ text: string; body: never }> {
        const token = signTestSession({ username: TEST_USERNAME, role: 'admin' }, TEST_JWT_SECRET, { expiresIn: '5m' });
        const res = await request(app)[method](route).set('Authorization', `Bearer ${token}`);
        expect(res.status, route).toBe(200);
        return res as never;
    }

    const stackViews = (stackName: string): Array<[string, 'get' | 'post']> => [
        ...['label-inventory', 'effective-anatomy', 'networking', 'env-inventory'].map((view): [string, 'get'] => [`/api/stacks/${stackName}/${view}`, 'get']),
        [`/api/stacks/${stackName}/preflight/run`, 'post'],
    ];
    const NODE_VIEWS = ['/api/system/container-labels', '/api/fleet/container-labels', '/api/socket/inventory', '/api/containers?all=true'];

    it('names the files and shows nothing from them before a deploy', async () => {
        const stackName = await gitStack(writeNaming);
        for (const [route, method] of stackViews(stackName)) expect((await read(route, method)).text, route).not.toMatch(OUTSIDE_TEXT);

        const { services } = (await read(`/api/stacks/${stackName}/label-inventory`)).body as { services: Array<{ declaredLabels: Array<{ key: string }>; outsideLabelFiles: string[] }> };
        expect(services[0].declaredLabels.map(({ key }) => key)).toEqual(['own.file', 'own.inline']);
        expect(services[0].outsideLabelFiles).toEqual([LABEL_FILE]);

        const anatomy = (await read(`/api/stacks/${stackName}/effective-anatomy`)).body as { outsideLabelFiles: object; proxyRoutes: Record<string, unknown> };
        expect(anatomy.outsideLabelFiles).toEqual({ web: [LABEL_FILE] });
        // That a proxy routes to the service is still known.
        expect(anatomy.proxyRoutes.web).toEqual([{ provider: 'traefik', name: null, urls: [], wildcards: [], unreadHosts: true }]);

        const networking = (await read(`/api/stacks/${stackName}/networking`)).body as { services: Array<{ outsideLabelFiles: string[] }> };
        expect(networking.services[0].outsideLabelFiles).toEqual([LABEL_FILE]);

        const { DatabaseService } = await import('../services/DatabaseService');
        DatabaseService.getInstance().setStackExposureIntent(nodeId, stackName, 'web', 'internal', null);
        const doctor = (await read(`/api/stacks/${stackName}/preflight/run`, 'post')).text;
        expect(doctor).toContain('declare a route whose host Sencho cannot read');
        expect(doctor).not.toMatch(OUTSIDE_TEXT);

        const env = (await read(`/api/stacks/${stackName}/env-inventory`)).body as { items: Array<{ key: string }>; envFiles: Array<{ rawPaths: string[]; outsideRepository?: true }> };
        expect(env.items.map(({ key }) => key)).toContain('OWN_FILE');
        expect(env.envFiles.filter(({ outsideRepository }) => outsideRepository).map(({ rawPaths }) => rawPaths)).toEqual([[ENV_FILE]]);
    });

    it('asks Compose for the project with only the files of the repository', async () => {
        const stackName = await gitStack(writeNaming);
        await read(`/api/stacks/${stackName}/label-inventory`);
        expect(await fsp.readFile(path.join(bin, 'override'), 'utf8')).toBe([
            'services:',
            '  "web":',
            `    env_file: !override [{"path":"${stackDir(stackName)}/own.env","required":true}]`,
            `    label_file: !override ["${stackDir(stackName)}/own.labels"]`,
            '',
        ].join('\n'));
    });

    it('shows nothing from the files after a deploy, and says that labels are left out', async () => {
        const stackName = await gitStack(writeNaming);
        run(stackName);
        for (const [route, method] of stackViews(stackName)) expect((await read(route, method)).text, route).not.toMatch(OUTSIDE_TEXT);
        for (const route of NODE_VIEWS) {
            const { text } = await read(route);
            expect(text.replaceAll('canary-command', ''), route).not.toMatch(OUTSIDE_TEXT);
            expect(text, route).toContain('inline-value');
            expect(text, route).toContain('cost $5');
        }
        const node = (await read('/api/system/container-labels')).body as { containers: Array<{ labelsLeftOut?: true; labels: Array<{ key: string }> }> };
        expect(node.containers[0].labelsLeftOut).toBe(true);
        expect(node.containers[0].labels.map(({ key }) => key)).toContain('image.label');
        const { services } = (await read(`/api/stacks/${stackName}/label-inventory`)).body as { services: Array<{ replicas: Array<{ labelsLeftOut?: true }> }> };
        expect(services[0].replicas[0].labelsLeftOut).toBe(true);
    });

    it.each(['stack', 'decrypted'])('still leaves the labels out when the repository no longer names the file, after a deploy in the %s folder', async (folder) => {
        const stackName = await gitStack(writeNaming);
        // No view was read before the change, only the deploy ran.
        if (folder === 'decrypted') {
            const { GitProjectManifestService } = await import('../services/GitProjectManifestService');
            vi.spyOn(GitProjectManifestService.getInstance(), 'readManifest').mockResolvedValue({ inputs: [{ encryption: 'sops-age' }] } as never);
            await GitSourceService.getInstance().assertDeployFilesReadable(stackName, nodeId);
        } else {
            await expect(ComposeService.getInstance(nodeId).deployStack(stackName)).rejects.toThrow();
        }
        run(stackName);
        await writePlain(stackName, compose(['labels: { own.inline: inline-value }']));
        for (const route of [`/api/stacks/${stackName}/label-inventory`, ...NODE_VIEWS]) {
            const { text } = await read(route);
            expect(text.replaceAll('canary-command', ''), route).not.toMatch(OUTSIDE_TEXT);
            expect(text, route).toContain('inline-value');
        }
    });

    it('knows the stack of a container that ran in the folder for decrypted files under another project name', async () => {
        const stackName = await gitStack(writeNaming);
        await read(`/api/stacks/${stackName}/label-inventory`);
        const { gitSecretsAreaBase } = await import('../services/gitops/managedPaths');
        run(stackName, {
            'com.docker.compose.project': 'custom',
            'com.docker.compose.project.working_dir': path.join(gitSecretsAreaBase(), String(nodeId), stackName, 'f'.repeat(32)),
        });
        expect((await read('/api/system/container-labels')).text).not.toMatch(OUTSIDE_TEXT);
    });

    it('leaves out every label and variable when Compose does not render the project without the files', async () => {
        const stackName = await gitStack(writeNaming);
        run(stackName);
        await fsp.writeFile(path.join(bin, 'refuses'), '');
        try {
            for (const [route, method] of stackViews(stackName)) {
                const { text } = await read(route, method);
                expect(text, route).not.toMatch(OUTSIDE_TEXT);
                expect(text, route).not.toContain('inline-value');
            }
            expect((await read('/api/system/container-labels')).text).not.toMatch(OUTSIDE_TEXT);
            expect((await read(`/api/stacks/${stackName}/label-inventory`)).text).toContain(LABEL_FILE);
        } finally {
            await fsp.rm(path.join(bin, 'refuses'));
        }
    });

    it('shows every label and variable of a stack that is not from Git', async () => {
        const stackName = await localStack(writeNaming);
        run(stackName);
        for (const view of ['label-inventory', 'effective-anatomy', 'env-inventory']) expect((await read(`/api/stacks/${stackName}/${view}`)).text, view).toMatch(OUTSIDE_TEXT);
        for (const route of NODE_VIEWS) expect((await read(route)).text, route).toContain('canary-value');
    });

    /** The answers, log and tables of each way to start or restart the container of a stack. */
    async function start(stackName: string): Promise<string> {
        logged = [];
        const { DatabaseService } = await import('../services/DatabaseService');
        DatabaseService.getInstance().getDb().prepare('DELETE FROM notification_history').run();
        const token = signTestSession({ username: TEST_USERNAME, role: 'admin' }, TEST_JWT_SECRET, { expiresIn: '5m' });
        const answers: string[] = [];
        for (const route of [
            ...['start', 'restart'].flatMap((action) => [`/api/stacks/${stackName}/${action}`, `/api/stacks/${stackName}/services/web/${action}`]),
            ...['start', 'restart'].map((action) => `/api/containers/${containers[0].Id}/${action}`),
        ]) {
            const res = await request(app).post(route).set('Authorization', `Bearer ${token}`).send({});
            expect(res.status, `${route} ${res.text}`).toBe(500);
            answers.push(res.text);
        }
        await vi.waitFor(() => expect(DatabaseService.getInstance().getDb().prepare('SELECT * FROM notification_history').all()).not.toEqual([]));
        return [...answers, ...logged, JSON.stringify(DatabaseService.getInstance().getDb().prepare('SELECT * FROM notification_history').all())].join('\n');
    }

    it.each([['image', HOST_BUILD], ['profile', HOST_PROFILE]])('leaves out why Docker does not start a container with an outside %s', async (_name, content) => {
        const { CONTAINER_START_FAILURE } = await import('../helpers/gitComposeOutput');
        const stackName = await gitStack((name) => writePlain(name, content));
        run(stackName);
        const text = await start(stackName);
        expect(text).toContain(CONTAINER_START_FAILURE);
        expect(text.replaceAll('canary-command', '')).not.toMatch(OUTSIDE_TEXT);
        // The container outlives the compose file that named the input.
        await writePlain(stackName, OWN_BUILD);
        expect(await start(stackName)).not.toContain('canary-user');
    });

    it('leaves out why Docker does not start a container whose stack it does not tell', async () => {
        const { shownStartError } = await import('../services/shownRuntimeLabels');
        const { CONTAINER_START_FAILURE } = await import('../helpers/gitComposeOutput');
        const stackName = await gitStack((name) => writePlain(name, HOST_BUILD));
        await read(`/api/stacks/${stackName}/label-inventory`);
        run(stackName);
        inspectFails = true;
        const DockerController = (await import('../services/DockerController')).default;
        await expect(DockerController.getInstance(nodeId).startContainer(containers[0].Id)).rejects.toMatchObject({ message: CONTAINER_START_FAILURE, statusCode: 500 });
        // An error that Docker did not send, and one for a container that is gone, say nothing about it.
        for (const error of [new Error('connect ECONNREFUSED'), Object.assign(new Error('No such container'), { statusCode: 404 })]) {
            expect(await shownStartError(nodeId, error, async () => { throw new Error('gone'); })).toBe(error);
        }
    });

    it('shows why Docker does not start a container of any other stack, and every label with only an outside profile', async () => {
        const own = await gitStack((name) => writePlain(name, OWN_BUILD));
        run(own);
        expect(await start(own)).toContain('canary-user');
        const local = await localStack((name) => writePlain(name, HOST_BUILD));
        run(local);
        expect(await start(local)).toContain('canary-user');
        const profile = await gitStack((name) => writePlain(name, HOST_PROFILE));
        run(profile);
        expect((await read('/api/system/container-labels')).text).toContain('canary-value');
    });

    it('leaves out what an image and its container say of a build from outside the repository', async () => {
        const image = `/api/system/images/${IMAGE_ID.slice(7)}`;
        const host = await gitStack((name) => writePlain(name, HOST_BUILD));
        const own = await gitStack((name) => writePlain(name, OWN_BUILD));
        const local = await localStack((name) => writePlain(name, HOST_BUILD));
        await expect(ComposeService.getInstance(nodeId).deployStack(host)).rejects.toThrow();
        const imageOf = async (project?: string) => {
            imageLabels = { ...(project ? { 'com.docker.compose.project': project } : {}), 'image.label': 'canary-label' };
            return (await read(image)).text;
        };
        expect(await imageOf(host)).not.toMatch(OUTSIDE_TEXT);
        // A renamed or deleted project: it can have been the one from Git.
        expect(await imageOf('gone')).not.toMatch(OUTSIDE_TEXT);
        for (const project of [own, local, undefined]) {
            const text = await imageOf(project);
            for (const part of ['canary-label', 'canary-command', 'canary-step']) expect(text).toContain(part);
        }

        run(host);
        // The image cannot vouch for a label either.
        imageLabels = { 'image.label': 'image-value' };
        const listed = (await read('/api/containers?all=true')).text;
        expect(listed).not.toMatch(OUTSIDE_TEXT);
        expect((await read('/api/system/container-labels')).text).not.toContain('image-value');
        run(own);
        expect((await read('/api/containers?all=true')).text).toContain('canary-command');
    });
});
