import { createHmac, timingSafeEqual } from 'node:crypto';
import { safeFetch } from './urlSafety';

const DEFAULT_HUNTRESS_BASE_URL = 'https://api.huntress.io/v1';
const DEFAULT_TIMEOUT_MS = 20_000;
const DEFAULT_MAX_PAGINATION_PAGES = 100;

type JsonRecord = Record<string, unknown>;
type CursorParam = 'cursor' | 'page_token';

export interface HuntressAgentRecord {
  huntressAgentId: string;
  organizationId: string | null;
  accountId: string | null;
  hostname: string | null;
  platform: string | null;
  status: string | null;
  lastSeenAt: Date | null;
  metadata: JsonRecord;
}

export interface HuntressIncidentRecord {
  huntressIncidentId: string;
  organizationId: string | null;
  accountId: string | null;
  severity: string | null;
  category: string | null;
  title: string;
  description: string | null;
  recommendation: string | null;
  status: string;
  reportedAt: Date | null;
  resolvedAt: Date | null;
  huntressAgentId: string | null;
  hostname: string | null;
  details: JsonRecord;
}

export interface HuntressOrganizationRecord {
  huntressOrgId: string;
  accountId: string | null;
  name: string | null;
  key: string | null;
  agentsCount: number;
  incidentsCount: number;
  metadata: JsonRecord;
}

function asRecord(value: unknown): JsonRecord | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as JsonRecord;
}

function firstString(record: JsonRecord, keys: string[]): string | null {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
    // Huntress returns identifiers (id, account_id, agent_id) as numbers, not
    // strings. Coerce finite numbers so id-based fields don't resolve to null
    // (which would drop the whole record during normalization).
    if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  }
  return null;
}

function nestedRecord(record: JsonRecord, key: string): JsonRecord | null {
  return asRecord(record[key]);
}

function firstNestedString(record: JsonRecord, paths: Array<[string, string[]]>): string | null {
  for (const [key, nestedKeys] of paths) {
    const nested = nestedRecord(record, key);
    if (!nested) continue;
    const value = firstString(nested, nestedKeys);
    if (value) return value;
  }
  return null;
}

function firstDate(record: JsonRecord, keys: string[]): Date | null {
  for (const key of keys) {
    const value = record[key];
    if (typeof value !== 'string' || !value.trim()) continue;
    const parsed = new Date(value);
    if (!Number.isNaN(parsed.getTime())) return parsed;
  }
  return null;
}

function firstNumber(record: JsonRecord, keys: string[]): number | null {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (typeof value === 'string' && value.trim()) {
      const parsed = Number(value);
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  return null;
}

function firstBoolean(record: JsonRecord, keys: string[]): boolean | null {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'boolean') return value;
    if (typeof value === 'string') {
      const normalized = value.trim().toLowerCase();
      if (normalized === 'true' || normalized === '1') return true;
      if (normalized === 'false' || normalized === '0') return false;
    }
    if (typeof value === 'number') {
      if (value === 1) return true;
      if (value === 0) return false;
    }
  }
  return null;
}

function normalizeSeverity(value: string | null): string | null {
  if (!value) return null;
  const normalized = value.trim().toLowerCase();
  if (!normalized) return null;
  if (normalized.includes('crit')) return 'critical';
  if (normalized.includes('high')) return 'high';
  if (normalized.includes('med')) return 'medium';
  if (normalized.includes('low')) return 'low';
  return normalized.slice(0, 20);
}

function normalizeStatus(value: string | null): string {
  if (!value) return 'open';
  const normalized = value.trim().toLowerCase().replace(/\s+/g, '_');
  if (!normalized) return 'open';
  if (normalized.includes('resolv') || normalized.includes('close')) return 'resolved';
  if (normalized.includes('progress') || normalized.includes('investigat')) return 'in_progress';
  if (normalized.includes('dismiss')) return 'dismissed';
  if (normalized.includes('new') || normalized.includes('open')) return 'open';
  return normalized.slice(0, 30);
}

function normalizeAgentStatus(value: string | null): string | null {
  if (!value) return null;
  const normalized = value.trim().toLowerCase().replace(/\s+/g, '_');
  return normalized || null;
}

