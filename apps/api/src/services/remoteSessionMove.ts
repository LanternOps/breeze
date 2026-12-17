/**
 * What a viewer is told when the agent of its session moves (#13656 W3b).
 *
 * A remote session lives on the API process that holds the agent's socket. When
 * that socket ends (closed, failed, superseded or replaced), the sessions bound
 * to it end too, and the client starts a new one: a fresh session, ticket and
 * slot URL through the same routes and checks. Nothing of the old session is
 * accepted again, and nothing is handed over.
 *
 * Only with BREEZE_API_SLOTS set. With no slots a session outlives a reconnect
 * of its agent, as it always did, and nothing here is ever sent.
 *
 * The contract:
 *   - WebSockets (terminal, desktop fallback, tunnel): the error frame
 *     {@link AGENT_MOVED_FRAME}, then close {@link AGENT_MOVED_CLOSE_CODE} with
 *     reason {@link AGENT_MOVED_REASON}. It is retryable: start a new session,
 *     after a wait (apps/web/src/lib/agentMoved.ts has the web console's).
 *   - A proxied page (tunnel HTTP) has no socket. Its tunnel row ends as
 *     `disconnected` with `errorMessage` {@link AGENT_MOVED_REASON}, which the
 *     page around it reads with its ordinary poll, and a request to the old
 *     process answers 409.
 *   - Rows: terminal and desktop end `disconnected` / `connection_lost`. Tunnels
 *     end `disconnected`, as on any agent disconnect.
 *   - Live WebRTC sessions are left alone: their media does not pass through
 *     the API.
 * The desktop viewer app shows the frame's message and does not start over by
 * itself: its token is good for the one session it was made for.
 */
import type { WSContext } from 'hono/ws';

/** Next to 4042, which a superseded agent socket is closed with (routes/agentWs.ts). */
export const AGENT_MOVED_CLOSE_CODE = 4043;
export const AGENT_MOVED_REASON = 'agent_moved';
export const AGENT_MOVED_FRAME = {
  type: 'error',
  code: 'AGENT_MOVED',
  retryable: true,
  // The socket ended; whether the device is back already is not known here.
  message: 'The connection to the device was interrupted and this session ended. Start the session again from Breeze.',
} as const;

/** Tell a viewer, then close its socket. Never throws: the socket may be gone already. */
export function closeViewerForMove(ws: WSContext): void {
  try {
    ws.send(JSON.stringify(AGENT_MOVED_FRAME));
  } catch {
    // The close below still says it.
  }
  try {
    ws.close(AGENT_MOVED_CLOSE_CODE, AGENT_MOVED_REASON);
  } catch {
    // Already closed.
  }
}
