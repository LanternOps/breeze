/**
 * What the API answers a viewer token, for tests of the native viewer. Status,
 * `error` text and body are those of the routes, so a test cannot rest on an
 * answer that the real API never gives:
 *
 * - `/vnc-viewer/*` and `/tunnels/*`: `apps/api/src/routes/tunnels.ts`
 * - `/desktop-ws/:id/viewer/*`: `apps/api/src/routes/desktopWs.ts`
 */
export type Reply = { status?: number; body?: unknown };

const refused = (status: number, error: string): Reply => ({ status, body: { error } });

/** `/tunnels/*` takes a user's access token. A viewer token gets this on every call (#14393). */
export const TUNNELS_REFUSED = refused(401, 'Invalid or expired token');

export const GRANT_WEBRTC = {
  body: { sessionId: 'desk-2', accessToken: 'desk-2-token', expiresInSeconds: 7200 },
};
export const GRANT_VNC = {
  body: {
    tunnelId: 'tun-2',
    wsUrl: 'wss://api.example.test/api/v1/tunnel-ws/tun-2/ws?ticket=t2',
    accessToken: 'tun-2-token',
    expiresInSeconds: 7200,
    clipboard: { hostToViewer: false, viewerToHost: false },
  },
};
export const VNC_EXCHANGE = {
  accessToken: 'vnc-token',
  expiresInSeconds: 7200,
  tunnelId: 'tun-1',
  wsUrl: 'wss://api.example.test/api/v1/tunnel-ws/tun-1/ws?ticket=t1',
  deviceId: 'd1',
  clipboard: { hostToViewer: false, viewerToHost: false },
};

export const UPGRADE_CLOSED = refused(401, 'Session closed');
export const UPGRADE_FAILED = refused(500, 'Failed to create desktop session');
export const DOWNGRADE_FAILED = refused(500, 'Failed to create tunnel');
export const DOWNGRADE_POLICY = refused(403, 'VNC relay is disabled by configuration policy');
export const AGENT_NOT_CONNECTED = refused(400, 'Agent is not connected');

/** Any `/desktop-ws/:id/viewer/*` route once the session is over. */
export const SESSION_ENDED = refused(401, 'Session ended');
export const DEVICE_OFFLINE = refused(503, 'Device is not online');
export const ICE_SERVERS = { body: { iceServers: [] } };

export function desktopAccess(mode: 'user_session' | 'login_window'): Reply {
  return { body: { desktopAccess: { mode }, lastUser: mode === 'user_session' ? 'olive' : null } };
}

/**
 * GET /viewer/session. An ended row is readable only when it failed, or when it
 * was denied or disconnected with a reason; any other ended session is a 401.
 */
export function sessionRow(status: 'active' | 'failed' | 'denied' | 'disconnected', errorMessage: string | null = null): Reply {
  return {
    body: {
      id: 'session', status, terminationPhase: status === 'disconnected' ? 'pending' : 'none',
      webrtcAnswer: null, agentIceCandidates: [], errorMessage, promptMode: 'off', answerTimeoutMs: 15_000,
      startedAt: null, endedAt: null,
    },
  };
}

/** The answers of a session with nothing wrong. A test overrides the ones it is about. */
export const DEFAULT_ROUTES: Record<string, Reply> = {
  'viewer/ice-servers': ICE_SERVERS,
  'viewer/session': sessionRow('active'),
  'viewer/lease/renew': { body: { status: 'renewed', renewEverySec: 25, graceSec: 90 } },
  'vnc-viewer/desktop-access': desktopAccess('login_window'),
  '/tunnels': TUNNELS_REFUSED,
};