function extractArrayFromEnvelope(payload: unknown, keys: string[]): unknown[] {
  if (Array.isArray(payload)) return payload;
  const root = asRecord(payload);
  if (!root) return [];
  for (const key of keys) {
    const value = root[key];
    if (Array.isArray(value)) return value;
    const nested = asRecord(value);
    if (nested) {
      const nestedList = extractArrayFromEnvelope(nested, ['data', 'items', 'results']);
      if (nestedList.length > 0) return nestedList;
    }
  }
  const rootKeys = Object.keys(root);
  if (rootKeys.length > 0) {
    console.warn(
      `[HuntressClient] Could not extract array from payload. Expected keys: [${keys.join(', ')}], found keys: [${rootKeys.slice(0, 15).join(', ')}]`
    );
  }
  return [];
}

function extractPaginationState(payload: unknown): {
  nextCursor: string | null;
  nextCursorParam: CursorParam | null;
  nextPage: number | null;
  hasMore: boolean;
} {
  const root = asRecord(payload);
  if (!root) {
    return { nextCursor: null, nextCursorParam: null, nextPage: null, hasMore: false };
  }

  const contexts = [
    root,
    asRecord(root.pagination),
    asRecord(root.page),
    asRecord(root.paging),
    asRecord(root.meta),
  ].filter((value): value is JsonRecord => value !== null);

  let nextCursor: string | null = null;
  let nextCursorParam: CursorParam | null = null;
  let nextPage: number | null = null;
  let hasMore = false;

  for (const ctx of contexts) {
    if (!nextCursor) {
      const pageToken = firstString(ctx, ['nextPageToken', 'next_page_token', 'pageToken', 'page_token']);
      const cursor = firstString(ctx, ['nextCursor', 'next_cursor', 'cursor', 'after', 'next_after']);
      if (pageToken) {
        nextCursor = pageToken;
        nextCursorParam = 'page_token';
      } else if (cursor) {
        nextCursor = cursor;
        nextCursorParam = 'cursor';
      }
    }
    nextPage = nextPage ?? firstNumber(ctx, ['nextPage', 'next_page']);

    if (!nextPage) {
      const currentPage = firstNumber(ctx, ['page', 'currentPage', 'current_page']);
      const totalPages = firstNumber(ctx, ['totalPages', 'total_pages', 'pages']);
      if (currentPage && totalPages && currentPage < totalPages) {
        nextPage = currentPage + 1;
      }
    }

    const explicitHasMore = firstBoolean(ctx, ['hasMore', 'has_more', 'hasNext', 'has_next', 'more']);
    if (explicitHasMore === true) {
      hasMore = true;
    }
  }

  const linkContexts = [
    asRecord(root.links),
    asRecord(asRecord(root.pagination)?.links),
    asRecord(asRecord(root.meta)?.links),
  ].filter((value): value is JsonRecord => value !== null);

  for (const linkCtx of linkContexts) {
    const nextLink = firstString(linkCtx, ['next', 'nextUrl', 'next_url']);
    if (!nextLink) continue;

    let url: URL;
    try {
      url = new URL(nextLink, 'https://api.huntress.io');
    } catch (err) {
      console.warn('[HuntressClient] Skipping malformed pagination link:', nextLink, err);
      continue;
    }

    if (!nextCursor) {
      const pageToken = url.searchParams.get('page_token');
      const cursor = url.searchParams.get('cursor') ?? url.searchParams.get('next_cursor') ?? url.searchParams.get('after');
      if (pageToken) {
        nextCursor = pageToken;
        nextCursorParam = 'page_token';
      } else if (cursor) {
        nextCursor = cursor;
        nextCursorParam = 'cursor';
      }
    }

    if (!nextPage) {
      const pageRaw = url.searchParams.get('page');
      if (pageRaw) {
        const pageNumber = Number(pageRaw);
        if (Number.isFinite(pageNumber) && pageNumber > 0) {
          nextPage = pageNumber;
        }
      }
    }
    hasMore = true;
  }

  return { nextCursor, nextCursorParam, nextPage, hasMore };
}

function normalizeAgent(input: unknown): HuntressAgentRecord | null {
  const row = asRecord(input);
  if (!row) return null;

  const huntressAgentId = firstString(row, ['id', 'agentId', 'agent_id', 'uuid']);
  if (!huntressAgentId) return null;

  return {
    huntressAgentId,
    organizationId: firstString(row, ['organizationId', 'organization_id']) ?? firstNestedString(row, [['organization', ['id']]]),
    accountId: firstString(row, ['accountId', 'account_id']) ?? firstNestedString(row, [['account', ['id']]]),
    hostname: firstString(row, ['hostname', 'hostName', 'name', 'computerName']),
    platform: firstString(row, ['platform', 'os', 'operatingSystem', 'osType']),
    status: normalizeAgentStatus(firstString(row, ['status', 'state', 'agentStatus'])),
    lastSeenAt: firstDate(row, ['lastSeenAt', 'last_seen_at', 'lastSeen', 'last_seen', 'updatedAt']),
    metadata: row
  };
}

