/**
 * What a rendered model says a project opens outside its folder. Each definition
 * is what Docker Compose 5.8 writes for it.
 */
import { describe, expect, it } from 'vitest';
import { renderedRunInputs } from '../helpers/renderedRunInputs';

const ROOT = '/compose/app';
const places = { roots: [ROOT, '/mnt/disk/compose/app'], projectDir: ROOT };
const inputs = (definition: object, section = 'services') => renderedRunInputs({ name: 'app', [section]: { web: definition } }, places);
const build = (value: unknown) => inputs({ image: 'app', build: value });
const own = { context: ROOT, dockerfile: 'Dockerfile' };

describe('renderedRunInputs', () => {
    it.each<[string, unknown]>([
        ['a host folder', { ...own, context: '/srv/app' }],
        ['a folder whose name starts with that of the project', { ...own, context: `${ROOT}x` }],
        ['a folder that climbs', { ...own, context: `${ROOT}/a/../../other` }],
        ['no folder', { dockerfile: '../Dockerfile' }],
        ['a folder that is not absolute', { ...own, context: 'app' }],
        ['a home folder', { ...own, context: '~/app' }],
        ...['github.com', 'git@x', 'service:x', 'target:x', 'docker-image://x'].map((name): [string, unknown] => [`a folder that starts with ${name}`, { ...own, context: `${name}/../..` }]),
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
        ['a Dockerfile that stays in the project', { context: `${ROOT}/web`, dockerfile: '../Dockerfile' }],
        ['a Dockerfile of the project as an absolute path', { ...own, dockerfile: `${ROOT}/docker/Dockerfile` }],
        ['an inline Dockerfile', { context: ROOT, dockerfile_inline: 'FROM nginx' }],
        ['a folder with a dollar sign', { ...own, context: `${ROOT}/$$app` }],
        ['a fetched folder', { context: 'https://example.com/app.git#main:web', dockerfile: 'Dockerfile' }],
        ['a fetched folder over SSH', { context: 'git@example.com:team/app.git', dockerfile: 'Dockerfile' }],
        ['supplied additional folders', { ...own, additional_contexts: { base: 'docker-image://nginx', api: 'service:api', conf: `${ROOT}/conf` } }],
        ['no build', undefined],
    ])('does not count %s', (_name, value) => {
        expect(build(value)).toEqual([]);
    });

    it.each([
        ['seccomp:../profile.json', ['seccomp']],
        ['seccomp=/srv/profile.json', ['seccomp']],
        ['seccomp:a/../../profile.json', ['seccomp']],
        ['seccomp:profile.json', []],
        ['seccomp:unconfined', []],
        ['seccomp=builtin', []],
        ['no-new-privileges:true', []],
    ])('reads the security option %s', (option, expected) => {
        expect(inputs({ security_opt: [option] })).toEqual(expected);
    });

    it('reads the jobs of a project, and a model without services', () => {
        expect(inputs({ build: { ...own, context: '/srv/app' }, security_opt: ['seccomp:/srv/profile.json'] }, 'jobs')).toEqual(['build', 'seccomp']);
        expect(renderedRunInputs({ name: 'app' }, places)).toEqual([]);
    });
});
