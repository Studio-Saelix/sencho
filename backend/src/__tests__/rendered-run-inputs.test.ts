/**
 * What a rendered model says a project opens outside its folder. Each definition
 * is what Docker Compose 5.8 writes for it.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'fs';
import path from 'path';
import { readRenderedModel } from '../helpers/renderedRunInputs';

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

    it('finds a label file outside the project, and a program that Compose runs', () => {
        expect(read({ label_file: ['/srv/app.labels'] })?.hostLabelFile).toBe(true);
        expect(read({ label_file: [`${ROOT}/app.labels`] })?.hostLabelFile).toBe(false);
        expect(read({ provider: { type: 'sh' } })?.hasProvider).toBe(true);
        expect(read({ provider: { type: 'sh' } }, 'jobs')?.hasProvider).toBe(true);
        expect(read({ provider: null })?.hasProvider).toBe(false);
    });
});

/**
 * The keys that the Compose version in the published image knows, from its own
 * schema. When the version changes, list the keys of the new one, and decide for
 * each new key whether Compose can open a file or run a program for it.
 */
describe('the keys of Docker Compose', () => {
    const keys = JSON.parse(readFileSync(path.join(__dirname, 'fixtures', 'compose-schema-keys.json'), 'utf8')) as { version: string; service: string[]; build: string[] };
    /** What a key that is not harmless on its own counts as. */
    const COUNTED: Record<string, string[]> = { build: ['build'], security_opt: ['seccomp'], credential_spec: ['build', 'seccomp'] };
    const COUNTED_BUILD_KEYS = ['additional_contexts', 'cache_from', 'cache_to', 'entitlements', 'no_cache_filter', 'privileged', 'provenance', 'sbom', 'secrets', 'ssh'];

    it('are those of the version that Sencho ships', () => {
        const dockerfile = readFileSync(path.join(__dirname, '..', '..', '..', 'Dockerfile'), 'utf8');
        expect(/compose\/v\d+\/internal\.Version=(v[\d.]+)/.exec(dockerfile)?.[1]).toBe(keys.version);
    });

    it('are all known for a service, and any other key counts as an input from outside', () => {
        for (const key of keys.service) expect(inputs({ [key]: 'type=other' }), key).toEqual(COUNTED[key] ?? []);
        expect(inputs({ later: 'x' })).toEqual(['build', 'seccomp']);
    });

    it('are all known for a build', () => {
        for (const key of keys.build.filter((name) => !['context', 'dockerfile'].includes(name))) {
            expect(build({ ...own, [key]: 'type=other' }), key).toEqual(COUNTED_BUILD_KEYS.includes(key) ? ['build'] : []);
        }
    });
});
