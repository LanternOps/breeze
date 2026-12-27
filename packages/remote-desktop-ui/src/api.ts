/**
 * Simple fetch wrapper with Bearer token auth for Breeze API
 */

function joinPaths(basePath: string, path: string): string {
  const base = basePath.endsWith('/') ? basePath.slice(0, -1) : basePath;
  const extra = path.startsWith('/') ? path : `/${path}`;
  if (base === '' || base === '/') return extra;
  return `${base}${extra}`;
}

function buildApiUrl(apiUrl: string, path: string): string {
  const u = new URL(apiUrl);
  u.pathname = joinPaths(u.pathname, path);
  u.search = '';
  u.hash = '';
  return u.toString();
}

// `/i/<slot>`, the prefix an API process answers with when the agent's socket is on another one.
const SLOT_URL = /^\/i\/[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/;

/** The api url under the slot, or `apiUrl` itself when `slotUrl` is absent or not a slot. */
export function slotApiUrl(apiUrl: string, slotUrl: unknown): string {
  if (typeof slotUrl !== 'string' || !SLOT_URL.test(slotUrl)) return apiUrl;
  return buildApiUrl(apiUrl, slotUrl);
}

/**
 * Send a request; when the API says the agent is on another process, send the
 * same request once under the slot it names. Returns the answer and the api
 * url that produced it.
 */
export async function fetchFromAgentOwner(
  apiUrl: string,
  send: (apiUrl: string) => Promise<Response>,
): Promise<{ response: Response; apiUrl: string }> {
  const response = await send(apiUrl);
  if (response.status !== 409) return { response, apiUrl };
  let body: unknown;
  try {
    body = await response.clone().json();
  } catch {
    return { response, apiUrl };
  }
  const { code, slotUrl } = (body ?? {}) as { code?: unknown; slotUrl?: unknown };
  if (code !== 'AGENT_ON_OTHER_SLOT') return { response, apiUrl };
  const slotted = slotApiUrl(apiUrl, slotUrl);
  if (slotted === apiUrl) return { response, apiUrl };
  return { response: await send(slotted), apiUrl: slotted };
}

export async function apiFetch(
  apiUrl: string,
  path: string,
  token: string,
  options: RequestInit = {}
): Promise<Response> {
  const url = buildApiUrl(apiUrl, path);
  return fetch(url, {
    ...options,
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${token}`,
      ...options.headers,
    },
  });
}

/**
 * Create a desktop session via the API
 */
export async function createDesktopSession(
  apiUrl: string,
  token: string,
  deviceId: string
): Promise<{ id: string } | null> {
  const resp = await apiFetch(apiUrl, '/api/v1/remote/sessions', token, {
    method: 'POST',
    body: JSON.stringify({
      deviceId,
      type: 'desktop',
    }),
  });

  if (!resp.ok) return null;
  return resp.json();
}

export async function exchangeDesktopConnectCode(
  apiUrl: string,
  sessionId: string,
  code: string
): Promise<{
  accessToken: string;
  expiresInSeconds: number;
  hostname?: string | null;
  osType?: string | null;
  /**
   * Hidden features the server previews. Absent on an older API, which the viewer treats as none.
   * The display picker does not depend on it (#15033).
   */
  previewFeatures?: string[];
} | null> {
  const resp = await fetch(buildApiUrl(apiUrl, '/api/v1/desktop-ws/connect/exchange'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sessionId, code }),
  });

  if (!resp.ok) return null;
  const body = await resp.json();
  // Normalise: an older API omits the field and a malformed one must not leak a non-array to callers.
  const previewFeatures: string[] = Array.isArray(body?.previewFeatures)
    ? body.previewFeatures.filter((k: unknown): k is string => typeof k === 'string')
    : [];
  return { ...body, previewFeatures };
}

export async function exchangeVncConnectCode(
  apiUrl: string,
  code: string,
): Promise<{ accessToken: string; expiresInSeconds: number; tunnelId: string; wsUrl: string; deviceId: string } | null> {
  try {
    const res = await fetch(buildApiUrl(apiUrl, `/api/v1/vnc-exchange/${encodeURIComponent(code)}`), {
      method: 'POST',
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

export async function createDesktopWsTicket(
  apiUrl: string,
  token: string,
  sessionId: string
): Promise<{ ticket: string; apiUrl: string } | null> {
  const resp = await apiFetch(
    apiUrl,
    `/api/v1/desktop-ws/${sessionId}/viewer/ws-ticket`,
    token,
    { method: 'POST' }
  );

  if (!resp.ok) return null;
  const body = await resp.json() as { ticket?: string; slotUrl?: unknown };
  if (typeof body.ticket !== 'string') return null;
  return { ticket: body.ticket, apiUrl: slotApiUrl(apiUrl, body.slotUrl) };
}

export type EndDesktopSessionResult = 'ended' | 'already_ended' | 'failed';

/** How long a hang-up waits for End before closing anyway. */
export const END_DESKTOP_SESSION_TIMEOUT_MS = 2000;

/**
 * #11931: tell the API the technician hung up, so the session history records
 * `operator_ended` and not the `peer_disconnected` the agent's peer-drop report
 * would write. Viewer-token route: the viewer holds no user session, so it
 * cannot call `POST /remote/sessions/:id/end`.
 *
 * Best effort and bounded. It never throws, and it gives up after `timeoutMs`,
 * so a slow or unreachable API never holds the hang-up or the window close;
 * the session then still ends, as `peer_disconnected`. A 400 means another
 * writer ended it first, which is also done.
 *
 * `keepalive` lets the request outlive the page that sends it.
 */
export async function endDesktopSession(
  apiUrl: string,
  token: string,
  sessionId: string,
  timeoutMs: number = END_DESKTOP_SESSION_TIMEOUT_MS,
  { keepalive = false }: { keepalive?: boolean } = {},
): Promise<EndDesktopSessionResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const resp = await apiFetch(
      apiUrl,
      `/api/v1/desktop-ws/${encodeURIComponent(sessionId)}/viewer/end`,
      token,
      { method: 'POST', signal: controller.signal, ...(keepalive ? { keepalive } : {}) },
    );
    if (resp.ok) return 'ended';
    if (resp.status === 400) return 'already_ended';
    console.warn(`End session request was refused (HTTP ${resp.status}); the session will end when the connection closes.`);
    return 'failed';
  } catch (err) {
    console.warn('End session request failed; the session will end when the connection closes:', err);
    return 'failed';
  } finally {
    clearTimeout(timer);
  }
}
