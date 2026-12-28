import { z } from 'zod';
import {
  EdrProviderRequestError,
  type EdrErrorScope,
  type EdrRateLimiter,
  type GuardedFetch,
} from '../types';

/** `.central.sophos.com` is a suffix (regional hosts); the bare suffix itself is refused. */
export const SOPHOS_HOST_ALLOWLIST = ['id.sophos.com', 'api.central.sophos.com', '.central.sophos.com'] as const;

/**
 * The only shape a tenant's data-region origin may have. Stricter than the
 * allowlist: checked when a host is read from Sophos AND before every tenant
 * request, so no stored or listed value can steer a bearer token elsewhere.
 */
export const SOPHOS_TENANT_ORIGIN = /^https:\/\/api-[a-z]{2}\d{2}\.central\.sophos\.com$/;

const TOKEN_URL = 'https://id.sophos.com/api/v2/oauth2/token';
const GLOBAL_ORIGIN = 'https://api.central.sophos.com';

export const SOPHOS_PAGE_SIZE = 100;
export const SOPHOS_IDS_PER_CALL = 50;
/** Hard stops. A tenant or endpoint list past its cap throws; `listAlerts` reports `complete: false`. */
export const SOPHOS_MAX_PAGES = { tenants: 50, endpoints: 200, alertsDelta: 20, alertsFirstSync: 50 } as const;

const MAX_ATTEMPTS = 3;
const BACKOFF_BASE_MS = 1_000;
const BACKOFF_CAP_MS = 30_000;
const TIMEOUT_MS = 30_000;
const TOKEN_REFRESH_MARGIN_MS = 5 * 60_000;
const MAX_COMMENT = 400;
const TOKEN_KEY = 'sophos:token';
const WHOAMI_KEY = 'sophos:whoami';

// ---- DTOs (only the fields the adapter uses; unknown fields and enum values tolerated) ----

/** Ids go into URL paths, a comma-separated query value and a header: one conservative alphabet for all. */
const vendorId = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const str = z.string().nullish();
const strList = z.array(z.string()).nullish();
const bool = z.boolean().nullish();
const tenantTag = z.object({ id: str }).passthrough().nullish();

const whoamiSchema = z.object({
  id: vendorId,
  idType: z.string(),
  apiHosts: z.object({ global: str, dataRegion: str }).passthrough().nullish(),
}).passthrough();

const tenantSchema = z.object({
  id: vendorId, name: str, showAs: str, dataRegion: str, apiHost: str, status: str,
}).passthrough();

const endpointSchema = z.object({
  id: vendorId, type: str, tenant: tenantTag, hostname: str,
  os: z.object({ platform: str, isServer: bool, name: str }).passthrough().nullish(),
  ipv4Addresses: strList, ipv6Addresses: strList, macAddresses: strList,
  health: z.object({ overall: str }).passthrough().nullish(),
  isolation: z.object({ status: str, adminIsolated: bool, selfIsolated: bool }).passthrough().nullish(),
  online: bool, tamperProtectionEnabled: bool, tamperProtectionSupported: bool,
  assignedProducts: z.array(z.object({ code: str, version: str }).passthrough()).nullish(),
  group: z.object({ name: str }).passthrough().nullish(),
  lastSeenAt: str, serialNumber: str,
}).passthrough();

const alertSchema = z.object({
  id: vendorId, tenant: tenantTag, category: str, description: str, groupKey: str,
  managedAgent: z.object({ id: str, type: str }).passthrough().nullish(),
  product: str, raisedAt: str, severity: str, type: str, allowedActions: strList,
  // In Sophos's published examples, not in its field tables: never relied on to be there.
  status: str, updatedAt: str,
}).passthrough();

export type SophosWhoami = z.infer<typeof whoamiSchema>;
export type SophosTenant = z.infer<typeof tenantSchema>;
export type SophosEndpoint = z.infer<typeof endpointSchema>;
export type SophosAlert = z.infer<typeof alertSchema>;

/** `apiHost` is re-checked against SOPHOS_TENANT_ORIGIN on every call. */
export interface SophosTenantRef { tenantId: string; apiHost: string | null }

export interface SophosClientOptions {
  creds: { clientId: string; clientSecret: string };
  fetch: GuardedFetch;
  limiter: EdrRateLimiter;
  /** The per-run memo of the adapter context: holds the token and whoami, nothing about a tenant. */
  runCache: Map<string, Promise<unknown>>;
  sleep?: (ms: number) => Promise<void>;
  now?: () => Date;
  random?: () => number;
}

