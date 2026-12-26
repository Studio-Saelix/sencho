/**
 * What a rendered model says a project opens outside its folder. Each definition
 * is what Docker Compose 5.8 writes for it.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync } from 'fs';
import os from 'os';
import path from 'path';
import { parseDeclaredInputs } from '../helpers/composeInputParse';
import { readRenderedModel } from '../helpers/renderedRunInputs';
import { COMPOSE_DEFINITIONS } from './fixtures/composeDefinitions';

const ROOT = '/compose/app';
const places = { roots: [ROOT, '/mnt/disk/compose/app'], projectDir: ROOT };
const read = (definition: object, section = 'services') => readRenderedModel({ name: 'app', services: {}, [section]: { web: definition } }, places);
const inputs = (definition: object, section?: string) => read(definition, section)?.runInputs;
const build = (value: unknown) => inputs({ image: 'app', build: value });
const own = { context: ROOT, dockerfile: 'Dockerfile' };

describe('readRenderedModel', () => {
    it.each<[string, unknown]>([
        ['a host folder', { ...own, context: '/srv/app' }],
        ['a folder whose name starts with that of the project', { ...own, context: `${ROOT}x` }],
        ['a folder that climbs', { ...own, context: `${ROOT}/a/../../other` }],
        ['no folder', { dockerfile: '../Dockerfile' }],
        ['a folder that is not absolute', { ...own, context: 'app' }],
        ['a home folder', { ...own, context: '~/app' }],
        ...['github.com', 'git@x', 'service:x', 'target:x', 'docker-image://x', 'http://x', 'https://x', 'git://x', 'ssh://x'].flatMap((name): Array<[string, unknown]> => [
            [`a folder that starts with ${name}`, { ...own, context: `${name}/../..` }],
            [`an additional folder that starts with ${name}`, { ...own, additional_contexts: { conf: `${name}/../..` } }],
        ]),
        ['a source with an unknown scheme', { ...own, additional_contexts: { conf: 'oci-layout:///srv/app' } }],
        ['an additional folder in the project', { ...own, additional_contexts: { conf: `${ROOT}/conf` } }],
        ['a text that is only partly a URL', { ...own, context: 'x/y://z' }],
        ['a folder with a dollar sign', { ...own, context: `${ROOT}/$$app` }],
        ['an SSH agent', { ...own, ssh: ['default'] }],
        ['a cache in a folder', { ...own, cache_from: ['nginx', 'type=local,src=/srv/cache'] }],
        ['a place to write a cache', { ...own, cache_to: ['type=local,dest=cache'] }],
        ['a key that Sencho does not know', { ...own, later: true }],
        ['a Dockerfile above the project', { ...own, dockerfile: '../Dockerfile' }],
        ['a Dockerfile above a folder of the project', { context: `${ROOT}/a`, dockerfile: '../../Dockerfile' }],
        ['a host Dockerfile', { ...own, dockerfile: '/srv/app/Dockerfile' }],
        ['a host Dockerfile with a fetched folder', { context: 'https://example.com/app.git', dockerfile: '/srv/app/Dockerfile' }],
        ['a Dockerfile above a fetched folder', { context: 'https://example.com/app.git', dockerfile: '../Dockerfile' }],
        ['a host additional folder', { ...own, additional_contexts: { conf: '/srv/conf' } }],
        ['a build secret', { ...own, secrets: [{ source: 'token' }] }],
        ['a definition it does not know', 'app'],
    ])('counts %s', (_name, value) => {
        expect(build(value)).toEqual(['build']);
    });

    it.each<[string, unknown]>([
        ['the project folder', own],
        ['the project folder with its links resolved', { ...own, context: '/mnt/disk/compose/app/web' }],
        ['a Dockerfile of the project as an absolute path', { ...own, dockerfile: `${ROOT}/docker/Dockerfile` }],
        ['an inline Dockerfile', { context: ROOT, dockerfile_inline: 'FROM nginx' }],
        ['a fetched folder', { context: 'https://example.com/app.git#main:web', dockerfile: 'Dockerfile' }],
        ['a fetched folder over SSH', { context: 'git@example.com:team/app.git', dockerfile: 'Dockerfile' }],
        ['a Dockerfile that stays in the project', { context: `${ROOT}/api`, dockerfile: '../docker/api.Dockerfile' }],
        ['a cache from images', { ...own, cache_from: ['nginx', 'registry.example.com:5000/team/app@sha256:ab'] }],
        ['an extension', { ...own, 'x-note': 'a' }],
        ['no build', undefined],
    ])('does not count %s', (_name, value) => {
        expect(build(value)).toEqual([]);
    });

    it.each([
        ['seccomp:../profile.json', ['seccomp']],
        ['seccomp=/srv/profile.json', ['seccomp']],
        ['seccomp:a/../../profile.json', ['seccomp']],
        // Compose writes these as they are, and expands `~` when it opens the file.
        ['seccomp:~/profile.json', ['seccomp']],
        ['seccomp:~', ['seccomp']],
        ['seccomp:$$HOME/profile.json', ['seccomp']],
        ['credentialspec:file://spec.json', ['seccomp']],
        ['later:profile.json', ['seccomp']],
        ['seccomp:profile.json', []],
        [`seccomp:${ROOT}/profile.json`, []],
        ['seccomp:unconfined', []],
        ['seccomp=builtin', []],
        ['no-new-privileges:true', []],
        ['label:disable', []],
        ['apparmor=unconfined', []],
        ['systempaths=unconfined', []],
    ])('reads the security option %s', (option, expected) => {
        expect(inputs({ security_opt: [option] })).toEqual(expected);
    });

    it('reads a relative profile from the project directory', () => {
        const model = { services: { web: { security_opt: ['seccomp:profile.json'] } } };
        expect(readRenderedModel(model, { roots: [ROOT], projectDir: `${ROOT}/deploy` })?.runInputs).toEqual([]);
        expect(readRenderedModel(model, { roots: [ROOT], projectDir: '/compose' })?.runInputs).toEqual(['seccomp']);
    });

    it.each([[[]], ['app'], [null], [{ name: 'app' }], [{ services: [] }], [{ services: { web: 'app' } }], [{ services: {}, jobs: [] }]])('does not take %j as a model', (model) => {
        expect(readRenderedModel(model, places)).toBeNull();
    });

    it('reads the jobs of a project, and a project without services', () => {
        expect(inputs({ build: { ...own, context: '/srv/app' }, security_opt: ['seccomp:/srv/profile.json'] }, 'jobs')).toEqual(['build', 'seccomp']);
        expect(readRenderedModel({ name: 'app', services: {} }, places)).toEqual({ runInputs: [], hostLabelFile: false, hasProvider: false });
    });

    it('reads the containers of pre_start like the service', () => {
        const hook = (definition: unknown) => read({ image: 'app', pre_start: [{ command: ['true'] }, definition] });
        expect(hook({ security_opt: ['seccomp:../profile.json'] })?.runInputs).toEqual(['seccomp']);
        expect(hook({ security_opt: ['seccomp:profile.json'], per_replica: true })?.runInputs).toEqual([]);
        expect(hook({ credential_spec: { file: 'spec.json' } })?.runInputs).toEqual(['build', 'seccomp']);
        expect(hook({ label_file: ['/srv/app.labels'] })?.hostLabelFile).toBe(true);
        expect(hook({ label_file: [`${ROOT}/app.labels`] })?.hostLabelFile).toBe(false);
        expect(hook('true')).toBeNull();
    });

    it('finds a label file outside the project, and a program that Compose runs', () => {
        expect(read({ label_file: ['/srv/app.labels'] })?.hostLabelFile).toBe(true);
        expect(read({ label_file: [`${ROOT}/app.labels`] })?.hostLabelFile).toBe(false);
        expect(read({ provider: { type: 'sh' } })?.hasProvider).toBe(true);
        expect(read({ provider: { type: 'sh' } }, 'jobs')?.hasProvider).toBe(true);
        expect(read({ provider: null })?.hasProvider).toBe(false);
    });
});

describe.skipIf(process.platform === 'win32')('readRenderedModel with links in the stack folder', () => {
    let base: string;
    let stack: string;
    let overlay: string;

    beforeAll(() => {
        base = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'rendered-links-')));
        stack = path.join(base, 'app');
        overlay = path.join(base, 'overlay');
        for (const dir of [path.join(stack, 'web'), overlay, path.join(base, 'other')]) mkdirSync(dir, { recursive: true });
        symlinkSync('../other', path.join(stack, 'out'));
        symlinkSync(path.join(stack, 'web'), path.join(stack, 'absolute'));
        symlinkSync('web', path.join(stack, 'inside'));
    });

    afterAll(() => rmSync(base, { recursive: true, force: true }));

    const uses: Array<[string, (folder: string) => object, object]> = [
        ['a build folder', (folder) => ({ build: { context: path.join(stack, folder), dockerfile: 'Dockerfile' } }), { runInputs: ['build'] }],
        ['a Dockerfile', (folder) => ({ build: { context: stack, dockerfile: `${folder}/Dockerfile` } }), { runInputs: ['build'] }],
        ['a seccomp profile', (folder) => ({ security_opt: [`seccomp:${folder}/profile.json`] }), { runInputs: ['seccomp'] }],
        ['a label file', (folder) => ({ label_file: [path.join(stack, folder, 'app.labels')] }), { hostLabelFile: true }],
    ];
    const none = { runInputs: [], hostLabelFile: false, hasProvider: false };
    const readFrom = (roots: string[], definition: object) => readRenderedModel({ services: { web: definition } }, { roots, projectDir: stack });

    it.each(uses)('counts %s behind a link that leads out or has an absolute target', (_name, use, counted) => {
        for (const folder of ['out', 'absolute']) expect(readFrom([stack], use(folder))).toEqual({ ...none, ...counted });
    });

    it.each(uses)('does not count %s in a folder of the stack, or behind a link that stays in it', (_name, use) => {
        for (const folder of ['web', 'inside']) expect(readFrom([stack], use(folder))).toEqual(none);
    });

    it.each(uses)('counts %s when only one of the folders of the project has the link', (_name, use, counted) => {
        for (const roots of [[overlay, stack], [stack, overlay]]) expect(readFrom(roots, use('out'))).toEqual({ ...none, ...counted });
    });
});

type SchemaNode = Record<string, unknown>;
const isNode = (value: unknown): value is SchemaNode => typeof value === 'object' && value !== null && !Array.isArray(value);

/** What the schema can say without naming a key. Anything else it says has to be followed first. */
const FOLLOWED = ['$ref', 'additionalProperties', 'allOf', 'anyOf', 'items', 'oneOf', 'patternProperties', 'properties'];
const PLAIN = ['$defs', '$id', '$schema', 'default', 'deprecated', 'enum', 'maximum', 'minimum', 'pattern', 'required', 'type', 'unevaluatedProperties', 'uniqueItems'];

