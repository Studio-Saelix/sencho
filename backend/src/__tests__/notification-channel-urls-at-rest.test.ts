/**
 * Discord, Slack, ntfy and generic webhook URLs carry a bearer token in the
 * path or query. They are sealed with the instance data key like Apprise
 * endpoints: ciphertext on disk, plaintext only in memory at dispatch.
 */
import fs from 'fs';
import path from 'path';
import Database from 'better-sqlite3';
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { setupTestDb, cleanupTestDb } from './helpers/setupTestDb';
import { CryptoService } from '../services/CryptoService';
import { serializePublicAgent, serializePublicNotificationRoute } from '../helpers/notificationChannels';

let tmpDir: string;
let DatabaseService: typeof import('../services/DatabaseService').DatabaseService;
let NotificationService: typeof import('../services/NotificationService').NotificationService;

const DISCORD = 'https://discord.com/api/webhooks/123456/discord-bearer-token';
const SLACK = 'https://hooks.slack.com/services/T000/B000/slack-bearer-token';
const NTFY = 'https://ntfy.example.com/alerts?auth=ntfy-bearer-token';
const WEBHOOK = 'https://hooks.example.com/in/generic-bearer-token';
const TOKENS = ['discord-bearer-token', 'slack-bearer-token', 'ntfy-bearer-token', 'generic-bearer-token'];

beforeAll(async () => {
  tmpDir = await setupTestDb();
  ({ DatabaseService } = await import('../services/DatabaseService'));
  ({ NotificationService } = await import('../services/NotificationService'));
});

afterAll(() => cleanupTestDb(tmpDir));

beforeEach(() => {
  const db = DatabaseService.getInstance().getDb();
  db.prepare('DELETE FROM agents').run();
  db.prepare('DELETE FROM notification_routes').run();
});

function makeRoute(channel_type: 'discord' | 'slack' | 'webhook' | 'ntfy', channel_url: string, name = channel_type) {
  const now = Date.now();
  return {
    name,
    node_id: null,
    stack_patterns: [],
    label_ids: null,
    categories: null,
    levels: null,
    channel_type,
    channel_url,
    config: null,
    priority: 0,
    enabled: true,
    created_at: now,
    updated_at: now,
  };
}

function rawRows() {
  const sqlite = DatabaseService.getInstance().getDb();
  return {
    agents: sqlite.prepare('SELECT type, url FROM agents').all() as Array<{ type: string; url: string }>,
    routes: sqlite.prepare('SELECT id, channel_url FROM notification_routes').all() as Array<{ id: number; channel_url: string }>,
  };
}

function expectNoTokens(text: string) {
  for (const t of TOKENS) expect(text).not.toContain(t);
}

