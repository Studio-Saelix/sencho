/**
 * Shared fixture helpers for tests that need a real local git repository
 * served over smart HTTPS: build the bare repo (init source, write compose,
 * commit, bare-clone), add commits to it, and serve it over TLS.
 */
import { spawn, spawnSync } from 'child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import https from 'https';
import os from 'os';
import path from 'path';

const FIXTURES_DIR = path.resolve(__dirname, '..', '..', '..', '..', 'e2e', 'fixtures');

export interface BuildBareRepoOptions {
    /** Tmpdir prefix for the working source repo. */
    srcPrefix?: string;
    /** Tmpdir prefix for the bare clone. */
    barePrefix?: string;
    /** Git user.email for the fixture commit. */
    userEmail?: string;
    /** Git user.name for the fixture commit. */
    userName?: string;
    /** Branch name; defaults to 'main'. */
    branch?: string;
}

export function buildBareRepo(opts: BuildBareRepoOptions = {}): string {
    const srcPrefix = opts.srcPrefix ?? 'sencho-git-src-';
    const barePrefix = opts.barePrefix ?? 'sencho-git-bare-';
    const userEmail = opts.userEmail ?? 'git-fixture@sencho.test';
    const userName = opts.userName ?? 'Sencho Git Fixture';
    const branch = opts.branch ?? 'main';
    const srcDir = mkdtempSync(path.join(os.tmpdir(), srcPrefix));
    const run = (args: string[], cwd: string, label: string) => {
        const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
        if (r.status !== 0) throw new Error(`git ${label} failed: ${r.stderr}`);
    };
    run(['init', '-b', branch], srcDir, 'init');
    run(['config', 'user.email', userEmail], srcDir, 'config email');
    run(['config', 'user.name', userName], srcDir, 'config name');
    writeFileSync(path.join(srcDir, 'compose.yaml'), 'services:\n  x:\n    image: nginx\n');
    run(['add', '-A'], srcDir, 'add');
    run(['commit', '-m', 'fixture'], srcDir, 'commit');
    const bareRoot = mkdtempSync(path.join(os.tmpdir(), barePrefix));
    const bareDir = path.join(bareRoot, 'repo.git');
    const clone = spawnSync('git', ['clone', '--bare', '--quiet', srcDir, bareDir], { encoding: 'utf8' });
    if (clone.status !== 0) throw new Error(`git clone --bare failed: ${clone.stderr}`);
    return bareDir;
}

/** Add one commit to the bare repo: `change` edits a checkout of `main`. */
export function commitToBareRepo(bareDir: string, change: (dir: string) => void): void {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'sencho-git-edit-'));
    const run = (args: string[]) => {
        const r = spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
        if (r.status !== 0) throw new Error(`git ${args[0]} failed: ${r.stderr}`);
    };
    try {
        run(['clone', '--quiet', bareDir, '.']);
        run(['config', 'user.email', 'git-fixture@sencho.test']);
        run(['config', 'user.name', 'Sencho Git Fixture']);
        change(dir);
        run(['add', '-A']);
        run(['commit', '--quiet', '-m', 'change']);
        run(['push', '--quiet', 'origin', 'HEAD:main']);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
}

/** Serve a bare repo over smart HTTPS with the fixture certificate. */
export function serveRepo(bareDir: string): Promise<{ url: string; close: () => void }> {
    return new Promise((resolve, reject) => {
        const server = https.createServer(
            {
                cert: readFileSync(path.join(FIXTURES_DIR, 'git-server.pem')),
                key: readFileSync(path.join(FIXTURES_DIR, 'git-server.key')),
            },
            (req, res) => {
                const url = req.url ?? '/';
                if (!url.startsWith('/repo.git/')) {
                    res.statusCode = 404;
                    res.end('unknown repo');
                    return;
                }
                const pathname = url.slice('/repo.git'.length).split('?')[0];
                if (pathname === '/info/refs' && (req.method === 'GET' || req.method === 'POST')) {
                    const ps = spawn('git', ['upload-pack', '--stateless-rpc', '--advertise-refs', bareDir]);
                    let out = Buffer.alloc(0);
                    ps.stdout.on('data', (d: Buffer) => { out = Buffer.concat([out, d]); });
                    ps.on('close', (code) => {
                        if (code !== 0) {
                            res.statusCode = 500;
                            res.end('git upload-pack failed');
                            return;
                        }
                        res.setHeader('content-type', 'application/x-git-upload-pack-advertisement');
                        res.end(Buffer.concat([Buffer.from('001e# service=git-upload-pack\n0000'), out]));
                    });
                    return;
                }
                if (pathname === '/git-upload-pack' && req.method === 'POST') {
                    const ps = spawn('git', ['upload-pack', '--stateless-rpc', bareDir]);
                    res.setHeader('content-type', 'application/x-git-upload-pack-result');
                    ps.stdout.pipe(res);
                    req.pipe(ps.stdin);
                    return;
                }
                res.statusCode = 404;
                res.end('unsupported');
            },
        );
        server.on('error', reject);
        server.listen(0, '127.0.0.1', () => {
            const address = server.address();
            if (address === null || typeof address === 'string') {
                reject(new Error('server did not bind'));
                return;
            }
            resolve({ url: `https://127.0.0.1:${address.port}/repo.git`, close: () => server.close() });
        });
    });
}
