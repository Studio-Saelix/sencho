import type { Duplex } from 'stream';
import type { IncomingMessage } from 'http';
import type { Request, Response } from 'express';
import { DatabaseService } from './DatabaseService';

/**
 * Live connections opened with a user session, keyed by the session id (sid).
 *
 * Authentication on a WebSocket or a server-sent event stream happens once,
 * when it opens. Signing out ends the session in the database, and this
 * registry is how the same sign out also ends the streams that session already
 * holds open, and a connection registered after its session ended is closed
 * at once. Entries are removed when their connection closes, so the map holds
 * only open connections. Per process; sessions never cross instances.
 */
export class SessionConnectionRegistry {
  private static instance: SessionConnectionRegistry | undefined;
  private readonly bySid = new Map<string, Set<() => void>>();

  public static getInstance(): SessionConnectionRegistry {
    if (!SessionConnectionRegistry.instance) SessionConnectionRegistry.instance = new SessionConnectionRegistry();
    return SessionConnectionRegistry.instance;
  }

  /** Register a closer under `sid`. Returns the function that removes it. */
  public register(sid: string, close: () => void): () => void {
    let closers = this.bySid.get(sid);
    if (!closers) {
      closers = new Set();
      this.bySid.set(sid, closers);
    }
    closers.add(close);
    return () => {
      const current = this.bySid.get(sid);
      if (!current) return;
      current.delete(close);
      if (current.size === 0) this.bySid.delete(sid);
    };
  }

  /** Close every connection registered under `sid`. Returns how many were closed. */
  public closeSession(sid: string): number {
    const closers = this.bySid.get(sid);
    if (!closers) return 0;
    this.bySid.delete(sid);
    let closed = 0;
    for (const close of closers) {
      try {
        close();
        closed += 1;
      } catch (err) {
        console.error('[Auth] Failed to close a connection of a revoked session:', err instanceof Error ? err.message : String(err));
      }
    }
    return closed;
  }

  /** Number of open connections under `sid`. */
  public count(sid: string): number {
    return this.bySid.get(sid)?.size ?? 0;
  }
}

/**
 * True when the session row is still usable. Checked after registering, so a
 * sign out that ran between authentication and registration (a remote stream
 * registers only when the node's headers arrive) cannot leave a connection
 * open under a session that is already over.
 */
export function sessionStillActive(sid: string): boolean {
  try {
    const row = DatabaseService.getInstance().getUserSession(sid);
    return row !== undefined && row.revoked_at === null && row.expires_at >= Date.now();
  } catch (err) {
    // Fail closed: a connection whose session cannot be read is not kept.
    console.error('[Auth] Could not read a session while tracking its connection:', err instanceof Error ? err.message : String(err));
    return false;
  }
}

/**
 * Tie a raw upgrade socket to its session: signing out destroys it. Destroying
 * the socket ends any handler built on it, local or bridged to a remote node.
 * `justResolved` is for a caller that resolved the session in the same
 * synchronous step, where the session cannot have ended in between, so the
 * row is not read a second time.
 */
export function trackSessionSocket(sid: string, socket: Duplex, opts: { justResolved?: boolean } = {}): void {
  if (socket.destroyed) return;
  const close = (): void => { socket.destroy(); };
  const unregister = SessionConnectionRegistry.getInstance().register(sid, close);
  socket.once('close', unregister);
  if (!opts.justResolved && !sessionStillActive(sid)) close();
}

/**
 * Tie a long-lived HTTP response (a server-sent event stream) to the session
 * that authenticated its request. A request without a session (API token,
 * node credential) is not tracked. `upstream`, when given, is the remote leg
 * of a proxied stream and is closed with it.
 */
export function trackSessionStream(req: Request, res: Response, upstream?: IncomingMessage): void {
  const sid = req.sessionId;
  if (!sid || res.writableEnded || res.destroyed) return;
  const close = (): void => {
    upstream?.destroy();
    res.destroy();
  };
  const unregister = SessionConnectionRegistry.getInstance().register(sid, close);
  res.once('close', unregister);
  if (!sessionStillActive(sid)) close();
}
