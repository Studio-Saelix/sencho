import type { IncomingMessage } from 'http';
import type { Duplex } from 'stream';
import type { WebSocket, WebSocketServer } from 'ws';
import { logWsError } from '../utils/wsErrorLog';

/**
 * Complete a WebSocket handshake and hand the accepted socket to `onOpen`.
 *
 * The upgrade handlers in this folder accept through here, so the WebSocket has
 * an `error` listener from the start whichever handler owns it. The listener
 * only logs: ws closes the connection itself, and each handler releases what it
 * holds on `close`.
 */
export function acceptUpgrade(
  wss: WebSocketServer,
  req: IncomingMessage,
  socket: Duplex,
  head: Buffer,
  onOpen: (ws: WebSocket) => void,
): void {
  wss.handleUpgrade(req, socket, head, (ws) => {
    ws.on('error', (err) => logWsError('WS', err));
    onOpen(ws);
  });
}
