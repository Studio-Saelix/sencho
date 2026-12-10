/**
 * Slice 6b: hub-side operator key hardening.
 *
 * A corrupt or undecryptable store refuses at startup without rewriting the
 * file, a substituted public key is refused as corrupt, a restored or replaced
 * store warns and audits once (for the active id, the trusted set, or both),
 * and a node that reports an unknown key id gets one bounded warning with no
 * secret material.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { setupTestDb, cleanupTestDb } from './helpers/setupTestDb';

let tmpDir: string;
let db: import('../services/DatabaseService').DatabaseService;
let HubOperatorKeyService: typeof import('../services/operatorAssertion/hubKey').HubOperatorKeyService;
let HubOperatorKeyStoreError: typeof import('../services/operatorAssertion/hubKey').HubOperatorKeyStoreError;
let reconcileHubOperatorKeyAtStartup: typeof import('../services/operatorAssertion/reconcile').reconcileHubOperatorKeyAtStartup;
let warnOnUnknownReportedHubOperatorKeys: typeof import('../services/operatorAssertion/reconcile').warnOnUnknownReportedHubOperatorKeys;

const RECORDED_KEY = 'hub_operator_key_id';
const RECORDED_SET = 'hub_operator_key_set';

function storeFile(): string {
  return path.join(tmpDir, 'operator', 'hub-key.json');
}

function generateStore(): string {
  HubOperatorKeyService.resetForTest();
  return HubOperatorKeyService.getInstance().getActivePublicKey().kid;
}

function resetStartupState(): void {
  HubOperatorKeyService.resetForTest();
  fs.rmSync(storeFile(), { force: true });
  db.getDb().prepare('DELETE FROM system_state WHERE key IN (?, ?)').run(RECORDED_KEY, RECORDED_SET);
  db.getDb().prepare('DELETE FROM audit_log').run();
}

function setOnlyRecoveryRows(): void {
  db.getDb().prepare('DELETE FROM system_state WHERE key = ?').run(RECORDED_SET);
}

/** A ciphertext in the store's own format, produced under a key this hub does not hold. */
function encryptUnderAnotherKey(plaintext: string): string {
  const key = crypto.randomBytes(32);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return `enc:${iv.toString('hex')}:${cipher.getAuthTag().toString('hex')}:${encrypted.toString('hex')}`;
}

beforeAll(async () => {
  tmpDir = await setupTestDb();
  const database = await import('../services/DatabaseService');
  db = database.DatabaseService.getInstance();
  const hubKey = await import('../services/operatorAssertion/hubKey');
  HubOperatorKeyService = hubKey.HubOperatorKeyService;
  HubOperatorKeyStoreError = hubKey.HubOperatorKeyStoreError;
  const reconcile = await import('../services/operatorAssertion/reconcile');
  reconcileHubOperatorKeyAtStartup = reconcile.reconcileHubOperatorKeyAtStartup;
  warnOnUnknownReportedHubOperatorKeys = reconcile.warnOnUnknownReportedHubOperatorKeys;
});

afterAll(() => cleanupTestDb(tmpDir));

beforeEach(() => {
  vi.restoreAllMocks();
  resetStartupState();
});

