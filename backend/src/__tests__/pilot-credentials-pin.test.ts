/**
 * The Fleet credentials payload carries the advisory pin state beside the
 * credential reading, so one request can answer whether a Pilot still needs a
 * key pin. Only the remote Pilot rows the credential workflow applies to get
 * a pin reading; a Local node and an API proxy get null.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { setupTestDb, cleanupTestDb, TEST_USERNAME, TEST_JWT_SECRET } from './helpers/setupTestDb';
import { DatabaseService } from '../services/DatabaseService';
import { HubOperatorKeyService } from '../services/operatorAssertion/hubKey';
import { signTestSession } from './helpers/sessionToken';

let tmpDir: string;
let app: import('express').Express;
let authHeader: string;

interface CredentialPayloadRow {
  nodeId: number;
  name: string;
  type: 'local' | 'remote';
  mode: string;
  credential: { eligible: boolean; state: string };
  operatorPin: { state: string; reportedAt: number | null } | null;
}

beforeAll(async () => {
  tmpDir = await setupTestDb();
  ({ app } = await import('../index'));
  authHeader = `Bearer ${signTestSession({ username: TEST_USERNAME }, TEST_JWT_SECRET, { expiresIn: '5m' })}`;
});

afterAll(() => cleanupTestDb(tmpDir));

async function credentials(): Promise<CredentialPayloadRow[]> {
  const response = await request(app).get('/api/nodes/pilot/credentials').set('Authorization', authHeader);
  expect(response.status).toBe(200);
  expect(response.headers['cache-control']).toBe('no-store');
  return response.body as CredentialPayloadRow[];
}

async function rowFor(nodeId: number): Promise<CredentialPayloadRow> {
  const row = (await credentials()).find((entry) => entry.nodeId === nodeId);
  expect(row).toBeTruthy();
  return row!;
}

function addRemoteNode(mode: 'pilot_agent' | 'proxy'): number {
  const db = DatabaseService.getInstance();
  return db.addNode({
    name: `pin-${mode}-${crypto.randomUUID()}`,
    type: 'remote',
    mode,
    compose_dir: '/tmp',
    is_default: false,
    ...(mode === 'proxy' ? { api_url: 'http://127.0.0.1:1', api_token: 'test-token' } : {}),
  });
}

describe('GET /api/nodes/pilot/credentials pin state', () => {
  it('derives the pin state for an eligible Pilot from the keys it last reported', async () => {
    const db = DatabaseService.getInstance();
    const pilotId = addRemoteNode('pilot_agent');

    const unpinned = await rowFor(pilotId);
    expect(unpinned.credential.eligible).toBe(true);
    expect(unpinned.operatorPin).toEqual({ state: 'unpinned', reportedAt: null });

    const active = HubOperatorKeyService.getInstance().getActivePublicKey();
    const reportedAt = Date.now();
    expect(db.bindNodeOperatorIdentity(pilotId, `install-${crypto.randomUUID()}`, reportedAt)).toEqual({ ok: true });
    db.updateNode(pilotId, {
      operator_reported_key_ids: active.kid,
      operator_reported_at: reportedAt,
    });

    const pinned = await rowFor(pilotId);
    expect(pinned.operatorPin).toEqual({ state: 'pinned', reportedAt });

    db.updateNode(pilotId, { operator_reported_key_ids: 'a-key-this-hub-does-not-hold' });
    const foreign = await rowFor(pilotId);
    expect(foreign.operatorPin?.state).toBe('foreign');
  });

  it('returns no pin state for a Local node or an API proxy, whatever key they report', async () => {
    const db = DatabaseService.getInstance();
    const local = db.getNodes().find((node) => node.type === 'local')!;
    const proxyId = addRemoteNode('proxy');
    const active = HubOperatorKeyService.getInstance().getActivePublicKey();
    const reportedAt = Date.now();

    for (const nodeId of [local.id, proxyId]) {
      expect(db.bindNodeOperatorIdentity(nodeId, `install-${nodeId}`, reportedAt)).toEqual({ ok: true });
      db.updateNode(nodeId, {
        operator_reported_key_ids: active.kid,
        operator_reported_at: reportedAt,
      });
    }

    const localRow = await rowFor(local.id);
    expect(localRow.credential.eligible).toBe(false);
    expect(localRow.credential.state).toBe('not_applicable');
    expect(localRow.operatorPin).toBeNull();

    const proxyRow = await rowFor(proxyId);
    expect(proxyRow.credential.eligible).toBe(false);
    expect(proxyRow.credential.state).toBe('not_applicable');
    expect(proxyRow.operatorPin).toBeNull();
  });
});