function normalizeIncident(input: unknown): HuntressIncidentRecord | null {
  const row = asRecord(input);
  if (!row) return null;

  const huntressIncidentId = firstString(row, ['id', 'incidentId', 'incident_id', 'uuid']);
  if (!huntressIncidentId) return null;

  const fallbackTitle = `Huntress incident ${huntressIncidentId}`;
  return {
    huntressIncidentId,
    organizationId: firstString(row, ['organizationId', 'organization_id']) ?? firstNestedString(row, [['organization', ['id']]]),
    accountId: firstString(row, ['accountId', 'account_id']) ?? firstNestedString(row, [['account', ['id']]]),
    severity: normalizeSeverity(firstString(row, ['severity', 'priority', 'level'])),
    category: firstString(row, ['category', 'type', 'threatType', 'incidentType']),
    title: firstString(row, ['subject', 'title', 'name', 'summary']) ?? fallbackTitle,
    description: firstString(row, ['body', 'description', 'details', 'message', 'summary']),
    recommendation: firstString(row, ['recommendation', 'recommendedAction', 'remediation', 'nextSteps']),
    status: normalizeStatus(firstString(row, ['status', 'state', 'resolutionStatus', 'incidentStatus'])),
    reportedAt: firstDate(row, ['sent_at', 'reportedAt', 'reported_at', 'createdAt', 'created_at', 'detectedAt', 'timestamp']),
    resolvedAt: firstDate(row, ['resolvedAt', 'resolved_at', 'closedAt', 'closed_at']),
    huntressAgentId: firstString(row, ['agentId', 'agent_id', 'hostAgentId', 'host_agent_id']),
    hostname: firstString(row, ['hostname', 'hostName', 'computerName', 'host']),
    details: row
  };
}

function normalizeOrganization(input: unknown): HuntressOrganizationRecord | null {
  const row = asRecord(input);
  if (!row) return null;

  const huntressOrgId = firstString(row, ['id', 'organizationId', 'organization_id', 'uuid']);
  if (!huntressOrgId) return null;

  return {
    huntressOrgId,
    accountId: firstString(row, ['accountId', 'account_id']) ?? firstNestedString(row, [['account', ['id']]]),
    name: firstString(row, ['name']),
    key: firstString(row, ['key', 'slug', 'subdomain']),
    agentsCount: firstNumber(row, ['agents_count', 'agentsCount']) ?? 0,
    incidentsCount: firstNumber(row, ['incident_reports_count', 'incidentReportsCount', 'incidents_count', 'incidentsCount']) ?? 0,
    metadata: row,
  };
}

/**
 * The Huntress account id a webhook body names, if any. Read before the
 * signature is verified (it routes the delivery to an integration, whose
 * secret then verifies it), so it touches nothing but the id fields.
 */
export function extractHuntressWebhookAccountId(payload: unknown): string | null {
  const root = asRecord(payload) ?? {};
  return firstString(root, ['accountId', 'account_id'])
    ?? firstNestedString(root, [['account', ['id']]]);
}

function normalizeWebhookPayload(payload: unknown): {
  accountId: string | null;
  agents: HuntressAgentRecord[];
  incidents: HuntressIncidentRecord[];
} {
  const accountId = extractHuntressWebhookAccountId(payload);

  const incidentCandidates = [
    ...extractArrayFromEnvelope(payload, ['incidents', 'alerts', 'findings', 'data', 'results']),
    ...(asRecord(payload)?.incident ? [asRecord(payload)?.incident] : []),
    ...(asRecord(payload)?.alert ? [asRecord(payload)?.alert] : [])
  ];
  const incidents = incidentCandidates
    .map((item) => normalizeIncident(item))
    .filter((item): item is HuntressIncidentRecord => item !== null);
  if (incidentCandidates.length > 0 && incidents.length < incidentCandidates.length) {
    console.warn(
      `[HuntressClient] Dropped ${incidentCandidates.length - incidents.length}/${incidentCandidates.length} incident records during normalization (missing required fields)`
    );
  }

  const agentCandidates = [
    ...extractArrayFromEnvelope(payload, ['agents', 'endpoints', 'hosts', 'devices', 'data', 'results']),
    ...(asRecord(payload)?.agent ? [asRecord(payload)?.agent] : []),
    ...(asRecord(payload)?.device ? [asRecord(payload)?.device] : [])
  ];
  const agents = agentCandidates
    .map((item) => normalizeAgent(item))
    .filter((item): item is HuntressAgentRecord => item !== null);
  if (agentCandidates.length > 0 && agents.length < agentCandidates.length) {
    console.warn(
      `[HuntressClient] Dropped ${agentCandidates.length - agents.length}/${agentCandidates.length} agent records during normalization (missing required fields)`
    );
  }

  return { accountId, agents, incidents };
}

