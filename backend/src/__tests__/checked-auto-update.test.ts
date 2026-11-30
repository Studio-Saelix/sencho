import { beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
const mocks = vi.hoisted(() => ({ readLocal: vi.fn(), verify: vi.fn(), consume: vi.fn(), apply: vi.fn(), permission: vi.fn(), invalidate: vi.fn() }));
vi.mock('../middleware/auth', () => ({ authMiddleware: (req: express.Request, _res: express.Response, next: express.NextFunction) => {
  req.machineAuthScope = req.headers['x-test-machine'] === 'yes' ? 'node_proxy' : undefined;
  req.nodeId = 1;
  next();
} }));
vi.mock('../middleware/permissions', () => ({ requirePermission: mocks.permission }));
vi.mock('../helpers/policyGate', () => ({
  buildPolicyGateOptions: (req: express.Request) => ({
    bypass: false,
    actor: 'test',
    onAllowed: (allowed: unknown) => { if (req.res) req.res.locals.policyEvidence = allowed; },
  }),
  policyEvidenceFor: (res: express.Response) => (res.locals.policyEvidence ? { policyEvidence: res.locals.policyEvidence } : {}),
}));
vi.mock('../helpers/fleetUpdateCache', () => ({ invalidateFleetUpdateCache: mocks.invalidate }));
vi.mock('../services/ImageUpdateFactsService', () => ({
  ImageUpdateFactsService: { getInstance: () => ({ readLocal: mocks.readLocal }) },
  ImageUpdateFactsError: class extends Error {},
}));
vi.mock('../services/ImageUpdateObservationService', () => ({
  ImageUpdateObservationService: { getInstance: () => ({ verifyCurrent: mocks.verify, consumeCurrent: mocks.consume }) },
  ImageUpdateObservationError: class extends Error { constructor(public code: string, public status: number) { super(code); } },
}));
vi.mock('../services/automaticStackUpdate', () => ({ applyAutomaticStackUpdate: mocks.apply }));
vi.mock('../services/hubPostUpdateVerification', () => ({ skippedVerification: () => ({ status: 'skipped', source: 'skipped', completedAt: null, detail: null }) }));
import { checkedAutoUpdateRouter } from '../routes/checkedAutoUpdate';
import { hashImageUpdateFacts } from '../services/imageUpdateFacts';
import { DataRestoreFenceError } from '../helpers/dataRestoreFenceError';

const DIGEST_A = `sha256:${'a'.repeat(64)}`;
const DIGEST_B = `sha256:${'b'.repeat(64)}`;
const facts = {
  model: { renderable: true as const },
  services: [{ name: 'web', declaredImage: 'nginx:1', runtimeImages: [], hasBuild: false }],
  images: [{ ref: 'nginx:1', localDigests: ['sha256:abc'], platform: { os: 'linux', architecture: 'amd64' }, emptyReason: 'none' as const }],
};
const body = { contractVersion: 1, stack: 'web', digestUpdateImages: ['nginx:1'], observationToken: 'token' };
const app = express();
app.use(express.json());
app.use('/api/auto-update', checkedAutoUpdateRouter);
beforeEach(() => {
  vi.resetAllMocks();
  mocks.permission.mockReturnValue(true);
  mocks.readLocal.mockResolvedValue(facts);
  mocks.verify.mockReturnValue({ factsHash: hashImageUpdateFacts(facts), triggerRefs: ['nginx:1'] });
  mocks.apply.mockImplementation(async ({ observation }) => {
    await observation.verify();
    await observation.consume();
    return { applied: true, result: 'applied', healthGateId: 'health' };
  });
});

describe('checked automatic update route', () => {
  it('rejects browser authentication before mutation', async () => {
    const response = await request(app).post('/api/auto-update/execute-checked').send(body);
    expect(response.status).toBe(403);
    expect(mocks.apply).not.toHaveBeenCalled();
  });
  it('rejects malformed or unknown candidate digests', async () => {
    for (const digestCandidates of [
      { 'nginx:1': 'not-a-digest' },
      { 'other:1': `sha256:${'a'.repeat(64)}` },
      Object.fromEntries(Array.from({ length: 25 }, (_, i) => [`img:${i}`, `sha256:${'a'.repeat(64)}`])),
    ]) {
      const response = await request(app).post('/api/auto-update/execute-checked')
        .set('x-test-machine', 'yes').send({ ...body, digestCandidates });
      expect(response.status).toBe(400);
    }
    expect(mocks.apply).not.toHaveBeenCalled();
  });

  it('validates singular contract and deduplicated nonempty image list', async () => {
    for (const invalid of [{ ...body, target: '*' }, { ...body, digestUpdateImages: [] }, { ...body, digestUpdateImages: ['nginx:1', 'nginx:1'] }, { ...body, contractVersion: 2 }]) {
      const response = await request(app).post('/api/auto-update/execute-checked').set('x-test-machine', 'yes').send(invalid);
      expect(response.status).toBe(400);
    }
    expect(mocks.apply).not.toHaveBeenCalled();
  });
  it('binds every requested image to current local facts before applying', async () => {
    const response = await request(app).post('/api/auto-update/execute-checked').set('x-test-machine', 'yes').send({ ...body, digestUpdateImages: ['other:1'] });
    expect(response.status).toBe(409);
    expect(response.body).toMatchObject({ applied: false, result: 'stale_observation', code: 'IMAGE_UPDATE_OBSERVATION_STALE' });
    expect(mocks.consume).not.toHaveBeenCalled();
  });
  it('refuses a trigger the target labels suppress, even when the facts hash is unchanged', async () => {
    mocks.verify.mockReturnValue({ factsHash: hashImageUpdateFacts(facts), triggerRefs: [] });
    const response = await request(app).post('/api/auto-update/execute-checked').set('x-test-machine', 'yes').send(body);
    expect(response.status).toBe(409);
    expect(response.body).toMatchObject({ applied: false, result: 'stale_observation' });
    expect(mocks.consume).not.toHaveBeenCalled();
  });
  it('accepts a hub-credential trigger when the current label does not skip its candidate', async () => {
    const labeled = {
      ...facts,
      directives: [{ service: 'web', check: true, ignore: [DIGEST_A], changelogUrl: null }],
    };
    mocks.readLocal.mockResolvedValue(labeled);
    mocks.verify.mockReturnValue({ factsHash: hashImageUpdateFacts(labeled), triggerRefs: ['nginx:1'] });
    const response = await request(app).post('/api/auto-update/execute-checked').set('x-test-machine', 'yes')
      .send({ ...body, digestCandidates: { 'nginx:1': DIGEST_B } });
    expect(response.status).toBe(200);
    expect(mocks.consume).toHaveBeenCalled();
  });

  it('refuses a hub-credential trigger whose candidate the current label skips', async () => {
    const labeled = {
      ...facts,
      directives: [{ service: 'web', check: true, ignore: [DIGEST_A], changelogUrl: null }],
    };
    mocks.readLocal.mockResolvedValue(labeled);
    mocks.verify.mockReturnValue({ factsHash: hashImageUpdateFacts(labeled), triggerRefs: ['nginx:1'] });
    const response = await request(app).post('/api/auto-update/execute-checked').set('x-test-machine', 'yes')
      .send({ ...body, digestCandidates: { 'nginx:1': DIGEST_A } });
    expect(response.status).toBe(409);
    expect(response.body).toMatchObject({ applied: false, result: 'stale_observation' });
    expect(mocks.consume).not.toHaveBeenCalled();
  });

  it('refuses a digest-ignore ref from an older hub that sent no candidate', async () => {
    const labeled = {
      ...facts,
      directives: [{ service: 'web', check: true, ignore: [DIGEST_A], changelogUrl: null }],
    };
    mocks.readLocal.mockResolvedValue(labeled);
    mocks.verify.mockReturnValue({ factsHash: hashImageUpdateFacts(labeled), triggerRefs: ['nginx:1'] });
    const response = await request(app).post('/api/auto-update/execute-checked').set('x-test-machine', 'yes').send(body);
    expect(response.status).toBe(409);
    expect(response.body).toMatchObject({ applied: false, result: 'stale_observation' });
    expect(mocks.consume).not.toHaveBeenCalled();
  });

  it('rereads facts before consuming the observation and preserves health metadata', async () => {
    const response = await request(app).post('/api/auto-update/execute-checked').set('x-test-machine', 'yes').send(body);
    expect(response.status).toBe(200);
    expect(mocks.permission).toHaveBeenCalledWith(expect.anything(), expect.anything(), 'stack:deploy', 'stack', 'web', 1);
    expect(mocks.readLocal).toHaveBeenCalledTimes(2);
    expect(mocks.consume).toHaveBeenCalledWith('token', { stack: 'web', factsHash: hashImageUpdateFacts(facts) });
    expect(mocks.apply).toHaveBeenCalledWith(expect.objectContaining({ verificationOwner: 'hub_authority' }));
    expect(response.body).toMatchObject({ applied: true, result: 'applied', healthGateId: 'health' });
    expect(response.body).not.toHaveProperty('recheckWarning');
  });
  it('carries the Docker endpoint guard refusal back to the caller', async () => {
    mocks.apply.mockResolvedValue({
      applied: false, result: 'rejected', healthGateId: null, message: 'Stack "web": refused', endpointRefusal: 'Service "socket-proxy" carries the Docker connection.',
    });
    const response = await request(app).post('/api/auto-update/execute-checked').set('x-test-machine', 'yes').send(body);
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ applied: false, result: 'rejected', endpointRefusal: 'Service "socket-proxy" carries the Docker connection.' });
  });
  it('answers a data restore refusal with the fence, not as a failed update', async () => {
    const refusal = new DataRestoreFenceError('/srv/web/data', 'browse', 'directory');
    mocks.apply.mockRejectedValue(refusal);
    const response = await request(app).post('/api/auto-update/execute-checked').set('x-test-machine', 'yes').send(body);
    expect(response.status).toBe(409);
    expect(response.body).toMatchObject({ applied: false, result: 'rejected', code: 'data_restore', error: refusal.message });
    expect(mocks.consume).not.toHaveBeenCalled();
    expect(mocks.invalidate).not.toHaveBeenCalled();
  });
  it('reports the evidence the update was allowed on, and nothing on a clean pass', async () => {
    const clean = await request(app).post('/api/auto-update/execute-checked').set('x-test-machine', 'yes').send(body);
    expect(clean.body).not.toHaveProperty('policyEvidence');

    const allowed = { policy: { id: 3, name: 'prod-gate' }, bypassed: false, evidence: { outcome: 'allow', records: [], applications: [], summary: 'x' } };
    mocks.apply.mockImplementation(async ({ policyOptions }) => {
      policyOptions.onAllowed(allowed);
      return { applied: true, result: 'applied', healthGateId: 'health' };
    });
    const response = await request(app).post('/api/auto-update/execute-checked').set('x-test-machine', 'yes').send(body);
    expect(response.status).toBe(200);
    expect(response.body.policyEvidence).toMatchObject({ policy: { name: 'prod-gate' }, bypassed: false });
  });
  it('rejects facts that changed during policy without consuming the observation', async () => {
    mocks.readLocal.mockResolvedValueOnce(facts).mockResolvedValueOnce({ ...facts, images: [] });
    const response = await request(app).post('/api/auto-update/execute-checked').set('x-test-machine', 'yes').send(body);
    expect(response.status).toBe(409);
    expect(mocks.consume).not.toHaveBeenCalled();
    expect(mocks.invalidate).not.toHaveBeenCalled();
  });
});
