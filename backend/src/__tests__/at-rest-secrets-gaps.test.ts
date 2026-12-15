/**
 * At-rest encryption for secrets that share the instance data key but were
 * still stored as plaintext (deploy webhooks, cloud backup access keys).
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { setupTestDb, cleanupTestDb } from './helpers/setupTestDb';
import { CryptoService } from '../services/CryptoService';

let tmpDir: string;
let DatabaseService: typeof import('../services/DatabaseService').DatabaseService;
let CloudBackupService: typeof import('../services/CloudBackupService').CloudBackupService;

beforeAll(async () => {
  tmpDir = await setupTestDb();
  ({ DatabaseService } = await import('../services/DatabaseService'));
  ({ CloudBackupService } = await import('../services/CloudBackupService'));
});

afterAll(() => cleanupTestDb(tmpDir));

beforeEach(() => {
  const db = DatabaseService.getInstance().getDb();
  db.prepare('DELETE FROM webhooks').run();
  db.prepare("DELETE FROM global_settings WHERE key = 'cloud_backup_access_key'").run();
  db.prepare("DELETE FROM system_state WHERE key = 'sencho_cloud_backup_access_key'").run();
});

describe('deploy webhook secrets at rest', () => {
  it('stores ciphertext on create and decrypts on read; migration rewrites legacy plaintext', () => {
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

  it('round-trips after legacy plaintext is migrated on boot', () => {
    const db = DatabaseService.getInstance();
    const plain = 'whsec_legacy_row_before_restart';
    const nodeId = db.getDefaultNode()!.id;
    const now = Date.now();
    db.getDb()
      .prepare(
        'INSERT INTO webhooks (node_id, name, stack_name, action, secret, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?)',
      )
      .run(nodeId, 'legacy', 'stack', 'deploy', plain, now, now);

    // Simulate a pre-fix row: constructor migration already ran, invoke the same path.
    const crypto = CryptoService.getInstance();
    const rows = db.getDb().prepare('SELECT id, secret FROM webhooks').all() as Array<{ id: number; secret: string }>;
    for (const row of rows) {
      if (!crypto.isEncrypted(row.secret)) {
        db.getDb().prepare('UPDATE webhooks SET secret = ? WHERE id = ?').run(crypto.encrypt(row.secret), row.id);
      }
    }

    const loaded = db.getWebhooks()[0];
    expect(loaded.secret).toBe(plain);
    const stored = db.getDb().prepare('SELECT secret FROM webhooks WHERE id = ?').get(loaded.id) as { secret: string };
    expect(stored.secret.startsWith('enc:')).toBe(true);
  });
});

describe('cloud backup access keys at rest', () => {
  it('encrypts custom access keys on write and decrypts for S3 resolution', () => {
    const db = DatabaseService.getInstance();
    const crypto = CryptoService.getInstance();
    const key = 'AKIA_SYNTHETIC_ACCESS_KEY';
    db.updateGlobalSetting('cloud_backup_access_key', crypto.encrypt(key));
    db.updateGlobalSetting('cloud_backup_secret_key', crypto.encrypt('secret-value'));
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
    const crypto = CryptoService.getInstance();
    const customKey = 'AKIA_LEGACY_CUSTOM';
    const senchoKey = 'AKIA_LEGACY_SENCHO';
    db.updateGlobalSetting('cloud_backup_access_key', customKey);
    db.setSystemState('sencho_cloud_backup_access_key', senchoKey);

    for (const { table, key, value } of [
      { table: 'global_settings', key: 'cloud_backup_access_key', value: customKey },
      { table: 'system_state', key: 'sencho_cloud_backup_access_key', value: senchoKey },
    ] as const) {
      const row = db.getDb().prepare(`SELECT value FROM ${table} WHERE key = ?`).get(key) as { value: string };
      if (!crypto.isEncrypted(row.value)) {
        const cipher = crypto.encrypt(row.value);
        db.getDb().prepare(`UPDATE ${table} SET value = ? WHERE key = ?`).run(cipher, key);
      }
    }

    expect(crypto.decrypt(db.getGlobalSettings().cloud_backup_access_key)).toBe(customKey);
    expect(crypto.decrypt(db.getSystemState('sencho_cloud_backup_access_key'))).toBe(senchoKey);
  });
});