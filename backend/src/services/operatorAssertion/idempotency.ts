import type { Request, Response, NextFunction, RequestHandler } from 'express';
import { NodeInstallationIdentity } from './nodeIdentity';

/**
 * Idempotent retries for mutating operator hops.
 *
 * The hub mints a fresh `jti` on every attempt and keeps the same `idem` for a
 * retry of the same logical request. This store keeps the first outcome, keyed
 * by the node installation, the hub principal, the route and that key, so a
 * retried deploy, settings write or restore returns the first result instead of
 * applying twice. The bound is time: expiry removes entries, and at capacity a
 * new request is refused rather than evicting an outcome that could still be
 * replayed.
 */

export interface OperatorOutcome {
  status: number;
  contentType: string | null;
  contentEncoding: string | null;
  body: Buffer | null;
}

export type IdempotencyBegin =
  | { kind: 'new' }
  | { kind: 'stored'; outcome: OperatorOutcome }
  | { kind: 'in_flight'; wait: Promise<OperatorOutcome | null> }
  | { kind: 'pressure' };

interface Entry {
  createdAt: number;
  done: boolean;
  outcome: OperatorOutcome | null;
  waiters: Array<(outcome: OperatorOutcome | null) => void>;
}

/** A bounded outcome body. A larger response keeps its status only. */
export const OPERATOR_IDEMPOTENCY_BODY_LIMIT_BYTES = 64 * 1024;
export const OPERATOR_IDEMPOTENCY_TTL_MS = 10 * 60 * 1000;
const DEFAULT_MAX_ENTRIES = 10_000;

export class OperatorIdempotencyStore {
  private entries = new Map<string, Entry>();
  private nextSweepAt = 0;

  constructor(
    private readonly maxEntries = DEFAULT_MAX_ENTRIES,
    private readonly ttlMs = OPERATOR_IDEMPOTENCY_TTL_MS,
  ) {}

  public get size(): number {
    return this.entries.size;
  }

  private sweep(now: number, force = false): void {
    if (!force && now < this.nextSweepAt) return;
    this.nextSweepAt = now + 1_000;
    for (const [key, entry] of this.entries) {
      if (entry.createdAt + this.ttlMs > now) continue;
      // A finished entry is gone. An abandoned in-flight entry is resolved so a
      // waiter does not hang on a request that outlived the TTL.
      if (entry.done) {
        this.entries.delete(key);
      } else {
        this.entries.delete(key);
        for (const resolve of entry.waiters) resolve(null);
      }
    }
  }

  public begin(key: string, nowMs = Date.now()): IdempotencyBegin {
    this.sweep(nowMs);
    const existing = this.entries.get(key);
    if (existing) {
      if (existing.done && existing.outcome) return { kind: 'stored', outcome: existing.outcome };
      const wait = new Promise<OperatorOutcome | null>((resolve) => {
        existing.waiters.push(resolve);
      });
      return { kind: 'in_flight', wait };
    }
    if (this.entries.size >= this.maxEntries) {
      this.sweep(nowMs, true);
      if (this.entries.size >= this.maxEntries) return { kind: 'pressure' };
    }
    this.entries.set(key, { createdAt: nowMs, done: false, outcome: null, waiters: [] });
    return { kind: 'new' };
  }

  public complete(key: string, outcome: OperatorOutcome, nowMs = Date.now()): void {
    const entry = this.entries.get(key);
    if (!entry) {
      // The entry expired while the handler was running. Keep the outcome for a
      // fresh TTL so a retry still sees it.
      this.entries.set(key, { createdAt: nowMs, done: true, outcome, waiters: [] });
      return;
    }
    entry.done = true;
    entry.outcome = outcome;
    entry.createdAt = nowMs;
    for (const resolve of entry.waiters) resolve(outcome);
    entry.waiters = [];
  }

  /** The first attempt ended without a response. A retry may apply again. */
  public abandon(key: string): void {
    const entry = this.entries.get(key);
    if (!entry || entry.done) return;
    this.entries.delete(key);
    for (const resolve of entry.waiters) resolve(null);
  }

  /** Test-only: clear every entry. */
  public reset(): void {
    this.entries.clear();
    this.nextSweepAt = 0;
  }
}

let singleton: OperatorIdempotencyStore | null = null;

export function getOperatorIdempotencyStore(): OperatorIdempotencyStore {
  if (!singleton) singleton = new OperatorIdempotencyStore();
  return singleton;
}

