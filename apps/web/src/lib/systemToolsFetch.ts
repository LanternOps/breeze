import { fetchWithAuth } from '@/stores/auth';

/**
 * A `/system-tools` route waits up to 30 seconds for the device and then says
 * itself that it did not answer. The page waits longer than that, so that the
 * server's words reach the user and not a timeout of the browser.
 */
export const SYSTEM_TOOLS_TIMEOUT_MS = 45_000;

/** `fetchWithAuth` for `/system-tools`. A caller with a signal of its own keeps it. */
export async function fetchSystemTools(url: string, init: RequestInit = {}): Promise<Response> {
  if (init.signal) return fetchWithAuth(url, init);
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(new DOMException(`Request timed out after ${SYSTEM_TOOLS_TIMEOUT_MS / 1000}s`, 'TimeoutError')),
    SYSTEM_TOOLS_TIMEOUT_MS,
  );
  try {
    return await fetchWithAuth(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}
