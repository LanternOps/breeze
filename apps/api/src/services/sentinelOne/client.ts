import { captureException } from '../sentry';
import { safeFetch } from '../urlSafety';
import { S1_HOSTNAME_ALLOWLIST } from './constants';

type HttpMethod = 'GET' | 'POST';

export const S1_THREAT_ACTIONS = ['kill', 'quarantine', 'rollback'] as const;
export type S1ThreatAction = (typeof S1_THREAT_ACTIONS)[number];

/** Shared status values used for action tracking, polling, and metrics. */
export const S1_ACTION_STATUSES = ['queued', 'in_progress', 'completed', 'failed'] as const;
export type S1ActionStatus = (typeof S1_ACTION_STATUSES)[number];

/** Canonical severity values for normalized S1 threats. */
export const S1_THREAT_SEVERITIES = ['critical', 'high', 'medium', 'low', 'unknown'] as const;
export type S1ThreatSeverity = (typeof S1_THREAT_SEVERITIES)[number];

/** Canonical status values for normalized S1 threats. */
export const S1_THREAT_STATUSES = ['active', 'in_progress', 'quarantined', 'resolved'] as const;
export type S1ThreatStatus = (typeof S1_THREAT_STATUSES)[number];

export interface S1Agent {
  id: string;
  uuid: string | null;
  computerName: string | null;
  machineType: string | null;
  siteId: string | null;
  siteName: string | null;
  osName: string | null;
  networkInterfaces?: Array<{ inet?: string[] }>;
  infected: boolean | null;
  activeThreats: number | null;
  isActive: boolean | null;
  policyName: string | null;
  lastSeen: string | null;
  updatedAt: string | null;
}

export interface S1Site {
  siteId: string;
  siteName: string | null;
  registrationToken: string | null;
}

export interface S1Threat {
  id: string;
  agentId: string | null;
  /** Site the agent is in now; null for a record in the flat form. */
  siteId: string | null;
  threatName: string | null;
  classification: string | null;
  threatSeverity: S1ThreatSeverity | null;
  /** The vendor's verdict (`malicious`, `suspicious`), kept beside the severity made from it. */
  confidenceLevel: string | null;
  processName: string | null;
  filePath: string | null;
  mitigationStatus: string | null;
  incidentStatus: string | null;
  detectedAt: string | null;
  /** When the console got the threat; later than detectedAt for an agent that was offline. */
  reportedAt: string | null;
  updatedAt: string | null;
  resolvedAt: string | null;
  mitreTechniques?: unknown;
}

export interface PagedResult<T> {
  results: T[];
  /** The list is not complete: the page limit was reached, or a page was empty but named a next one. */
  truncated: boolean;
}

export interface S1ActionResponse {
  activityId: string | null;
  raw: unknown;
}

export interface S1ActivityStatus {
  status: S1ActionStatus;
  details?: unknown;
}

interface S1ClientOptions {
  managementUrl: string;
  apiToken: string;
  timeoutMs?: number;
  maxPages?: number;
}

const DEFAULT_MAX_PAGES = 25;

/**
 * Error thrown for a non-OK SentinelOne API HTTP response.
 *
 * SECURITY: `.message` is deliberately body-free — it is just our own request
 * metadata (`SentinelOne API <method> <pathname> failed (<status>)`), none of
 * which is attacker-influenced. The raw upstream response body is preserved on
 * `.responseBody` for SERVER-SIDE logging ONLY. It must never be persisted to a
 * tenant-visible column (e.g. `s1_integrations.lastSyncError`, the action
 * dispatch result surfaced via routes/AI tools): although SentinelOne's host is
 * a fixed `.sentinelone.net` vendor host (not a tenant-controlled SSRF oracle),
 * reflecting the upstream body back to tenants is an information-hygiene leak —
 * the same rule we apply to {@link DnsProviderHttpError}. `truncateError`
 * (s1Sync.ts / actions.ts) reads the body-free `.message` (and additionally
 * redacts it defense-in-depth), so the `.responseBody` is automatically kept out
 * of the tenant column; the server-side loggers (`logSyncFailureServerSide` in
 * s1Sync.ts, `logActionDispatchFailureServerSide` in actions.ts) log
 * `.responseBody` (redacted) server-side instead.
 */