/** `refreshAt`: five minutes before expiry, or half the lifetime of a very short token. */
type MintedToken = { value: string; refreshAt: number };

/**
 * Which call a response answers. Classification goes by this, never by message text.
 *  - root: whoami / tenant listing on the global host
 *  - tenant: a list or count for one tenant
 *  - item: a read of one object of a tenant (404 = that object is gone)
 *  - write: isolation / scan; sent once, never retried
 */
type CallKind = 'root' | 'tenant' | 'item' | 'write';

interface CallSpec {
  kind: CallKind;
  method: 'GET' | 'POST' | 'PATCH';
  origin: string;
  /** The path with placeholders: the only form that may appear in a message. */
  template: string;
  path: string;
  query?: Record<string, string>;
  /** The one identity header of this call (`X-Tenant-ID`, `X-Partner-ID`, ...). */
  identity?: { name: string; value: string };
  body?: unknown;
}

const NOT_FOUND = Symbol('sophos-not-found');

const scopeOf = (kind: CallKind): EdrErrorScope => (kind === 'root' ? 'connection' : kind === 'write' ? 'operation' : 'tenant');

const pagesSchema = z.object({
  items: z.array(z.unknown()),
  pages: z.object({ nextKey: str, total: z.number().nullish(), items: z.number().nullish() }).passthrough(),
}).passthrough();

const isolationSchema = z.object({ enabled: z.boolean() }).passthrough();
const scanSchema = z.object({ id: z.string().min(1) }).passthrough();
const tokenSchema = z.object({ access_token: z.string().min(1), expires_in: z.coerce.number().positive() }).passthrough();

/**
 * Sophos Central client: OAuth client credentials, whoami, tenant listing on the
 * global host, and per-tenant reads and writes on the tenant's data-region host.
 *
 * - The client secret goes only into the token form body, the bearer token only
 *   into the `Authorization` header. Headers are a new object per request, built
 *   from that call's own tenant ref.
 * - Error messages carry the method, the path TEMPLATE and the HTTP status:
 *   never a query, an id, a host, a credential or any response text.
 * - Reads retry transient failures; a write is sent once. When a write may have
 *   reached the vendor and its result is not known it throws `outcome_unknown`.
 * - Redirects are never followed (safeFetch returns them; they are refused here).
 */
export class SophosClient {
  private readonly o: SophosClientOptions;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => Date;
  private readonly random: () => number;

  constructor(o: SophosClientOptions) {
    this.o = o;
    this.sleep = o.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.now = o.now ?? (() => new Date());
    this.random = o.random ?? Math.random;
  }

  // ---- errors and backoff ----

  private fail(
    label: string,
    reason: string,
    o: { code: string; scope: EdrErrorScope; reauth?: boolean; retryAfterMs?: number },
  ): EdrProviderRequestError {
    return new EdrProviderRequestError(`${label}: ${reason}`, {
      code: o.code, scope: o.scope, reauth: o.reauth ?? false, retryAfterMs: o.retryAfterMs,
    });
  }

  /** Full jitter (Sophos sends no Retry-After). `attempt` counts from 0. */
  private backoffMs(attempt: number): number {
    return Math.floor(this.random() * Math.min(BACKOFF_CAP_MS, BACKOFF_BASE_MS * 2 ** attempt));
  }

  // ---- token ----

  private async token(forWrite: boolean): Promise<MintedToken> {
    const { runCache } = this.o;
    for (;;) {
      const cached = runCache.get(TOKEN_KEY) as Promise<MintedToken> | undefined;
      if (!cached) break;
      const minted = await cached;
      if (this.now().getTime() < minted.refreshAt) return minted;
      // Only the caller that still sees this promise drops it: the others find the new one.
      if (runCache.get(TOKEN_KEY) === cached) runCache.delete(TOKEN_KEY);
    }
    const minting = this.mint(forWrite);
    runCache.set(TOKEN_KEY, minting);
    try {
      return await minting;
    } catch (error) {
      if (runCache.get(TOKEN_KEY) === minting) runCache.delete(TOKEN_KEY);
      throw error;
    }
  }

