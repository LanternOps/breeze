import { fetchWithAuth, type FetchWithAuthOptions } from '@/stores/auth';

/**
 * A `/system-tools` route waits up to 30 seconds for the device and then says
 * itself that it did not answer. The page waits longer than that, so that the
 * server's words reach the user and not a timeout of the browser.
 */
export const SYSTEM_TOOLS_TIMEOUT_MS = 45_000;

/** For a route that gives the device longer than that, or the same time again for each item of a list. */
export const systemToolsTimeoutMs = (serverSeconds: number, items = 1): number => (serverSeconds * Math.max(1, items) + 15) * 1000;

/** `fetchWithAuth` for `/system-tools`. A caller with a signal of its own keeps it. */
export async function fetchSystemTools(url: string, init: FetchWithAuthOptions = {}, timeoutMs = SYSTEM_TOOLS_TIMEOUT_MS): Promise<Response> {
  if (init.signal) return fetchWithAuth(url, init);
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(new DOMException(`Request timed out after ${timeoutMs / 1000}s`, 'TimeoutError')),
    timeoutMs,
  );
  try {
    return await fetchWithAuth(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}
