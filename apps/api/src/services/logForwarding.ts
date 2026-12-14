import { createHash } from 'crypto';
import { db } from '../db';
import { devices, organizations, partners } from '../db/schema';
import { readWithPartnerAxisVisibility } from '../db/partnerAxisRead';
import { eq } from 'drizzle-orm';
import { decryptForColumn } from './secretCrypto';
import { captureException } from './sentry';
import { safeFetch, SsrfBlockedError, ResponseTooLargeError } from './urlSafety';
import { readResponseTextPrefix } from './httpFailureMessage';

// The destination type and its pure resolver live in a dependency-free module
// so settings code (effectiveSettings, the partner inheritance bindings) can ask
// the same resolver without pulling in the DB and transport (#9762).
import {
  resolveForwardingDestination,
  type LogForwardingConfig,
} from './logForwardingDestination';

/**
 * Largest `_bulk` reply read from a receiver. A reply carries one item per
 * event, at most MAX_LOG_FORWARDING_EVENTS (500) per batch, each a few hundred
 * bytes (about 1 KiB with an error reason), so ~0.5 MB at most; 8 MiB is 16x
 * that. The receiver is tenant-configured, so its reply is not trusted to be
 * small.
 */
export const LOG_FORWARDING_MAX_RESPONSE_BYTES = 8 * 1024 * 1024;

/** Most of a refusal body read for the log line; the rest is cancelled unread. */
const REFUSAL_BODY_PREFIX_BYTES = 4 * 1024;

export {
  resolveForwardingDestination,
  type ForwardingDestinationSource,
  type LogForwardingConfig,
} from './logForwardingDestination';

interface EventLogDocument {
  deviceId: string;
  orgId: string;
  hostname: string;
  category: string;
  level: string;
  source: string;
  message: string;
  timestamp: string;
  details?: unknown;
}

interface BulkResult {
  indexed: number;
  errors: number;
}

export async function getOrgForwardingConfig(orgId: string): Promise<LogForwardingConfig | null> {
  const [org] = await db
    .select({ settings: organizations.settings, partnerId: organizations.partnerId })
    .from(organizations)
    .where(eq(organizations.id, orgId))
    .limit(1);

  if (!org) return null;

  // Resolve the relationship live under the caller's RLS context before
  // reading the partner-axis row, which org-scoped callers cannot see directly.
  const [partner] = await readWithPartnerAxisVisibility(() => db
    .select({ settings: partners.settings })
    .from(partners)
    .where(eq(partners.id, org.partnerId))
    .limit(1));

  const settings = (org.settings as Record<string, unknown>) ?? {};
  const partnerSettings = (partner?.settings as Record<string, unknown>) ?? {};
  const { source, config } = resolveForwardingDestination(partnerSettings.eventLogs, settings.logForwarding);
  if (!config) return null;
  const table = source === 'partner' ? 'partners' : 'organizations';
  return {
    ...config,
    // AAD must match the settings column that owns the selected credentials.
    elasticsearchApiKey: decryptForColumn(table, 'settings', config.elasticsearchApiKey) ?? undefined,
    elasticsearchPassword: decryptForColumn(table, 'settings', config.elasticsearchPassword) ?? undefined,
  };
}

/**
 * The destination for one device's events, or null when that device is not in
 * `orgId` (or no longer exists). A forwarding job names its org and device;
 * the org's external log store receives a device's events only while the
 * device belongs to that org, whoever wrote the job.
 */
export async function getDeviceForwardingConfig(orgId: string, deviceId: string): Promise<LogForwardingConfig | null> {
  const [device] = await db
    .select({ orgId: devices.orgId })
    .from(devices)
    .where(eq(devices.id, deviceId))
    .limit(1);
  if (!device || device.orgId !== orgId) {
    console.warn(`[logForwarding] Not forwarding: device ${deviceId} is not in org ${orgId}`);
    return null;
  }
  return getOrgForwardingConfig(orgId);
}

// ES/OpenSearch index names must be lowercase and may not contain
// \, /, *, ?, ", <, >, |, space, comma or #, and may not start with -, _ or +.
// Org ids are UUIDs (already lowercase hex + hyphens), so this is a defensive
// normalization rather than a required one.
function indexSafeOrgSegment(orgId: string): string {
  return orgId.toLowerCase().replace(/[^a-z0-9-]/g, '').replace(/^[-_+]+/, '') || 'unknown';
}