describe('hub operator key store startup refusal', () => {
  it('generates the first key when the store is missing (no warning)', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const result = reconcileHubOperatorKeyAtStartup(db);
    expect(fs.existsSync(storeFile())).toBe(true);
    expect(result.changed).toBe(false);
    expect(result.setChanged).toBe(false);
    expect(result.previousKid).toBeNull();
    expect(result.previousTrustedSet).toBeNull();
    expect(db.getRecordedHubOperatorKeyId()).toBe(result.activeKid);
    expect(db.getRecordedHubOperatorKeySet()?.hash).toBe(result.trustedSet);
    expect(db.getRecordedHubOperatorKeySet()?.kids).toEqual([result.activeKid]);
    expect(warn).not.toHaveBeenCalled();
  });

  it('refuses a corrupt store with a named error and leaves the file byte-identical', () => {
    generateStore();
    const corrupt = '{ this is not valid JSON';
    fs.writeFileSync(storeFile(), corrupt);
    const before = fs.readFileSync(storeFile());
    HubOperatorKeyService.resetForTest();

    let thrown: unknown;
    try {
      reconcileHubOperatorKeyAtStartup(db);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(HubOperatorKeyStoreError);
    const error = thrown as InstanceType<typeof HubOperatorKeyStoreError>;
    expect(error.code).toBe('HUB_OPERATOR_KEY_STORE_CORRUPT');
    expect(error.message).toContain('HUB_OPERATOR_KEY_STORE_CORRUPT');
    expect(error.message).toContain('corrupt');
    expect(error.message).toContain('was not modified');
    expect(error.message).toContain('Restore hub-key.json');
    expect(fs.readFileSync(storeFile()).equals(before)).toBe(true);
  });

  it('refuses a recognised-file shape error and leaves the file byte-identical', () => {
    generateStore();
    fs.writeFileSync(storeFile(), JSON.stringify({ version: 1, instanceId: 'x' }));
    const before = fs.readFileSync(storeFile());
    HubOperatorKeyService.resetForTest();

    expect(() => reconcileHubOperatorKeyAtStartup(db)).toThrow(HubOperatorKeyStoreError);
    expect(fs.readFileSync(storeFile()).equals(before)).toBe(true);
  });

  it('refuses a store its private key cannot decrypt and leaves the file byte-identical', () => {
    generateStore();
    const parsed = JSON.parse(fs.readFileSync(storeFile(), 'utf8')) as {
      keys: Array<{ privateKeyEnc: string }>;
    };
    parsed.keys[0].privateKeyEnc = encryptUnderAnotherKey('-----BEGIN PRIVATE KEY-----\nnot-this-hub\n-----END PRIVATE KEY-----\n');
    fs.writeFileSync(storeFile(), `${JSON.stringify(parsed, null, 2)}\n`);
    const before = fs.readFileSync(storeFile());
    HubOperatorKeyService.resetForTest();

    let thrown: unknown;
    try {
      reconcileHubOperatorKeyAtStartup(db);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(HubOperatorKeyStoreError);
    const error = thrown as InstanceType<typeof HubOperatorKeyStoreError>;
    expect(error.code).toBe('HUB_OPERATOR_KEY_STORE_UNDECRYPTABLE');
    expect(error.message).toContain('HUB_OPERATOR_KEY_STORE_UNDECRYPTABLE');
    expect(error.message).toContain('cannot be decrypted');
    expect(error.message).toContain('encryption.key');
    expect(error.message).toContain('was not modified');
    expect(fs.readFileSync(storeFile()).equals(before)).toBe(true);
  });

  it('refuses a valid substituted public key whose id does not match the store', () => {
    generateStore();
    const parsed = JSON.parse(fs.readFileSync(storeFile(), 'utf8')) as {
      keys: Array<{ kid: string; publicKeyPem: string }>;
    };
    // A valid Ed25519 PEM for a different key: the file still parses and its
    // private key still decrypts, but the recorded kid no longer derives.
    const other = crypto.generateKeyPairSync('ed25519');
    parsed.keys[0].publicKeyPem = other.publicKey.export({ type: 'spki', format: 'pem' }).toString();
    fs.writeFileSync(storeFile(), `${JSON.stringify(parsed, null, 2)}\n`);
    const before = fs.readFileSync(storeFile());
    HubOperatorKeyService.resetForTest();

    let thrown: unknown;
    try {
      reconcileHubOperatorKeyAtStartup(db);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(HubOperatorKeyStoreError);
    const error = thrown as InstanceType<typeof HubOperatorKeyStoreError>;
    expect(error.code).toBe('HUB_OPERATOR_KEY_STORE_CORRUPT');
    expect(error.message).toContain('HUB_OPERATOR_KEY_STORE_CORRUPT');
    expect(error.message).toContain('does not derive');
    expect(error.message).toContain('was not modified');
    // Refused, not regenerated: the same substituted bytes are still there.
    expect(fs.readFileSync(storeFile()).equals(before)).toBe(true);
  });
});

describe('hub operator key restore reconciliation', () => {
  it('records the first id and trusted set with no warning', () => {
    const activeKid = generateStore();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    const result = reconcileHubOperatorKeyAtStartup(db);
    expect(result).toMatchObject({
      activeKid,
      previousKid: null,
      changed: false,
      previousTrustedSet: null,
      setChanged: false,
    });
    expect(result.trustedSet).toMatch(/^[0-9a-f]{64}$/);
    expect(db.getRecordedHubOperatorKeyId()).toBe(activeKid);
    expect(db.getRecordedHubOperatorKeySet()).toEqual({ hash: result.trustedSet, kids: [activeKid] });
    expect(warn).not.toHaveBeenCalled();
    const { entries } = db.getAuditLogs({ limit: 200 });
    expect(entries.some((entry) => entry.summary.includes('operator_key.restored_or_replaced'))).toBe(false);
    expect(entries.some((entry) => entry.summary.includes('operator_key.set_restored_or_replaced'))).toBe(false);
  });

  it('emits one combined warning and audit when the active id and trusted set both changed', () => {
    const originalKid = generateStore();
    reconcileHubOperatorKeyAtStartup(db);
    const recordedSet = db.getRecordedHubOperatorKeySet()!;
    expect(db.getRecordedHubOperatorKeyId()).toBe(originalKid);

    // Replace the store as a key-store-only restore would: a new active key,
    // with the database still holding the pair the hub last ran with.
    resetStartupState();
    db.setRecordedHubOperatorKeyId(originalKid);
    db.setRecordedHubOperatorKeySet(recordedSet);
    const restoredKid = generateStore();
    expect(restoredKid).not.toBe(originalKid);
    HubOperatorKeyService.resetForTest();
    const restoredSet = HubOperatorKeyService.getInstance().getTrustedKeySet();

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const result = reconcileHubOperatorKeyAtStartup(db);
    expect(result).toMatchObject({
      activeKid: restoredKid,
      previousKid: originalKid,
      changed: true,
      previousTrustedSet: recordedSet.hash,
      trustedSet: restoredSet.hash,
      setChanged: true,
    });
    expect(warn).toHaveBeenCalledTimes(1);
    const line = String(warn.mock.calls[0][0]);
    expect(line).toContain('HUB_OPERATOR_KEY_RESTORED');
    expect(line).not.toContain('HUB_OPERATOR_KEY_SET_RESTORED');
    expect(line).toContain(originalKid);
    expect(line).toContain(restoredKid);
    expect(line).toContain(recordedSet.hash);
    expect(line).toContain(restoredSet.hash);
    expect(line).toContain('restored or replaced');
    expect(line).toContain('resumes signing with the restored active key');

    const { entries } = db.getAuditLogs({ limit: 200 });
    const rows = entries.filter((entry) =>
      entry.summary.includes('operator_key.restored_or_replaced')
      || entry.summary.includes('operator_key.set_restored_or_replaced'));
    // One row, not two: a boot that changed both is one event.
    expect(rows).toHaveLength(1);
    const row = rows[0];
    expect(row.username).toBe('system');
    expect(row.method).toBe('STARTUP');
    expect(row.summary).toContain(originalKid);
    expect(row.summary).toContain(restoredKid);
    expect(row.summary).toContain(recordedSet.hash);
    expect(row.summary).toContain(restoredSet.hash);
    expect(JSON.stringify(entries)).not.toMatch(/PRIVATE KEY|privateKeyEnc|privateKeyPem/);

    expect(db.getRecordedHubOperatorKeyId()).toBe(restoredKid);
    expect(db.getRecordedHubOperatorKeySet()?.hash).toBe(restoredSet.hash);

    // The next boot with the same store is silent and writes no second row.
    warn.mockClear();
    HubOperatorKeyService.resetForTest();
    const again = reconcileHubOperatorKeyAtStartup(db);
    expect(again.changed).toBe(false);
    expect(again.setChanged).toBe(false);
    expect(warn).not.toHaveBeenCalled();
    const after = db.getAuditLogs({ limit: 200 }).entries
      .filter((entry) => entry.summary.includes('operator_key.restored_or_replaced')
        || entry.summary.includes('operator_key.set_restored_or_replaced'));
    expect(after).toHaveLength(1);
  });

  it('warns and audits once when only the trusted set changed, then is silent', () => {
    const originalKid = generateStore();
    reconcileHubOperatorKeyAtStartup(db);
    const recordedSet = db.getRecordedHubOperatorKeySet()!; // {originalKid}

    // A rollover moves the active id and adds a key; record only the new active
    // id, as a store restored with a different trusted set but the same active
    // key would leave it.
    const service = HubOperatorKeyService.getInstance();
    const rotated = service.rotate();
    const currentSet = service.getTrustedKeySet();
    expect(currentSet.hash).not.toBe(recordedSet.hash);
    db.setRecordedHubOperatorKeyId(rotated.kid);
    HubOperatorKeyService.resetForTest();
    expect(db.getRecordedHubOperatorKeySet()?.hash).toBe(recordedSet.hash);

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const result = reconcileHubOperatorKeyAtStartup(db);
    expect(result).toMatchObject({
      activeKid: rotated.kid,
      previousKid: rotated.kid,
      changed: false,
      previousTrustedSet: recordedSet.hash,
      trustedSet: currentSet.hash,
      setChanged: true,
    });
    expect(warn).toHaveBeenCalledTimes(1);
    const line = String(warn.mock.calls[0][0]);
    expect(line).toContain('HUB_OPERATOR_KEY_SET_RESTORED');
    expect(line).not.toContain('HUB_OPERATOR_KEY_RESTORED');
    expect(line).toContain(recordedSet.hash);
    expect(line).toContain(currentSet.hash);
    expect(line).toContain(originalKid);
    expect(line).toContain(rotated.kid);
    expect(line).toContain('restored or replaced');
    expect(line).toContain('resumes signing with and distributing the current trusted key set');

    const rows = db.getAuditLogs({ limit: 200 }).entries
      .filter((entry) => entry.summary.includes('operator_key.set_restored_or_replaced'));
    expect(rows).toHaveLength(1);
    expect(rows[0].username).toBe('system');
    expect(rows[0].method).toBe('STARTUP');
    expect(rows[0].summary).toContain(recordedSet.hash);
    expect(rows[0].summary).toContain(currentSet.hash);
    expect(rows[0].summary).toContain(rotated.kid);
    expect(JSON.stringify(rows)).not.toMatch(/PRIVATE KEY|privateKeyEnc|privateKeyPem/);

    expect(db.getRecordedHubOperatorKeySet()?.hash).toBe(currentSet.hash);

    warn.mockClear();
    HubOperatorKeyService.resetForTest();
    const again = reconcileHubOperatorKeyAtStartup(db);
    expect(again.setChanged).toBe(false);
    expect(warn).not.toHaveBeenCalled();
    const after = db.getAuditLogs({ limit: 200 }).entries
      .filter((entry) => entry.summary.includes('operator_key.set_restored_or_replaced'));
    expect(after).toHaveLength(1);
  });

  it('warns when a backup restored after a rollover but before a retirement brings the retired key back', () => {
    const originalKid = generateStore();
    reconcileHubOperatorKeyAtStartup(db);
    const service = HubOperatorKeyService.getInstance();

    // Roll over and record the pair exactly as the rollover route does.
    const rotated = service.rotate();
    db.recordHubOperatorKeyIdentity(rotated.kid, service.getTrustedKeySet());
    // This is the backup taken after the rollover, before the retirement.
    const backup = fs.readFileSync(storeFile());

    // Retire the old key and record the smaller trusted set as the route does.
    service.retire(originalKid);
    expect(service.getTrustedKeySet().kids).toEqual([rotated.kid]);
    db.recordHubOperatorKeyIdentity(rotated.kid, service.getTrustedKeySet());

    // Restore the pre-retirement backup. The active id is the same, so only the
    // trusted set check can notice that the retired key is trusted again.
    fs.writeFileSync(storeFile(), backup);
    HubOperatorKeyService.resetForTest();
    expect(HubOperatorKeyService.getInstance().getActiveKeyId()).toBe(rotated.kid);
    expect(HubOperatorKeyService.getInstance().getTrustedKeySet().kids.sort()).toEqual([originalKid, rotated.kid].sort());

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const result = reconcileHubOperatorKeyAtStartup(db);
    expect(result.changed).toBe(false);
    expect(result.setChanged).toBe(true);
    expect(warn).toHaveBeenCalledTimes(1);
    const line = String(warn.mock.calls[0][0]);
    expect(line).toContain('HUB_OPERATOR_KEY_SET_RESTORED');
    expect(line).toContain('restored or replaced');
    expect(line).toContain(originalKid);
    expect(line).toContain(rotated.kid);
    expect(line).toContain('rotate the hub operator key now and re-pin the nodes');

    const rows = db.getAuditLogs({ limit: 200 }).entries
      .filter((entry) => entry.summary.includes('operator_key.set_restored_or_replaced'));
    expect(rows).toHaveLength(1);
    expect(rows[0].summary).toContain(rotated.kid);

    warn.mockClear();
    HubOperatorKeyService.resetForTest();
    expect(reconcileHubOperatorKeyAtStartup(db).setChanged).toBe(false);
    expect(warn).not.toHaveBeenCalled();
  });

  it('is silent when the recorded id and trusted set match', () => {
    const activeKid = generateStore();
    const service = HubOperatorKeyService.getInstance();
    db.recordHubOperatorKeyIdentity(activeKid, service.getTrustedKeySet());
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    const result = reconcileHubOperatorKeyAtStartup(db);
    expect(result).toMatchObject({
      activeKid,
      previousKid: activeKid,
      changed: false,
      previousTrustedSet: result.trustedSet,
      setChanged: false,
    });
    expect(warn).not.toHaveBeenCalled();
  });

  it('records the set silently for a database that has the active id but no set row', () => {
    // Backward compatibility: an older database has no set record. The first
    // run of this build records it and must not warn.
    const activeKid = generateStore();
    setOnlyRecoveryRows();
    db.setRecordedHubOperatorKeyId(activeKid);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    const result = reconcileHubOperatorKeyAtStartup(db);
    expect(result.changed).toBe(false);
    expect(result.setChanged).toBe(false);
    expect(result.previousTrustedSet).toBeNull();
    expect(db.getRecordedHubOperatorKeySet()?.hash).toBe(result.trustedSet);
    expect(warn).not.toHaveBeenCalled();
  });
});

describe('unknown reported hub operator key id', () => {
  it('warns once with the node and kid and writes no secret', () => {
    const knownKid = generateStore();
    const unknownKid = `hk_${'a'.repeat(32)}`;
    const secondUnknown = `hk_${'b'.repeat(32)}`;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    const unknown = warnOnUnknownReportedHubOperatorKeys(7, [knownKid, unknownKid, secondUnknown]);
    expect(unknown).toEqual([unknownKid, secondUnknown]);
    expect(warn).toHaveBeenCalledTimes(1);
    const line = String(warn.mock.calls[0][0]);
    expect(line).toContain('HUB_OPERATOR_KEY_UNKNOWN');
    expect(line).toContain('node 7');
    expect(line).toContain(unknownKid);
    expect(line).toContain('and 1 more');
    expect(line).not.toMatch(/PRIVATE KEY|privateKeyEnc|privateKeyPem|enc:[0-9a-f]{16,}/);
  });

  it('does not warn for no report, an empty report, or only known ids', () => {
    const knownKid = generateStore();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    expect(warnOnUnknownReportedHubOperatorKeys(7, null)).toEqual([]);
    expect(warnOnUnknownReportedHubOperatorKeys(7, [])).toEqual([]);
    expect(warnOnUnknownReportedHubOperatorKeys(7, [knownKid])).toEqual([]);
    expect(warn).not.toHaveBeenCalled();
  });
});

describe('docs match the implemented restore behaviour', () => {
  it('documents the resumed key, the trusted set, the warnings and audit, and fail-closed nodes', () => {
    const adminDoc = fs.readFileSync(
      path.resolve(__dirname, '../../../docs/operations/operator-administration.mdx'),
      'utf8',
    );
    expect(adminDoc).toMatch(/resumes signing with the restored active key/i);
    expect(adminDoc).toMatch(/trusted key set/i);
    expect(adminDoc).toMatch(/HUB_OPERATOR_KEY_SET_RESTORED/);
    expect(adminDoc).toMatch(/audit row/i);
    expect(adminDoc).toMatch(/fail-closed/i);
    expect(adminDoc).toMatch(/does not hold minting/i);
    expect(adminDoc).not.toMatch(/do not resume signing with a restored active key/i);
  });

  it('documents corrupt-store and encryption-key-mismatch recovery in the backup guide', () => {
    const backupDoc = fs.readFileSync(
      path.resolve(__dirname, '../../../docs/operations/backup.mdx'),
      'utf8',
    );
    expect(backupDoc).toContain('operator/hub-key.json');
    expect(backupDoc).toMatch(/corrupt.*encrypted with a different key/i);
    expect(backupDoc).toContain('HUB_OPERATOR_KEY_STORE_CORRUPT');
    expect(backupDoc).toContain('HUB_OPERATOR_KEY_STORE_UNDECRYPTABLE');
    expect(backupDoc).toMatch(/re-pin every node/i);
    expect(backupDoc).toMatch(/trusted key set/i);
    expect(backupDoc).toContain('HUB_OPERATOR_KEY_SET_RESTORED');
  });
});