  private async evictToken(rejected: MintedToken): Promise<void> {
    const cached = this.o.runCache.get(TOKEN_KEY) as Promise<MintedToken> | undefined;
    if (!cached) return;
    const current = await cached.catch(() => null);
    if (current === rejected && this.o.runCache.get(TOKEN_KEY) === cached) this.o.runCache.delete(TOKEN_KEY);
  }

  private async mint(forWrite: boolean): Promise<MintedToken> {
    const label = 'Sophos POST /api/v2/oauth2/token';
    const { clientId, clientSecret } = this.o.creds;
    // A write waits in a request: one attempt, so a failing token service cannot hold it.
    const maxAttempts = forWrite ? 1 : MAX_ATTEMPTS;
    for (let attempt = 0; ; attempt += 1) {
      await this.o.limiter.acquire(forWrite ? 'actions' : undefined);
      let status = 0;
      let text = '';
      let sent = false;
      try {
        const res = await this.o.fetch(TOKEN_URL, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
          body: new URLSearchParams({
            grant_type: 'client_credentials', client_id: clientId, client_secret: clientSecret, scope: 'token',
          }).toString(),
          timeoutMs: TIMEOUT_MS,
          deadlineMs: TIMEOUT_MS,
        });
        text = await res.text();
        status = res.status;
        sent = true;
      } catch (error) {
        if (error instanceof EdrProviderRequestError) throw error;
        // The cause is dropped on purpose: transport errors can embed request details.
      }
      let reason = 'request failed';
      if (sent) {
        if (status === 400 || status === 401) {
          throw this.fail(label, `HTTP ${status}. Sophos rejected the client ID or secret`, { code: 'invalid_credentials', scope: 'connection', reauth: true });
        }
        if (status >= 300 && status < 400) {
          throw this.fail(label, `HTTP ${status} (redirect refused)`, { code: 'unexpected_redirect', scope: 'connection' });
        }
        if (status === 429) {
          const retryAfterMs = this.backoffMs(attempt);
          if (attempt + 1 >= maxAttempts) throw this.fail(label, 'HTTP 429', { code: 'rate_limited', scope: 'connection', retryAfterMs });
          await this.sleep(retryAfterMs);
          continue;
        }
        if (status >= 200 && status < 300) {
          const parsed = tokenSchema.safeParse(parseJson(text));
          if (parsed.success) {
            const at = this.now().getTime();
            const lifeMs = parsed.data.expires_in * 1000;
            return {
              value: parsed.data.access_token,
              refreshAt: at + lifeMs - Math.min(TOKEN_REFRESH_MARGIN_MS, lifeMs / 2),
            };
          }
          reason = `HTTP ${status} without a usable token`; // the body may hold one: never quoted
        } else if (status < 500 && status !== 408) {
          throw this.fail(label, `HTTP ${status}`, { code: 'vendor_rejected', scope: 'connection' });
        } else {
          reason = `HTTP ${status}`;
        }
      }
      if (attempt + 1 >= maxAttempts) throw this.fail(label, reason, { code: 'vendor_unavailable', scope: 'connection' });
      await this.sleep(this.backoffMs(attempt));
    }
  }

  // ---- one request ----

  private redact(text: string, token: string): string {
    let out = text;
    for (const secret of [this.o.creds.clientSecret, token]) if (secret) out = out.split(secret).join('[redacted]');
    return out;
  }

  /** One call with the retry and classification rules. Returns parsed JSON, or NOT_FOUND for an item read. */
  private async call(spec: CallSpec): Promise<unknown> {
    const label = `Sophos ${spec.method} ${spec.template}`;
    const isWrite = spec.kind === 'write';
    const scope = scopeOf(spec.kind);
    const query = spec.query ? `?${new URLSearchParams(spec.query).toString()}` : '';
    const url = `${spec.origin}${spec.path}${query}`;
    let refreshed = false;

    for (let attempt = 0; ;) {
      const token = await this.token(isWrite);
      await this.o.limiter.acquire(isWrite ? 'actions' : undefined);
      let status = 0;
      let text = '';
      let answered = false;
      try {
        const res = await this.o.fetch(url, {
          method: spec.method,
          headers: {
            Authorization: `Bearer ${token.value}`,
            Accept: 'application/json',
            ...(spec.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
            ...(spec.identity ? { [spec.identity.name]: spec.identity.value } : {}),
          },
          ...(spec.body !== undefined ? { body: JSON.stringify(spec.body) } : {}),
          timeoutMs: TIMEOUT_MS,
          // A write is sent once inside a request: bound the whole exchange (#12788).
          ...(isWrite ? { deadlineMs: TIMEOUT_MS } : {}),
        });
        text = await res.text();
        status = res.status;
        answered = true;
      } catch (error) {
        // An egress refusal (host_not_allowed) is typed and happened before anything was sent.
        if (error instanceof EdrProviderRequestError) throw error;
        // The cause is dropped on purpose: transport errors can embed request details.
      }

      if (answered && status === 401) {
        await this.evictToken(token);
        if (!isWrite && !refreshed) { refreshed = true; continue; }
      }
      const outcome = answered ? `HTTP ${status}` : 'request failed';
      const verdict = answered ? this.refusal(label, spec.kind, status, attempt) : null;
      if (verdict === NOT_FOUND) return NOT_FOUND;
      if (verdict && !(verdict.code === 'rate_limited' && !isWrite && attempt + 1 < MAX_ATTEMPTS)) throw verdict;

      let delay = verdict?.retryAfterMs;
      if (!verdict) {
        let reason = outcome;
        if (answered && status >= 200 && status < 300) {
          // Again on the parsed strings: JSON escapes can hide an echo from the first pass.
          const json = parseJson(this.redact(text, token.value), (_key, v: unknown) => (typeof v === 'string' ? this.redact(v, token.value) : v));
          if (json !== undefined) return json;
          reason = `${outcome} (not JSON)`;
        }
        // Timeout, 408, 5xx, or a success we cannot read.
        if (isWrite) throw this.fail(label, `outcome unknown (${reason})`, { code: 'outcome_unknown', scope: 'operation' });
        if (attempt + 1 >= MAX_ATTEMPTS) throw this.fail(label, reason, { code: 'vendor_unavailable', scope });
        delay = this.backoffMs(attempt);
      }
      await this.sleep(delay ?? 0);
      attempt += 1;
    }
  }

  /** The verdict for a status that settles the call; null = success or transient. */
  private refusal(label: string, kind: CallKind, status: number, attempt: number): EdrProviderRequestError | typeof NOT_FOUND | null {
    if ((status >= 200 && status < 300) || status >= 500 || status === 408) return null;
    const scope = scopeOf(kind);
    const at = `HTTP ${status}`;
    if (status === 429) {
      return this.fail(label, at, { code: 'rate_limited', scope: 'connection', retryAfterMs: this.backoffMs(attempt) });
    }
    if (status >= 300 && status < 400) {
      return kind === 'write'
        ? this.fail(label, `outcome unknown (${at}, redirect refused)`, { code: 'outcome_unknown', scope })
        : this.fail(label, `${at} (redirect refused)`, { code: 'unexpected_redirect', scope });
    }
    if (kind === 'root') {
      if (status === 401) return this.fail(label, at, { code: 'unauthorized', scope, reauth: true });
      if (status === 403) {
        return this.fail(label, `${at}. The Sophos credential's role cannot list tenants`, { code: 'insufficient_role', scope, reauth: true });
      }
      return this.fail(label, at, { code: 'vendor_rejected', scope });
    }
    if (kind === 'write') {
      if (status === 401) return this.fail(label, at, { code: 'tenant_forbidden', scope: 'tenant' });
      if (status === 403) {
        return this.fail(label, `${at}. The Sophos credential's role cannot perform this action`, { code: 'forbidden', scope });
      }
      if (status === 404) return this.fail(label, `${at}. Sophos does not know this endpoint`, { code: 'target_not_found', scope });
      if (status === 409) return this.fail(label, `${at}. A change is already in progress on this endpoint`, { code: 'action_in_progress', scope });
      return this.fail(label, at, { code: 'vendor_rejected', scope });
    }
    if (status === 401 || status === 403) return this.fail(label, at, { code: 'tenant_forbidden', scope });
    if (status === 404) return kind === 'item' ? NOT_FOUND : this.fail(label, at, { code: 'tenant_not_found', scope });
    return this.fail(label, at, { code: 'vendor_rejected', scope });
  }

  private parse<T>(schema: z.ZodType<T>, value: unknown, label: string, scope: EdrErrorScope): T {
    const parsed = schema.safeParse(value);
    if (parsed.success) return parsed.data;
    // The path holds only our own field names and array positions, never a value.
    const where = parsed.error.issues[0]?.path.join('.');
    throw this.fail(label, `malformed response${where ? ` (${where})` : ''}`, { code: 'malformed_response', scope });
  }

  // ---- root ----

  whoami(): Promise<SophosWhoami> {
    const { runCache } = this.o;
    const cached = runCache.get(WHOAMI_KEY) as Promise<SophosWhoami> | undefined;
    if (cached) return cached;
    const asked = (async () => this.parse(
      whoamiSchema,
      await this.call({ kind: 'root', method: 'GET', origin: GLOBAL_ORIGIN, template: '/whoami/v1', path: '/whoami/v1' }),
      'Sophos GET /whoami/v1', 'connection',
    ))();
    runCache.set(WHOAMI_KEY, asked);
    asked.catch(() => { if (runCache.get(WHOAMI_KEY) === asked) runCache.delete(WHOAMI_KEY); });
    return asked;
  }

  listPartnerTenants(partnerId: string): Promise<SophosTenant[]> {
    return this.listTenantsOf('/partner/v1/tenants', 'X-Partner-ID', partnerId);
  }

  listOrganizationTenants(organizationId: string): Promise<SophosTenant[]> {
    return this.listTenantsOf('/organization/v1/tenants', 'X-Organization-ID', organizationId);
  }

  /** Page-numbered. A list that ends early throws: a tenant left out would read as "gone". */
  private async listTenantsOf(path: string, header: string, rootId: string): Promise<SophosTenant[]> {
    const label = `Sophos GET ${path}`;
    this.checkId(rootId, 'account id', 'connection');
    const byId = new Map<string, SophosTenant>();
    let announced = Infinity;
    for (let page = 1; ; page += 1) {
      const body = this.parse(pagesSchema, await this.call({
        kind: 'root', method: 'GET', origin: GLOBAL_ORIGIN, template: path, path,
        query: { page: String(page), pageSize: String(SOPHOS_PAGE_SIZE), pageTotal: 'true' },
        identity: { name: header, value: rootId },
      }), label, 'connection');
      const total = body.pages.total;
      if (typeof total !== 'number') throw this.fail(label, 'malformed response (no page total)', { code: 'malformed_response', scope: 'connection' });
      if (total > SOPHOS_MAX_PAGES.tenants) {
        throw this.fail(label, `more than ${SOPHOS_MAX_PAGES.tenants} pages of tenants`, { code: 'too_many_tenants', scope: 'connection' });
      }
      const items = this.parse(z.array(tenantSchema), body.items, label, 'connection');
      for (const t of items) if (!byId.has(t.id)) byId.set(t.id, t);
      announced = lowerTotal(announced, body.pages.items);
      // An empty page is only right for an account with no tenants at all.
      const short = (items.length === 0 && (page > 1 || total > 1))
        || (page >= total && Number.isFinite(announced) && byId.size < announced);
      if (short) throw this.fail(label, 'incomplete list', { code: 'malformed_response', scope: 'connection' });
      if (page >= total) return [...byId.values()];
    }
  }

  // ---- tenant calls ----

  private checkId(id: string, what: string, scope: EdrErrorScope): void {
    if (!vendorId.safeParse(id).success) throw this.fail('Sophos', `invalid ${what}`, { code: 'invalid_vendor_id', scope });
  }

  /** The origin and identity header of ONE tenant call, from that call's own ref. */
  private tenantTarget(t: SophosTenantRef): Pick<CallSpec, 'origin' | 'identity'> {
    if (!t.apiHost || !SOPHOS_TENANT_ORIGIN.test(t.apiHost)) {
      throw this.fail('Sophos', 'the tenant has no valid data-region host; nothing was sent', { code: 'api_host_rejected', scope: 'tenant' });
    }
    this.checkId(t.tenantId, 'tenant id', 'tenant');
    return { origin: t.apiHost, identity: { name: 'X-Tenant-ID', value: t.tenantId } };
  }

  /** Every item must name the tenant that was asked for, or the whole answer is refused. */
  private ownedBy<T extends { tenant?: { id?: string | null } | null }>(t: SophosTenantRef, items: T[], label: string): T[] {
    for (const item of items) {
      if (item.tenant?.id !== t.tenantId) {
        throw this.fail(label, 'an item does not belong to the requested tenant; the whole answer was refused', { code: 'tenant_mismatch', scope: 'tenant' });
      }
    }
    return items;
  }

  /** Key-paged list. Returns `complete: false` when `maxPages` were read and more remain. */
  private async listKeyed<T extends { id: string; tenant?: { id?: string | null } | null }>(
    t: SophosTenantRef, path: string, query: Record<string, string>, schema: z.ZodType<T>, maxPages: number,
  ): Promise<{ items: T[]; complete: boolean }> {
    const label = `Sophos GET ${path}`;
    const byId = new Map<string, T>();
    const seenKeys = new Set<string>();
    let key: string | null = null;
    let announced = Infinity;
    for (let page = 1; ; page += 1) {
      const body: z.infer<typeof pagesSchema> = this.parse(pagesSchema, await this.call({
        kind: 'tenant', method: 'GET', ...this.tenantTarget(t), template: path, path,
        query: { ...query, pageSize: String(SOPHOS_PAGE_SIZE), ...(key ? { pageFromKey: key } : {}) },
      }), label, 'tenant');
      const items = this.ownedBy(t, this.parse(z.array(schema), body.items, label, 'tenant'), label);
      for (const item of items) if (!byId.has(item.id)) byId.set(item.id, item);
      announced = lowerTotal(announced, body.pages.items);
      const next = body.pages.nextKey || null;
      if (!next) {
        // Fewer than Sophos counted: what is missing would be read as gone.
        if (Number.isFinite(announced) && byId.size < announced) {
          throw this.fail(label, 'incomplete list', { code: 'malformed_response', scope: 'tenant' });
        }
        return { items: [...byId.values()], complete: true };
      }
      if (seenKeys.has(next)) throw this.fail(label, 'paging did not advance', { code: 'malformed_response', scope: 'tenant' });
      seenKeys.add(next);
      if (page >= maxPages) return { items: [...byId.values()], complete: false };
      key = next;
    }
  }

  private async getItem<T extends { id: string; tenant?: { id?: string | null } | null }>(
    t: SophosTenantRef, collection: string, id: string, query: Record<string, string> | undefined, schema: z.ZodType<T>,
  ): Promise<T | 'not_found'> {
    const target = this.tenantTarget(t);
    this.checkId(id, 'object id', 'tenant');
    const template = `${collection}/{id}`;
    const label = `Sophos GET ${template}`;
    const body = await this.call({ kind: 'item', method: 'GET', ...target, template, path: `${collection}/${id}`, query });
    if (body === NOT_FOUND) return 'not_found';
    const item = this.parse(schema, body, label, 'tenant');
    this.ownedBy(t, [item], label);
    if (item.id !== id) throw this.fail(label, 'malformed response (another object)', { code: 'malformed_response', scope: 'tenant' });
    return item;
  }

  async listEndpoints(t: SophosTenantRef): Promise<SophosEndpoint[]> {
    const path = '/endpoint/v1/endpoints';
    const r = await this.listKeyed(t, path, { view: 'full', pageTotal: 'true' }, endpointSchema, SOPHOS_MAX_PAGES.endpoints);
    if (!r.complete) {
      throw this.fail(`Sophos GET ${path}`, `more than ${SOPHOS_MAX_PAGES.endpoints} pages of endpoints`, { code: 'too_many_endpoints', scope: 'tenant' });
    }
    return r.items;
  }

  async countEndpoints(t: SophosTenantRef): Promise<number> {
    const path = '/endpoint/v1/endpoints';
    const label = `Sophos GET ${path}`;
    const body = this.parse(pagesSchema, await this.call({
      kind: 'tenant', method: 'GET', ...this.tenantTarget(t), template: path, path, query: { pageSize: '1', pageTotal: 'true' },
    }), label, 'tenant');
    this.ownedBy(t, this.parse(z.array(endpointSchema), body.items, label, 'tenant'), label);
    if (typeof body.pages.items !== 'number') throw this.fail(label, 'malformed response (no item total)', { code: 'malformed_response', scope: 'tenant' });
    return body.pages.items;
  }

  /** One endpoint, live: the reconciler's evidence for an isolate / release. */
  getEndpoint(t: SophosTenantRef, endpointId: string): Promise<SophosEndpoint | 'not_found'> {
    return this.getItem(t, '/endpoint/v1/endpoints', endpointId, { view: 'full' }, endpointSchema);
  }

  async listAlerts(t: SophosTenantRef, o: { from: Date; maxPages: number }): Promise<{ alerts: SophosAlert[]; complete: boolean }> {
    const r = await this.listKeyed(
      t, '/common/v1/alerts', { from: o.from.toISOString(), product: 'endpoint,server', sort: 'raisedAt:asc' }, alertSchema, o.maxPages,
    );
    return { alerts: r.items, complete: r.complete };
  }

  /** Whatever the vendor returned for these ids; the caller decides what an absent id means. */
  async getAlertsByIds(t: SophosTenantRef, ids: string[]): Promise<SophosAlert[]> {
    for (const id of ids) this.checkId(id, 'object id', 'tenant');
    const out: SophosAlert[] = [];
    for (let i = 0; i < ids.length; i += SOPHOS_IDS_PER_CALL) {
      const chunk = ids.slice(i, i + SOPHOS_IDS_PER_CALL);
      const r = await this.listKeyed(t, '/common/v1/alerts', { ids: chunk.join(',') }, alertSchema, SOPHOS_IDS_PER_CALL);
      if (!r.complete) throw this.fail('Sophos GET /common/v1/alerts', 'incomplete list', { code: 'malformed_response', scope: 'tenant' });
      out.push(...r.items);
    }
    return out;
  }

  getAlert(t: SophosTenantRef, alertId: string): Promise<SophosAlert | 'not_found'> {
    return this.getItem(t, '/common/v1/alerts', alertId, undefined, alertSchema);
  }

  private endpointCall(t: SophosTenantRef, endpointId: string, action: 'isolation' | 'scans'): Pick<CallSpec, 'origin' | 'identity' | 'template' | 'path'> {
    const target = this.tenantTarget(t);
    this.checkId(endpointId, 'endpoint id', 'operation');
    return { ...target, template: `/endpoint/v1/endpoints/{id}/${action}`, path: `/endpoint/v1/endpoints/${endpointId}/${action}` };
  }

  /** The REQUESTED isolation state, not whether the endpoint has applied it. */
  async getIsolation(t: SophosTenantRef, endpointId: string): Promise<{ enabled: boolean }> {
    const target = this.endpointCall(t, endpointId, 'isolation');
    const label = `Sophos GET ${target.template}`;
    const body = await this.call({ kind: 'item', method: 'GET', ...target });
    if (body === NOT_FOUND) throw this.fail(label, 'HTTP 404', { code: 'target_not_found', scope: 'operation' });
    return { enabled: this.parse(isolationSchema, body, label, 'tenant').enabled };
  }

  /** Write: sent once, never retried. */
  async setIsolation(t: SophosTenantRef, endpointId: string, enabled: boolean, comment: string): Promise<{ enabled: boolean }> {
    const target = this.endpointCall(t, endpointId, 'isolation');
    const body = await this.call({ kind: 'write', method: 'PATCH', ...target, body: { enabled, comment: comment.slice(0, MAX_COMMENT) } });
    const parsed = isolationSchema.safeParse(body);
    if (!parsed.success || parsed.data.enabled !== enabled) {
      throw this.fail(`Sophos PATCH ${target.template}`, 'outcome unknown (unrecognised answer)', { code: 'outcome_unknown', scope: 'operation' });
    }
    return { enabled };
  }

  /** Write: sent once, never retried. Sophos reports only that it took the request. */
  async startScan(t: SophosTenantRef, endpointId: string): Promise<void> {
    const target = this.endpointCall(t, endpointId, 'scans');
    const body = await this.call({ kind: 'write', method: 'POST', ...target, body: {} });
    if (!scanSchema.safeParse(body).success) {
      throw this.fail(`Sophos POST ${target.template}`, 'outcome unknown (unrecognised answer)', { code: 'outcome_unknown', scope: 'operation' });
    }
  }
}

/** The lowest item total seen so far: a total may move while a list is paged. */
const lowerTotal = (seen: number, announced: number | null | undefined) => (typeof announced === 'number' ? Math.min(seen, announced) : seen);

function parseJson(text: string, reviver?: (key: string, value: unknown) => unknown): unknown {
  try {
    return JSON.parse(text, reviver) as unknown;
  } catch {
    return undefined;
  }
}
