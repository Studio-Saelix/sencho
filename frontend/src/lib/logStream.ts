/**
 * The longest a node is given to find the containers. It looks every two
 * seconds, and a look can take several seconds on a slow disk.
 */
export const CONTAINER_LOOKUP_MS = 15_000;

// eslint-disable-next-line no-control-regex
const COLOR_REGEX = /\x1b\[[0-9;]*m/g;
// The node's own notices start with "[Sencho]"; every other line is a container's.
const CONTAINER_LINE_REGEX = /^(?!\[Sencho\])\S/m;

/** True when a message of a stack log stream holds a line from a container. */
export function hasContainerLine(data: unknown): boolean {
  return typeof data === 'string' && CONTAINER_LINE_REGEX.test(data.replace(COLOR_REGEX, ''));
}

/**
 * Close a log stream once its node has found the containers. A node on 0.99.0
 * leaves its log followers running when the stream closes while it is still
 * looking. Without a line from a container it closes after CONTAINER_LOOKUP_MS.
 */
export function closeOnceFound(ws: WebSocket): void {
  const close = () => {
    clearTimeout(timer);
    ws.close();
  };
  const timer = setTimeout(close, CONTAINER_LOOKUP_MS);
  ws.addEventListener('message', (event) => {
    if (hasContainerLine(event.data)) close();
  });
}
