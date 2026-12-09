import { OPERATOR_ASSERTION_SKEW_SECONDS, OPERATOR_ASSERTION_TTL_SECONDS } from './types';

/**
 * Atomic, TTL-bounded replay store for assertion ids.
 *
 * The bound is time, not an entry count that evicts: when the map is full of
 * live entries the store refuses the new assertion instead of dropping one that
 * could still be replayed. `consume` is synchronous, so a single Node process
 * cannot interleave two consumptions of the same id.
 */
export class OperatorJtiStore {
  private entries = new Map<string, number>();
  private nextSweepAt = 0;

  constructor(
    private readonly maxEntries = 50_000,
    private readonly ttlMs = (OPERATOR_ASSERTION_TTL_SECONDS + OPERATOR_ASSERTION_SKEW_SECONDS) * 1000,
  ) {}

  public get size(): number {
    return this.entries.size;
  }

  private sweep(now: number, force = false): void {
    if (!force && now < this.nextSweepAt) return;
    this.nextSweepAt = now + 1_000;
    for (const [jti, expiresAt] of this.entries) {
      if (expiresAt <= now) this.entries.delete(jti);
    }
  }

  /**
   * Consume an id.
   *
   * `ok` admits the request, `replay` refuses a second use, `pressure` refuses
   * because the live set is full. The caller must distinguish the last two: a
   * replay is 403, pressure is a temporary refusal, and neither falls through.
   */
  public consume(jti: string, nowMs = Date.now()): 'ok' | 'replay' | 'pressure' {
    this.sweep(nowMs);
    const existing = this.entries.get(jti);
    if (existing !== undefined && existing > nowMs) return 'replay';
    if (existing !== undefined) this.entries.delete(jti);
    if (this.entries.size >= this.maxEntries) {
      // At the bound, look for expired entries now rather than waiting for the
      // next periodic sweep. Still no eviction of a live id.
      this.sweep(nowMs, true);
      if (this.entries.size >= this.maxEntries) return 'pressure';
    }
    this.entries.set(jti, nowMs + this.ttlMs);
    return 'ok';
  }

  /** Test-only: clear every id. */
  public reset(): void {
    this.entries.clear();
    this.nextSweepAt = 0;
  }
}

let singleton: OperatorJtiStore | null = null;

/** The process-wide replay store a node uses for inbound assertions. */
export function getOperatorJtiStore(): OperatorJtiStore {
  if (!singleton) singleton = new OperatorJtiStore();
  return singleton;
}

/** Test-only: replace the process-wide store. */
export function resetOperatorJtiStoreForTest(): void {
  singleton = null;
}
