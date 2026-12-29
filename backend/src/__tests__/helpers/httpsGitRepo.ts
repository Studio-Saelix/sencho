/**
 * A throwaway Git repository served over HTTPS on loopback, so a test can drive
 * the real Git source routes (create, pull, apply) instead of a mocked fetch.
 * The caller trusts `caPem` on the source and allows loopback targets.
 */
import { execFileSync, spawn } from 'child_process';
import fs from 'fs';
import https from 'https';
import type { AddressInfo } from 'net';
import path from 'path';

export interface HttpsGitRepo {
  url: string;
  caPem: string;
  /** Replaces the repository content with `files` and returns the new commit. */
  commit(files: Record<string, string>): string;
  close(): Promise<void>;
}

const GIT_ENV = {
  ...process.env,
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'Test',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 'test@example.com',
};

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', env: GIT_ENV, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

/** Splits a CGI reply into its headers and body, then answers the request with it. */
function replyFromCgi(output: Buffer, res: import('http').ServerResponse): void {
  const split = output.indexOf('\r\n\r\n');
  if (split < 0) {
    res.writeHead(500).end();
    return;
  }
  let status = 200;
  for (const line of output.subarray(0, split).toString('utf8').split('\r\n')) {
    const colon = line.indexOf(':');
    const name = line.slice(0, colon);
    const value = line.slice(colon + 1).trim();
    if (name.toLowerCase() === 'status') status = Number.parseInt(value, 10);
    else res.setHeader(name, value);
  }
  res.writeHead(status).end(output.subarray(split + 4));
}

export async function startHttpsGitRepo(rootDir: string): Promise<HttpsGitRepo> {
  const workDir = path.join(rootDir, 'stack');
  fs.mkdirSync(workDir, { recursive: true });
  git(workDir, ['init', '-q', '-b', 'main']);
  git(workDir, ['config', 'uploadpack.allowAnySHA1InWant', 'true']);

  const keyPath = path.join(rootDir, 'key.pem');
  const certPath = path.join(rootDir, 'cert.pem');
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', '/CN=127.0.0.1',
    '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', keyPath, '-out', certPath,
  ], { stdio: 'ignore' });
  const backend = path.join(git(workDir, ['--exec-path']), 'git-http-backend');

  const server = https.createServer({ key: fs.readFileSync(keyPath), cert: fs.readFileSync(certPath) }, (req, res) => {
    const url = new URL(req.url ?? '/', 'https://127.0.0.1');
    const child = spawn(backend, [], {
      env: {
        ...GIT_ENV,
        GIT_PROJECT_ROOT: rootDir,
        GIT_HTTP_EXPORT_ALL: '1',
        PATH_INFO: url.pathname,
        QUERY_STRING: url.search.slice(1),
        REQUEST_METHOD: req.method ?? 'GET',
        CONTENT_TYPE: req.headers['content-type'] ?? '',
        HTTP_CONTENT_ENCODING: req.headers['content-encoding'] ?? '',
        GIT_PROTOCOL: String(req.headers['git-protocol'] ?? ''),
      },
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    const chunks: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
    child.on('error', () => res.writeHead(500).end());
    child.on('close', () => replyFromCgi(Buffer.concat(chunks), res));
    child.stdin.on('error', () => undefined);
    req.pipe(child.stdin);
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });

  return {
    url: `https://127.0.0.1:${(server.address() as AddressInfo).port}/stack/.git`,
    caPem: fs.readFileSync(certPath, 'utf8'),
    commit(files) {
      for (const entry of fs.readdirSync(workDir)) {
        if (entry !== '.git') fs.rmSync(path.join(workDir, entry), { recursive: true, force: true });
      }
      for (const [name, content] of Object.entries(files)) {
        fs.mkdirSync(path.dirname(path.join(workDir, name)), { recursive: true });
        fs.writeFileSync(path.join(workDir, name), content);
      }
      git(workDir, ['add', '-A']);
      git(workDir, ['commit', '-q', '-m', 'Update stack']);
      return git(workDir, ['rev-parse', 'HEAD']);
    },
    close: () => new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    }),
  };
}
