import type { IncomingMessage } from 'http';
import type { Readable } from 'stream';
import type { Request, Response } from 'express';
import { createBrotliDecompress, createGunzip, createInflate } from 'zlib';
import { sanitizeRemoteReply } from '../helpers/remoteReply';
import { getErrorMessage } from '../utils/errors';
import { sanitizeForLog } from '../utils/safeLog';

const MAX_RESPONSE_BYTES = 1024 * 1024;
const RESPONSE_TIMEOUT_MS = 30_000;
const FRAMING_HEADERS = new Set(['content-length', 'content-encoding', 'transfer-encoding', 'connection',
  'keep-alive', 'proxy-connection', 'te', 'trailer', 'upgrade', 'etag', 'last-modified']);

const NO_BODY_STATUS = new Set([204, 205, 304]);

function responseStream(upstream: IncomingMessage): Readable {
  switch (String(upstream.headers['content-encoding'] ?? '').toLowerCase()) {
    case 'gzip': return upstream.pipe(createGunzip());
    case 'deflate': return upstream.pipe(createInflate());
    case 'br': return upstream.pipe(createBrotliDecompress());
    default: return upstream;
  }
}

/**
 * Read a small JSON reply. Compressed and chunked bodies are decoded and
 * buffered; an unsupported encoding, non-JSON content, an oversized body, a
 * malformed body or a stall rejects so the caller can fail closed rather than
 * forward text it could not sanitize.
 */
async function readJsonReply(upstream: IncomingMessage): Promise<unknown> {
  const encoding = String(upstream.headers['content-encoding'] ?? '').toLowerCase();
  if (encoding !== '' && encoding !== 'identity' && encoding !== 'gzip'
    && encoding !== 'deflate' && encoding !== 'br') {
    throw new Error('Unsupported content encoding');
  }
  const contentType = String(upstream.headers['content-type'] ?? '').toLowerCase();
  if (!contentType.includes('application/json')) {
    throw new Error('Remote reply is not JSON');
  }
  const stream = responseStream(upstream);
  const fail = (error: Error) => { stream.destroy(error); };
  upstream.on('error', fail);
  const timer = setTimeout(() => stream.destroy(new Error('Remote reply timed out')), RESPONSE_TIMEOUT_MS);
  try {
    const chunks: Buffer[] = [];
    let bytes = 0;
    for await (const chunk of stream) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      bytes += buffer.length;
      if (bytes > MAX_RESPONSE_BYTES) throw new Error('Remote reply too large');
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

function copyHeaders(upstream: IncomingMessage, res: Response): void {
  for (const [name, value] of Object.entries(upstream.headers)) {
    if (value !== undefined && !FRAMING_HEADERS.has(name)) res.setHeader(name, value);
  }
  res.setHeader('cache-control', 'no-store');
}

/**
 * Buffer one remote reply whose contract carries operator-facing reason text,
 * strip host paths and credentials from every string, and forward the same
 * status and fields.
 *
 * This is the single boundary for the routes an older target answers itself
 * (image update detail, single-stack recheck, stack update warning, bulk stack
 * actions). Consumers read the sanitized answer and keep no filter of their own.
 * A body this hop cannot parse safely is answered with a fixed 502 instead of
 * passed through.
 */
export async function handleRemoteReplyResponse(
  upstream: IncomingMessage,
  req: Request,
  res: Response,
): Promise<void> {
  const abort = () => { upstream.destroy(); };
  res.once('close', abort);
  try {
    const status = upstream.statusCode ?? 502;
    if (NO_BODY_STATUS.has(status)) {
      if (res.destroyed) return;
      copyHeaders(upstream, res);
      res.status(status).end();
      return;
    }
    const body = sanitizeRemoteReply(await readJsonReply(upstream));
    if (res.destroyed) return;
    copyHeaders(upstream, res);
    res.status(status).json(body);
  } catch (error) {
    console.warn(
      '[Proxy] Could not read remote reply for %s: %s',
      sanitizeForLog(req.path), sanitizeForLog(getErrorMessage(error, 'unknown')),
    );
    if (!res.destroyed && !res.headersSent) {
      res.status(502).json({ error: 'The remote response could not be read safely. Try again.' });
    }
  } finally {
    res.off('close', abort);
  }
}
