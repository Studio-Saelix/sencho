import type { IncomingMessage } from 'http';
import type { Readable } from 'stream';
import type { Request, Response } from 'express';
import { createBrotliDecompress, createGunzip, createInflate } from 'zlib';
import { clientSafeLastError, clientSafeText } from '../helpers/clientSafeReason';
import { getErrorMessage } from '../utils/errors';
import { sanitizeForLog } from '../utils/safeLog';

const MAX_RESPONSE_BYTES = 1024 * 1024;
const RESPONSE_TIMEOUT_MS = 30_000;
const FRAMING_HEADERS = new Set(['content-length', 'content-encoding', 'transfer-encoding', 'connection',
  'keep-alive', 'proxy-connection', 'te', 'trailer', 'upgrade', 'etag', 'last-modified']);

type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function responseStream(upstream: IncomingMessage): Readable {
  switch (String(upstream.headers['content-encoding'] ?? '').toLowerCase()) {
    case 'gzip': return upstream.pipe(createGunzip());
    case 'deflate': return upstream.pipe(createInflate());
    case 'br': return upstream.pipe(createBrotliDecompress());
    default: return upstream;
  }
}

/**
 * Read a small JSON response. Compressed and chunked bodies are decoded and
 * buffered; an unsupported encoding, non-JSON content, an oversized body, a
 * malformed body or a stall rejects so the caller can fail closed instead of
 * forwarding unread bytes.
 */
async function readJsonResponse(upstream: IncomingMessage): Promise<unknown> {
  const encoding = String(upstream.headers['content-encoding'] ?? '').toLowerCase();
  if (encoding !== '' && encoding !== 'identity' && encoding !== 'gzip'
    && encoding !== 'deflate' && encoding !== 'br') {
    throw new Error('Unsupported content encoding');
  }
  const contentType = String(upstream.headers['content-type'] ?? '').toLowerCase();
  if (!contentType.includes('application/json')) {
    throw new Error('Remote image update response is not JSON');
  }
  const stream = responseStream(upstream);
  const fail = (error: Error) => { stream.destroy(error); };
  upstream.on('error', fail);
  const timer = setTimeout(() => stream.destroy(new Error('Remote image update response timed out')), RESPONSE_TIMEOUT_MS);
  try {
    const chunks: Buffer[] = [];
    let bytes = 0;
    for await (const chunk of stream) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      bytes += buffer.length;
      if (bytes > MAX_RESPONSE_BYTES) throw new Error('Remote image update response too large');
      chunks.push(buffer);
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
  } finally {
    clearTimeout(timer);
    upstream.off('error', fail);
    stream.destroy();
    upstream.destroy();
  }
}

function sanitizeStackDetail(value: unknown): void {
  if (!isRecord(value)) throw new Error('Remote stack detail is not an object');
  if (value.lastError != null && typeof value.lastError !== 'string') {
    throw new Error('Remote stack reason is not text');
  }
  if (typeof value.lastError === 'string') value.lastError = clientSafeLastError(value.lastError);
  if (value.services === undefined) return;
  if (!Array.isArray(value.services)) throw new Error('Remote service list is not an array');
  for (const service of value.services) {
    if (!isRecord(service)) throw new Error('Remote service detail is not an object');
    if (service.lastError != null && typeof service.lastError !== 'string') {
      throw new Error('Remote service reason is not text');
    }
    if (typeof service.lastError === 'string') service.lastError = clientSafeLastError(service.lastError);
  }
}

/** Sanitize the per-stack detail map from a target-owned node. */
function sanitizeDetailMap(payload: unknown): void {
  if (!isRecord(payload)) throw new Error('Remote update detail is not an object');
  for (const detail of Object.values(payload)) sanitizeStackDetail(detail);
}

/** Sanitize the single warning a target-owned recheck returns. */
function sanitizeRecheckResult(payload: unknown): void {
  if (!isRecord(payload)) throw new Error('Remote recheck result is not an object');
  if (payload.warning != null && typeof payload.warning !== 'string') {
    throw new Error('Remote recheck warning is not text');
  }
  if (typeof payload.warning === 'string') payload.warning = clientSafeLastError(payload.warning);
}

/**
 * Sanitize every string in a body whose contract is variable: a stack update
 * can embed the recheck warning in `message`, `detail` or another field, and an
 * error body can carry a render refusal in `error`.
 */
function sanitizeAllStrings(value: unknown): void {
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      const entry = value[i];
      if (typeof entry === 'string') value[i] = clientSafeText(entry);
      else sanitizeAllStrings(entry);
    }
    return;
  }
  if (!isRecord(value)) return;
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry === 'string') value[key] = clientSafeText(entry);
    else sanitizeAllStrings(entry);
  }
}

/**
 * Buffer a target-owned detail or recheck response, sanitize every reason field
 * a viewer can read, and forward the same status and fields. Any body this hop
 * cannot parse safely is answered with a fixed 502 rather than passed through.
 */
export async function handleImageUpdateReasonResponse(
  upstream: IncomingMessage,
  req: Request,
  res: Response,
  kind: 'detail' | 'refresh' | 'stack-update' | 'stack-error',
): Promise<void> {
  const abort = () => { upstream.destroy(); };
  res.once('close', abort);
  try {
    const status = upstream.statusCode ?? 502;
    const body = await readJsonResponse(upstream);
    if (kind === 'stack-update' || kind === 'stack-error' || status < 200 || status >= 300) {
      sanitizeAllStrings(body);
    } else if (kind === 'detail') {
      sanitizeDetailMap(body);
    } else {
      sanitizeRecheckResult(body);
    }
    if (res.destroyed) return;
    for (const [name, value] of Object.entries(upstream.headers)) {
      if (value !== undefined && !FRAMING_HEADERS.has(name)) res.setHeader(name, value);
    }
    res.setHeader('cache-control', 'no-store');
    res.status(status).json(body);
  } catch (error) {
    console.warn(
      '[Proxy] Could not read remote image update reasons for %s: %s',
      sanitizeForLog(req.path), sanitizeForLog(getErrorMessage(error, 'unknown')),
    );
    if (!res.destroyed && !res.headersSent) {
      res.status(502).json({ error: 'The remote image update response could not be read safely. Try again.' });
    }
  } finally {
    res.off('close', abort);
  }
}