const MAX_RETRIES = 3;

// Recognize the timeout/abort rejections produced by either the legacy fetch
// path (DOMException 'AbortError') or safeFetch (plain Error whose message is
// 'request timed out after Nms' or 'aborted'). safeFetch routes through
// http(s).request, which never throws a DOMException, so we must match on the
// message too.
function isTimeoutError(err: unknown): boolean {
  if (err instanceof DOMException && err.name === 'AbortError') return true;
  if (err instanceof Error) {
    return /request timed out after \d+ms/.test(err.message) || err.message === 'aborted';
  }
  return false;
}

/**
 * Thrown on a non-2xx Huntress API response. Carries the HTTP status so callers
 * can distinguish a dead/invalid credential (401/403 — a config issue, not
 * transient and not retryable) from transient failures worth retrying.
 */
export class HuntressApiError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = 'HuntressApiError';
    this.status = status;
  }
  get isAuthError(): boolean {
    return this.status === 401 || this.status === 403;
  }
}

async function fetchJson(
  url: URL,
  init: RequestInit,
  timeoutMs: number = DEFAULT_TIMEOUT_MS
): Promise<unknown> {
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    try {
      // Route through safeFetch (SSRF-safe): it pins DNS to a validated public
      // IP, never follows redirects (a 3xx is returned raw, so the non-2xx
      // branch below rejects it instead of chasing a Location into internal
      // address space), and enforces the timeout itself via `timeoutMs`.
      const response = await safeFetch(url.toString(), {
        method: init.method,
        headers: init.headers,
        body: init.body as BodyInit | undefined,
        timeoutMs,
      });
      const text = await response.text();

      // Retry on transient errors (429, 5xx)
      if (response.status === 429 || (response.status >= 500 && response.status < 600)) {
        if (attempt < MAX_RETRIES) {
          const retryAfter = parseInt(response.headers.get('Retry-After') ?? '', 10);
          const delay = Number.isFinite(retryAfter) ? retryAfter * 1000 : Math.min(1000 * 2 ** attempt, 30_000);
          console.warn(
            `[HuntressClient] Retrying ${url.pathname} after ${response.status} (attempt ${attempt + 1}/${MAX_RETRIES}, delay ${delay}ms)`
          );
          await new Promise((r) => setTimeout(r, delay));
          continue;
        }
      }

      // Any non-2xx (including a raw 3xx from safeFetch, which never follows
      // redirects) is an error — we never parse it as JSON or chase Location.
      if (!response.ok) {
        const preview = text.trim().slice(0, 400);
        throw new HuntressApiError(response.status, `Huntress API request failed (${response.status} ${response.statusText}): ${preview || '<empty>'}`);
      }
      if (!text.trim()) return {};
      try {
        return JSON.parse(text);
      } catch (parseErr) {
        const preview = text.slice(0, 300);
        throw new Error(
          `Huntress API returned non-JSON response from ${url.pathname}: ${parseErr instanceof Error ? parseErr.message : 'parse error'}; body preview: ${preview}`
        );
      }
    } catch (err) {
      // Retry on timeouts
      if (isTimeoutError(err) && attempt < MAX_RETRIES) {
        console.warn(
          `[HuntressClient] Request to ${url.pathname} timed out after ${timeoutMs}ms (attempt ${attempt + 1}/${MAX_RETRIES})`
        );
        continue;
      }
      // Wrap raw timeout/abort with context
      if (isTimeoutError(err)) {
        throw new Error(`Huntress API request to ${url.pathname} timed out after ${timeoutMs}ms`);
      }
      throw err;
    }
  }
  // Should not be reached, but satisfies TypeScript
  throw new Error(`Huntress API request to ${url.pathname} failed after ${MAX_RETRIES} retries`);
}

