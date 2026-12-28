import { fetchWithAuth } from '../stores/auth';
import { i18n } from './i18n';
import type { MoveOrgResource } from './moveOrgResource';
import { runAction } from './runAction';

export interface DeviceMoveSsoProvider { id: string; name: string }

const BASE = '/sso/step-up/device-move';
const TIMEOUT_MS = 5 * 60 * 1000;

function message(key: string): string {
  return i18n.t(/* i18n-dynamic */ `devices:moveDeviceOrgDialog.${key}`);
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export async function discoverDeviceMoveSsoProviders(): Promise<DeviceMoveSsoProvider[]> {
  const response = await fetchWithAuth(`${BASE}/options`);
  if (!response.ok) throw new Error(message('ssoUnavailable'));
  const data: unknown = await response.json();
  if (!record(data) || !Array.isArray(data.providers)) throw new Error(message('ssoUnavailable'));
  return data.providers.map((provider: unknown) => {
    if (!record(provider) || typeof provider.id !== 'string' || typeof provider.name !== 'string') {
      throw new Error(message('ssoUnavailable'));
    }
    return { id: provider.id, name: provider.name };
  });
}

function pause(signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const abort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', abort);
      resolve();
    }, 1500);
    signal.addEventListener('abort', abort, { once: true });
  });
}

/** Open synchronously from the click; the original dialog keeps the exact move. */
export async function mintDeviceMoveSsoGrant(opts: {
  providerId: string;
  resource: MoveOrgResource;
  signal: AbortSignal;
}): Promise<string> {
  opts.signal.throwIfAborted();
  const popup = window.open('about:blank', '_blank', 'popup,width=560,height=760');
  if (!popup) throw new Error(message('ssoPopupBlocked'));
  popup.opener = null;
  const close = () => popup.close();
  opts.signal.addEventListener('abort', close, { once: true });
  const timeout = AbortSignal.timeout(TIMEOUT_MS);
  const signal = AbortSignal.any([opts.signal, timeout]);
  const deadline = Date.now() + TIMEOUT_MS;
  try {
    const start = await runAction<{ authUrl: string; requestId: string }>({
      request: () => fetchWithAuth(`${BASE}/start`, {
        method: 'POST',
        body: JSON.stringify({ providerId: opts.providerId, resource: opts.resource }),
        signal,
      }),
      errorFallback: message('ssoUnavailable'),
      suppressErrorToast: () => opts.signal.aborted || timeout.aborted,
      parseSuccess: (data) => {
        if (!record(data) || typeof data.authUrl !== 'string' || typeof data.requestId !== 'string') {
          throw new Error(message('ssoUnavailable'));
        }
        const url = new URL(data.authUrl);
        if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error(message('ssoUnavailable'));
        return { authUrl: url.href, requestId: data.requestId };
      },
    });
    signal.throwIfAborted();
    if (popup.closed) throw new Error(message('ssoCancelled'));
    popup.location.href = start.authUrl;
    while (Date.now() < deadline) {
      signal.throwIfAborted();
      const response = await fetchWithAuth(`${BASE}/result/${encodeURIComponent(start.requestId)}`, {
        signal,
      });
      signal.throwIfAborted();
      const data: unknown = await response.json().catch(() => null);
      if (response.status === 200 && record(data) && typeof data.stepUpGrantId === 'string' && data.stepUpGrantId) {
        return data.stepUpGrantId;
      }
      if (response.status === 410) throw new Error(message('ssoExpired'));
      if (response.status === 429 || (response.status === 503
        && (!record(data) || data.code !== 'SSO_DEVICE_MOVE_VERIFICATION_FAILED'))) {
        await pause(signal);
        continue;
      }
      if (response.status !== 202 || !record(data) || data.status !== 'pending') {
        throw new Error(message('ssoFailed'));
      }
      // An IdP's COOP header can report this WindowProxy as closed while its
      // window is still open. After navigation, only the server or Cancel
      // decides the outcome.
      await pause(signal);
    }
    throw new Error(message('ssoExpired'));
  } catch (error) {
    if (opts.signal.aborted) throw opts.signal.reason;
    if (timeout.aborted || Date.now() >= deadline) throw new Error(message('ssoExpired'));
    throw error;
  } finally {
    opts.signal.removeEventListener('abort', close);
    popup.close();
  }
}
