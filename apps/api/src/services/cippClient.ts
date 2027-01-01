import { decryptForColumn, encryptSecret } from './secretCrypto';
import { safeFetch } from './urlSafety';

export type CippConnection = {
  base_url: string;
  client_id: string | null;
  client_secret_encrypted: string | null;
  tenant_id: string | null;
  api_scope: string | null;
  import_filter: unknown;
};

export function cippUrl(baseUrl: string, path: string): string {
  return `${baseUrl.replace(/\/$/, '')}${path}`;
}

export function tenantFilterOf(t: Record<string, unknown>): { domain: string; tenantId: string } {
  return {
    domain: String(t.defaultDomainName ?? t.initialDomainName ?? ''),
    tenantId: String(t.customerId ?? t.RowKey ?? ''),
  };
}

export function toIso(value: unknown): string | null {
  if (typeof value !== 'string' || !value) return null;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

export function rowsOf(res: unknown): Array<Record<string, unknown>> {
  return Array.isArray(res) ? (res as Array<Record<string, unknown>>) : [];
}

/** Parse a `Retry-After` header into milliseconds (seconds or HTTP-date). */
export function retryAfterMs(header: string | null): number | null {
  if (!header) return null;
  const seconds = Number(header);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  const date = Date.parse(header);
  if (!Number.isNaN(date)) {
    const wait = date - Date.now();
    if (wait >= 0) return wait;
  }
  return null;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Max waits on a 429 before giving up: 3 tries, capped at 30s total backoff. */
const MAX_429_RETRIES = 3;
const MAX_429_WAIT_MS = 30_000;

export async function fetchJson(url: string, token: string, signal?: AbortSignal, init?: { deadlineMs?: number }): Promise<unknown> {
  let waitMs = 1000;
  for (let attempt = 0; ; attempt++) {
    const res = await safeFetch(url, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' }, signal, deadlineMs: init?.deadlineMs });
    if (res.status === 429 && attempt < MAX_429_RETRIES) {
      const hinted = retryAfterMs(res.headers.get('retry-after'));
      const wait = Math.min(hinted ?? waitMs, MAX_429_WAIT_MS);
      await sleep(wait);
      waitMs = Math.min(waitMs * 2, MAX_429_WAIT_MS);
      continue;
    }
    if (!res.ok) throw new Error(`CIPP ${url} -> ${res.status}`);
    return res.json();
  }
}

/** Fetch a CIPP list, tolerating 500 (CIPP returns 500 on empty result sets for some tenants). */
export async function fetchCippList(
  conn: { base_url: string },
  path: string,
  token: string,
  signal?: AbortSignal,
): Promise<Array<Record<string, unknown>>> {
  try {
    return (await fetchJson(cippUrl(conn.base_url, path), token, signal)) as Array<Record<string, unknown>>;
  } catch (err) {
    if (err instanceof Error && err.message.includes(' -> 500')) return [];
    throw err;
  }
}

const tokenCache = new Map<string, { token: string; expiresAt: number }>();

export async function getCippToken(conn: CippConnection): Promise<string> {
  const cached = conn.tenant_id ? tokenCache.get(conn.tenant_id) : undefined;
  if (cached && Date.now() < cached.expiresAt - 60_000) return cached.token;
  let secret: string | null = null;
  if (conn.client_secret_encrypted) {
    try {
      secret = decryptForColumn('cipp_integrations', 'client_secret_encrypted', conn.client_secret_encrypted);
    } catch {
      // Rows written by the old ee/cipp extension were bound to the legacy
      // table name cipp_connections.client_secret_encrypted (v3 AAD).
      secret = decryptForColumn('cipp_connections', 'client_secret_encrypted', conn.client_secret_encrypted);
    }
  }
  // api_scope is always api://<client_id>/.default — derive it when the
  // stored row predates derivation (or was saved before this fix).
  const apiScope = conn.api_scope || (conn.client_id ? `api://${conn.client_id}/.default` : null);
  if (!conn.client_id || !conn.tenant_id || !apiScope || !secret) {
    throw new Error('cipp connection incomplete (client_id / tenant_id / api_scope / client_secret)');
  }
  const res = await safeFetch(`https://login.microsoftonline.com/${conn.tenant_id}/oauth2/v2.0/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: conn.client_id,
      client_secret: secret,
      scope: apiScope,
    }),
  });
  if (!res.ok) throw new Error(`cipp token request -> ${res.status}`);
  const body = (await res.json()) as { access_token: string; expires_in: number };
  if (conn.tenant_id) tokenCache.set(conn.tenant_id, { token: body.access_token, expiresAt: Date.now() + body.expires_in * 1000 });
  return body.access_token;
}

export function encryptCippSecret(value: string): string | null {
  return encryptSecret(value, { aad: 'cipp_integrations.client_secret_encrypted' }) ?? null;
}

/** Decrypt a CIPP secret sealed by encryptCippSecret (same AAD). */
export function decryptCippSecret(value: string | null): string | null {
  if (!value) return null;
  return decryptForColumn('cipp_integrations', 'client_secret_encrypted', value) ?? null;
}

export type UserImportFilter =
  | { preset: 'all-users-guests' | 'all-users-no-guests' | 'active-enabled-licensed' | 'enabled' | 'licensed' }
  | { mode: 'custom'; includeGuests: boolean; enabledOnly: boolean; licensedOnly: boolean; privilegedOnly: boolean; licensedOrPrivileged: boolean };

export function matchesUserImportFilter(
  filter: unknown,
  user: Record<string, unknown>,
  isPrivileged: boolean,
  isLicensed: boolean,
): boolean {
  const f = filter as UserImportFilter;
  const isGuest = String(user.userType ?? user.user_type ?? '') === 'Guest';
  const enabled = user.accountEnabled === true;
  if (f && typeof f === 'object' && 'preset' in f) {
    switch (f.preset) {
      case 'all-users-guests':
        return true;
      case 'all-users-no-guests':
        return !isGuest;
      case 'enabled':
        return enabled;
      case 'licensed':
        return isLicensed;
      case 'active-enabled-licensed':
        return enabled && isLicensed;
    }
  }
  if (f && typeof f === 'object' && 'mode' in f && f.mode === 'custom') {
    if (!f.includeGuests && isGuest) return false;
    if (f.enabledOnly && !enabled) return false;
    if (f.licensedOrPrivileged) return isLicensed || isPrivileged;
    if (f.licensedOnly && !isLicensed) return false;
    if (f.privilegedOnly && !isPrivileged) return false;
    return true;
  }
  // Legacy extension filter: { licensed: true, privileged: true }
  const legacy = filter as { licensed?: boolean; privileged?: boolean } | null;
  if (legacy && typeof legacy === 'object' && ('licensed' in legacy || 'privileged' in legacy)) {
    return Boolean((legacy.licensed && isLicensed) || (legacy.privileged && isPrivileged));
  }
  return true;
}
