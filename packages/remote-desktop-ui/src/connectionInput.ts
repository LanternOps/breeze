import type { ConnectionParams } from './protocol';
import type { AuthenticatedConnectionParams } from './webrtc';

/** How the remote desktop component gets its session. */
export type ConnectionInput =
  /** A deep link: the component exchanges the connect code itself (native viewer). */
  | { kind: 'deepLink'; params: ConnectionParams }
  /** The page already exchanged the code: the component connects directly. */
  | {
      kind: 'authorized';
      auth: AuthenticatedConnectionParams;
      deviceId: string;
      hostname?: string;
      /** The device's OS as the exchange reports it. Without it the remote OS is unknown. */
      osType?: string;
      targetSessionId?: number;
    };

/** An `authorized` connection in the shape the component works with. */
export interface AuthorizedTarget {
  mode: 'desktop';
  sessionId: string;
  apiUrl: string;
  deviceId: string;
  targetSessionId?: number;
  hostname?: string;
  auth: AuthenticatedConnectionParams;
}

export type SessionTarget = ConnectionParams | AuthorizedTarget;

/**
 * The session a `connection` prop names, with a stable identity: effects depend
 * on it, and a page may well pass a new `connection` object on every render.
 * Returns `previous` when it names the same session. A deep link keeps the
 * identity of its `params`, as when that object was the prop itself. A changed
 * hostname or OS type does not count as another session.
 */
export function sessionTargetOf(connection: ConnectionInput, previous: SessionTarget | null): SessionTarget {
  if (connection.kind === 'deepLink') return connection.params;
  const { auth, deviceId, hostname, targetSessionId } = connection;
  if (
    previous && 'auth' in previous
    && previous.auth.sessionId === auth.sessionId
    && previous.auth.apiUrl === auth.apiUrl
    && previous.auth.accessToken === auth.accessToken
    && previous.deviceId === deviceId
    && previous.targetSessionId === targetSessionId
  ) return previous;
  return {
    mode: 'desktop', sessionId: auth.sessionId, apiUrl: auth.apiUrl, deviceId, targetSessionId, hostname,
    auth: { ...auth, deviceId },
  };
}
