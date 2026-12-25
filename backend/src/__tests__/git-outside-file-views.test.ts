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
  *) [ -e "$bin/succeeds" ] || exit 1 ;;
esac
`;
const LABEL_FILE = '/srv/app/outside.labels';
const ENV_FILE = '/srv/app/outside.env';
const OUTSIDE_TEXT = /canary/i;
const OUTSIDE_LABELS = { 'canary.name': 'canary-value', 'traefik.http.routers.canary.rule': 'Host(`canary.example.com`)' };
const OWN_LABELS = { 'own.inline': 'inline-value', 'own.file': 'cost $$5' };
const IMAGE_ID = `sha256:${'a'.repeat(64)}`;

/** What Docker keeps of a Dockerfile in an image: each instruction that can hold text. */
const IMAGE_TEXT = {
    Author: 'canary-author', Comment: 'canary-comment', DockerVersion: 'canary-version', Variant: 'canary-variant', FutureField: { text: 'canary-future' },
    ContainerConfig: { Cmd: ['canary-step'] },
    Config: {
        Cmd: ['canary-command'], Entrypoint: ['/canary-entry'], Env: ['A=canary'], WorkingDir: '/canary-folder', User: 'canary-user', Volumes: { '/canary-volume': {} },
        OnBuild: ['RUN canary-later'], Shell: ['/canary-shell'], Healthcheck: { Test: ['CMD-SHELL', 'canary-check'] }, FutureField: 'canary-future',
    },
};
/** The mount that Docker lists for a VOLUME of an image, and those that a compose file declares. */
const ANONYMOUS = { Type: 'volume', Name: 'b'.repeat(64), Source: '', Destination: '/canary-volume', Driver: 'local', Mode: '', RW: true, Propagation: '' };
const DECLARED = [
    { Type: 'volume', Name: 'data', Source: '/v/data', Destination: '/own-volume', Driver: 'local', Mode: 'z', RW: true, Propagation: '' },
    { Type: 'bind', Source: '/srv/data', Destination: '/own-bind', Mode: '', RW: true, Propagation: 'rprivate' },
];

const compose = (lines: string[]) => ['services:', '  web:', '    image: nginx', ...lines.map((line) => `    ${line}`), ''].join('\n');
const NAMING = compose([`label_file: [ ${LABEL_FILE}, ./own.labels ]`, `env_file: [ ${ENV_FILE}, ./own.env ]`, 'labels: { own.inline: inline-value }']);
const HOST_BUILD = compose(['build: { context: ., dockerfile: /srv/app/Dockerfile }']);
const HOST_PROFILE = compose(['security_opt: [ "seccomp:/srv/app/profile.json" ]']);
const OWN_BUILD = compose(['build: .']);
/** Counts as compose files that only Compose can read. */
const ONLY_COMPOSE_READS = `# only Compose can read this\n${compose(['labels: { canary.name: "${CANARY}" }'])}`;