function buildAuthHeader(config: LogForwardingConfig): string | undefined {
  if (config.elasticsearchApiKey) {
    return `ApiKey ${config.elasticsearchApiKey}`;
  }
  if (config.elasticsearchUsername && config.elasticsearchPassword) {
    const creds = Buffer.from(`${config.elasticsearchUsername}:${config.elasticsearchPassword}`).toString('base64');
    return `Basic ${creds}`;
  }
  return undefined;
}

// Deterministic document id derived from the FULL document content. Makes
// indexing idempotent: re-sending a batch (full-batch or item-level retry)
// overwrites rather than duplicating, so retries are safe. Only byte-identical
// events collapse — hashing every field (not a subset) avoids silently dropping
// events that differ only in level/details, and serializing avoids the
// separator-collision risk of joining fields with a delimiter.
function docId(doc: EventLogDocument): string {
  return createHash('sha256').update(JSON.stringify(doc)).digest('hex');
}

function buildBulkBody(indexName: string, events: EventLogDocument[]): string {
  // Elasticsearch/OpenSearch bulk format: an action line followed by a source
  // line per document, NDJSON, with a mandatory trailing newline.
  return (
    events
      .flatMap((doc) => [
        JSON.stringify({ index: { _index: indexName, _id: docId(doc) } }),
        JSON.stringify(doc),
      ])
      .join('\n') + '\n'
  );
}

// 429 (rate limited) and 5xx (server/gateway) are transient — throwing lets
// the BullMQ worker retry with backoff, matching the old @elastic client which
// threw on non-2xx. Other 4xx (400/401/403/404) are terminal misconfiguration:
// retrying every batch 5x won't help, so we drop and surface to Sentry instead.
function isRetryableStatus(status: number): boolean {
  return status === 429 || status >= 500;
}

/**
 * Ship a batch of event documents to any Elasticsearch/OpenSearch-compatible
 * `_bulk` endpoint. Uses `safeFetch` (not the `@elastic/elasticsearch` client)
 * so non-Elastic sinks (OpenSearch, the Wazuh indexer) are not rejected by the
 * client's product check, and so the tenant-controlled URL is SSRF-guarded with
 * connect-time IP pinning (a DNS rebind cannot redirect us to an internal host).
 *
 * Throws on transient failures (transport errors, 429, 5xx, retryable per-item
 * errors) so the BullMQ worker retries; returns a counted result for
 * terminal/partial outcomes. Indexing is idempotent (deterministic `_id`), so a
 * batch retry never duplicates documents.
 */
