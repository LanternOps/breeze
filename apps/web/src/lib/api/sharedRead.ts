import { fetchWithAuth } from '../../stores/auth';
import { registerLogoutHook } from '../../stores/logoutHooks';

/**
 * One read for everyone who asks the same thing at the same time, as
 * `partnersMe.ts` does for `GET /orgs/partners/me`.
 *
 * In-flight sharing only: once a read ends, with an answer or without, the next
 * question starts a new one. `key` is the address with everything that the
 * answer depends on, so that two organizations never share. A sign-out drops
 * what is under way: the next person asks for themselves.
 */
const underWay = new Map<string, Promise<unknown>>();
registerLogoutHook(() => underWay.clear());

export function sharedRead<T>(key: string, read: () => Promise<T>): Promise<T> {
  const running = underWay.get(key);
  if (running) return running as Promise<T>;
  const mine = (async () => read())();
  underWay.set(key, mine);
  const clear = () => { if (underWay.get(key) === mine) underWay.delete(key); };
  mine.then(clear, clear);
  return mine;
}

/** `GET /partner/me`. The parsed body, never the `Response`: a body can be read only once. */
export function getPartnerMe(): Promise<{ ok: boolean; status: number; data: unknown }> {
  return sharedRead('/partner/me', async () => {
    const response = await fetchWithAuth('/partner/me');
    const data: unknown = response.ok ? await response.json().catch(() => null) : null;
    return { ok: response.ok, status: response.status, data };
  });
}
