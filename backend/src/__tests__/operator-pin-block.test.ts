/**
 * Slice A of the existing-Pilot pin block: the shared environment builder, the
 * read-only per-node route and the local CLI source.
 *
 * Each case fails without the change under test: the builder and compose drift,
 * the DER value does not round-trip, a private value leaks, or the CLI and the
 * endpoint disagree.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { setupTestDb, cleanupTestDb, loginAsTestAdmin } from './helpers/setupTestDb';
import { buildHubOperatorEnv, buildPilotEnrollmentCompose } from '../helpers/pilotEnrollmentCompose';

let tmpDir: string;
let app: import('express').Express;
let DatabaseService: typeof import('../services/DatabaseService').DatabaseService;
let HubOperatorKeyService: typeof import('../services/operatorAssertion/hubKey').HubOperatorKeyService;
let fingerprintForPublicKey: typeof import('../services/operatorAssertion/crypto').fingerprintForPublicKey;
let importPublicKey: typeof import('../services/operatorAssertion/crypto').importPublicKey;
let keyIdForPublicKey: typeof import('../services/operatorAssertion/crypto').keyIdForPublicKey;
let buildOperatorKeyShowView: typeof import('../cli/operatorKey').buildOperatorKeyShowView;
let formatOperatorKeyShow: typeof import('../cli/operatorKey').formatOperatorKeyShow;
let formatOperatorKeyList: typeof import('../cli/operatorKey').formatOperatorKeyList;

let adminCookie: string;
let remotePilotId: number;

function storeFile(): string {
  return path.join(tmpDir, 'operator', 'hub-key.json');
}

beforeAll(async () => {
  tmpDir = await setupTestDb();
  ({ app } = await import('../index'));
  ({ DatabaseService } = await import('../services/DatabaseService'));
  ({ HubOperatorKeyService } = await import('../services/operatorAssertion/hubKey'));
  ({ fingerprintForPublicKey, importPublicKey, keyIdForPublicKey } = await import('../services/operatorAssertion/crypto'));
  ({ buildOperatorKeyShowView, formatOperatorKeyShow, formatOperatorKeyList } = await import('../cli/operatorKey'));
  const db = DatabaseService.getInstance();
  remotePilotId = db.addNode({
    name: 'pin-block-pilot',
    type: 'remote',
    mode: 'pilot_agent',
    compose_dir: path.join(tmpDir, 'compose'),
    is_default: false,
    api_url: '',
    api_token: '',
  });
  adminCookie = await loginAsTestAdmin(app);
});

afterAll(() => cleanupTestDb(tmpDir));

describe('hub operator environment builder', () => {
  it('emits exactly the four values and the four YAML lines', () => {
    const block = buildHubOperatorEnv({
      instanceId: '11111111-1111-4111-8111-111111111111',
      kid: 'hk_0123456789abcdef0123456789abcdef',
      publicKeyDerBase64: 'MCowBQYDK2VwAyEAexample',
      activatedAt: 1_735_689_600_000,
    });
    expect(block.values).toEqual({
      SENCHO_HUB_OPERATOR_INSTANCE: '11111111-1111-4111-8111-111111111111',
      SENCHO_HUB_OPERATOR_KID: 'hk_0123456789abcdef0123456789abcdef',
      SENCHO_HUB_OPERATOR_KEY_B64: 'MCowBQYDK2VwAyEAexample',
      SENCHO_HUB_OPERATOR_ACTIVATED_AT: '1735689600000',
    });
    expect(block.yamlLines).toEqual([
      '      SENCHO_HUB_OPERATOR_INSTANCE: "11111111-1111-4111-8111-111111111111"',
      '      SENCHO_HUB_OPERATOR_KID: "hk_0123456789abcdef0123456789abcdef"',
      '      SENCHO_HUB_OPERATOR_KEY_B64: "MCowBQYDK2VwAyEAexample"',
      '      SENCHO_HUB_OPERATOR_ACTIVATED_AT: "1735689600000"',
    ]);
  });

  it('agrees with the enrollment compose for the same key', () => {
    const key = HubOperatorKeyService.getInstance().getActivePublicKey();
    const der = crypto.createPublicKey(key.publicKeyPem).export({ type: 'spki', format: 'der' }).toString('base64');
    const block = buildHubOperatorEnv({
      instanceId: key.instanceId,
      kid: key.kid,
      publicKeyDerBase64: der,
      activatedAt: key.activatedAt,
    });
    const compose = buildPilotEnrollmentCompose({
      primaryUrl: 'http://hub.example.com:1852',
      token: 'enrollment-token',
      composeDir: '/opt/docker/sencho',
      hubOperatorKey: {
        instanceId: key.instanceId,
        kid: key.kid,
        publicKeyDerBase64: der,
        activatedAt: key.activatedAt,
      },
    });
    for (const line of block.yamlLines) expect(compose).toContain(line);
  });
});

describe('GET /api/nodes/:id/operator-pin', () => {
  it('returns the active key, the shared environment values and no private material', async () => {
    const key = HubOperatorKeyService.getInstance().getActivePublicKey();
    const res = await request(app)
      .get(`/api/nodes/${remotePilotId}/operator-pin`)
      .set('Cookie', adminCookie);
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body.instanceId).toBe(key.instanceId);
    expect(res.body.kid).toBe(key.kid);
    expect(res.body.publicKeyPem).toBe(key.publicKeyPem);
    expect(res.body.fingerprint).toBe(key.fingerprint);
    expect(typeof res.body.activatedAt).toBe('number');

    const block = buildHubOperatorEnv({
      instanceId: key.instanceId,
      kid: key.kid,
      publicKeyDerBase64: res.body.environment.SENCHO_HUB_OPERATOR_KEY_B64,
      activatedAt: key.activatedAt,
    });
    expect(res.body.environment).toEqual(block.values);
    expect(res.body.yamlLines).toEqual(block.yamlLines);

    // A loopback request did not cross a network, so no warning is needed.
    expect(res.body.confidentialRequest).toBe(true);
    expect(res.body.warning).toBeNull();

    const stored = JSON.parse(fs.readFileSync(storeFile(), 'utf8')) as {
      keys: Array<{ privateKeyEnc: string }>;
    };
    const serialized = JSON.stringify(res.body);
    for (const entry of stored.keys) {
      expect(serialized).not.toContain(entry.privateKeyEnc);
    }
    expect(serialized).not.toContain('PRIVATE KEY');
    expect(res.body).not.toHaveProperty('privateKeyPem');
    expect(res.body).not.toHaveProperty('privateKeyEnc');
  });

  it('matches the local hub-key representation and the CLI public values', async () => {
    const endpoint = await request(app)
      .get(`/api/nodes/${remotePilotId}/operator-pin`)
      .set('Cookie', adminCookie);
    expect(endpoint.status).toBe(200);

    const hubKey = await request(app)
      .get('/api/operator-trust/hub-key')
      .set('Cookie', adminCookie);
    expect(hubKey.status).toBe(200);
    expect(endpoint.body.kid).toBe(hubKey.body.kid);
    expect(endpoint.body.fingerprint).toBe(hubKey.body.fingerprint);
    expect(endpoint.body.instanceId).toBe(hubKey.body.instanceId);

    const key = HubOperatorKeyService.getInstance().getActivePublicKey();
    const view = buildOperatorKeyShowView(key);
    expect(view.kid).toBe(endpoint.body.kid);
    expect(view.fingerprint).toBe(endpoint.body.fingerprint);
    expect(view.environment).toEqual(endpoint.body.environment);
    const shown = formatOperatorKeyShow(view);
    expect(shown).toContain(`kid: ${endpoint.body.kid}`);
    expect(shown).toContain(`fingerprint: ${endpoint.body.fingerprint}`);
    expect(shown).not.toContain('PRIVATE KEY');

    const listed = formatOperatorKeyList(
      HubOperatorKeyService.getInstance().getInstanceId(),
      HubOperatorKeyService.getInstance().getActiveKeyId(),
      HubOperatorKeyService.getInstance().listAllPublicKeys(),
    );
    expect(listed).toContain(`activeKid: ${endpoint.body.kid}`);
    expect(listed).toContain(key.fingerprint);
  });

  it('round-trips the base64 SPKI DER to the same key id and fingerprint', async () => {
    const res = await request(app)
      .get(`/api/nodes/${remotePilotId}/operator-pin`)
      .set('Cookie', adminCookie);
    expect(res.status).toBe(200);
    const der = Buffer.from(res.body.environment.SENCHO_HUB_OPERATOR_KEY_B64, 'base64');
    const publicKey = crypto.createPublicKey({ key: der, format: 'der', type: 'spki' });
    expect(keyIdForPublicKey(publicKey)).toBe(res.body.kid);
    expect(fingerprintForPublicKey(publicKey)).toBe(res.body.fingerprint);
    expect(fingerprintForPublicKey(importPublicKey(res.body.publicKeyPem))).toBe(res.body.fingerprint);
  });
});