export async function bulkIndexToEndpoint(
  config: LogForwardingConfig,
  events: EventLogDocument[],
  orgId?: string,
): Promise<BulkResult> {
  if (events.length === 0) return { indexed: 0, errors: 0 };

  const today = new Date().toISOString().slice(0, 10).replace(/-/g, '.');
  // A shared (partner-wide) destination gets its own index per org so that
  // one org's mapping (field types, dynamic keys under `details`) cannot
  // collide with or poison another org's documents in the same index.
  const indexName = config.sharedAcrossOrgs && orgId
    ? `${config.indexPrefix}-org-${indexSafeOrgSegment(orgId)}-${today}`
    : `${config.indexPrefix}-${today}`;
  const url = `${config.elasticsearchUrl.replace(/\/+$/, '')}/_bulk`;
  const orgSuffix = orgId ? ` org=${orgId}` : '';

  const headers: Record<string, string> = { 'content-type': 'application/x-ndjson' };
  const auth = buildAuthHeader(config);
  if (auth) headers.authorization = auth;

  let response: Response;
  try {
    response = await safeFetch(url, {
      method: 'POST',
      headers,
      body: buildBulkBody(indexName, events),
      timeoutMs: 30_000,
      maxBytes: LOG_FORWARDING_MAX_RESPONSE_BYTES,
      // A live body: a refusal is read only up to its prefix and the socket
      // is dropped there. `maxBytes` still bounds a success reply, but as a
      // stream error from the body read below, not as a rejected fetch.
      streamResponse: true,
    });
  } catch (err) {
    if (err instanceof SsrfBlockedError) {
      // Target resolves to an internal/blocked address — terminal, not worth
      // retrying. Surface it so the misconfiguration (or attack) is visible.
      const message = `[logForwarding] Bulk target blocked by SSRF guard${orgSuffix}: ${err.message}`;
      console.error(message);
      captureException(err);
      return { indexed: 0, errors: events.length };
    }
    if (err instanceof ResponseTooLargeError) {
      // The receiver replies with far more than a _bulk ack ever holds — a
      // durable misconfiguration, not transient. Retrying would resend the batch.
      // Report it like the other terminal drops so an operator can see it (#12823).
      console.error(`[logForwarding] Bulk reply exceeded ${LOG_FORWARDING_MAX_RESPONSE_BYTES} bytes${orgSuffix}; dropping batch`);
      captureException(err);
      return { indexed: 0, errors: events.length };
    }
    // Transport/TLS/timeout — transient, propagate so the worker retries.
    throw err;
  }

  if (!response.ok) {
    const detail = await readResponseTextPrefix(response, REFUSAL_BODY_PREFIX_BYTES)
      .then((prefix) => prefix.text)
      .catch(() => '');
    const message = `[logForwarding] Bulk request failed: HTTP ${response.status}${orgSuffix} ${detail.slice(0, 200)}`;
    if (isRetryableStatus(response.status)) {
      throw new Error(message);
    }
    // Terminal: drop the batch but make the misconfiguration visible.
    console.error(message);
    captureException(new Error(message));
    return { indexed: 0, errors: events.length };
  }

  // Some compatible sinks/proxies return 200 with an empty or non-JSON body.
  // The server accepted the batch, so treat it as indexed rather than throwing
  // (which would retry and risk wasted re-sends).
  let result: { errors?: boolean; items?: Array<{ index?: { status?: number; error?: unknown } }> };
  try {
    result = await response.json();
  } catch (err) {
    if (err instanceof ResponseTooLargeError) {
      // Same outcome as an over-size reply caught at the fetch: terminal.
      console.error(`[logForwarding] Bulk reply exceeded ${LOG_FORWARDING_MAX_RESPONSE_BYTES} bytes${orgSuffix}; dropping batch`);
      captureException(err);
      return { indexed: 0, errors: events.length };
    }
    if (!(err instanceof SyntaxError)) {
      // The body read itself failed (reset, timeout, deadline): transient,
      // as a transport failure before the reply is. The worker retries.
      throw err;
    }
    // 2xx but unparseable body (e.g. a proxy ack page). The server reported
    // success, so assume indexed — but surface it so a misbehaving proxy in
    // front of the sink is visible rather than silently masking dropped logs.
    console.warn(`[logForwarding] sink returned HTTP ${response.status} with a non-JSON body${orgSuffix}; assuming indexed`);
    return { indexed: events.length, errors: 0 };
  }

  if (!result.errors || !Array.isArray(result.items)) {
    return { indexed: events.length, errors: 0 };
  }

  const failed = result.items.filter((item) => item.index?.error);
  const retryable = failed.filter((item) => {
    const status = item.index?.status;
    return typeof status === 'number' && isRetryableStatus(status);
  });

  if (retryable.length > 0) {
    // Some docs hit transient backpressure (429 / es_rejected_execution_exception
    // / 5xx). The deterministic _id makes a whole-batch retry idempotent, so
    // throw to let BullMQ retry with backoff without creating duplicates.
    throw new Error(
      `[logForwarding] ${retryable.length}/${failed.length} bulk items retryable${orgSuffix}; retrying batch`,
    );
  }

  // Only terminal (poison) docs failed — they will never succeed, so drop them
  // but surface a sample so the mapping/format issue is debuggable.
  const sample = failed.slice(0, 3).map((item) => item.index?.error);
  console.error(`[logForwarding] ${failed.length} bulk items permanently rejected${orgSuffix}`, sample);
  captureException(
    new Error(`[logForwarding] ${failed.length} bulk items permanently rejected${orgSuffix}`),
  );

  return { indexed: events.length - failed.length, errors: failed.length };
}

export async function bulkIndexEvents(orgId: string, events: EventLogDocument[]): Promise<BulkResult> {
  const config = await getOrgForwardingConfig(orgId);
  if (!config) return { indexed: 0, errors: 0 };
  return bulkIndexToEndpoint(config, events, orgId);
}

/**
 * Retained for API compatibility with the worker shutdown path. The HTTP
 * transport keeps no per-org client/connection state (undici pools globally),
 * so there is nothing to clear.
 */
export function clearClientCache(): void {
  // no-op
}
