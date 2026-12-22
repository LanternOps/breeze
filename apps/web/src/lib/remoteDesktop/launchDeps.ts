import { exchangeDesktopConnectCode } from '@breeze/remote-desktop-ui';
import { fetchWithAuth } from '@/stores/auth';
import { LaunchStepError, type LaunchDeps } from './launchTransaction';

/** The exchange is a plain request, so nothing else limits how long it may take. */
export const EXCHANGE_TIMEOUT_MS = 30_000;

/** An error code is words in one case, joined by underscores. A connect code is not. */
const ERROR_CODE = /^(?:[a-z]+(?:_[a-z]+)*|[A-Z]+(?:_[A-Z]+)*)$/;

async function post<T>(path: string, body?: object): Promise<T> {
  let response: Response;
  try {
    response = await fetchWithAuth(path, { method: 'POST', ...(body ? { body: JSON.stringify(body) } : {}) });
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

/** The launch steps against the real API. Create, mint and End use the dashboard login; the exchange does not. */
export function createLaunchDeps(): LaunchDeps {
  // The same address the native viewer gets in its deep link.
  const apiUrl = import.meta.env.PUBLIC_API_URL || window.location.origin;
  return {
    apiUrl,
    createSession: (deviceId) => post('/remote/sessions', { deviceId, type: 'desktop' }),
    mintCode: (sessionId) => post(`/remote/sessions/${encodeURIComponent(sessionId)}/desktop-connect-code`),

    // Never fetchWithAuth: after a 401 it refreshes the login and sends the
    // request again, and this code is already used up by then.
    async exchange(sessionId, code) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const answer = await Promise.race([
          exchangeDesktopConnectCode(apiUrl, sessionId, code),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new LaunchStepError('unreachable')), EXCHANGE_TIMEOUT_MS);
          }),
        ]);
        if (!answer) throw new LaunchStepError('refused');
        return answer;
      } catch (error) {
        if (error instanceof LaunchStepError) throw error;
        throw new LaunchStepError(error instanceof SyntaxError ? 'bad-answer' : 'unreachable');
      } finally {
        clearTimeout(timer);
      }
    },

    async endSession(sessionId) {
      const response = await fetchWithAuth(`/remote/sessions/${encodeURIComponent(sessionId)}/end`, {
        method: 'POST',
        // The page may be going away.
        keepalive: true,
      });
      // 400: something else ended it first.
      if (!response.ok && response.status !== 400) throw new LaunchStepError('refused', response.status);
    },
  };
}
