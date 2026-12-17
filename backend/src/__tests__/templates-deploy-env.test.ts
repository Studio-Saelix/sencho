/**
 * Route and helper validation tests for template deploy `envVars`:
 * POST /api/templates/deploy rejects invalid keys, non-string values, and
 * non-plain payloads with 400 before touching disk; prepareRequestGeneratedSource
 * enforces the same validation and writes composeDotenv-safe `.env` output.
 */
import fs from 'fs';
import path from 'path';
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import request from 'supertest';
import bcrypt from 'bcrypt';
import { setupTestDb, cleanupTestDb, TEST_JWT_SECRET } from './helpers/setupTestDb';
import { InvalidTemplateEnvError } from '../services/TemplateService';
import { FileSystemService } from '../services/FileSystemService';
import { prepareRequestGeneratedSource } from '../helpers/registryDeliveryPrepare';
import { PreparedSourceStore } from '../services/preparedSourceStore';
import { ComposeEnvFiles } from '../utils/composeDotenv';
import { signTestSession } from './helpers/sessionToken';

let tmpDir: string;
let app: import('express').Express;
let DatabaseService: typeof import('../services/DatabaseService').DatabaseService;
let adminToken: string;

const minimalTemplate = {
  title: 'env-validation-probe',
  description: 'placeholder',
  image: 'nginx:alpine',
};

beforeAll(async () => {
  tmpDir = await setupTestDb();
  ({ DatabaseService } = await import('../services/DatabaseService'));

  const { LicenseService } = await import('../services/LicenseService');
  vi.spyOn(LicenseService.getInstance(), 'getTier').mockReturnValue('paid');

  const passwordHash = await bcrypt.hash('password123', 1);
  const id = DatabaseService.getInstance().addUser({
    username: 'env-validation-admin',
    password_hash: passwordHash,
    role: 'admin',
  });
  const user = DatabaseService.getInstance().getUserById(id)!;
  adminToken = signTestSession(
    { username: user.username, role: 'admin', tv: user.token_version },
    TEST_JWT_SECRET,
    { expiresIn: '5m' },
  );

  ({ app } = await import('../index'));
});

afterAll(() => {
  vi.restoreAllMocks();
  cleanupTestDb(tmpDir);
});

describe('POST /api/templates/deploy envVars validation', () => {
  it.each([
    ['key starting with digit', { '1INVALID': 'ok' }],
    ['key with newline injection', { 'FOO=1\nBAR': 'ok' }],
    ['key with hyphen', { 'FOO-BAR': 'ok' }],
    ['key with space', { 'FOO BAR': 'ok' }],
    ['empty key', { '': 'ok' }],
    ['non-string number value', { PORT: 8080 }],
    ['non-string boolean value', { DEBUG: true }],
    ['non-string null value', { EMPTY: null }],
    ['non-string nested object', { NESTED: { a: '1' } }],
    ['array envVars', ['FOO=bar']],
    ['null envVars', null],
    ['string envVars', 'FOO=bar'],
  ])('returns 400 for %s without creating the stack directory', async (_label, envVars) => {
    const stackName = `bad-env-${Math.random().toString(36).slice(2, 8)}`;
    const res = await request(app)
      .post('/api/templates/deploy')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ stackName, template: minimalTemplate, envVars });

    expect(res.status).toBe(400);
    expect(typeof res.body.error).toBe('string');
    const stackDir = path.join(FileSystemService.getInstance().getBaseDir(), stackName);
    expect(fs.existsSync(stackDir)).toBe(false);
  });

  it('rejects invalid envVars in prepareRequestGeneratedSource too', async () => {
    await expect(prepareRequestGeneratedSource({
      stackName: 'prep-bad-env',
      template: minimalTemplate,
      envVars: { 'BAD-KEY': 'value' },
    })).rejects.toThrow(InvalidTemplateEnvError);

    await expect(prepareRequestGeneratedSource({
      stackName: 'prep-bad-type',
      template: minimalTemplate,
      envVars: ['not-an-object'] as unknown as Record<string, string>,
    })).rejects.toThrow(InvalidTemplateEnvError);
  });

  it('writes composeDotenv-safe .env content in prepareRequestGeneratedSource for multiline values', async () => {
    const store = PreparedSourceStore.getInstance();
    store.configure('test-delivery-source');
    const pem = '-----BEGIN CERTIFICATE-----\nMIIBIjAN\n-----END CERTIFICATE-----';

    const prepared = await prepareRequestGeneratedSource({
      stackName: 'prep-multiline-env',
      template: minimalTemplate,
      envVars: {
        TZ: 'America/New_York',
        TLS_CERT: pem,
        COMMENT_SAFE: 'keep # hash',
      },
    });

    try {
      const payloadDir = store.getPayloadPath(prepared.prepId);
      const envContent = fs.readFileSync(path.join(payloadDir, '.env'), 'utf8');
      const reader = new ComposeEnvFiles(() => undefined);
      reader.read(envContent);
      expect(reader.assigned('TZ')).toBe('America/New_York');
      expect(reader.assigned('TLS_CERT')).toBe(pem);
      expect(reader.assigned('COMMENT_SAFE')).toBe('keep # hash');
    } finally {
      store.finalize(prepared.prepId);
    }
  });
});
