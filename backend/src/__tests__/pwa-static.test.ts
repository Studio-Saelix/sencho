/**
 * Production static serving for the installable app shell.
 *
 * express.static runs only when NODE_ENV is production, so this file sets it
 * before importing the app and points the relative `public` root at a temporary
 * build output.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import fs from 'fs';
import path from 'path';
import { setupTestDb, cleanupTestDb } from './helpers/setupTestDb';

const INDEX_HTML = '<!doctype html><html><body><div id="root"></div></body></html>';
const SW_SOURCE = 'self.addEventListener("fetch", () => {});\n';
const MANIFEST = {
  name: 'Sencho',
  short_name: 'Sencho',
  id: '/',
  start_url: '/',
  scope: '/',
  display: 'standalone',
  icons: [
    { src: '/icons/pwa-192.png', sizes: '192x192', type: 'image/png' },
    { src: '/icons/pwa-512.png', sizes: '512x512', type: 'image/png' },
    { src: '/icons/pwa-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
  ],
};

let tmpDir: string;
let originalCwd: string;
let app: import('express').Express;

beforeAll(async () => {
  tmpDir = await setupTestDb();
  originalCwd = process.cwd();
  const publicDir = path.join(tmpDir, 'public');
  fs.mkdirSync(path.join(publicDir, 'icons'), { recursive: true });
  fs.writeFileSync(path.join(publicDir, 'index.html'), INDEX_HTML);
  fs.writeFileSync(path.join(publicDir, 'sw.js'), SW_SOURCE);
  fs.writeFileSync(path.join(publicDir, 'manifest.webmanifest'), JSON.stringify(MANIFEST));
  process.chdir(tmpDir);
  vi.stubEnv('NODE_ENV', 'production');
  ({ app } = await import('../index'));
});

afterAll(() => {
  process.chdir(originalCwd);
  vi.unstubAllEnvs();
  cleanupTestDb(tmpDir);
});

describe('PWA static files', () => {
  it('serves the manifest as JSON with an explicit manifest content type', async () => {
    const res = await request(app).get('/manifest.webmanifest');

    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('application/manifest+json');
    expect(JSON.parse(res.text)).toMatchObject(MANIFEST);
  });

  it('serves sw.js as JavaScript with no-store', async () => {
    const res = await request(app).get('/sw.js');

    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/javascript/);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.text).toBe(SW_SOURCE);
  });

  it('keeps the SPA fallback for client routes', async () => {
    const res = await request(app).get('/nodes/local/stacks/example');

    expect(res.status).toBe(200);
    expect(res.text).toBe(INDEX_HTML);
  });

  it('returns 404 for a missing sw.js instead of the SPA shell', async () => {
    const swPath = path.join(tmpDir, 'public', 'sw.js');
    fs.rmSync(swPath);
    try {
      const res = await request(app).get('/sw.js');

      expect(res.status).toBe(404);
      expect(res.text).not.toContain('<div id="root">');
    } finally {
      fs.writeFileSync(swPath, SW_SOURCE);
    }
  });

  it('returns 404 for a missing manifest instead of the SPA shell', async () => {
    const manifestPath = path.join(tmpDir, 'public', 'manifest.webmanifest');
    fs.rmSync(manifestPath);
    try {
      const res = await request(app).get('/manifest.webmanifest');

      expect(res.status).toBe(404);
      expect(res.text).not.toContain('<div id="root">');
    } finally {
      fs.writeFileSync(manifestPath, JSON.stringify(MANIFEST));
    }
  });
});
