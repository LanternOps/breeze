import { apiFetch, exchangeDesktopConnectCode } from '@breeze/remote-desktop-ui';
import { fetchWithAuth, useAuthStore } from '@/stores/auth';
import { LaunchStepError, warnNotEnded, type LaunchDeps } from './launchTransaction';

/** How long one step may take, its answer's body included. */
export const STEP_TIMEOUT_MS = 30_000;

/** An error code is words in one case, joined by underscores. A connect code is not. */
const ERROR_CODE = /^(?:[a-z]+(?:_[a-z]+)*|[A-Z]+(?:_[A-Z]+)*)$/;

async function post<T>(path: string, body?: object, signal?: AbortSignal): Promise<T> {
  let response: Response;
  try {
    response = await fetchWithAuth(path, { method: 'POST', signal, ...(body ? { body: JSON.stringify(body) } : {}) });
  } catch {
    throw new LaunchStepError('unreachable');
  }
  const answer: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    const code = (answer as { code?: unknown } | null)?.code;
    throw new LaunchStepError('refused', response.status, typeof code === 'string' && ERROR_CODE.test(code) ? code : undefined);
  }
  if (!answer || typeof answer !== 'object') throw new LaunchStepError('bad-answer');
  return answer as T;
}

/** Gives up after the limit. What still arrives later goes to `onLate`. */
function limited<T>(work: Promise<T>, onLate?: (late: T) => void): Promise<T> {
  return new Promise((resolve, reject) => {
    let expired = false;
    const timer = setTimeout(() => {
      expired = true;
      reject(new LaunchStepError('unreachable'));
    }, STEP_TIMEOUT_MS);
    work.then((value) => {
      clearTimeout(timer);
      if (expired) onLate?.(value);
      else resolve(value);
    }, (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

async function endSession(sessionId: string): Promise<void> {
  const send = (skipUnauthorizedRetry: boolean) => fetchWithAuth(`/remote/sessions/${encodeURIComponent(sessionId)}/end`, {
    method: 'POST',
    // The page may be going away.
    keepalive: true,
    skipUnauthorizedRetry,
  });
  let response = await send(true);
  // Refresh the login only while there is one: after a sign-out that would
  // report an expired session to someone who just left.
  if (response.status === 401 && useAuthStore.getState().isAuthenticated) response = await send(false);
  requireEnded(response);
}

function requireEnded(response: Response): void {
  // 400: something else ended it first.
  if (!response.ok && response.status !== 400) throw new LaunchStepError('refused', response.status);
}

/** The launch steps against the real API. Create, mint and End use the dashboard login; the exchange does not. */
export function createLaunchDeps(): LaunchDeps {
  // The same address the native viewer gets in its deep link.
  const apiUrl = import.meta.env.PUBLIC_API_URL || window.location.origin;
  return {
    apiUrl,
    createSession: (deviceId) => limited(
      // A signal that never fires replaces fetchWithAuth's own timeout, which
      // would cancel the request and lose the id of a session made meanwhile.
      post<{ id: string }>('/remote/sessions', { deviceId, type: 'desktop' }, new AbortController().signal),
      ({ id }) => { if (id) endSession(id).catch(warnNotEnded); },
    ),
    mintCode: (sessionId) => limited(post(`/remote/sessions/${encodeURIComponent(sessionId)}/desktop-connect-code`)),

    // Never fetchWithAuth: after a 401 it refreshes the login and sends the
    // request again, and this code is already used up by then.
    async exchange(sessionId, code) {
      try {
        const answer = await limited(exchangeDesktopConnectCode(apiUrl, sessionId, code));
        if (!answer) throw new LaunchStepError('refused');
        return answer;
      } catch (error) {
        if (error instanceof LaunchStepError) throw error;
        throw new LaunchStepError(error instanceof SyntaxError ? 'bad-answer' : 'unreachable');
      }
    },

    endSession,

    // Not the package's endDesktopSession, which logs the error it catches.
    async endWithViewerToken(sessionId, accessToken) {
      requireEnded(await apiFetch(
        apiUrl,
        `/api/v1/desktop-ws/${encodeURIComponent(sessionId)}/viewer/end`,
        accessToken,
        { method: 'POST', keepalive: true },
      ));
    },
  };
}