describe('notification channel URLs at rest', () => {
  it('seals agent URLs on write for every channel type and opens them on read', () => {
    const db = DatabaseService.getInstance();
    db.upsertAgent(1, { type: 'discord', url: DISCORD, enabled: true });
    db.upsertAgent(1, { type: 'slack', url: SLACK, enabled: true });
    db.upsertAgent(1, { type: 'ntfy', url: NTFY, enabled: true });
    db.upsertAgent(1, { type: 'webhook', url: WEBHOOK, enabled: true });

    for (const row of rawRows().agents) {
      expect(row.url).toMatch(/^enc:/);
      expectNoTokens(row.url);
    }
    const loaded = db.getAgents(1);
    expect(loaded.find(a => a.type === 'discord')!.url).toBe(DISCORD);
    expect(loaded.find(a => a.type === 'slack')!.url).toBe(SLACK);
    expect(loaded.find(a => a.type === 'ntfy')!.url).toBe(NTFY);
    expect(loaded.find(a => a.type === 'webhook')!.url).toBe(WEBHOOK);
    expect(db.getEnabledAgents(1)).toHaveLength(4);

    // Update re-seals with a fresh value.
    db.upsertAgent(1, { type: 'discord', url: 'https://discord.com/api/webhooks/9/rotated-token', enabled: true });
    const raw = rawRows().agents.find(r => r.type === 'discord')!;
    expect(raw.url).toMatch(/^enc:/);
    expect(raw.url).not.toContain('rotated-token');
    expect(db.getAgents(1).find(a => a.type === 'discord')!.url).toContain('rotated-token');
  });

  it('seals route URLs on create and update, and keeps the public DTO masked', () => {
    const db = DatabaseService.getInstance();
    const route = db.createNotificationRoute(makeRoute('slack', SLACK));
    expect(rawRows().routes[0].channel_url).toMatch(/^enc:/);
    expectNoTokens(rawRows().routes[0].channel_url);
    expect(db.getNotificationRoute(route.id)!.channel_url).toBe(SLACK);
    expect(db.getEnabledNotificationRoutes()[0].channel_url).toBe(SLACK);

    db.updateNotificationRoute(route.id, { channel_url: WEBHOOK, channel_type: 'webhook', updated_at: Date.now() });
    const raw = rawRows().routes[0].channel_url;
    expect(raw).toMatch(/^enc:/);
    expectNoTokens(raw);
    expect(db.getNotificationRoute(route.id)!.channel_url).toBe(WEBHOOK);

    // A change that does not touch the URL leaves the sealed value readable.
    db.updateNotificationRoute(route.id, { name: 'renamed', updated_at: Date.now() });
    expect(db.getNotificationRoute(route.id)!.channel_url).toBe(WEBHOOK);

    const pub = serializePublicNotificationRoute(db.getNotificationRoute(route.id)!);
    expect(pub.channel_url).toBe('https://hooks.example.com/<redacted>');
    expect(pub.secrets_redacted).toBe(true);
    expect(JSON.stringify(pub)).not.toContain('enc:');
    expectNoTokens(JSON.stringify(pub));
  });

  it('keeps the public agent DTO masked and never exposes ciphertext', () => {
    const db = DatabaseService.getInstance();
    db.upsertAgent(1, { type: 'discord', url: DISCORD, enabled: true });
    const pub = serializePublicAgent(db.getAgents(1)[0]);
    expect(pub.url).toBe('https://discord.com/<redacted>');
    expect(pub.secrets_redacted).toBe(true);
    expect(JSON.stringify(pub)).not.toContain('enc:');
    expectNoTokens(JSON.stringify(pub));
  });

  it('reads legacy plaintext rows until the migration seals them', () => {
    const db = DatabaseService.getInstance();
    const sqlite = db.getDb();
    sqlite.prepare('INSERT INTO agents (node_id, type, url, enabled) VALUES (1, ?, ?, 1)').run('discord', DISCORD);
    const route = db.createNotificationRoute(makeRoute('ntfy', 'https://placeholder.example.com/x'));
    sqlite.prepare('UPDATE notification_routes SET channel_url = ? WHERE id = ?').run(NTFY, route.id);

    expect(db.getAgents(1)[0].url).toBe(DISCORD);
    expect(db.getNotificationRoute(route.id)!.channel_url).toBe(NTFY);
  });

  it('migrates legacy plaintext, leaves empty URLs alone, and converges on a second pass', () => {
    const db = DatabaseService.getInstance();
    const sqlite = db.getDb();
    const cryptoSvc = CryptoService.getInstance();
    sqlite.prepare('INSERT INTO agents (node_id, type, url, enabled) VALUES (1, ?, ?, 1)').run('discord', DISCORD);
    sqlite.prepare('INSERT INTO agents (node_id, type, url, enabled) VALUES (1, ?, ?, 0)').run('slack', '');
    const already = cryptoSvc.encrypt(WEBHOOK);
    sqlite.prepare('INSERT INTO agents (node_id, type, url, enabled) VALUES (1, ?, ?, 1)').run('webhook', already);
    const route = db.createNotificationRoute(makeRoute('ntfy', 'https://placeholder.example.com/x'));
    sqlite.prepare('UPDATE notification_routes SET channel_url = ? WHERE id = ?').run(NTFY, route.id);

    db.migrateEncryptNotificationChannelUrls();
    const first = rawRows();
    expect(first.agents.find(a => a.type === 'discord')!.url).toMatch(/^enc:/);
    expect(first.agents.find(a => a.type === 'slack')!.url).toBe('');
    expect(first.agents.find(a => a.type === 'webhook')!.url).toBe(already); // not double-wrapped
    expect(first.routes[0].channel_url).toMatch(/^enc:/);
    expectNoTokens(JSON.stringify(first));

    db.migrateEncryptNotificationChannelUrls();
    expect(rawRows()).toEqual(first);
    expect(db.getAgents(1).find(a => a.type === 'discord')!.url).toBe(DISCORD);
    expect(db.getNotificationRoute(route.id)!.channel_url).toBe(NTFY);
  });

  it('finishes an interrupted migration: a mix of sealed and plaintext rows converges', () => {
    const db = DatabaseService.getInstance();
    const sqlite = db.getDb();
    db.upsertAgent(1, { type: 'discord', url: DISCORD, enabled: true }); // sealed
    sqlite.prepare('INSERT INTO agents (node_id, type, url, enabled) VALUES (1, ?, ?, 1)').run('slack', SLACK); // plaintext
    db.migrateEncryptNotificationChannelUrls();
    for (const row of rawRows().agents) expect(row.url).toMatch(/^enc:/);
    expect(db.getAgents(1).map(a => a.url).sort()).toEqual([DISCORD, SLACK].sort());
  });

  it('dispatches to the decrypted URL while only ciphertext is stored', async () => {
    const db = DatabaseService.getInstance();
    db.upsertAgent(1, { type: 'discord', url: DISCORD, enabled: true });
    db.createNotificationRoute(makeRoute('ntfy', NTFY));
    const mockFetch = vi.fn().mockResolvedValue({ ok: true, status: 200 });
    vi.stubGlobal('fetch', mockFetch);
    try {
      (NotificationService as unknown as { instance?: unknown }).instance = undefined;
      await NotificationService.getInstance().dispatchAlert('info', 'deploy_success', 'ok', { stackName: 'app' });
      const urls = mockFetch.mock.calls.map(c => c[0]);
      expect(urls).toContain(NTFY);
      for (const u of urls) expect(String(u).startsWith('enc:')).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('fails closed on undecryptable ciphertext: empty URL, siblings still load, nothing sent to enc:', async () => {
    const db = DatabaseService.getInstance();
    db.upsertAgent(1, { type: 'discord', url: DISCORD, enabled: true });
    db.upsertAgent(1, { type: 'slack', url: SLACK, enabled: true });
    const bad = 'enc:000000000000000000000000:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa:bbbb';
    db.getDb().prepare('UPDATE agents SET url = ? WHERE type = ?').run(bad, 'discord');

    const agents = db.getAgents(1);
    expect(agents.find(a => a.type === 'discord')!.url).toBe('');
    expect(agents.find(a => a.type === 'slack')!.url).toBe(SLACK);
    expect(JSON.stringify(serializePublicAgent(agents.find(a => a.type === 'discord')!))).not.toContain('enc:');

    const mockFetch = vi.fn().mockResolvedValue({ ok: true, status: 200 });
    vi.stubGlobal('fetch', mockFetch);
    try {
      (NotificationService as unknown as { instance?: unknown }).instance = undefined;
      await NotificationService.getInstance().dispatchAlert('info', 'deploy_success', 'ok', { stackName: 'app' });
      const urls = mockFetch.mock.calls.map(c => String(c[0]));
      expect(urls).toEqual([SLACK]);
      const history = db.getDb().prepare('SELECT dispatch_error FROM notification_history ORDER BY id DESC LIMIT 1').get() as { dispatch_error: string | null };
      expect(history.dispatch_error).toContain('could not be read');
      expect(history.dispatch_error).not.toContain('enc:');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('survives a data-dir backup restore: copied database plus key still opens the URLs', () => {
    const db = DatabaseService.getInstance();
    db.upsertAgent(1, { type: 'discord', url: DISCORD, enabled: true });
    db.createNotificationRoute(makeRoute('slack', SLACK));

    const backupDir = path.join(tmpDir, 'channel-backup-pair');
    fs.mkdirSync(backupDir, { recursive: true });
    db.getDb().pragma('wal_checkpoint(TRUNCATE)');
    fs.copyFileSync(path.join(tmpDir, 'sencho.db'), path.join(backupDir, 'sencho.db'));
    fs.copyFileSync(path.join(tmpDir, 'encryption.key'), path.join(backupDir, 'encryption.key'));

    const copy = new Database(path.join(backupDir, 'sencho.db'), { readonly: true });
    try {
      const agentUrl = (copy.prepare("SELECT url FROM agents WHERE type = 'discord'").get() as { url: string }).url;
      const routeUrl = (copy.prepare('SELECT channel_url FROM notification_routes').get() as { channel_url: string }).channel_url;
      expect(agentUrl.startsWith('enc:')).toBe(true);
      expect(routeUrl.startsWith('enc:')).toBe(true);
      expect(fs.readFileSync(path.join(backupDir, 'sencho.db')).includes(Buffer.from('discord-bearer-token'))).toBe(false);
      const cryptoSvc = CryptoService.getInstance();
      expect(cryptoSvc.decrypt(agentUrl)).toBe(DISCORD);
      expect(cryptoSvc.decrypt(routeUrl)).toBe(SLACK);
    } finally {
      copy.close();
    }
  });
});