describe('the views of a stack that names files outside the repository', () => {
    let tmpDir: string;
    let bin: string;
    let daemon: http.Server;
    const original = { PATH: process.env.PATH, DOCKER_HOST: process.env.DOCKER_HOST };
    let app: import('express').Express;
    let ComposeService: typeof import('../services/ComposeService').ComposeService;
    let GitSourceService: typeof import('../services/GitSourceService').GitSourceService;
    let nodeId: number;
    let containers: Array<{ Id: string; ImageID: string; Names: string[]; Labels: Record<string, string> }> = [];
    let imageLabels: Record<string, string> = {};
    let imageTags = ['app:1'];
    let inspectStatus = 200;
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
            const image = {
                Id: IMAGE_ID, RepoTags: imageTags, RepoDigests: [], Created: '2026-01-02T03:04:05Z', Size: 4321, Architecture: 'amd64', Os: 'linux',
                RootFS: { Type: 'layers', Layers: [IMAGE_ID] }, ...IMAGE_TEXT, Config: { ...IMAGE_TEXT.Config, Labels: imageLabels },
            };
            if (inspectStatus !== 200 && /^\/images\/.+\/json$/.test(url)) {
                res.writeHead(inspectStatus, { 'Content-Type': 'application/json' }).end(JSON.stringify({ message: 'no answer' }));
                return;
            }
            const body: unknown = container ? { Id: container.Id, Name: container.Names[0], Image: container.ImageID, Config: { Labels: container.Labels }, State: {} }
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
        imageTags = ['app:1'];
        inspectFails = false;
        inspectStatus = 200;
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

    /** Put this compose file in the repository. */
    function commit(content: string): void {
        const sha = (++counter).toString(16).padStart(40, '0');
        mockResolveRef.mockResolvedValue({ commitSha: sha, kind: 'branch', ref: 'main' });
        mockFetchAtCommit.mockImplementation(async (req: { workspaceRoot: string }) => {
            const dir = path.join(req.workspaceRoot, 'repo');
            await fsp.mkdir(dir, { recursive: true });
            await fsp.writeFile(path.join(dir, 'compose.yaml'), content);
            return { commitSha: sha, dir };
        });
    }

    async function gitStack(put: (stackName: string) => Promise<void>, content = compose([])): Promise<string> {
        commit(content);
        const stackName = `views-${counter}`;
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

    /** Without what the list says of the image, which has nothing to do with a label or env file. */
    const withoutImageText = (text: string) => ['canary-command', 'canary-volume', 'canary-future'].reduce((left, part) => left.replaceAll(part, ''), text);

    /** A container of the stack, as Compose created it from the full model. */
    function run(stackName: string, extra: Record<string, string> = {}): void {
        containers = [{
            Id: 'c'.repeat(64), ImageID: IMAGE_ID, Names: ['/web'], Image: 'nginx', Command: 'canary-command', State: 'running', Status: 'Up', Created: 1,
            Mounts: [ANONYMOUS, ...DECLARED], FutureField: 'canary-future',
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
            expect(withoutImageText(text), route).not.toMatch(OUTSIDE_TEXT);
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
            expect(withoutImageText(text), route).not.toMatch(OUTSIDE_TEXT);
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
        expect(withoutImageText(text)).not.toMatch(OUTSIDE_TEXT);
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

    /** Call a route of a stack as an admin. */
    async function post(stackName: string, route: string, body: object = {}): Promise<request.Response> {
        const token = signTestSession({ username: TEST_USERNAME, role: 'admin' }, TEST_JWT_SECRET, { expiresIn: '5m' });
        return request(app).post(`/api/stacks/${stackName}/${route}`).set('Authorization', `Bearer ${token}`).send(body);
    }

    /** A stack whose applied compose files only Compose can read, with a container of it. */
    async function unreadStack(): Promise<string> {
        const { UNREAD_PROJECT } = await import('../helpers/gitComposeOutput');
        const live = GitSourceService.prototype.liveProjectReads;
        vi.spyOn(GitSourceService.prototype, 'liveProjectReads').mockImplementation(async function (this: import('../services/GitSourceService').GitSourceService, name, node) {
            return await fsp.readFile(path.join(stackDir(name), 'compose.yaml'), 'utf8') === ONLY_COMPOSE_READS ? UNREAD_PROJECT : live.call(this, name, node);
        });
        const stackName = await gitStack((name) => writePlain(name, ONLY_COMPOSE_READS), ONLY_COMPOSE_READS);
        run(stackName);
        return stackName;
    }

    /** Pull and apply compose files that Sencho can read, without a deploy. */
    async function correct(stackName: string): Promise<void> {
        const content = compose(['labels: { own.inline: inline-value }']);
        commit(content);
        const pulled = await post(stackName, 'git-source/pull');
        expect(pulled.status, pulled.text).toBe(200);
        const { commitSha, planFingerprint } = pulled.body as { commitSha: string; planFingerprint: string };
        const applied = await post(stackName, 'git-source/apply', { commitSha, planFingerprint, deploy: false });
        expect(applied.status, applied.text).toBe(200);
        expect(await fsp.readFile(path.join(stackDir(stackName), 'compose.yaml'), 'utf8')).toBe(content);
        // What Compose renders for them.
        await writePlain(stackName, content);
    }

    it('shows the labels and start errors of a corrected stack again once the whole stack is deployed', async () => {
        const { UNREAD_START_FAILURE } = await import('../helpers/gitComposeOutput');
        const stackName = await unreadStack();
        const views = [`/api/stacks/${stackName}/label-inventory`, ...NODE_VIEWS];
        const before = await start(stackName);
        expect(before).toContain(UNREAD_START_FAILURE);
        expect(withoutImageText(before)).not.toMatch(OUTSIDE_TEXT);

        await correct(stackName);
        for (const route of views) {
            const { text } = await read(route);
            expect(text, route).not.toMatch(OUTSIDE_TEXT);
            // The project declares this one.
            expect(text, route).toContain('inline-value');
        }
        const node = (await read('/api/system/container-labels')).body as { containers: Array<{ labelsLeftOut?: true }> };
        expect(node.containers[0].labelsLeftOut).toBe(true);
        // The image was made with the same files, so it cannot vouch for a label.
        imageLabels = { ...OUTSIDE_LABELS };
        expect((await read('/api/containers?all=true')).text).not.toMatch(OUTSIDE_TEXT);
        const corrected = await start(stackName);
        expect(corrected).toContain(UNREAD_START_FAILURE);
        expect(withoutImageText(corrected)).not.toMatch(OUTSIDE_TEXT);

        await fsp.writeFile(path.join(bin, 'succeeds'), '');
        try {
            const deployed = await post(stackName, 'deploy');
            expect(deployed.status, deployed.text).toBe(200);
        } finally {
            await fsp.rm(path.join(bin, 'succeeds'));
        }
        run(stackName);
        for (const route of views) expect((await read(route)).text, route).toContain('canary-value');
        expect((await read('/api/containers?all=true')).text).toContain('canary-command');
        expect(await start(stackName)).toContain('canary-user');
    });

    it('gives the same reason for a start error when Docker does not say which stack the container is from', async () => {
        const { CONTAINER_START_FAILURE, forgetOutsideInputs, UNREAD_START_FAILURE } = await import('../helpers/gitComposeOutput');
        await forgetEveryInput();
        const { FileSystemService } = await import('../services/FileSystemService');
        const DockerController = (await import('../services/DockerController')).default;
        const expectReason = async (message = UNREAD_START_FAILURE) => {
            inspectFails = true;
            await expect(DockerController.getInstance(nodeId).startContainer(containers[0].Id)).rejects.toMatchObject({ message, statusCode: 500 });
            inspectFails = false;
        };
        const stackName = await unreadStack();
        // Nothing has read the stack yet.
        await expectReason();
        await correct(stackName);
        await expectReason();
        await forgetEveryInput();
        // The stacks cannot be listed.
        const composeDir = process.env.COMPOSE_DIR!;
        await fsp.rename(composeDir, `${composeDir}.away`);
        try {
            await expectReason();
        } finally {
            await fsp.rename(`${composeDir}.away`, composeDir);
        }
        // Only a stack that is deleted now has built from outside its folder.
        const deleted = await gitStack((name) => writePlain(name, HOST_BUILD));
        await read(`/api/stacks/${deleted}/label-inventory`);
        forgetOutsideInputs(deleted, nodeId);
        vi.spyOn(FileSystemService.prototype, 'getStacksStrict').mockResolvedValue([]);
        await expectReason(CONTAINER_START_FAILURE);
    });

    /** The answer of every GET route for images, containers and what the node holds, for the listed container and its image. */
    async function nodeAnswers(stackName: string): Promise<Map<string, string>> {
        const { containersRouter, portsRouter } = await import('../routes/containers');
        const { systemMaintenanceRouter } = await import('../routes/systemMaintenance');
        const { socketRouter } = await import('../routes/socket');
        const mounted = { '/api/containers': containersRouter, '/api/ports': portsRouter, '/api/system': systemMaintenanceRouter, '/api/socket': socketRouter };
        const routes = Object.entries(mounted).flatMap(([base, router]) => router.stack
            .flatMap(({ route }) => (route && (route as unknown as { methods: Record<string, boolean> }).methods.get ? [route.path] : []))
            // The output of the program in the container, as a stream that does not end.
            .filter((route) => route !== '/:id/logs')
            .map((route) => `${base}${route === '/' ? '' : route}`));
        expect(routes).toEqual(expect.arrayContaining(['/api/containers', '/api/system/images', '/api/system/images/:id', '/api/system/resources', '/api/socket/inventory']));
        const token = signTestSession({ username: TEST_USERNAME, role: 'admin' }, TEST_JWT_SECRET, { expiresIn: '5m' });
        const answers = new Map<string, string>();
        for (const route of [
            ...routes, '/api/fleet/container-labels', `/api/fleet/node/${nodeId}/stacks/${stackName}/containers`,
            ...['containers', 'services', 'label-inventory', 'effective-anatomy', 'networking'].map((view) => `/api/stacks/${stackName}/${view}`),
        ]) {
            const url = route.replace(':id', IMAGE_ID.slice(7)) + (route === '/api/containers' ? '?all=true' : '');
            answers.set(route, (await request(app).get(url).set('Authorization', `Bearer ${token}`)).text);
        }
        return answers;
    }

    /** What Compose 5.8 sets on an image: first without the buildx plugin, as in the published image of Sencho, then with it. */
    const builtBy: Array<[string, (stackName: string) => Record<string, string>]> = [
        ['without buildx', () => ({ 'com.docker.compose.image.builder': 'classic' })],
        ['without buildx, with a project that the repository sets', () => ({ 'com.docker.compose.image.builder': 'classic', 'com.docker.compose.project': 'clean' })],
        ['with buildx', (stackName) => ({ 'com.docker.compose.project': stackName, 'com.docker.compose.service': 'web', 'com.docker.compose.version': '5.8.1' })],
    ];
    async function forgetEveryInput(): Promise<void> {
        const { DatabaseService } = await import('../services/DatabaseService');
        DatabaseService.getInstance().getDb().prepare("DELETE FROM system_state WHERE key LIKE 'git_outside_%'").run();
    }

    it.each(builtBy)('shows no text of a Dockerfile outside the repository in any route for images and containers, built %s', async (_name, composeLabels) => {
        const host = await gitStack((name) => writePlain(name, HOST_BUILD));
        const local = await localStack((name) => writePlain(name, HOST_BUILD));
        const answersFor = async (stackName: string) => {
            run(stackName);
            imageLabels = { ...composeLabels(stackName), 'canary.label': 'canary-label' };
            return nodeAnswers(stackName);
        };
        const answers = await answersFor(host);
        for (const [route, text] of answers) expect(text, route).not.toMatch(OUTSIDE_TEXT);
        const image = JSON.parse(answers.get('/api/system/images/:id')!) as { inspect: object };
        expect(image.inspect).toEqual({
            Id: IMAGE_ID, RepoTags: ['app:1'], RepoDigests: [], Created: '2026-01-02T03:04:05Z', Size: 4321, Architecture: 'amd64', Os: 'linux',
            RootFS: { Type: 'layers', Layers: [IMAGE_ID] }, Config: { Labels: composeLabels(host) },
        });
        const { OUTSIDE_IMAGE_TEXT } = await import('../services/shownRuntimeLabels');
        const [listed] = JSON.parse(answers.get('/api/containers')!) as Array<{ Id: string; Mounts: object[] }>;
        expect(listed.Mounts).toEqual([{ ...ANONYMOUS, Destination: OUTSIDE_IMAGE_TEXT }, ...DECLARED]);

        // Without buildx nothing says which project built an image, so it is shown when none on the node builds from outside.
        const { FileSystemService } = await import('../services/FileSystemService');
        vi.spyOn(FileSystemService.prototype, 'getStacks').mockResolvedValue([local]);
        await forgetEveryInput();
        const shown = await answersFor(local);
        expect(shown.get('/api/system/images/:id')).toContain('canary-author');
        expect(shown.get('/api/containers')).toContain('/canary-volume');
    });

    /** What Trivy writes about an image, in the places where each format and older versions put its labels. */
    const SBOMS = {
        'cyclonedx': {
            bomFormat: 'CycloneDX',
            metadata: { component: { name: 'app:1', properties: [
                { name: 'aquasecurity:trivy:ImageID', value: IMAGE_ID }, { name: 'aquasecurity:trivy:Labels:canary.label', value: 'canary-label' },
            ] } },
            components: [{ name: 'openssl', version: '3.0.0', properties: [{ name: 'aquasecurity:trivy:PkgType', value: 'alpine' }] }],
        },
        'spdx-json': {
            spdxVersion: 'SPDX-2.3',
            packages: [
                { name: 'app:1', primaryPackagePurpose: 'CONTAINER', annotations: [{ comment: `ImageID: ${IMAGE_ID}` }, { comment: 'Labels:canary.label: canary-label' }], attributionTexts: ['Size: 1', 'Labels:canary.label: canary-label'] },
                { name: 'openssl', versionInfo: '3.0.0', annotations: [{ comment: 'PkgType: alpine' }] },
            ],
        },
    };

    it.each(['cyclonedx', 'spdx-json'] as const)('leaves the labels of an image that is built from outside the repository out of its %s SBOM', async (format) => {
        const TrivyService = (await import('../services/TrivyService')).default;
        vi.spyOn(TrivyService.getInstance(), 'isTrivyAvailable').mockReturnValue(true);
        const made = JSON.stringify(SBOMS[format]);
        vi.spyOn(TrivyService.getInstance(), 'generateSBOM').mockResolvedValue(made);
        const token = signTestSession({ username: TEST_USERNAME, role: 'admin' }, TEST_JWT_SECRET, { expiresIn: '5m' });
        const sbomOf = async (project?: string, labels: Record<string, string> = project ? { 'com.docker.compose.project': project } : {}) => {
            imageLabels = labels;
            const res = await request(app).post('/api/security/sbom').set('Authorization', `Bearer ${token}`).send({ imageRef: 'app:1', format });
            expect(res.status).toBe(200);
            return res.text;
        };
        const host = await gitStack((name) => writePlain(name, HOST_BUILD));
        const own = await gitStack((name) => writePlain(name, OWN_BUILD));
        await read(`/api/stacks/${host}/label-inventory`);
        const text = await sbomOf(host);
        expect(text).not.toMatch(OUTSIDE_TEXT);
        for (const part of [IMAGE_ID, 'openssl', '3.0.0', 'alpine']) expect(text).toContain(part);
        for (const [name, composeLabels] of builtBy) expect(await sbomOf(host, composeLabels(host)), name).toBe(text);
        expect(await sbomOf(own)).toBe(made);
        expect(await sbomOf()).toBe(made);
        // Nothing says which project built it, unless it is not on the node at all.
        inspectStatus = 500;
        expect(await sbomOf(own)).not.toMatch(OUTSIDE_TEXT);
        inspectStatus = 404;
        expect(await sbomOf(own)).toBe(made);
    });

    it('shows every label and error again after the compose folder was empty for a moment', async () => {
        const stackName = await gitStack((name) => writePlain(name, compose(['build: .', 'labels: { own.inline: inline-value }'])));
        run(stackName);
        const composeDir = process.env.COMPOSE_DIR!;
        await fsp.rename(composeDir, `${composeDir}.away`);
        try {
            await fsp.mkdir(composeDir);
            const listed = (await read('/api/containers?all=true')).text;
            expect(listed).toContain(`"com.docker.compose.project":"${stackName}"`);
            expect(listed).not.toMatch(OUTSIDE_TEXT);
        } finally {
            await fsp.rmdir(composeDir);
            await fsp.rename(`${composeDir}.away`, composeDir);
        }
        expect((await read('/api/containers?all=true')).text).toContain('canary-value');
        expect(await start(stackName)).toContain('canary-user');
    });

    it('still leaves out the text of an image that a deleted stack left, and not the start error of a new stack with its name', async () => {
        const { forgetOutsideInputs } = await import('../helpers/gitComposeOutput');
        const stackName = await gitStack((name) => writePlain(name, HOST_BUILD));
        await read(`/api/stacks/${stackName}/label-inventory`);
        forgetOutsideInputs(stackName, nodeId);
        await writePlain(stackName, OWN_BUILD);
        run(stackName);
        expect(await start(stackName)).toContain('canary-user');
        imageLabels = { 'com.docker.compose.project': stackName };
        expect((await read(`/api/system/images/${IMAGE_ID.slice(7)}`)).text).not.toMatch(OUTSIDE_TEXT);
    });

    it('leaves out the text of an image that was built without buildx, before anything has read the project and after it is deleted', async () => {
        const { forgetOutsideInputs } = await import('../helpers/gitComposeOutput');
        await forgetEveryInput();
        const stackName = await gitStack((name) => writePlain(name, HOST_BUILD));
        await forgetEveryInput();
        imageLabels = { ...builtBy[0][1](stackName), 'canary.label': 'canary-label' };
        const image = async () => (await read(`/api/system/images/${IMAGE_ID.slice(7)}`)).text;
        expect(await image()).not.toMatch(OUTSIDE_TEXT);
        forgetOutsideInputs(stackName, nodeId);
        await fsp.rm(stackDir(stackName), { recursive: true });
        expect(await image()).not.toMatch(OUTSIDE_TEXT);
    });

    it.each(['/gifted_keldysh', '/nostalgic_hopper3', '/0123456789ab'])('leaves out what the step of a build that failed without buildx left on the node: %s', async (name) => {
        const { CONTAINER_START_FAILURE } = await import('../helpers/gitComposeOutput');
        const { FileSystemService } = await import('../services/FileSystemService');
        const own = await gitStack((stack) => writePlain(stack, OWN_BUILD));
        const host = await gitStack((stack) => writePlain(stack, HOST_BUILD));
        const DockerController = (await import('../services/DockerController')).default;
        // Such a container and its image have the labels of the Dockerfile, no name of their own, and no project.
        const views = async () => {
            run(host);
            containers = [{ ...containers[0], Names: [name], Labels: { 'canary.label': 'canary-label' } }];
            imageLabels = { 'canary.label': 'canary-label' };
            imageTags = [];
            const started = await DockerController.getInstance(nodeId).startContainer(containers[0].Id).then(() => '', (error: Error) => error.message);
            const answers = await nodeAnswers(host);
            return { started, text: [...answers.values()].join('\n') };
        };
        const left = await views();
        expect(left.text).not.toMatch(OUTSIDE_TEXT);
        expect(left.started).toBe(CONTAINER_START_FAILURE);
        // A project in the labels of such a container can only come from the image it starts from.
        const ofProject = async (extra: Record<string, string>) => {
            run(host);
            const project = { 'com.docker.compose.project': own, 'canary.label': 'canary-label' };
            containers = [{ ...containers[0], Names: [name], Labels: { ...project, ...extra } }];
            imageLabels = project;
            const started = await DockerController.getInstance(nodeId).startContainer(containers[0].Id).then(() => '', (error: Error) => error.message);
            return { started, text: [...(await nodeAnswers(own)).values()].join('\n') };
        };
        const named = await ofProject({});
        expect(named.text).not.toMatch(OUTSIDE_TEXT);
        expect(named.started).toBe(CONTAINER_START_FAILURE);
        // Compose made this one: its image does not have the label.
        imageTags = ['app:1'];
        const made = await ofProject({ 'com.docker.compose.config-hash': 'ab' });
        expect(made.text).toContain('canary-command');
        expect(made.started).toContain('canary-user');
        inspectStatus = 500;
        expect((await ofProject({ 'com.docker.compose.config-hash': 'ab' })).text).not.toMatch(OUTSIDE_TEXT);
        expect(JSON.parse((await read('/api/containers?all=true')).text)).toEqual([expect.objectContaining({ Id: containers[0].Id, Labels: {} })]);
        inspectStatus = 200;
        // A container that somebody named is not one of a build.
        run(host);
        containers = [{ ...containers[0], Names: ['/my-tool'], Labels: { 'own.label': 'own-value' } }];
        const [tool] = JSON.parse((await read('/api/containers?all=true')).text) as Array<{ Command: string; Labels: object }>;
        expect(tool).toMatchObject({ Command: 'canary-command', Labels: { 'own.label': 'own-value' } });

        vi.spyOn(FileSystemService.prototype, 'getStacks').mockResolvedValue([own]);
        await forgetEveryInput();
        const shown = await views();
        expect(shown.text).toContain('canary-author');
        expect(shown.text).toContain('canary-command');
        expect(shown.started).toContain('canary-user');
    });

    it('leaves out a label that the project declares with another value', async () => {
        const stackName = await gitStack(writeNaming);
        run(stackName, { 'own.inline': 'canary-changed' });
        const { text } = await read('/api/system/container-labels');
        expect(text).not.toMatch(OUTSIDE_TEXT);
        expect(text).toContain('cost $5');
    });

    it('knows the stack of a container by the folder it ran in when its project has another name', async () => {
        const stackName = await gitStack(writeNaming);
        run(stackName, { 'com.docker.compose.project': 'custom' });
        expect((await read('/api/system/container-labels')).text).not.toMatch(OUTSIDE_TEXT);
    });

    it('takes a file in a folder whose name starts with that of the stack as an outside one', async () => {
        const beside = (name: string) => `${stackDir(name)}x/outside.labels`;
        const stackName = await gitStack((name) => write(name, compose([`label_file: [ "${beside(name)}" ]`]), {
            labels: { ...OWN_LABELS, ...OUTSIDE_LABELS }, ownLabels: OWN_LABELS, environment: {}, ownEnvironment: {}, files: { label_file: [beside(name)] },
        }));
        const { text } = await read(`/api/stacks/${stackName}/label-inventory`);
        expect(text).not.toMatch(OUTSIDE_TEXT);
        expect(text).toContain(beside(stackName));
    });

    it.each(['present', 'missing'])('takes a file behind a link that leads out of the stack folder as an outside one, model %s', async (model) => {
        const linked = (name: string, file: string) => path.join(stackDir(name), 'shared', file);
        const stackName = await gitStack(async (name) => {
            await write(name, compose(['label_file: [ shared/outside.labels, ./own.labels ]', 'env_file: [ shared/outside.env, ./own.env ]', 'labels: { own.inline: inline-value }']), {
                labels: { ...OWN_LABELS, ...OUTSIDE_LABELS }, ownLabels: OWN_LABELS,
                environment: { OWN_FILE: '1', CANARY_VARIABLE: 'canary-value' }, ownEnvironment: { OWN_FILE: '1' },
                files: {
                    label_file: [linked(name, 'outside.labels'), path.join(stackDir(name), 'own.labels')],
                    env_file: [linked(name, 'outside.env'), path.join(stackDir(name), 'own.env')].map((file) => ({ path: file, required: true })),
                },
            });
            // Next to the stack folders, where Sencho can open it.
            const shared = path.join(process.env.COMPOSE_DIR!, `shared-of-${name}`);
            await fsp.mkdir(shared);
            await fsp.writeFile(path.join(shared, 'outside.env'), 'CANARY_VARIABLE=canary-value\n');
            await fsp.writeFile(path.join(shared, 'outside.labels'), 'canary.name=canary-value\n');
            await fsp.symlink(shared, path.join(stackDir(name), 'shared'));
            if (model === 'missing') await fsp.rm(path.join(stackDir(name), 'full.json'));
        });
        const env = (await read(`/api/stacks/${stackName}/env-inventory`)).body as { items: Array<{ key: string }>; envFiles: Array<{ rawPaths: string[]; outsideRepository?: true }> };
        expect(env.items.map(({ key }) => key)).toContain('OWN_FILE');
        expect(env.envFiles.filter(({ outsideRepository }) => outsideRepository).map(({ rawPaths }) => rawPaths)).toEqual([['shared/outside.env']]);
        if (model === 'present') {
            run(stackName);
            const { services } = (await read(`/api/stacks/${stackName}/label-inventory`)).body as { services: Array<{ outsideLabelFiles: string[] }> };
            expect(services[0].outsideLabelFiles).toEqual([linked(stackName, 'outside.labels')]);
            for (const [route, method] of stackViews(stackName)) expect(withoutImageText((await read(route, method)).text), route).not.toMatch(OUTSIDE_TEXT);
            for (const route of NODE_VIEWS) expect(withoutImageText((await read(route)).text), route).not.toMatch(OUTSIDE_TEXT);
        } else {
            expect(JSON.stringify(env)).not.toMatch(OUTSIDE_TEXT);
        }
        expect(logged.join('\n')).not.toMatch(OUTSIDE_TEXT);
    });

    describe('the env editor', () => {
        const LINKED = compose(['env_file: [ shared/app.env, ./own.env ]']);
        const models = { labels: {}, ownLabels: {}, environment: { OWN_FILE: '1' }, ownEnvironment: { OWN_FILE: '1' } };
        const beside = (name: string) => path.join(process.env.COMPOSE_DIR!, `shared-of-${name}`);
        /** A stack with an env_file and its .env behind links to a folder next to it. */
        const putLinked = (content = LINKED) => async (name: string) => {
            await write(name, content, models);
            await fsp.mkdir(beside(name));
            await fsp.writeFile(path.join(beside(name), 'app.env'), 'BESIDE=1\n');
            await fsp.writeFile(path.join(beside(name), 'project.env'), 'PROJECT=1\n');
            await fsp.symlink(beside(name), path.join(stackDir(name), 'shared'));
            await fsp.symlink(path.join(beside(name), 'project.env'), path.join(stackDir(name), '.env'));
        };
        const send = (method: 'get' | 'put', route: string) => request(app)[method](route)
            .set('Authorization', `Bearer ${signTestSession({ username: TEST_USERNAME, role: 'admin' }, TEST_JWT_SECRET, { expiresIn: '5m' })}`);
        const envFiles = async (name: string) => ((await send('get', `/api/stacks/${name}/envs`)).body as { envFiles: string[] }).envFiles;
        const secrets = async () => (await import('../services/SecretsService')).SecretsService.getInstance();

        it('offers the files of the stack folder, and its .env wherever it leads', async () => {
            const name = await gitStack(putLinked());
            const [linked, own, dotenv] = ['shared/app.env', 'own.env', '.env'].map((file) => path.join(stackDir(name), file));
            const route = `/api/stacks/${name}/env`;
            expect(await envFiles(name)).toEqual([own, dotenv]);
            expect((await send('get', route)).text).toBe('OWN_FILE=1\n');
            expect((await send('get', route).query({ file: dotenv })).text).toBe('PROJECT=1\n');

            expect((await send('get', route).query({ file: linked })).status).toBe(400);
            expect((await send('put', route).query({ file: linked }).send({ content: 'NEW=1\n' })).status).toBe(400);
            expect((await send('put', route).send({ content: 'NEW=1\n' })).status).toBe(200);
            expect(await fsp.readFile(own, 'utf8')).toBe('NEW=1\n');
            expect(await fsp.readFile(linked, 'utf8')).toBe('BESIDE=1\n');
        });

        it('starts a new .env when the only env file is not one of the stack', async () => {
            const name = await gitStack(async (stackName) => {
                await putLinked(compose(['env_file: shared/app.env']))(stackName);
                await fsp.rm(path.join(stackDir(stackName), '.env'));
            });
            const res = await send('get', `/api/stacks/${name}/env`);
            expect([res.status, res.text, res.headers['x-env-exists']]).toEqual([200, '', 'false']);
        });

        /** Push a secret to an env file of the stack, as the preview showed it. */
        async function push(stackName: string, envFileBasename: string): Promise<string> {
            const service = await secrets();
            const { id } = service.create({ name: `push-${stackName}-${envFileBasename}`, kv: { PUSHED: '1' }, user: TEST_USERNAME });
            const selector = { type: 'nodes' as const, ids: [nodeId] };
            const plan = await service.previewPushDiff(id, selector, stackName, envFileBasename);
            const { results } = await service.executePush(id, {
                selector, stackName, envFileBasename, expectedVersion: plan.version, user: TEST_USERNAME,
                expectedTargets: plan.targets.map((target) => ({ nodeId: target.nodeId, fingerprint: target.fingerprint })),
            });
            return results[0].status;
        }

        it('gives the same files to an import and a push of secrets', async () => {
            const name = await gitStack(putLinked());
            expect((await (await secrets()).readImportOverlay(nodeId, name, 'own.env')).kv).toEqual({ OWN_FILE: '1' });
            await expect((await secrets()).readImportOverlay(nodeId, name, 'app.env')).rejects.toThrow("env file 'app.env' not found");
            expect(await push(name, 'own.env')).toBe('ok');
            expect(await push(name, 'app.env')).toBe('failed');
            expect(await fsp.readFile(path.join(stackDir(name), 'own.env'), 'utf8')).toContain('PUSHED');
            expect(await fsp.readFile(path.join(beside(name), 'app.env'), 'utf8')).toBe('BESIDE=1\n');
        });

        it('keeps offering a linked file for a stack that is not from Git', async () => {
            const name = await localStack(putLinked());
            expect(await envFiles(name)).toEqual(['shared/app.env', 'own.env', '.env'].map((file) => path.join(stackDir(name), file)));
            expect((await send('get', `/api/stacks/${name}/env`)).text).toBe('BESIDE=1\n');
            expect((await (await secrets()).readImportOverlay(nodeId, name, 'app.env')).kv).toEqual({ BESIDE: '1' });
            expect(await push(name, 'app.env')).toBe('ok');
            expect(await fsp.readFile(path.join(beside(name), 'app.env'), 'utf8')).toContain('PUSHED');
        });
    });

    describe('an env file of the stack itself that a service names and that leads out of the folder', () => {
        /** A stack with `.env` and `stack.env` behind links; `picked` are its project env files. */
        const putOwn = (named: string[], picked: string[]) => gitStack(async (name) => {
            const beside = path.join(process.env.COMPOSE_DIR!, `own-of-${name}`);
            await fsp.mkdir(beside);
            await write(name, compose([`env_file: [ ${named.join(', ')} ]`]), {
                labels: {}, ownLabels: {}, environment: { FROM_MODEL: '1' }, ownEnvironment: { FROM_MODEL: '1' },
                files: { env_file: named.map((file) => ({ path: path.resolve(stackDir(name), file), required: true })) },
            });
            for (const file of ['.env', 'stack.env', 'other.env']) {
                await fsp.writeFile(path.join(beside, file), 'BESIDE=1\n');
                await fsp.symlink(path.join(beside, file), path.join(stackDir(name), file));
            }
            (await import('../services/DatabaseService')).DatabaseService.getInstance().setStackProjectEnvFiles(nodeId, name, picked);
            await fsp.rm(path.join(bin, 'override'), { force: true });
        });
        const inventory = async (name: string) => (await read(`/api/stacks/${name}/env-inventory`)).body as { envFiles: Array<{ rawPaths: string[]; outsideRepository?: true }> };
        const outside = async (name: string) => (await inventory(name)).envFiles.filter((file) => file.outsideRepository).flatMap((file) => file.rawPaths);

        it.each([
            ['.env', []],
            ['.env', ['stack.env']],
            ['stack.env', ['stack.env']],
        ])('is not an outside one: %s with %j picked', async (file, picked) => {
            const name = await putOwn([file], picked);
            expect((await GitSourceService.getInstance().liveProjectReads(name, nodeId)).hostFileKeys).toEqual([]);
            expect(await outside(name)).toEqual([]);
        });

        it.each([
            ['.env', []],
            ['stack.env', ['stack.env']],
        ])('stays in the model next to an outside one: %s with %j picked', async (file, picked) => {
            const name = await putOwn([file, 'other.env'], picked);
            expect(await outside(name)).toEqual(['other.env']);
            const override = await fsp.readFile(path.join(bin, 'override'), 'utf8');
            expect(override).toContain(JSON.stringify(path.join(stackDir(name), file)));
            expect(override).not.toContain('other.env');
        });

        it('is an outside one when it is not picked', async () => {
            const name = await putOwn(['stack.env'], []);
            expect((await GitSourceService.getInstance().liveProjectReads(name, nodeId)).hostFileKeys).toEqual(['env_file']);
            expect(await outside(name)).toEqual(['stack.env']);
        });
    });

    it('takes a file as one of the stack when the compose folder is a link', async () => {
        const { NodeRegistry } = await import('../services/NodeRegistry');
        const stackName = await gitStack(writeNaming);
        const linked = path.join(tmpDir, 'linked');
        await fsp.symlink(await fsp.realpath(process.env.COMPOSE_DIR!), linked);
        vi.spyOn(NodeRegistry.getInstance(), 'getComposeDir').mockReturnValue(linked);
        const { shownModel } = await import('../services/shownModel');
        // Compose lists the files with the link resolved.
        const shown = await shownModel(nodeId, stackName, await fsp.readFile(path.join(stackDir(stackName), 'full.json'), 'utf8'));
        expect(shown.outsideFiles.map(({ path: file }) => file)).toEqual([ENV_FILE, LABEL_FILE]);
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