/** The keys of each definition by place, and the places that use each one. */
function readSchema(schema: SchemaNode): { keys: Record<string, Record<string, string[]>>; usedAt: Record<string, string[]> } {
    const keys: Record<string, Record<string, string[]>> = {};
    const usedAt: Record<string, string[]> = {};
    const add = (list: string[], text: string): void => { if (!list.includes(text)) list.push(text); };
    const follow = (name: string, node: unknown, place: string): void => {
        if (!isNode(node)) return;
        expect([...FOLLOWED, ...PLAIN]).toEqual(expect.arrayContaining(Object.keys(node)));
        if (typeof node.$ref === 'string') add(usedAt[node.$ref.split('/').pop() ?? ''] ??= [], place === '' ? name : `${name}:${place}`);
        for (const option of [node.allOf, node.anyOf, node.oneOf].flatMap((options) => (options ?? []) as unknown[])) follow(name, option, place);
        for (const [key, value] of Object.entries(node.properties ?? {})) {
            add((keys[name] ??= {})[place] ??= [], key);
            follow(name, value, place === '' ? key : `${place}.${key}`);
        }
        for (const [pattern, value] of Object.entries(node.patternProperties ?? {})) if (pattern !== '^x-') follow(name, value, `${place}.*`);
        follow(name, node.additionalProperties, `${place}.*`);
        follow(name, node.items, `${place}[]`);
    };
    follow('project', schema, '');
    for (const [name, definition] of Object.entries(schema.$defs as SchemaNode)) follow(name, definition, '');
    return { keys, usedAt };
}