export class SentinelOneHttpError extends Error {
  public readonly status: number;
  public readonly responseBody: string;

  constructor(method: HttpMethod, pathname: string, status: number, responseBody: string) {
    // Body-free message: only our own request metadata, never the upstream body.
    super(`SentinelOne API ${method} ${pathname} failed (${status})`);
    this.name = 'SentinelOneHttpError';
    this.status = status;
    this.responseBody = responseBody;
  }
}

function normalizeManagementUrl(rawUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('SentinelOneClient: managementUrl must be a valid URL');
  }

  if (parsed.protocol !== 'https:') {
    throw new Error('SentinelOneClient: managementUrl must use HTTPS');
  }

  // Re-assert the vendor-domain allowlist at the point of egress (the route guard
  // also enforces it at write time). Fail closed so a token is never sent to a host
  // outside `.sentinelone.net`, even if a future non-route caller skips the guard.
  const host = parsed.hostname.toLowerCase();
  if (!S1_HOSTNAME_ALLOWLIST.some((suffix) => host.endsWith(suffix))) {
    throw new Error('SentinelOneClient: managementUrl host is not an allowed SentinelOne console');
  }

  parsed.username = '';
  parsed.password = '';
  parsed.hash = '';
  parsed.search = '';
  parsed.pathname = parsed.pathname.replace(/\/+$/, '');
  return parsed.toString().replace(/\/+$/, '');
}

