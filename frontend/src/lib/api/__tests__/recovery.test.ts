import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  cancelRecoveryOperation,
  createRecoveryPoint,
  getRecoveryNode,
  getRecoveryOperation,
  getRecoveryStorage,
  listRecoveryPoints,
  restoreRecoveryPoint,
  verifyRecoveryPoint,
} from '../recovery';

const fetchMock = vi.fn();

function jsonResponse(
  body: unknown,
  status = 200,
  headers: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

const operation = {
  id: 'op-1',
  idempotencyKey: 'key-1',
  kind: 'create_point',
  storageId: 'storage-1',
  pointId: null,
  actor: 'admin',
  transport: 'local',
  state: 'queued',
  errorClass: null,
  errorDetail: null,
  processEpoch: 'epoch',
  createdAt: 1,
  updatedAt: 1,
  completedAt: null,
};

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
  localStorage.clear();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('recovery client successes', () => {
  it('reads the node descriptor', async () => {
    const descriptor = {
      contractVersion: 1,
      volumeProtection: { capability: 'volume-protection-v1', version: 1, state: 'available', reason: 'engine_registered' },
      operationId: null,
    };
    fetchMock.mockResolvedValue(jsonResponse(descriptor));

    await expect(getRecoveryNode()).resolves.toEqual({ ok: true, data: descriptor });
    expect(fetchMock).toHaveBeenCalledWith('/api/recovery/node', expect.any(Object));
  });

  it('reads the storage listing for one stack', async () => {
    const listing = {
      roots: [],
      verdict: { state: 'unprotected', reason: 'no_root_covered', roots: [] },
      capability: { capability: 'volume-protection-v1', version: 1, state: 'available', reason: 'engine_registered' },
    };
    fetchMock.mockResolvedValue(jsonResponse(listing));

    await expect(getRecoveryStorage('web stack')).resolves.toEqual({ ok: true, data: listing });
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/recovery/storage?stack=web%20stack',
      expect.any(Object),
    );
  });

  it('reads the points of a storage identity', async () => {
    const listing = {
      storage: { id: 'storage-1', locator: 'web-data', generation: 1, state: 'current' },
      points: [],
    };
    fetchMock.mockResolvedValue(jsonResponse(listing));

    await expect(listRecoveryPoints('storage 1')).resolves.toEqual({ ok: true, data: listing });
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/recovery/storage/storage%201/points',
      expect.any(Object),
    );
  });

  it('creates a point and exposes the operation id from the response header', async () => {
    fetchMock.mockResolvedValue(jsonResponse({
      operation,
      failureDomain: 'same_failure_domain',
      warning: 'The repository shares this node failure domain.',
    }, 202, { 'x-sencho-recovery-operation-id': 'op-from-header' }));

    const result = await createRecoveryPoint({ volumeName: 'web-data', idempotencyKey: 'key-1' });

    expect(result).toEqual({
      ok: true,
      data: {
        operation,
        operationId: 'op-from-header',
        failureDomain: 'same_failure_domain',
        warning: 'The repository shares this node failure domain.',
      },
    });
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/recovery/storage/points',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ volumeName: 'web-data', idempotencyKey: 'key-1' }),
      }),
    );
  });

  it('verifies a point', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ operation }, 202));

    const result = await verifyRecoveryPoint('point-1', { idempotencyKey: 'key-2', method: 'engine_check_read_data' });

    expect(result.ok).toBe(true);
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/recovery/points/point-1/verify',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ idempotencyKey: 'key-2', method: 'engine_check_read_data' }),
      }),
    );
  });

  it('restores a point and exposes the operation id from the response header', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ operation }, 202, { 'x-sencho-recovery-operation-id': 'op-restore' }));

    const result = await restoreRecoveryPoint('point-1', {
      targetVolumeName: 'web-data-restored',
      idempotencyKey: 'key-3',
    });

    expect(result.ok).toBe(true);
    if (result.ok) expect(result.data.operationId).toBe('op-restore');
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/recovery/points/point-1/restore',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ targetVolumeName: 'web-data-restored', idempotencyKey: 'key-3' }),
      }),
    );
  });

  it('falls back to the operation body id when the response header is absent', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ operation }, 202));

    const result = await restoreRecoveryPoint('point-1', {
      targetVolumeName: 'web-data-restored',
      idempotencyKey: 'key-4',
    });

    expect(result.ok).toBe(true);
    if (result.ok) expect(result.data.operationId).toBe('op-1');
  });

  it('reads an operation with progress and result evidence', async () => {
    const detail = {
      operation: { ...operation, state: 'running' },
      progress: { operationId: 'op-1', phase: 'transferring', filesDone: 2, bytesDone: 20, bytesTotal: 100 },
      result: null,
    };
    fetchMock.mockResolvedValue(jsonResponse(detail));

    await expect(getRecoveryOperation('op 1')).resolves.toEqual({ ok: true, data: detail });
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/recovery/operations/op%201',
      expect.any(Object),
    );
  });

  it('cancels an operation', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ operation: { ...operation, state: 'cancelled' } }, 202));

    const result = await cancelRecoveryOperation('op-1');

    expect(result.ok).toBe(true);
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/recovery/operations/op-1/cancel',
      expect.objectContaining({ method: 'POST' }),
    );
  });

  it('targets a captured node when nodeId is given', async () => {
    fetchMock.mockResolvedValue(jsonResponse({
      contractVersion: 1,
      volumeProtection: { capability: 'volume-protection-v1', version: 1, state: 'available', reason: 'engine_registered' },
      operationId: null,
    }));

    await getRecoveryNode({ nodeId: 7 });

    expect(fetchMock).toHaveBeenCalledWith(
      '/api/recovery/node',
      expect.objectContaining({
        headers: expect.objectContaining({ 'x-node-id': '7' }),
      }),
    );
  });

  it('pins a local operation by omitting the active node header', async () => {
    localStorage.setItem('sencho-active-node', '9');
    fetchMock.mockResolvedValue(jsonResponse({
      contractVersion: 1,
      volumeProtection: { capability: 'volume-protection-v1', version: 1, state: 'available', reason: 'engine_registered' },
      operationId: null,
    }));

    await getRecoveryNode({ nodeId: null });

    const init = fetchMock.mock.calls[0][1] as RequestInit;
    expect(init.headers).not.toHaveProperty('x-node-id');
  });
});

