/**
 * The public /api/meta document must advertise an operator assertion capability
 * only when this node has a pin the hub may still sign with. Both the version 1
 * and version 2 capabilities are withheld together, so a hub never probes a
 * flag that would make it mint an assertion this node must refuse.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import request from 'supertest';
import { setupTestDb, cleanupTestDb } from './helpers/setupTestDb';

let tmpDir: string;
let app: import('express').Express;
let HubOperatorKeyService: typeof import('../services/operatorAssertion/hubKey').HubOperatorKeyService;
let NodeOperatorKeyring: typeof import('../services/operatorAssertion/nodeIdentity').NodeOperatorKeyring;
let OP_ASSERTION_CAPABILITY: string;
let OP_ASSERTION_V2_CAPABILITY: string;

function pinActiveKey(): void {
  const key = HubOperatorKeyService.getInstance().getActivePublicKey();
  NodeOperatorKeyring.getInstance().trust({
    kid: key.kid,
    publicKeyPem: key.publicKeyPem,
    hubInstanceId: key.instanceId,
    activatedAt: Date.now() - 60_000,
    retiredAt: null,
  });
}

beforeAll(async () => {
  tmpDir = await setupTestDb();
  ({ app } = await import('../index'));
  ({ HubOperatorKeyService } = await import('../services/operatorAssertion/hubKey'));
  ({ NodeOperatorKeyring } = await import('../services/operatorAssertion/nodeIdentity'));
  ({ OP_ASSERTION_CAPABILITY, OP_ASSERTION_V2_CAPABILITY } = await import('../services/operatorAssertion/capability'));
});

afterAll(() => cleanupTestDb(tmpDir));

beforeEach(() => {
  HubOperatorKeyService.resetForTest();
  NodeOperatorKeyring.resetForTest();
  NodeOperatorKeyring.getInstance().clear();
});

describe('assertion capabilities on /api/meta', () => {
  it('advertises neither assertion capability when the keyring is empty', async () => {
    const meta = await request(app).get('/api/meta');
    expect(meta.status).toBe(200);
    expect(meta.body.capabilities).not.toContain(OP_ASSERTION_CAPABILITY);
    expect(meta.body.capabilities).not.toContain(OP_ASSERTION_V2_CAPABILITY);
    // Only the assertion capabilities are withheld.
    expect(meta.body.capabilities).toContain('stacks');
  });

  it('advertises neither assertion capability when every pin is retired', async () => {
    pinActiveKey();
    const kid = HubOperatorKeyService.getInstance().getActivePublicKey().kid;
    expect(NodeOperatorKeyring.getInstance().markRetired(kid, Date.now())).toBe(true);
    expect(NodeOperatorKeyring.getInstance().hasTrustedPin()).toBe(false);

    const meta = await request(app).get('/api/meta');
    expect(meta.status).toBe(200);
    expect(meta.body.capabilities).not.toContain(OP_ASSERTION_CAPABILITY);
    expect(meta.body.capabilities).not.toContain(OP_ASSERTION_V2_CAPABILITY);
  });

  it('advertises both assertion capabilities when a pin is trusted', async () => {
    pinActiveKey();
    expect(NodeOperatorKeyring.getInstance().hasTrustedPin()).toBe(true);

    const meta = await request(app).get('/api/meta');
    expect(meta.status).toBe(200);
    expect(meta.body.capabilities).toContain(OP_ASSERTION_CAPABILITY);
    expect(meta.body.capabilities).toContain(OP_ASSERTION_V2_CAPABILITY);
  });
});
