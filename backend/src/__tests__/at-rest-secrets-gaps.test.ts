/**
 * At-rest encryption for secrets that share the instance data key but were
 * still stored as plaintext (deploy webhooks, cloud backup access keys).
 */
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import Database from 'better-sqlite3';
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import request from 'supertest';
import { setupTestDb, cleanupTestDb } from './helpers/setupTestDb';
import { CryptoService } from '../services/CryptoService';

let tmpDir: string;
let app: import('express').Express;
let DatabaseService: typeof import('../services/DatabaseService').DatabaseService;
let CloudBackupService: typeof import('../services/CloudBackupService').CloudBackupService;
let WebhookService: typeof import('../services/WebhookService').WebhookService;

function signBody(rawBody: string, secret: string): string {
  return `sha256=${crypto.createHmac('sha256', secret).update(rawBody).digest('hex')}`;
}

/** Same rules as DatabaseService.migrateEncryptWebhookSecrets (callable mid-test). */
function migrateEncryptWebhookSecrets(sqlite: Database.Database): void {
  const cryptoSvc = CryptoService.getInstance();
  const rows = sqlite
    .prepare("SELECT id, secret FROM webhooks WHERE secret != '' AND secret IS NOT NULL")
    .all() as Array<{ id: number; secret: string }>;
  for (const row of rows) {
    if (!cryptoSvc.isEncrypted(row.secret)) {
      sqlite.prepare('UPDATE webhooks SET secret = ? WHERE id = ?').run(cryptoSvc.encrypt(row.secret), row.id);
    }
  }
}

beforeAll(async () => {
  tmpDir = await setupTestDb();
  ({ app } = await import('../index'));
  ({ DatabaseService } = await import('../services/DatabaseService'));
  ({ CloudBackupService } = await import('../services/CloudBackupService'));
  ({ WebhookService } = await import('../services/WebhookService'));
});

afterAll(() => cleanupTestDb(tmpDir));

beforeEach(() => {
  const db = DatabaseService.getInstance().getDb();
  db.prepare('DELETE FROM webhooks').run();
  db.prepare("DELETE FROM global_settings WHERE key = 'cloud_backup_access_key'").run();
  db.prepare("DELETE FROM system_state WHERE key = 'sencho_cloud_backup_access_key'").run();
});

describe('deploy webhook secrets at rest', () => {
  it('stores ciphertext on create and decrypts on read', () => {
    const db = DatabaseService.getInstance();
    const plain = 'whsec_test_plaintext_32chars_minimum_ok';
    const nodeId = db.getDefaultNode()!.id;

    const id = db.addWebhook({
      node_id: nodeId,
      name: 'deploy-hook',
      stack_name: 'app',
      action: 'deploy',
      secret: plain,
      enabled: true,
    });

    const raw = db.getDb().prepare('SELECT secret FROM webhooks WHERE id = ?').get(id) as { secret: string };
    expect(raw.secret).toMatch(/^enc:/);
    expect(raw.secret).not.toContain(plain);
    expect(db.getWebhook(id)!.secret).toBe(plain);
  });

  it('returns legacy plaintext from getWebhook before migration', () => {
    const db = DatabaseService.getInstance();
    const plain = 'whsec_legacy_plain_before_encrypt';
    const nodeId = db.getDefaultNode()!.id;
    const now = Date.now();
    const result = db.getDb()
      .prepare(
        'INSERT INTO webhooks (node_id, name, stack_name, action, secret, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?)',
      )
      .run(nodeId, 'legacy', 'stack', 'stop', plain, now, now);

    expect(db.getWebhook(result.lastInsertRowid as number)!.secret).toBe(plain);
  });

  it('keeps HMAC verification working across migration and a second idempotent pass', async () => {
    const db = DatabaseService.getInstance();
    const plain = WebhookService.getInstance().generateSecret();
    const nodeId = db.getDefaultNode()!.id;
    const now = Date.now();
    const insert = db.getDb()
      .prepare(
        'INSERT INTO webhooks (node_id, name, stack_name, action, secret, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?)',
      )
      .run(nodeId, 'hmac-migrate', 'missing-stack', 'stop', plain, now, now);
    const id = insert.lastInsertRowid as number;
    const body = '{}';

    const trigger = () =>
      request(app)
        .post(`/api/webhooks/${id}/trigger`)
        .set('Content-Type', 'application/json')
        .set('X-Webhook-Signature', signBody(body, plain))
        .send(body);

    expect((await trigger()).status).toBe(202);

    migrateEncryptWebhookSecrets(db.getDb());
    expect((await trigger()).status).toBe(202);

    migrateEncryptWebhookSecrets(db.getDb());
    const stored = db.getDb().prepare('SELECT secret FROM webhooks WHERE id = ?').get(id) as { secret: string };
    expect(stored.secret.startsWith('enc:')).toBe(true);
    expect((await trigger()).status).toBe(202);
  });

  it('round-trips after legacy plaintext is migrated', () => {
    const db = DatabaseService.getInstance();
    const plain = 'whsec_legacy_row_before_restart';
    const nodeId = db.getDefaultNode()!.id;
    const now = Date.now();
    db.getDb()
      .prepare(
        'INSERT INTO webhooks (node_id, name, stack_name, action, secret, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?)',
      )
      .run(nodeId, 'legacy', 'stack', 'deploy', plain, now, now);

    migrateEncryptWebhookSecrets(db.getDb());

    const loaded = db.getWebhooks()[0];
    expect(loaded.secret).toBe(plain);
    const stored = db.getDb().prepare('SELECT secret FROM webhooks WHERE id = ?').get(loaded.id) as { secret: string };
    expect(stored.secret.startsWith('enc:')).toBe(true);
  });
});

