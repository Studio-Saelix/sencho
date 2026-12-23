/**
 * An operator can make a remote node the default. Alerts this instance raises
 * still belong to this instance: they are filed where its own bell reads them,
 * go to its own channels, and match the routes saved for it, including the ones
 * saved under the remote default's id. A mute rule that names the remote default
 * is about that node and never silences this instance.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import path from 'path';
import request from 'supertest';
import { setupTestDb, cleanupTestDb, loginAsTestAdmin } from './helpers/setupTestDb';

let tmpDir: string;
let app: import('express').Express;
let cookie: string;
let localId: number;
let remoteId: number;
let otherRemoteId: number;
let DatabaseService: typeof import('../services/DatabaseService').DatabaseService;
let NotificationService: typeof import('../services/NotificationService').NotificationService;

const OWN_CHANNEL = 'https://discord.com/api/webhooks/1/own-channel';
const ROUTE_CHANNEL = 'https://discord.com/api/webhooks/1/route-channel';
const fetchMock = vi.fn();

function setDefault(nodeId: number): void {
  DatabaseService.getInstance().getDb()
    .prepare('UPDATE nodes SET is_default = CASE WHEN id = ? THEN 1 ELSE 0 END').run(nodeId);
}

function addRemote(name: string): number {
  return DatabaseService.getInstance().addNode({
    name, type: 'remote', compose_dir: '/srv/remote', is_default: false,
    api_url: `https://${name}.example.com:1852`, api_token: 'tok',
  });
}

function saveRoute(nodeId: number | null): void {
  const now = Date.now();
  DatabaseService.getInstance().createNotificationRoute({
    name: 'route', node_id: nodeId, stack_patterns: [], label_ids: null, categories: null, levels: null,
    route_keys: null, channel_type: 'discord', channel_url: ROUTE_CHANNEL, config: null,
    priority: 0, enabled: true, created_at: now, updated_at: now,
  });
}

function saveMute(nodeId: number | null, labelIds: number[] | null = null): void {
  const now = Date.now();
  DatabaseService.getInstance().createNotificationSuppressionRule({
    name: 'mute', node_id: nodeId, stack_patterns: [], label_ids: labelIds, categories: null, levels: null,
    applies_to: 'external', enabled: true, expires_at: null, schedule: null, created_at: now, updated_at: now,
  });
}

async function raise(message: string, stackName?: string): Promise<void> {
  await NotificationService.getInstance().dispatchAlert('warning', 'system', message, stackName ? { stackName } : undefined);
}

function deliveredTo(): string[] {
  return fetchMock.mock.calls.map(([url]) => String(url));
}

async function bell(nodeId: number): Promise<string[]> {
  const res = await request(app).get('/api/notifications').set('Cookie', cookie).set('x-node-id', String(nodeId));
  expect(res.status).toBe(200);
  return (res.body as Array<{ message: string }>).map((row) => row.message);
}

beforeAll(async () => {
  tmpDir = await setupTestDb();
  ({ app } = await import('../index'));
  ({ DatabaseService } = await import('../services/DatabaseService'));
  ({ NotificationService } = await import('../services/NotificationService'));
  cookie = await loginAsTestAdmin(app);
  localId = DatabaseService.getInstance().getLocalNodeId()!;
  remoteId = addRemote('remote-default');
  otherRemoteId = addRemote('remote-other');
});

afterAll(() => cleanupTestDb(tmpDir));

beforeEach(() => {
  const db = DatabaseService.getInstance().getDb();
  for (const table of ['notification_history', 'agents', 'notification_routes', 'notification_suppression_rules']) {
    db.prepare(`DELETE FROM ${table}`).run();
  }
  DatabaseService.getInstance().upsertAgent(localId, { type: 'discord', url: OWN_CHANNEL, enabled: true });
  fetchMock.mockReset().mockResolvedValue({ ok: true, status: 200 });
  vi.stubGlobal('fetch', fetchMock);
  setDefault(remoteId);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  setDefault(localId);
});

describe('alerts raised by this instance while a remote node is the default', () => {
  it('appear in its own bell and go to its own channel', async () => {
    await raise('disk is filling up');

    expect(await bell(localId)).toEqual(['disk is filling up']);
    expect(DatabaseService.getInstance().getNotificationHistory(remoteId)).toEqual([]);
    expect(deliveredTo()).toEqual([OWN_CHANNEL]);
  });

  it('still arrive when the remote default node\'s stored token cannot be read', async () => {
    const db = DatabaseService.getInstance();
    vi.spyOn(db, 'getDefaultNode').mockImplementation(() => { throw new Error('cannot decrypt'); });

    await raise('token unreadable');

    expect(db.getNotificationHistory(localId).map((row) => row.message)).toEqual(['token unreadable']);
    expect(deliveredTo()).toEqual([OWN_CHANNEL]);
  });

  it.each([
    ['this instance', () => localId, true, true],
    ['the remote default node', () => remoteId, true, false],
    ['every node', () => null, true, true],
    ['another remote node', () => otherRemoteId, false, false],
  ])('match routes and mute rules saved for %s', async (_label, scope, routed, muted) => {
    saveRoute(scope());
    await raise('routed');
    const destination = routed ? ROUTE_CHANNEL : OWN_CHANNEL;
    expect(deliveredTo()).toEqual([destination]);

    fetchMock.mockClear();
    saveMute(scope());
    await raise('muted');
    expect(deliveredTo()).toEqual(muted ? [] : [destination]);
  });

  it('are not muted by muting the remote default node, which still reaches that node', async () => {
    const { NodeRegistry } = await import('../services/NodeRegistry');
    vi.spyOn(NodeRegistry.getInstance(), 'getProxyTarget')
      .mockReturnValue({ apiUrl: 'http://127.0.0.1:1853', apiToken: '', trustedLoopback: true });
    const push = vi.spyOn(NotificationService.getInstance() as unknown as { broadcastToSubscribers: () => void }, 'broadcastToSubscribers');

    // The rule "Mute" on the remote node's fleet card creates.
    const created = await request(app).post('/api/notification-suppression-rules')
      .set('Cookie', cookie).set('x-node-id', String(localId))
      .send({ name: 'Mute remote-default', node_id: remoteId, stack_patterns: [], applies_to: 'both', enabled: true });
    expect(created.status).toBe(201);
    await vi.waitFor(() => expect(deliveredTo()).toEqual(['http://127.0.0.1:1853/api/notification-suppression-rules/replica']));
    fetchMock.mockClear();

    await raise('disk is full');

    expect(push).toHaveBeenCalledTimes(1);
    expect(deliveredTo()).toEqual([OWN_CHANNEL]);
  });

  it('are not muted by a label rule for the remote default node whose label shares a number', async () => {
    const db = DatabaseService.getInstance();
    const label = db.createLabel(localId, 'critical', 'rose');
    db.setStackLabels('db', localId, [label.id]);
    saveMute(remoteId, [label.id]);

    await raise('db failed', 'db');

    expect(deliveredTo()).toEqual([OWN_CHANNEL]);
  });

  it('match a route filtered by a label on this instance\'s stack', async () => {
    const db = DatabaseService.getInstance();
    const label = db.createLabel(localId, 'prod', 'teal');
    db.setStackLabels('web', localId, [label.id]);
    const now = Date.now();
    db.createNotificationRoute({
      name: 'labelled', node_id: null, stack_patterns: [], label_ids: [label.id], categories: null, levels: null,
      route_keys: null, channel_type: 'discord', channel_url: ROUTE_CHANNEL, config: null,
      priority: 0, enabled: true, created_at: now, updated_at: now,
    });

    await raise('web failed', 'web');

    expect(deliveredTo()).toEqual([ROUTE_CHANNEL]);
  });

  it('leave history filed earlier under the remote node\'s id where it is', async () => {
    const db = DatabaseService.getInstance();
    db.addNotificationHistory(remoteId, { level: 'info', message: 'filed before', timestamp: Date.now() });

    await raise('filed after');

    expect(await bell(localId)).toEqual(['filed after']);
    expect(db.getNotificationHistory(remoteId).map((row) => row.message)).toEqual(['filed before']);
  });
});

describe('records this instance writes itself while a remote node is the default', () => {
  it('file a failed image update alert in its own bell', async () => {
    const { ImageUpdateService } = await import('../services/ImageUpdateService');
    const capabilities = await import('../helpers/remoteCapabilities');
    vi.spyOn(capabilities, 'probeRemoteCapability').mockResolvedValue({ kind: 'unsupported' });
    const stackDir = path.join(process.env.COMPOSE_DIR!, 'web');
    fs.mkdirSync(stackDir);
    fs.writeFileSync(path.join(stackDir, 'compose.yaml'), 'services:\n  app:\n    image: nginx:latest\n');
    const updates = ImageUpdateService.getInstance();
    vi.spyOn(updates, 'checkImage').mockResolvedValue({ hasUpdate: true });
    vi.spyOn(NotificationService.getInstance(), 'dispatchAlert').mockRejectedValue(new Error('alert failed'));

    expect(updates.triggerManualRefresh()).toBe(true);
    await vi.waitFor(() => expect(updates.isChecking()).toBe(false), { timeout: 15_000 });

    expect(await bell(localId)).toEqual(['Failed to notify about image updates for stack "web": alert failed']);
    expect(DatabaseService.getInstance().getNotificationHistory(remoteId)).toEqual([]);
  }, 20_000);

  it('have the stack link cleared at startup when they are about Sencho\'s own container', async () => {
    const { clearSelfContainerNotificationRouting } = await import('../bootstrap/startup');
    const SelfIdentityService = (await import('../services/SelfIdentityService')).default;
    vi.spyOn(SelfIdentityService.getInstance(), 'getIdentity').mockReturnValue({
      containerId: 'a'.repeat(64), containerName: 'sencho', composeProjectName: 'sencho', imageId: null, networkNames: [], volumeNames: [],
    });
    const db = DatabaseService.getInstance();
    for (const nodeId of [localId, remoteId]) {
      db.addNotificationHistory(nodeId, {
        level: 'error', category: 'monitor_alert', actor_username: 'system:docker-events',
        message: 'sencho crashed', timestamp: Date.now(), stack_name: 'sencho', container_name: 'sencho',
      });
    }

    clearSelfContainerNotificationRouting();

    const links = (nodeId: number) => db.getNotificationHistory(nodeId).map((row) => row.stack_name ?? null);
    expect(links(localId)).toEqual([null]);
    expect(links(remoteId)).toEqual(['sencho']);
  });
});

describe('the node a notification route may be scoped to', () => {
  const save = (nodeId: number) => request(app)
    .post('/api/notification-routes').set('Cookie', cookie).set('x-node-id', String(localId))
    .send({ name: 'scoped', node_id: nodeId, channel_type: 'discord', channel_url: ROUTE_CHANNEL });

  it('is this instance, or the remote default a saved route already names', async () => {
    expect((await save(localId)).status).toBe(201);
    const saved = await save(remoteId);
    expect(saved.status).toBe(201);
    const edited = await request(app).put(`/api/notification-routes/${saved.body.id}`)
      .set('Cookie', cookie).set('x-node-id', String(localId)).send({ name: 'renamed', node_id: remoteId });
    expect(edited.status).toBe(200);
    expect((await save(otherRemoteId)).status).toBe(400);
  });

  it('is only this instance with a local default', async () => {
    setDefault(localId);
    expect((await save(localId)).status).toBe(201);
    expect((await save(remoteId)).status).toBe(400);
  });
});

describe('creating a mute rule while a remote node is the default', () => {
  const create = (nodeId?: number) => {
    const req = request(app).post('/api/notification-suppression-rules').set('Cookie', cookie);
    return (nodeId === undefined ? req : req.set('x-node-id', String(nodeId))).send({
      name: 'quick mute', node_id: localId, stack_patterns: [], label_ids: null, categories: null, levels: null,
      applies_to: 'both', enabled: true, expires_at: null, schedule: null,
    });
  };

  it('works when the request names this instance, and is refused when it names no node or the remote', async () => {
    expect((await create(localId)).status).toBe(201);
    for (const res of [await create(), await create(remoteId)]) {
      expect(res.status).toBe(403);
      expect(res.body.code).toBe('HUB_ONLY_ENDPOINT');
    }
  });
});

describe('alerts raised while the local node is the default', () => {
  it('are filed locally and ignore rules saved for a remote node', async () => {
    setDefault(localId);
    saveRoute(remoteId);
    saveMute(remoteId);

    await raise('local default');

    expect(await bell(localId)).toEqual(['local default']);
    expect(deliveredTo()).toEqual([OWN_CHANNEL]);
  });
});
