/**
 * Slice B pin status: the reported key ids persist and the hub derives the
 * advisory state from the multi-key store. Each state is asserted through the
 * operator-identity route, and reading it never writes the node row.
 */
import { afterAll, beforeEach, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import fs from 'fs';
import path from 'path';
import { setupTestDb, cleanupTestDb, loginAsTestAdmin, TEST_USERNAME } from './helpers/setupTestDb';
import { deriveOperatorPinState } from '../services/operatorAssertion/pinStatus';

let tmpDir: string;
let app: import('express').Express;
let DatabaseService: typeof import('../services/DatabaseService').DatabaseService;
let HubOperatorKeyService: typeof import('../services/operatorAssertion/hubKey').HubOperatorKeyService;
let mintOperatorAssertion: typeof import('../services/operatorAssertion/mint').mintOperatorAssertion;
let adminCookie: string;
let boundPilotId: number;
let unboundPilotId: number;

function storeFile(): string {
  return path.join(tmpDir, 'operator', 'hub-key.json');
}

beforeAll(async () => {
  tmpDir = await setupTestDb();
  ({ app } = await import('../index'));
  ({ DatabaseService } = await import('../services/DatabaseService'));
  ({ HubOperatorKeyService } = await import('../services/operatorAssertion/hubKey'));
  ({ mintOperatorAssertion } = await import('../services/operatorAssertion/mint'));
  const db = DatabaseService.getInstance();
  boundPilotId = db.addNode({
    name: 'pin-status-bound',
    type: 'remote',
    mode: 'pilot_agent',
    compose_dir: path.join(tmpDir, 'compose'),
    is_default: false,
    api_url: '',
    api_token: '',
  });
  unboundPilotId = db.addNode({
    name: 'pin-status-unbound',
    type: 'remote',
    mode: 'pilot_agent',
    compose_dir: path.join(tmpDir, 'compose'),
    is_default: false,
    api_url: '',
    api_token: '',
  });
  db.bindNodeOperatorIdentity(boundPilotId, 'pin-status-installation');
  adminCookie = await loginAsTestAdmin(app);
});

beforeEach(() => {
  // A fresh hub key per case keeps the derived state independent of order.
  HubOperatorKeyService.resetForTest();
  fs.rmSync(storeFile(), { force: true });
});

afterAll(() => cleanupTestDb(tmpDir));

async function readStatus(nodeId: number): Promise<Record<string, unknown>> {
  const res = await request(app)
    .get(`/api/nodes/${nodeId}/operator-identity`)
    .set('Cookie', adminCookie);
  expect(res.status).toBe(200);
  return res.body as Record<string, unknown>;
}

describe('derived pin state', () => {
  it('reads an empty Pilot report as unpinned and still returns the hub view', async () => {
    DatabaseService.getInstance().updateNode(boundPilotId, {
      operator_reported_key_ids: '',
      operator_reported_at: null,
    });
    const body = await readStatus(boundPilotId);
    const active = HubOperatorKeyService.getInstance().getActivePublicKey();
    expect(body.state).toBe('unpinned');
    expect(body.reportedKeyIds).toEqual([]);
    expect(body.reportedAt).toBeNull();
    expect(body.activeKid).toBe(active.kid);
    expect(body.activeFingerprint).toBe(active.fingerprint);
    expect(body.retiredKids).toEqual([]);
  });

  it('reads the active key with a bound identity as pinned', async () => {
    const active = HubOperatorKeyService.getInstance().getActivePublicKey();
    DatabaseService.getInstance().updateNode(boundPilotId, {
      operator_reported_key_ids: active.kid,
      operator_reported_at: 1_735_689_600_000,
    });
    const body = await readStatus(boundPilotId);
    expect(body.state).toBe('pinned');
    expect(body.reportedKeyIds).toEqual([active.kid]);
    expect(body.reportedAt).toBe(1_735_689_600_000);
    expect(body.bound).toBe('pin-status-installation');
  });

  it('reads a pinned key without a bound identity as identity_unbound', async () => {
    const active = HubOperatorKeyService.getInstance().getActivePublicKey();
    DatabaseService.getInstance().updateNode(unboundPilotId, {
      operator_reported_key_ids: active.kid,
      operator_reported_at: Date.now(),
    });
    const body = await readStatus(unboundPilotId);
    expect(body.state).toBe('identity_unbound');
    expect(body.bound).toBeNull();
  });

  it('reads a retired-only report as retired, not pinned', async () => {
    const service = HubOperatorKeyService.getInstance();
    const retired = service.getActivePublicKey();
    service.rotate();
    service.retire(retired.kid);
    DatabaseService.getInstance().updateNode(boundPilotId, {
      operator_reported_key_ids: retired.kid,
      operator_reported_at: Date.now(),
    });
    const body = await readStatus(boundPilotId);
    expect(body.state).toBe('retired');
    expect(body.retiredKids).toContain(retired.kid);
    expect(body.activeKid).not.toBe(retired.kid);
  });

  it('reads an id this hub does not know as foreign', async () => {
    DatabaseService.getInstance().updateNode(boundPilotId, {
      operator_reported_key_ids: 'hk_0123456789abcdef0123456789abcdef',
      operator_reported_at: Date.now(),
    });
    const body = await readStatus(boundPilotId);
    expect(body.state).toBe('foreign');
  });

  it('is advisory only and does not write the node row', async () => {
    const db = DatabaseService.getInstance();
    const active = HubOperatorKeyService.getInstance().getActivePublicKey();
    db.updateNode(boundPilotId, {
      operator_reported_key_ids: active.kid,
      operator_reported_at: 111,
    });
    const before = db.getNode(boundPilotId)!;
    await readStatus(boundPilotId);
    const after = db.getNode(boundPilotId)!;
    expect(after.operator_reported_key_ids).toBe(before.operator_reported_key_ids);
    expect(after.operator_reported_at).toBe(before.operator_reported_at);
    expect(after.operator_installation_id).toBe(before.operator_installation_id);
  });

  it('does not let a forged or stale persisted report change minting', () => {
    const db = DatabaseService.getInstance();
    const admin = db.getUserByUsername(TEST_USERNAME)!;
    const req = {
      authKind: 'session-cookie',
      cookies: { sencho_token: 'cookie' },
      headers: {},
      user: { username: admin.username, role: admin.role, userId: admin.id },
      nodeId: boundPilotId,
      proxyOperatorAssertion: true,
    } as unknown as import('express').Request;
    const binding = { method: 'GET', forwardedUrl: '/api/build-info', bodyRule: 'none' as const };
    expect(mintOperatorAssertion(req, binding)).not.toBeNull();

    db.updateNode(boundPilotId, {
      operator_reported_key_ids: `hk_${'0'.repeat(32)}`,
      operator_reported_at: Date.now(),
    });
    expect(mintOperatorAssertion(req, binding)).not.toBeNull();
  });
});

describe('deriveOperatorPinState', () => {
  const keys = [
    { kid: 'hk_active', activatedAt: 5, retiredAt: null },
    { kid: 'hk_old', activatedAt: 1, retiredAt: null },
    { kid: 'hk_retired', activatedAt: 1, retiredAt: 10 },
  ];

  it('prefers a trusted report over retired ids and foreign ids', () => {
    expect(deriveOperatorPinState({
      reportedKeyIds: ['hk_retired', 'hk_active', 'hk_unknown'],
      reportedAt: 20,
      keys,
      identityBound: true,
    })).toBe('pinned');
  });

  it('returns identity_unbound only for a trusted report without a binding', () => {
    expect(deriveOperatorPinState({
      reportedKeyIds: ['hk_old'],
      reportedAt: 20,
      keys,
      identityBound: false,
    })).toBe('identity_unbound');
  });

  it('returns foreign when no reported id is known', () => {
    expect(deriveOperatorPinState({
      reportedKeyIds: ['hk_unknown', 'hk_other'],
      reportedAt: 20,
      keys,
      identityBound: true,
    })).toBe('foreign');
  });

  it('returns retired when every reported id is retired', () => {
    expect(deriveOperatorPinState({
      reportedKeyIds: ['hk_retired'],
      reportedAt: 20,
      keys,
      identityBound: true,
    })).toBe('retired');
  });

  // hk_retired was trusted until 10; the current key exists from 5.
  it.each([
    { reportedAt: 7, state: 'pinned', why: 'both keys were trusted at that connect' },
    { reportedAt: 10, state: 'retired', why: 'the reported key was retired at that moment' },
    { reportedAt: 4, state: 'retired', why: 'the current key did not exist yet' },
    { reportedAt: null, state: 'retired', why: 'nothing says when the node reported' },
  ])('reads a report of a now retired key at $reportedAt as $state: $why', ({ reportedAt, state }) => {
    expect(deriveOperatorPinState({
      reportedKeyIds: ['hk_retired'],
      reportedAt,
      keys: keys.filter((key) => key.kid !== 'hk_old'),
      identityBound: true,
    })).toBe(state);
  });

  it('returns identity_unbound for a now retired key and a current one from the same connect without a binding', () => {
    expect(deriveOperatorPinState({
      reportedKeyIds: ['hk_retired'],
      reportedAt: 7,
      keys,
      identityBound: false,
    })).toBe('identity_unbound');
  });

  it('returns retired once every key trusted at the last connect is retired, though the hub has a newer key', () => {
    expect(deriveOperatorPinState({
      reportedKeyIds: ['hk_retired'],
      reportedAt: 7,
      keys: [
        { kid: 'hk_retired', activatedAt: 1, retiredAt: 10 },
        { kid: 'hk_active', activatedAt: 5, retiredAt: 12 },
        { kid: 'hk_newer', activatedAt: 11, retiredAt: null },
      ],
      identityBound: true,
    })).toBe('retired');
  });
});
