import httpProxy from 'http-proxy';
import type { ClientRequest, IncomingMessage } from 'http';
import type { Duplex } from 'stream';

/**
 * Single process-wide http-proxy instance used to forward WebSocket upgrades
 * to remote Sencho nodes. Shared between the HTTP proxy middleware (for any
 * stray WS->HTTP fallbacks) and the WebSocket upgrade handler.
 *
 * changeOrigin rewrites the Host header to the target, which is required by
 * most reverse-proxy deployments. Errors are logged and the socket destroyed;
 * an unhandled 'error' on this instance would crash the Node event loop.
 */
export const wsProxyServer = httpProxy.createProxyServer({ changeOrigin: true });

wsProxyServer.on('error', (err, _req, socket) => {
  console.error('[WS Proxy] Error:', err.message);
  try {
    (socket as { destroy?: () => void })?.destroy?.();
  } catch { /* ignore */ }
});

/** How long the client leg may take to flush after the node's leg closes. */
const BRIDGE_CLOSE_GRACE_MS = 1000;

/**
 * Tie the two legs of every bridged WebSocket together. http-proxy pipes the
 * client socket and the upstream socket into each other, but a destroyed
 * client socket (sign out closing the session's connections, a dropped
 * browser) neither ends nor destroys the upstream leg, which would stay open
 * on the remote node. Close each side when the other closes, and abort the
 * upstream request when the client goes away before the remote answers.
 */
export function bindBridgedSocketLifetimes(proxyReq: ClientRequest, socket: Duplex): void {
  const abortUpstream = (): void => { proxyReq.destroy(); };
  if (socket.destroyed) {
    abortUpstream();
    return;
  }
  socket.once('close', abortUpstream);
  proxyReq.once('upgrade', (_res: IncomingMessage, proxySocket: Duplex) => {
    socket.off('close', abortUpstream);
    if (socket.destroyed) {
      proxySocket.destroy();
      return;
    }
    socket.once('close', () => proxySocket.destroy());
    // Let the client side flush what the node already sent (its close frame,
    // the last terminal output) before the socket goes, then make sure it does.
    proxySocket.once('close', () => {
      if (socket.destroyed) return;
      socket.end();
      setTimeout(() => socket.destroy(), BRIDGE_CLOSE_GRACE_MS).unref();
    });
  });
}

wsProxyServer.on('proxyReqWs', (proxyReq, _req, socket) => bindBridgedSocketLifetimes(proxyReq, socket));
