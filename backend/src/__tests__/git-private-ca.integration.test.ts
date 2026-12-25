/**
 * Proves per-source CA bundles work without the process-wide NODE_EXTRA_CA_CERTS bridge.
 */
import { promises as fs, readFileSync } from 'fs';
import os from 'os';
import path from 'path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { nativeGitTransport } from '../services/git/nativeGitTransport';
import { buildBareRepo, serveRepo } from './__helpers__/gitFixture';
import { requireGitBinary } from './__helpers__/externalDeps';

const FIXTURES_DIR = path.resolve(__dirname, '..', '..', '..', 'e2e', 'fixtures');
const CA_PEM = readFileSync(path.join(FIXTURES_DIR, 'git-ca.pem'), 'utf8');

describe.skipIf(!requireGitBinary())('per-source private CA transport (real git)', () => {
    let repoUrl: string;
    let closeServer: () => void;
    let prevExtraCaCerts: string | undefined;
    const workspaces: string[] = [];

    beforeAll(async () => {
        const bareDir = buildBareRepo({ srcPrefix: 'sencho-ca-src-', barePrefix: 'sencho-ca-bare-', userEmail: 'ca-test@sencho.test', userName: 'Sencho CA Test' });
        const served = await serveRepo(bareDir);
        repoUrl = served.url;
        closeServer = served.close;
        prevExtraCaCerts = process.env.NODE_EXTRA_CA_CERTS;
        delete process.env.NODE_EXTRA_CA_CERTS;
    });

    afterAll(() => {
        closeServer?.();
        if (prevExtraCaCerts === undefined) delete process.env.NODE_EXTRA_CA_CERTS;
        else process.env.NODE_EXTRA_CA_CERTS = prevExtraCaCerts;
    });

    afterEach(async () => {
        await Promise.all(workspaces.splice(0).map((d) => fs.rm(d, { recursive: true, force: true })));
    });

    it('clones a private-CA HTTPS repo when the per-source CA PEM is supplied', async () => {
        const workspaceRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'sencho-ca-ws-'));
        workspaces.push(workspaceRoot);
        const resolved = await nativeGitTransport.resolveRef({
            repoUrl,
            ref: 'main',
            caBundlePem: CA_PEM,
            workspaceRoot,
            timeoutMs: 30_000,
        });
        const fetched = await nativeGitTransport.fetchAtCommit({
            repoUrl,
            ref: 'main',
            refKind: resolved.kind,
            commitSha: resolved.commitSha,
            caBundlePem: CA_PEM,
            workspaceRoot,
            maxBytes: 50 * 1024 * 1024,
        });
        expect(fetched.commitSha).toMatch(/^[0-9a-f]{40}$/);
    });

    it('fails TLS verification without a matching per-source CA when NODE_EXTRA_CA_CERTS is unset', async () => {
        const workspaceRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'sencho-ca-ws-'));
        workspaces.push(workspaceRoot);
        await expect(nativeGitTransport.resolveRef({
            repoUrl,
            ref: 'main',
            workspaceRoot,
            timeoutMs: 30_000,
        })).rejects.toMatchObject({ transportFailure: true });
    });
});
