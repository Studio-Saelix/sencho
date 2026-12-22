import type { IncomingMessage } from 'http';
import type { Duplex } from 'stream';
import type { WebSocket, WebSocketServer } from 'ws';
import { isDebugEnabled } from '../utils/debug';
import { getErrorMessage } from '../utils/errors';
import { sanitizeForLog } from '../utils/safeLog';

/**
 * Complete a WebSocket handshake and hand the accepted socket to `onOpen`.
 *
 * Every upgrade this server accepts goes through here, so the WebSocket has an
 * `error` listener from the start whichever handler owns it. The listener has
 * nothing to clean up: ws closes the connection itself, and the `close` event
 * that follows is what releases whatever the handler attached to it.
 */
export function acceptUpgrade(
  wss: WebSocketServer,
  req: IncomingMessage,
  socket: Duplex,
  head: Buffer,
  onOpen: (ws: WebSocket) => void,
): void {
  wss.handleUpgrade(req, socket, head, (ws) => {
    ws.on('error', (err) => {
      if (isDebugEnabled()) console.debug('[WS:diag] WebSocket error:', sanitizeForLog(getErrorMessage(err, 'unknown')));
    });
    onOpen(ws);
  });
}
