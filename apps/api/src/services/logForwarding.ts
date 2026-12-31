import { createHash } from 'crypto';
import { db } from '../db';
import { devices, organizations, partners } from '../db/schema';
import { readWithPartnerAxisVisibility } from '../db/partnerAxisRead';
import { eq, sql } from 'drizzle-orm';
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

export interface EventLogDocument {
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

/** Fewer documents than this can all be at fault themselves. */
const EVERY_ITEM_MIN = 6;

/**
 * Why the receiver took nothing of a request: it answered with this status (not
 * 429 or 5xx, which throw), it refused every document of it one by one
 * (`everyItem`), its address is not allowed, or its reply was too large to read.
 */
export type BulkRefusal = { status: number; everyItem?: true } | 'blocked_address' | 'oversized_reply';
export type BulkOutcome = BulkResult & { refused?: BulkRefusal };

/**
 * Is forwarding switched on for this organization? Does not open the credentials.
 * Every upload of event logs asks this, so it is one statement; for a caller without
 * system scope, in a transaction of its own. `orgId` must come from a verified context.
 */
export async function isForwardingOn(orgId: string): Promise<boolean> {
  const [row] = await readWithPartnerAxisVisibility(() => db
    .select({ orgForwarding: sql<unknown>`${organizations.settings}->'logForwarding'`, partnerForwarding: sql<unknown>`${partners.settings}->'eventLogs'` })
    .from(organizations)
    .innerJoin(partners, eq(partners.id, organizations.partnerId))
    .where(eq(organizations.id, orgId))
    .limit(1));
  return !!row && resolveForwardingDestination(row.partnerForwarding, row.orgForwarding).config !== null;
}

export async function getOrgForwardingConfig(orgId: string): Promise<LogForwardingConfig | null> {
  const { source, config } = await readDestination(orgId);
  if (!config) return null;
  const table = source === 'partner' ? 'partners' : 'organizations';
  return {
    ...config,
    // AAD must match the settings column that owns the selected credentials.
    elasticsearchApiKey: decryptForColumn(table, 'settings', config.elasticsearchApiKey) ?? undefined,
    elasticsearchPassword: decryptForColumn(table, 'settings', config.elasticsearchPassword) ?? undefined,
  };
}

/** The destination in force, with its credentials still sealed. */
async function readDestination(orgId: string): Promise<ReturnType<typeof resolveForwardingDestination>> {
  const [org] = await db
    .select({ settings: organizations.settings, partnerId: organizations.partnerId })
    .from(organizations)
    .where(eq(organizations.id, orgId))
    .limit(1);

  if (!org) return { source: 'none', config: null };

  // Resolve the relationship live under the caller's RLS context before
  // reading the partner-axis row, which org-scoped callers cannot see directly.
  const [partner] = await readWithPartnerAxisVisibility(() => db
    .select({ settings: partners.settings })
    .from(partners)
    .where(eq(partners.id, org.partnerId))
    .limit(1));

  const settings = (org.settings as Record<string, unknown>) ?? {};
  const partnerSettings = (partner?.settings as Record<string, unknown>) ?? {};
  return resolveForwardingDestination(partnerSettings.eventLogs, settings.logForwarding);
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

function buildBulkBody(events: EventLogDocument[], indexPrefix: string, placeOf: (index: number) => DocumentPlace): string {
  // Elasticsearch/OpenSearch bulk format: an action line followed by a source
  // line per document, NDJSON, with a mandatory trailing newline.
  return (
    events
      .flatMap((doc, index) => {
        const { day, id } = placeOf(index);
        return [
          JSON.stringify({ index: { _index: `${indexPrefix}-${day}`, _id: id ?? docId(doc) } }),
          JSON.stringify(doc),
        ];
      })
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
  const { refused: _refused, ...result } = await sendEventLogs(config, events, orgId);
  return result;
}

/** `2027.03.02`, the day part of an index name. */
export const indexDay = (at: Date): string => at.toISOString().slice(0, 10).replace(/-/g, '.');

/** Where a document goes: the day of its index, and its id (without one: a hash of its content). */
export interface DocumentPlace { day: string; id?: string }

/**
 * `bulkIndexToEndpoint`, and why nothing was taken. `placeOf` says where each event
 * goes. It must not depend on when the event is sent: a repeat replaces the first
 * copy only under the same id in the same index.
 */
export async function sendEventLogs(
  config: LogForwardingConfig,
  events: EventLogDocument[],
  orgId?: string,
  placeOf?: (index: number) => DocumentPlace,
): Promise<BulkOutcome> {
  if (events.length === 0) return { indexed: 0, errors: 0 };

  const today = indexDay(new Date());
  // A shared (partner-wide) destination gets its own index per org so that
  // one org's mapping (field types, dynamic keys under `details`) cannot
  // collide with or poison another org's documents in the same index.
  const indexPrefix = config.sharedAcrossOrgs && orgId
    ? `${config.indexPrefix}-org-${indexSafeOrgSegment(orgId)}`
    : config.indexPrefix;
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
      body: buildBulkBody(events, indexPrefix, placeOf ?? (() => ({ day: today }))),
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
      return { indexed: 0, errors: events.length, refused: 'blocked_address' };
    }
    if (err instanceof ResponseTooLargeError) {
      // The receiver replies with far more than a _bulk ack ever holds — a
      // durable misconfiguration, not transient. Retrying would resend the batch.
      // Report it like the other terminal drops so an operator can see it (#12823).
      console.error(`[logForwarding] Bulk reply exceeded ${LOG_FORWARDING_MAX_RESPONSE_BYTES} bytes${orgSuffix}; dropping batch`);
      captureException(err);
      return { indexed: 0, errors: events.length, refused: 'oversized_reply' };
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
    return { indexed: 0, errors: events.length, refused: { status: response.status } };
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
      return { indexed: 0, errors: events.length, refused: 'oversized_reply' };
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

  // Every document was refused: for access or for an index that cannot be written
  // (a key without the right, a full or closed index), or so many for any other
  // reason that it is not a fault of the events (a mapping that fits none).
  const status = failed[0]?.index?.status ?? 0;
  if (failed.length === events.length
    && (events.length >= EVERY_ITEM_MIN || failed.every((item) => [401, 403, 404].includes(item.index?.status ?? 0)))) {
    const message = `[logForwarding] the destination refused every document${orgSuffix}: HTTP ${status}`;
    console.error(message, failed[0]?.index?.error);
    captureException(new Error(message));
    return { indexed: 0, errors: events.length, refused: { status, everyItem: true } };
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