function parseMaxPages(raw: string | undefined): number | null {
  if (!raw) return null;
  const parsed = Number.parseInt(raw.trim(), 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return null;
  return parsed;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function asArray(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is Record<string, unknown> => Boolean(asRecord(item)));
}

function str(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

/**
 * Severity for a threat that carries only a confidence, as v2.1 threats do.
 * Never `critical`: the vendor does not say that.
 */
const SEVERITY_BY_CONFIDENCE: Record<string, S1ThreatSeverity> = {
  malicious: 'high',
  suspicious: 'medium',
};

function mapActivityStatus(value: unknown): S1ActionStatus {
  const normalized = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (normalized.includes('fail') || normalized.includes('error')) return 'failed';
  if (normalized.includes('done') || normalized.includes('success') || normalized.includes('complete')) return 'completed';
  if (normalized.includes('progress') || normalized.includes('running') || normalized.includes('active')) return 'in_progress';
  if (normalized.length > 0) {
    console.warn(`[SentinelOneClient] Unrecognized activity status "${value}", defaulting to 'queued'`);
  }
  return 'queued';
}

/**
 * HTTP client for the SentinelOne Management API v2.1.
 *
 * Pagination: Uses cursor-based pagination. The response includes
 * `pagination.nextCursor` which is passed as a `cursor` query parameter
 * on subsequent requests. A configurable `maxPages` safeguard prevents
 * runaway pagination.
 */
export class SentinelOneClient {
  private readonly baseUrl: string;
  private readonly apiToken: string;
  private readonly timeoutMs: number;
  readonly maxPages: number;

  constructor(opts: S1ClientOptions) {
    if (!opts.managementUrl || opts.managementUrl.trim().length === 0) {
      throw new Error('SentinelOneClient: managementUrl is required');
    }
    if (!opts.apiToken || opts.apiToken.trim().length === 0) {
      throw new Error('SentinelOneClient: apiToken is required');
    }
    this.baseUrl = normalizeManagementUrl(opts.managementUrl);
    this.apiToken = opts.apiToken;
    this.timeoutMs = Math.max(1_000, opts.timeoutMs ?? 30_000);
    const envMaxPages = parseMaxPages(process.env.S1_SYNC_MAX_PAGES);
    this.maxPages = Math.max(1, opts.maxPages ?? envMaxPages ?? DEFAULT_MAX_PAGES);
  }

  /**
   * `oldest` change first is for reading the whole list over several calls, as in
   * {@link listThreats}; `newest` keeps the latest changes when the page limit cuts in.
   */
  async listAgents(updatedSince?: Date, first: 'newest' | 'oldest' = 'newest'): Promise<PagedResult<S1Agent>> {
    const query: Record<string, string> = {
      limit: '200',
      sortBy: 'updatedAt',
      sortOrder: first === 'oldest' ? 'asc' : 'desc'
    };
    if (updatedSince) {
      query.updatedAt__gte = updatedSince.toISOString();
    }
    const paged = await this.fetchPaged('/web/api/v2.1/agents', query);
    const results = paged.results
      .map((row) => this.normalizeAgent(row))
      .filter((row): row is S1Agent => Boolean(row));
    return { results, truncated: paged.truncated };
  }

  async listSites(): Promise<S1Site[]> {
    const payload = await this.requestJson<Record<string, unknown>>(
      '/web/api/v2.1/sites',
      'GET',
      undefined,
      { limit: '100' }
    );

    const data = asRecord(payload.data);
    const sites = asArray(data?.sites);
    return sites
      .map((row) => this.normalizeSite(row))
      .filter((row): row is S1Site => Boolean(row));
  }

  /**
   * Oldest change first: when the page limit cuts the answer off, everything up to
   * the last threat's `updatedAt` has been read and the next call can go on there.
   */
  async listThreats(updatedSince?: Date): Promise<PagedResult<S1Threat>> {
    const query: Record<string, string> = {
      limit: '200',
      sortBy: 'updatedAt',
      sortOrder: 'asc'
    };
    if (updatedSince) {
      query.updatedAt__gte = updatedSince.toISOString();
    }
    const paged = await this.fetchPaged('/web/api/v2.1/threats', query);
    const results = paged.results
      .map((row) => this.normalizeThreat(row))
      .filter((row): row is S1Threat => Boolean(row));
    return { results, truncated: paged.truncated };
  }

  async isolateAgents(agentIds: string[], isolate = true): Promise<S1ActionResponse> {
    const normalizedIds = Array.from(new Set(agentIds.map((id) => id.trim()).filter((id) => id.length > 0)));
    if (normalizedIds.length === 0) {
      return { activityId: null, raw: { message: 'No agent IDs provided' } };
    }

    const endpoint = isolate
      ? '/web/api/v2.1/agents/actions/disconnect'
      : '/web/api/v2.1/agents/actions/connect';

    const raw = await this.requestJson<Record<string, unknown>>(endpoint, 'POST', {
      filter: { ids: normalizedIds }
    });

    return {
      activityId: this.extractActivityId(raw),
      raw
    };
  }

  async runThreatAction(action: S1ThreatAction, threatIds: string[]): Promise<S1ActionResponse> {
    const normalizedIds = Array.from(new Set(threatIds.map((id) => id.trim()).filter((id) => id.length > 0)));
    if (normalizedIds.length === 0) {
      return { activityId: null, raw: { message: 'No threat IDs provided' } };
    }

    const endpointByAction: Record<S1ThreatAction, string> = {
      kill: '/web/api/v2.1/threats/mitigate/kill',
      quarantine: '/web/api/v2.1/threats/mitigate/quarantine',
      rollback: '/web/api/v2.1/threats/mitigate/rollback'
    };

    const raw = await this.requestJson<Record<string, unknown>>(endpointByAction[action], 'POST', {
      filter: { ids: normalizedIds }
    });

    return {
      activityId: this.extractActivityId(raw),
      raw
    };
  }

  async getActivityStatus(activityId: string): Promise<S1ActivityStatus> {
    const raw = await this.requestJson<Record<string, unknown>>(
      `/web/api/v2.1/activities/${encodeURIComponent(activityId)}`,
      'GET'
    );

    const dataRecord = asRecord(raw.data) ?? raw;
    const rawStatus =
      dataRecord.status ??
      dataRecord.activityStatus ??
      dataRecord.state ??
      dataRecord.result;

    return {
      status: mapActivityStatus(rawStatus),
      details: raw
    };
  }

  private normalizeAgent(row: Record<string, unknown>): S1Agent | null {
    const id = str(row.id) ?? str(row.agentId) ?? str(row.uuid);
    if (!id) {
      const msg = '[SentinelOneClient] Dropping agent record with no recognizable ID';
      console.warn(msg);
      captureException(new Error(msg));
      return null;
    }

    return {
      id,
      uuid: str(row.uuid),
      computerName: str(row.computerName) ?? str(row.hostname),
      machineType: str(row.machineType),
      siteId: str(row.siteId),
      siteName: str(row.siteName),
      osName: str(row.osName),
      networkInterfaces: Array.isArray(row.networkInterfaces) ? row.networkInterfaces as Array<{ inet?: string[] }> : undefined,
      infected: typeof row.infected === 'boolean' ? row.infected : null,
      activeThreats: typeof row.activeThreats === 'number' ? row.activeThreats : null,
      isActive: typeof row.isActive === 'boolean' ? row.isActive : null,
      policyName: str(row.policyName),
      lastSeen: str(row.lastSeen),
      updatedAt: str(row.updatedAt),
    };
  }

  private normalizeSite(row: Record<string, unknown>): S1Site | null {
    const id = str(row.id) ?? str(row.siteId);
    if (!id) {
      const msg = '[SentinelOneClient] Dropping site record with no recognizable ID';
      console.warn(msg);
      captureException(new Error(msg));
      return null;
    }

    return {
      siteId: id,
      siteName: row.name == null ? null : String(row.name),
      registrationToken: row.registrationToken == null ? null : String(row.registrationToken),
    };
  }

  private normalizeThreat(row: Record<string, unknown>): S1Threat | null {
    const id = str(row.id) ?? str(row.threatId);
    if (!id) {
      const msg = '[SentinelOneClient] Dropping threat record with no recognizable ID';
      console.warn(msg);
      captureException(new Error(msg));
      return null;
    }

    // A v2.1 record nests its fields; the flat form is the fallback. The top-level
    // `mitigationStatus` of a v2.1 record is an array of action reports, which
    // str() does not take as text.
    const info = asRecord(row.threatInfo);
    const agent = asRecord(row.agentRealtimeInfo);
    const confidenceLevel = str(info?.confidenceLevel);
    const rawSeverity = str(row.threatSeverity) ?? str(row.severity);
    const severity = rawSeverity || !confidenceLevel
      ? this.normalizeSeverityValue(rawSeverity)
      : SEVERITY_BY_CONFIDENCE[confidenceLevel.trim().toLowerCase()] ?? 'unknown';

    return {
      id,
      agentId: str(agent?.agentId) ?? str(row.agentId),
      siteId: str(agent?.siteId) ?? str(asRecord(row.agentDetectionInfo)?.siteId),
      threatName: str(info?.threatName) ?? str(row.threatName),
      classification: str(info?.classification) ?? str(row.classification),
      threatSeverity: severity,
      confidenceLevel,
      processName: str(info?.originatorProcess) ?? str(row.processName),
      filePath: str(info?.filePath) ?? str(row.filePath),
      mitigationStatus: str(info?.mitigationStatus) ?? str(row.mitigationStatus) ?? str(row.status),
      incidentStatus: str(info?.incidentStatus),
      detectedAt: str(info?.identifiedAt) ?? str(info?.createdAt) ?? str(row.detectedAt) ?? str(row.createdAt),
      reportedAt: str(info?.createdAt),
      updatedAt: str(info?.updatedAt),
      resolvedAt: str(row.resolvedAt),
      mitreTechniques: row.mitreTechniques ?? row.mitreTactics,
    };
  }

  private normalizeSeverityValue(value: string | null): S1ThreatSeverity | null {
    if (!value) return null;
    const lower = value.trim().toLowerCase();
    if (lower.includes('critical')) return 'critical';
    if (lower.includes('high')) return 'high';
    if (lower.includes('medium')) return 'medium';
    if (lower.includes('low')) return 'low';
    return 'unknown';
  }

  private async fetchPaged(path: string, query: Record<string, string>): Promise<PagedResult<Record<string, unknown>>> {
    const results: Record<string, unknown>[] = [];
    let cursor: string | null = null;
    let pageCount = 0;

    while (pageCount < this.maxPages) {
      pageCount += 1;
      const params: Record<string, string> = cursor ? { ...query, cursor } : query;
      const payload: Record<string, unknown> = await this.requestJson<Record<string, unknown>>(path, 'GET', undefined, params);

      // Not an empty page: whoever takes the list for complete would lose what is behind it.
      if (!Array.isArray(payload.data)) {
        const error = new Error(`SentinelOne API GET ${path} returned no array in "data"`);
        captureException(error);
        throw error;
      }
      const pageData = asArray(payload.data);
      results.push(...pageData);

      const pagination = asRecord(payload.pagination);
      const nextCursor: string | null =
        str(payload.nextCursor) ??
        str(pagination?.nextCursor) ??
        str(pagination?.next) ??
        null;

      if (!nextCursor) return { results, truncated: false };
      if (pageData.length === 0) {
        console.warn(
          `[SentinelOneClient] ${path} answered an empty page that names a next one; ` +
          `page=${pageCount}, fetched=${results.length}. Results are incomplete.`
        );
        return { results, truncated: true };
      }
      cursor = nextCursor;
    }

    console.warn(
      `[SentinelOneClient] Pagination limit reached for ${path}; ` +
      `maxPages=${this.maxPages}, fetched=${results.length}. Results are truncated; S1_SYNC_MAX_PAGES raises the limit.`
    );
    return { results, truncated: true };
  }

  private extractActivityId(payload: Record<string, unknown>): string | null {
    const data = asRecord(payload.data);
    return (
      str(payload.activityId) ??
      str(payload.activity_id) ??
      str(data?.activityId) ??
      str(data?.id) ??
      null
    );
  }

  private async requestJson<T extends Record<string, unknown>>(
    path: string,
    method: HttpMethod,
    body?: Record<string, unknown>,
    query?: Record<string, string>
  ): Promise<T> {
    const url = new URL(path, `${this.baseUrl}/`);
    if (query) {
      for (const [key, value] of Object.entries(query)) {
        if (value.length > 0) {
          url.searchParams.set(key, value);
        }
      }
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    try {
      const response = await safeFetch(url.toString(), {
        method,
        headers: {
          Authorization: `ApiToken ${this.apiToken}`,
          'Content-Type': 'application/json'
        },
        body: body ? JSON.stringify(body) : undefined,
        signal: controller.signal,
        timeoutMs: this.timeoutMs
      });

      if (!response.ok) {
        const text = await response.text().catch(() => '');
        // Body-free `.message` (status line); raw body kept on `.responseBody`
        // for server-side logging only — never reflect it to the tenant.
        throw new SentinelOneHttpError(method, url.pathname, response.status, text);
      }

      const payload = await response.json() as unknown;
      const parsed = asRecord(payload);
      if (!parsed) {
        throw new Error(`SentinelOne API ${method} ${url.pathname} returned a non-object JSON payload`);
      }
      return parsed as T;
    } finally {
      clearTimeout(timer);
    }
  }
}