export function resetOperatorIdempotencyStoreForTest(): void {
  singleton = null;
}

function idempotencyStoreKey(req: Request, idem: string): string {
  const principal = req.operatorPrincipal!;
  const installationId = NodeInstallationIdentity.getInstance().getInstallationId();
  // The route is the exact request line the assertion bound, not a normalized
  // path, so two different queries are two different operations. The body
  // binding is part of the scope: reusing a key with a different body is a
  // different operation and must not replay the first outcome.
  return `${installationId}|${principal.hubInstanceId}|${principal.userId}|${req.method}|${req.originalUrl}|${req.operatorIdempotencyDigest ?? 'none'}|${idem}`;
}

function sendReplay(res: Response, outcome: OperatorOutcome): void {
  res.setHeader('X-Sencho-Idempotent-Replay', '1');
  res.status(outcome.status);
  if (outcome.status === 204 || outcome.status === 304) {
    res.end();
    return;
  }
  if (outcome.body && outcome.body.length > 0 && !outcome.contentEncoding) {
    if (outcome.contentType) res.setHeader('Content-Type', outcome.contentType);
    res.send(outcome.body);
    return;
  }
  res.json({ replayed: true, status: outcome.status });
}

/**
 * Mount once at `/api` after authentication. It acts only on a verified hub
 * operator whose mutating assertion carried an idempotency key.
 */
export const operatorIdempotency: RequestHandler = (req: Request, res: Response, next: NextFunction): void => {
  const idem = req.operatorIdempotencyKey;
  if (!req.operatorPrincipal || !idem || req.method === 'GET' || req.method === 'HEAD') {
    next();
    return;
  }

  const store = getOperatorIdempotencyStore();
  const key = idempotencyStoreKey(req, idem);
  const begin = store.begin(key);

  if (begin.kind === 'stored') {
    sendReplay(res, begin.outcome);
    return;
  }
  if (begin.kind === 'pressure') {
    res.status(503).json({
      error: 'This node cannot admit a new idempotent request right now. Retry shortly.',
      code: 'IDEMPOTENCY_PRESSURE',
    });
    return;
  }
  if (begin.kind === 'in_flight') {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      res.status(409).json({
        error: 'A request with this idempotency key is still in progress.',
        code: 'IDEMPOTENCY_IN_PROGRESS',
      });
    }, 10_000);
    void begin.wait.then((outcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (outcome) {
        sendReplay(res, outcome);
      } else {
        res.status(409).json({
          error: 'The first request with this idempotency key did not complete. Retry it.',
          code: 'IDEMPOTENCY_IN_PROGRESS',
        });
      }
    });
    return;
  }

  const chunks: Buffer[] = [];
  let captured = 0;
  let overflow = false;
  const append = (chunk: unknown): void => {
    if (overflow || chunk === undefined || chunk === null || typeof chunk === 'function') return;
    const buffer = Buffer.isBuffer(chunk)
      ? chunk
      : Buffer.from(typeof chunk === 'string' ? chunk : String(chunk));
    if (captured + buffer.length > OPERATOR_IDEMPOTENCY_BODY_LIMIT_BYTES) {
      overflow = true;
      chunks.length = 0;
      return;
    }
    chunks.push(buffer);
    captured += buffer.length;
  };

  const originalWrite = res.write.bind(res) as typeof res.write;
  const originalEnd = res.end.bind(res) as typeof res.end;
  res.write = ((chunk: unknown, ...rest: unknown[]) => {
    append(chunk);
    return (originalWrite as (...args: unknown[]) => boolean)(chunk, ...rest);
  }) as typeof res.write;
  res.end = ((chunk?: unknown, ...rest: unknown[]) => {
    append(chunk);
    return (originalEnd as (...args: unknown[]) => Response)(chunk, ...rest);
  }) as typeof res.end;

  res.on('finish', () => {
    const contentType = res.getHeader('content-type');
    const contentEncoding = res.getHeader('content-encoding');
    store.complete(key, {
      status: res.statusCode,
      contentType: typeof contentType === 'string' ? contentType : null,
      contentEncoding: typeof contentEncoding === 'string' ? contentEncoding : null,
      body: overflow ? null : Buffer.concat(chunks),
    });
  });
  res.on('close', () => {
    if (!res.writableFinished) store.abandon(key);
  });

  next();
};