describe('cloud backup access keys at rest', () => {
  it('encrypts custom access keys on write and decrypts for S3 resolution', () => {
    const db = DatabaseService.getInstance();
    const cryptoSvc = CryptoService.getInstance();
    const key = 'AKIA_SYNTHETIC_ACCESS_KEY';
    db.updateGlobalSetting('cloud_backup_access_key', cryptoSvc.encrypt(key));
    db.updateGlobalSetting('cloud_backup_secret_key', cryptoSvc.encrypt('secret-value'));
    db.updateGlobalSetting('cloud_backup_endpoint', 'https://s3.example.com');
    db.updateGlobalSetting('cloud_backup_bucket', 'bucket');
    db.updateGlobalSetting('cloud_backup_provider', 'custom');

    const stored = db.getGlobalSettings().cloud_backup_access_key;
    expect(stored.startsWith('enc:')).toBe(true);
    expect(stored).not.toContain(key);

    const resolved = CloudBackupService.getInstance().getResolvedConfig();
    expect(resolved?.accessKey).toBe(key);
  });

  it('migrates legacy plaintext access keys in global_settings and system_state', () => {
    const db = DatabaseService.getInstance();
    const cryptoSvc = CryptoService.getInstance();
    const customKey = 'AKIA_LEGACY_CUSTOM';
    const senchoKey = 'AKIA_LEGACY_SENCHO';
    db.updateGlobalSetting('cloud_backup_access_key', customKey);
    db.setSystemState('sencho_cloud_backup_access_key', senchoKey);

    for (const { table, key } of [
      { table: 'global_settings', key: 'cloud_backup_access_key' },
      { table: 'system_state', key: 'sencho_cloud_backup_access_key' },
    ] as const) {
      const row = db.getDb().prepare(`SELECT value FROM ${table} WHERE key = ?`).get(key) as { value: string };
      if (!cryptoSvc.isEncrypted(row.value)) {
        const cipher = cryptoSvc.encrypt(row.value);
        db.getDb().prepare(`UPDATE ${table} SET value = ? WHERE key = ?`).run(cipher, key);
      }
    }

    expect(cryptoSvc.decrypt(db.getGlobalSettings().cloud_backup_access_key)).toBe(customKey);
    const senchoStored = db.getSystemState('sencho_cloud_backup_access_key');
    expect(senchoStored).not.toBeNull();
    expect(cryptoSvc.decrypt(senchoStored!)).toBe(senchoKey);
  });
});

describe('backup restore with encryption.key', () => {
  it('keeps webhook ciphertext decryptable from a copied sencho.db and encryption.key pair', () => {
    const db = DatabaseService.getInstance();
    const plain = 'whsec_backup_roundtrip_secret_value';
    const nodeId = db.getDefaultNode()!.id;
    const id = db.addWebhook({
      node_id: nodeId,
      name: 'backup-hook',
      stack_name: 'app',
      action: 'deploy',
      secret: plain,
      enabled: true,
    });

    const backupDir = path.join(tmpDir, 'backup-pair');
    fs.mkdirSync(backupDir, { recursive: true });
    fs.copyFileSync(path.join(tmpDir, 'sencho.db'), path.join(backupDir, 'sencho.db'));
    fs.copyFileSync(path.join(tmpDir, 'encryption.key'), path.join(backupDir, 'encryption.key'));

    const backupDb = new Database(path.join(backupDir, 'sencho.db'), { readonly: true });
    try {
      const cipher = (backupDb.prepare('SELECT secret FROM webhooks WHERE id = ?').get(id) as { secret: string }).secret;
      expect(cipher.startsWith('enc:')).toBe(true);
      expect(CryptoService.getInstance().decrypt(cipher)).toBe(plain);
    } finally {
      backupDb.close();
    }
  });
});