export class HuntressClient {
  private readonly apiKey: string;
  private readonly accountId: string | null;
  private readonly baseUrl: URL;

  constructor(input: { apiKey: string; accountId?: string | null; baseUrl?: string | null }) {
    if (!input.apiKey.trim()) {
      throw new Error('Huntress API key must not be empty');
    }
    this.apiKey = input.apiKey;
    this.accountId = input.accountId?.trim() || null;
    const parsedUrl = new URL(input.baseUrl?.trim() || DEFAULT_HUNTRESS_BASE_URL);
    if (parsedUrl.protocol !== 'https:' || !parsedUrl.hostname.endsWith('.huntress.io')) {
      throw new Error(`Invalid Huntress API base URL: ${parsedUrl.origin}. Must be HTTPS *.huntress.io`);
    }
    this.baseUrl = parsedUrl;
  }

  private async request(pathname: string, query?: Record<string, string>): Promise<unknown> {
    const url = new URL(pathname.replace(/^\//, ''), this.baseUrl.toString().endsWith('/') ? this.baseUrl : new URL(`${this.baseUrl.toString()}/`));
    for (const [key, value] of Object.entries(query ?? {})) {
      url.searchParams.set(key, value);
    }
    // Re-assert the host on the FINAL per-request URL (defense against off-host
    // drift: a path/query that somehow resolved to a different origin). The
    // constructor validates the base URL, but this guards every outbound call.
    if (url.protocol !== 'https:' || !url.hostname.endsWith('.huntress.io')) {
      throw new Error(`Refusing to call non-Huntress host: ${url.origin}. Must be HTTPS *.huntress.io`);
    }
    // Huntress API only accepts HTTP Basic auth (verified live 2026-05-29: Bearer and
    // X-API-Key both return 401 "Missing or incorrect authorization scheme"). The
    // integration's apiKey field stores the literal "<key>:<secret>" pair from the
    // Huntress portal; base64-encode it for the Basic auth header.
    const headers: Record<string, string> = {
      Accept: 'application/json',
      Authorization: `Basic ${Buffer.from(this.apiKey).toString('base64')}`,
    };
    if (this.accountId) {
      headers['X-Account-Id'] = this.accountId;
    }
    return fetchJson(url, { method: 'GET', headers });
  }

  private async requestPaginated(pathname: string, since: Date | undefined, arrayKeys: string[]): Promise<unknown[]> {
    const items: unknown[] = [];
    let nextCursor: string | null = null;
    let paginationCursorParam: CursorParam = 'cursor';
    let nextPage: number | null = null;
    const seenPageTokens = new Set<string>();

    for (let i = 0; i < DEFAULT_MAX_PAGINATION_PAGES; i += 1) {
      const query: Record<string, string> = {};
      // Huntress defaults to 10 rows per page. At scale (thousands of agents)
      // that turns one sync into hundreds of sequential requests and trips the
      // per-minute rate limit (429), so the sync never completes. Ask for a
      // larger page; the endpoint honours `limit` and keeps cursor pagination.
      query.limit = '100';
      if (since) {
        query.since = since.toISOString();
      }
      if (nextCursor) {
        query[paginationCursorParam] = nextCursor;
      } else if (nextPage && nextPage > 1) {
        query.page = String(nextPage);
      }

      const payload = await this.request(pathname, query);
      const rows = extractArrayFromEnvelope(payload, arrayKeys);
      items.push(...rows);

      const pagination = extractPaginationState(payload);
      if (pagination.nextCursor) {
        const token = `cursor:${pagination.nextCursor}`;
        if (seenPageTokens.has(token)) break;
        seenPageTokens.add(token);
        nextCursor = pagination.nextCursor;
        paginationCursorParam = pagination.nextCursorParam ?? 'cursor';
        nextPage = null;
        continue;
      }

      const candidateNextPage: number | null = pagination.nextPage
        ?? (pagination.hasMore && rows.length > 0 ? (nextPage ?? 1) + 1 : null);
      if (candidateNextPage && candidateNextPage > 1) {
        const token = `page:${candidateNextPage}`;
        if (seenPageTokens.has(token)) break;
        seenPageTokens.add(token);
        nextPage = candidateNextPage;
        nextCursor = null;
        continue;
      }

      break;
    }

    return items;
  }

  async listAgents(since?: Date): Promise<HuntressAgentRecord[]> {
    const rows = await this.requestPaginated('/agents', since, ['agents', 'data', 'items', 'results']);
    const agents = rows
      .map((row) => normalizeAgent(row))
      .filter((row): row is HuntressAgentRecord => row !== null);
    if (rows.length > 0 && agents.length < rows.length) {
      console.warn(
        `[HuntressClient] Dropped ${rows.length - agents.length}/${rows.length} agent records during normalization (missing required fields)`
      );
    }
    return agents;
  }

  async listIncidents(since?: Date): Promise<HuntressIncidentRecord[]> {
    const rows = await this.requestPaginated('/incident_reports', since, ['incident_reports', 'incidents', 'alerts', 'findings', 'data', 'items', 'results']);
    const incidents = rows
      .map((row) => normalizeIncident(row))
      .filter((row): row is HuntressIncidentRecord => row !== null);
    if (rows.length > 0 && incidents.length < rows.length) {
      console.warn(
        `[HuntressClient] Dropped ${rows.length - incidents.length}/${rows.length} incident records during normalization (missing required fields)`
      );
    }
    return incidents;
  }

  async listOrganizations(): Promise<HuntressOrganizationRecord[]> {
    const rows = await this.requestPaginated('/organizations', undefined, ['organizations', 'data', 'items', 'results']);
    const organizations = rows
      .map((row) => normalizeOrganization(row))
      .filter((row): row is HuntressOrganizationRecord => row !== null);
    if (rows.length > 0 && organizations.length < rows.length) {
      console.warn(
        `[HuntressClient] Dropped ${rows.length - organizations.length}/${rows.length} organization records during normalization (missing required fields)`
      );
    }
    return organizations;
  }
}

export function parseHuntressWebhookPayload(payload: unknown): {
  accountId: string | null;
  agents: HuntressAgentRecord[];
  incidents: HuntressIncidentRecord[];
} {
  return normalizeWebhookPayload(payload);
}

/** Signing format matches Huntress webhook spec: HMAC-SHA256 of '{timestamp}.{payload}' prefixed with 'sha256='. */
export function buildHuntressWebhookSignature(secret: string, payload: string, timestamp?: string | null): string {
  const signed = timestamp ? `${timestamp}.${payload}` : payload;
  return `sha256=${createHmac('sha256', secret).update(signed).digest('hex')}`;
}

export function verifyHuntressWebhookSignature(input: {
  secret: string;
  payload: string;
  signatureHeader?: string | null;
  timestampHeader?: string | null;
  maxAgeSeconds?: number;
}): { ok: true } | { ok: false; error: string } {
  const { secret, payload, signatureHeader, timestampHeader, maxAgeSeconds = 10 * 60 } = input;
  const signature = signatureHeader?.trim();
  if (!signature) {
    return { ok: false, error: 'Missing Huntress signature header' };
  }

  const normalizedTimestamp = timestampHeader?.trim();
  if (!normalizedTimestamp) {
    return { ok: false, error: 'Missing Huntress timestamp header' };
  }

  const parsedTimestamp = Number(normalizedTimestamp);
  if (!Number.isFinite(parsedTimestamp) || parsedTimestamp <= 0) {
    return { ok: false, error: 'Invalid Huntress timestamp header' };
  }
  // Huntress may send Unix timestamps in seconds or milliseconds. Values above 1e12 are already in ms.
  const timestampMs = parsedTimestamp > 1_000_000_000_000
    ? parsedTimestamp
    : parsedTimestamp * 1000;
  const ageMs = Math.abs(Date.now() - timestampMs);
  if (ageMs > maxAgeSeconds * 1000) {
    return { ok: false, error: 'Webhook signature timestamp is outside the replay window' };
  }

  const expected = buildHuntressWebhookSignature(secret, payload, normalizedTimestamp);
  const providedBuffer = Buffer.from(signature, 'utf8');
  const expectedBuffer = Buffer.from(expected, 'utf8');

  if (providedBuffer.length !== expectedBuffer.length) {
    return { ok: false, error: 'Invalid Huntress webhook signature' };
  }

  const match = timingSafeEqual(providedBuffer, expectedBuffer);
  if (!match) {
    return { ok: false, error: 'Invalid Huntress webhook signature' };
  }

  return { ok: true };
}