describe('recovery error mapping', () => {
  it('maps a 503 capability refusal to its own outcome', async () => {
    fetchMock.mockResolvedValue(jsonResponse({
      error: 'No recovery repository has been provisioned.',
      errorClass: 'capability_unavailable',
      code: 'CAPABILITY_UNAVAILABLE',
      reason: 'repository_not_initialized',
    }, 503));

    const result = await getRecoveryNode();

    expect(result).toEqual({
      ok: false,
      error: {
        kind: 'capability_unavailable',
        status: 503,
        errorClass: 'capability_unavailable',
        code: 'CAPABILITY_UNAVAILABLE',
        reason: 'repository_not_initialized',
        message: 'No recovery repository has been provisioned.',
      },
    });
  });

  it('maps a 409 update_required refusal to its own outcome', async () => {
    fetchMock.mockResolvedValue(jsonResponse({
      error: 'The node needs a newer contract.',
      errorClass: 'update_required',
      code: 'UPDATE_REQUIRED',
      reason: 'node_contract_older',
    }, 409));

    const result = await getRecoveryOperation('op-1');

    expect(result).toEqual({
      ok: false,
      error: {
        kind: 'update_required',
        status: 409,
        errorClass: 'update_required',
        code: 'UPDATE_REQUIRED',
        reason: 'node_contract_older',
        message: 'The node needs a newer contract.',
      },
    });
  });

  it('keeps every other recovery refusal as a request failure', async () => {
    fetchMock.mockResolvedValue(jsonResponse({
      error: 'A recovery lock is already held.',
      errorClass: 'lock_held',
      code: 'LOCK_HELD',
    }, 409));

    const result = await listRecoveryPoints('storage-1');

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.kind).toBe('recovery');
      expect(result.error.errorClass).toBe('lock_held');
      expect(result.error.status).toBe(409);
    }
  });

  it('maps a thrown transport failure to a network outcome', async () => {
    fetchMock.mockRejectedValue(new Error('offline'));

    const result = await getRecoveryStorage();

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.kind).toBe('network');
      expect(result.error.status).toBeNull();
      expect(result.error.message).toBe('offline');
    }
  });

  it('maps the client 401 throw to a typed failure', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ error: 'Unauthorized', code: 'UNAUTHORIZED' }, 401));

    const result = await getRecoveryNode();

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.status).toBe(401);
      expect(result.error.kind).toBe('recovery');
      expect(result.error.code).toBe('UNAUTHORIZED');
    }
  });

  it('maps a response that is not a JSON object to a malformed outcome', async () => {
    fetchMock.mockResolvedValue(new Response('not json', { status: 200 }));

    const result = await getRecoveryNode();

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.kind).toBe('malformed');
  });

  it('rejects a 2xx storage body that does not carry the listing shape', async () => {
    fetchMock.mockResolvedValue(jsonResponse({}));

    const result = await getRecoveryStorage();

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.kind).toBe('malformed');
  });

  it('rejects a 2xx operation detail that does not carry an operation', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ progress: null, result: null }));

    const result = await getRecoveryOperation('op-1');

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.kind).toBe('malformed');
  });

  it('rejects a 2xx operation answer that does not carry an operation', async () => {
    fetchMock.mockImplementation(() => jsonResponse({}, 202));

    const results = await Promise.all([
      createRecoveryPoint({ volumeName: 'web-data', idempotencyKey: 'key-1' }),
      verifyRecoveryPoint('point-1', { idempotencyKey: 'key-2' }),
      restoreRecoveryPoint('point-1', { targetVolumeName: 'web-data-restored', idempotencyKey: 'key-3' }),
      cancelRecoveryOperation('op-1'),
    ]);

    for (const result of results) {
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error.kind).toBe('malformed');
    }
  });
});
