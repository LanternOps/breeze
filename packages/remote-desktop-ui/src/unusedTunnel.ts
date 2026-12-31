// How long the socket may take to open, and the server to take the tunnel up.
const OPEN_LIMIT_MS = 10_000;
const ATTACH_LIMIT_MS = 3_000;

/**
 * #14990: ends a VNC tunnel that was granted and is not wanted any more.
 *
 * `DELETE /tunnels/:id` refuses the viewer's token, so this uses what the
 * viewer was given: it opens the tunnel's socket and closes it. The server
 * ends the tunnel, on the agent too, and its token when that socket closes.
 *
 * It ends only a tunnel it has taken up, which is after the socket opened, so
 * the close waits for the server's first message. Bounded and best effort: a
 * tunnel this cannot end is left to the agent's idle limit.
 */
export function endUnusedTunnel(wsUrl: string): void {
  let socket: WebSocket;
  try {
    socket = new WebSocket(wsUrl, ['binary']);
  } catch (err) {
    console.warn('Could not end an unused VNC tunnel:', err);
    return;
  }
  let timer: ReturnType<typeof setTimeout>;
  const end = () => {
    clearTimeout(timer);
    socket.removeEventListener('message', end);
    socket.close();
  };
  timer = setTimeout(end, OPEN_LIMIT_MS);
  socket.addEventListener('open', () => {
    clearTimeout(timer);
    timer = setTimeout(end, ATTACH_LIMIT_MS);
  });
  socket.addEventListener('message', end);
  socket.addEventListener('close', () => clearTimeout(timer));
}
