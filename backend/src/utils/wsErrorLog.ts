import { isDebugEnabled } from './debug';
import { getErrorMessage } from './errors';
import { sanitizeForLog } from './safeLog';

/**
 * Log an `error` event of a WebSocket. A protocol error (ws codes them
 * `WS_ERR_*`) points at a faulty peer, so it is always visible; an ordinary
 * connection error is only of interest when debugging.
 */
export function logWsError(label: string, err: Error): void {
  const message = sanitizeForLog(getErrorMessage(err, 'unknown'));
  const code = (err as NodeJS.ErrnoException).code;
  if (code?.startsWith('WS_ERR_')) console.warn(`[${label}] WebSocket protocol error (${code}):`, message);
  else if (isDebugEnabled()) console.debug(`[${label}:diag] WebSocket error:`, message);
}