/**
 * The schema of the Compose version in the published image, without its
 * descriptions. When the version changes, replace it with the one of the new
 * version (`schema/compose-spec.json` of compose-go).
 */
describe('the schema of Docker Compose', () => {
    const { version, schema } = JSON.parse(readFileSync(path.join(__dirname, 'fixtures', 'compose-schema.json'), 'utf8')) as { version: string; schema: SchemaNode };
    const { keys, usedAt } = readSchema(schema);
    const words = (text: string | undefined): string[] => text?.split(' ') ?? [];
    const sorted = (list: string[]): string[] => [...list].sort();
    const keysOf = (...names: string[]): string[] => names.flatMap((name) => keys[name]['']);

    /** The places where a container is defined, with the keys of each and what a key there counts as. */
    const inHook = (definition: object) => readRenderedModel({ services: { web: { pre_start: [{ command: ['true'] }, definition] } } }, places)?.runInputs;
    const CONTAINERS: Record<string, { keys: string[]; read: (definition: object) => string[] | undefined }> = {
        service: { keys: keysOf('container_spec', 'workload_spec', 'service'), read: (definition) => inputs(definition) },
        job: { keys: keysOf('container_spec', 'workload_spec', 'job'), read: (definition) => inputs(definition, 'jobs') },
        pre_start_hook: { keys: keysOf('container_spec', 'pre_start_hook'), read: inHook },
    };
    const COUNTED: Record<string, string[]> = { build: ['build'], security_opt: ['seccomp'], credential_spec: ['build', 'seccomp'] };

    it('is that of the version that Sencho ships', () => {
        const dockerfile = readFileSync(path.join(__dirname, '..', '..', '..', 'Dockerfile'), 'utf8');
        expect(/compose\/v\d+\/internal\.Version=(v[\d.]+)/.exec(dockerfile)?.[1]).toBe(version);
    });

    it('has no definition, no use of one and no key that is not classified', () => {
        expect(sorted(Object.keys(keys))).toEqual(sorted(Object.keys(COMPOSE_DEFINITIONS)));
        for (const [name, { usedAt: known, opens = {}, other = {} }] of Object.entries(COMPOSE_DEFINITIONS)) {
            expect(sorted(usedAt[name] ?? []), name).toEqual(sorted(known));
            const classified = Object.fromEntries([...new Set([...Object.keys(opens), ...Object.keys(other)])]
                .map((place) => [place, sorted([...words(opens[place]), ...words(other[place])])]));
            expect(Object.fromEntries(Object.entries(keys[name]).map(([place, list]) => [place, sorted(list)])), name).toEqual(classified);
        }
    });

    it('defines a container only where the model is read for one', () => {
        expect(sorted(usedAt.container_spec)).toEqual(sorted(Object.keys(CONTAINERS)));
    });

    it.each(Object.entries(CONTAINERS))('has only known keys in a %s, and any other key counts as an input from outside', (_name, container) => {
        for (const key of container.keys.filter((name) => name !== 'pre_start')) {
            expect(container.read({ [key]: 'type=other' }), key).toEqual(COUNTED[key] ?? []);
        }
        expect(container.read({ later: 'x' })).toEqual(['build', 'seccomp']);
    });

    it('has only known keys in a build', () => {
        const counted = words(COMPOSE_DEFINITIONS.workload_spec.opens?.build);
        for (const key of keys.workload_spec.build.filter((name) => !['context', 'dockerfile'].includes(name))) {
            expect(build({ ...own, [key]: 'type=other' }), key).toEqual(counted.includes(key) ? ['build'] : []);
        }
    });

    it('names no file in a pre_start entry that a stack from Git can use', () => {
        const refused = keysOf('container_spec', 'pre_start_hook').filter((key) => {
            const content = `services:\n  web:\n    image: nginx\n    pre_start:\n      - ${key}: value\n`;
            return parseDeclaredInputs([{ path: 'compose.yaml', content }], { projectRoot: null, read: () => null }).parseErrors.length > 0;
        });
        expect(sorted(refused)).toEqual(words(COMPOSE_DEFINITIONS.container_spec.opens?.['']));
    });
});
