import { createHash } from 'node:crypto';
import { Job, type JobsOptions, Queue, Worker } from 'bullmq';
import { and, eq, inArray, isNotNull, sql } from 'drizzle-orm';
import * as dbModule from '../db';
import {
  dnsEventAggregations,
  devices,
  deviceNetwork,
  dnsActionEnum,
  dnsFilterIntegrations,
  dnsPolicies,
  dnsSecurityEvents,
  dnsThreatCategoryEnum,
  isDnsThreatCategory,
  type DnsAction,
  type DnsIntegrationConfig,
  type DnsPolicyDomain,
  type DnsThreatCategory
} from '../db/schema';
import { syncIntervalMinutesFromConfig } from '../services/dnsFilterSyncInterval';
import {
  createDnsProvider,
  DnsProviderHttpError,
  type DnsEvent,
  type DnsEventSlice,
  type DnsEventSliceTruncation,
  type DnsEventSliceWalkEnd
} from '../services/dnsProviders';
import { isStoredDnsAction } from '../services/dnsProviders/syncScope';
import { getBullMQConnection } from '../services/redis';
import { bullmqJobId, isReusableState } from '../services/bullmqUtils';
import { decryptForColumn } from '../services/secretCrypto';
import { captureException } from '../services/sentry';
import { redactLogMessage } from '../services/logRedaction';
import { SsrfBlockedError } from '../services/urlSafety';
import { EVENT_TYPES } from '../services/eventBus';
import { stableEventId } from '../services/eventIds';
import { stageEvents, type StagedEvent } from '../services/eventOutbox';
import { attachWorkerObservability } from './workerObservability';
import { parsePendingRemovals, pendingRemovalsAfterSync } from '../services/dnsPolicyPendingRemovals';

const { db } = dbModule;
const runWithSystemDbAccess = async <T>(fn: () => Promise<T>): Promise<T> => {
  if (typeof dbModule.withSystemDbAccessContext !== 'function') {
    throw new Error('[DnsSyncJob] withSystemDbAccessContext is not available — DB module may not have loaded correctly');
  }
  return dbModule.withSystemDbAccessContext(fn);
};

const DNS_SYNC_QUEUE = 'dns-sync';
// Literal on purpose: scheduleRegistry.contract.test.ts must read the repeat
// interval statically. dnsFilterSyncInterval.test.ts pins it to
// DNS_SYNC_INTERVAL_MINUTES.DEFAULT so the two cannot drift.
export const DEFAULT_SYNC_INTERVAL_MINUTES = 15;

const VALID_ACTIONS = new Set(dnsActionEnum.enumValues);
const VALID_CATEGORIES = new Set(dnsThreatCategoryEnum.enumValues);
const DATE_KEY_RE = /^(\d{4}-\d{2}-\d{2})/;

interface SyncIntegrationJobData {
  type: 'sync-integration';
  integrationId: string;
}

interface SyncAllJobData {
  type: 'sync-all';
}

interface PolicySyncOperation {
  add: string[];
  /**
   * Never removed from the provider: removals come from
   * `dns_policies.pending_removals` (services/dnsPolicyPendingRemovals.ts).
   * Only a job queued before that record existed carries this field. Any
   * domain listed here that the record does not hold (and that is not back in
   * the policy) is reported on the policy instead of being marked synced.
   */
  remove?: string[];
}

const UNRECORDED_REMOVALS_NAMED_MAX = 10;

function unrecordedRemovalsSyncError(domains: string[]): string {
  const named = domains.slice(0, UNRECORDED_REMOVALS_NAMED_MAX).join(', ');
  const more = domains.length > UNRECORDED_REMOVALS_NAMED_MAX
    ? ` and ${domains.length - UNRECORDED_REMOVALS_NAMED_MAX} more`
    : '';
  return `These domains were removed before an upgrade and may still be on the provider's list: ${named}${more}. `
    + 'Add each one to this policy and remove it again to sync the removal.';
}

interface SyncPolicyJobData {
  type: 'sync-policy';
  policyId: string;
  operations?: PolicySyncOperation;
}

type DnsSyncJobData = SyncIntegrationJobData | SyncAllJobData | SyncPolicyJobData;

let dnsSyncQueue: Queue<DnsSyncJobData> | null = null;
let dnsSyncWorker: Worker<DnsSyncJobData> | null = null;

interface EventAggregationDelta {
  orgId: string;
  date: string;
  integrationId: string | null;
  deviceId: string | null;
  domain: string | null;
  category: DnsThreatCategory | null;
  totalQueries: number;
  blockedQueries: number;
  allowedQueries: number;
}

export function getDnsSyncQueue(): Queue<DnsSyncJobData> {
  if (!dnsSyncQueue) {
    dnsSyncQueue = new Queue<DnsSyncJobData>(DNS_SYNC_QUEUE, {
      connection: getBullMQConnection()
    });
  }
  return dnsSyncQueue;
}

/** Tenant-visible message for an integration host the SSRF guard blocked (#8023). */
export const SSRF_BLOCKED_SYNC_ERROR =
  'Host resolves to a private/blocked address — not reachable from the hosted service.';

/** Max length persisted to a tenant-visible sync-error column. */
const SYNC_ERROR_MAX_LENGTH = 2000;

/**
 * Build the message to persist in a tenant-visible sync-error column
 * (`dns_filter_integrations.lastSyncError` / `dns_policies.syncError`).
 *
 * SECURITY: For a {@link DnsProviderHttpError} we store ONLY its `.message`
 * (the `HTTP <status> <statusText>` status line; the DNSFilter provider adds
 * DNSFilter's own vetted error text, see DnsProviderHttpError). The raw upstream
 * response body lives on `.responseBody` and is logged server-side by the
 * caller — never returned to the tenant, because for self-hosted Pi-hole/AdGuard
 * the tenant controls the endpoint host and an echoed body would be a
 * partial-read oracle for arbitrary public hosts. Other error types
 * (transport/SSRF/config) carry no upstream body, so their message is safe to
 * store. `redactLogMessage` is still applied as defense-in-depth (e.g. a
 * Pi-hole error could echo back the `?auth=<apiKey>` secret).
 */
export function tenantVisibleSyncError(error: unknown): string {
  // #8023: an SSRF block is a configuration condition. Show an actionable
  // message; never echo the resolved IPs (internal-address oracle).
  if (error instanceof SsrfBlockedError) return SSRF_BLOCKED_SYNC_ERROR;
  const message =
    error instanceof DnsProviderHttpError
      ? error.message // "HTTP <status> <statusText>"; DNSFilter adds its own vetted error text (see DnsProviderHttpError)
      : error instanceof Error
        ? error.message
        : String(error);
  return redactLogMessage(message).slice(0, SYNC_ERROR_MAX_LENGTH);
}

/**
 * Log full failure detail to the SERVER-SIDE log only. For an upstream HTTP
 * error this includes the (redacted) response body that we deliberately keep
 * out of the tenant-visible column.
 */
function logSyncFailureServerSide(
  context: Record<string, unknown>,
  error: unknown
): void {
  if (error instanceof DnsProviderHttpError) {
    console.error(
      '[DnsSyncJob] sync failed (upstream HTTP error)',
      JSON.stringify({
        ...context,
        status: error.status,
        statusText: error.statusText,
        // Redacted: a Pi-hole upstream body can echo back `?auth=<apiKey>`.
        responseBody: redactLogMessage(error.responseBody),
      })
    );
    return;
  }
  console.error(
    '[DnsSyncJob] sync failed',
    JSON.stringify({
      ...context,
      error: redactLogMessage(error instanceof Error ? error.message : String(error)),
    })
  );
}

function parseIntegrationConfig(value: unknown): DnsIntegrationConfig {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return {};
  }
  return value as DnsIntegrationConfig;
}

function normalizeDomain(domain: unknown): string | null {
  if (typeof domain !== 'string') return null;
  const normalized = domain.trim().toLowerCase().replace(/\.$/, '');
  if (!normalized || normalized.length > 500) return null;
  return normalized;
}

function normalizeAction(action: unknown): DnsAction {
  if (typeof action === 'string' && VALID_ACTIONS.has(action as DnsAction)) {
    return action as DnsAction;
  }
  const normalized = typeof action === 'string' ? action.toLowerCase() : '';
  if (normalized.includes('block')) return 'blocked';
  if (normalized.includes('redirect')) return 'redirected';
  return 'allowed';
}

export function normalizeThreatCategory(value: unknown): DnsThreatCategory | null {
  if (typeof value !== 'string' || !value.trim()) return null;

  const normalized = value.trim().toLowerCase().replace(/\s+/g, '_').replace(/-/g, '_');
  if (VALID_CATEGORIES.has(normalized as DnsThreatCategory)) {
    return normalized as DnsThreatCategory;
  }

  if (normalized.includes('phish')) return 'phishing';
  if (normalized.includes('malware')) return 'malware';
  if (normalized.includes('bot')) return 'botnet';
  if (normalized.includes('ransom')) return 'ransomware';
  if (normalized.includes('crypto')) return 'cryptomining';
  if (normalized.includes('spam')) return 'spam';
  if (normalized.includes('adult')) return 'adult_content';
  if (normalized.split('_').some((token) => token === 'adware' || token === 'ads' || token === 'ad' || token.startsWith('advert'))) {
    return 'adware';
  }
  if (normalized.includes('gambl')) return 'gambling';
  if (normalized.includes('social')) return 'social_media';
  if (normalized.includes('stream')) return 'streaming';

  return 'unknown';
}

function normalizeQueryType(value: unknown): string {
  if (typeof value !== 'string') return 'A';
  const normalized = value.trim().toUpperCase();
  return normalized.length > 0 ? normalized.slice(0, 10) : 'A';
}

function normalizeSourceIp(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const normalized = value.trim();
  return normalized.length > 0 && normalized.length <= 45 ? normalized : null;
}

function normalizeSourceHost(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const normalized = value.trim();
  return normalized.length > 0 ? normalized.slice(0, 255) : null;
}

function normalizeThreatType(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const normalized = value.trim();
  return normalized.length > 0 ? normalized.slice(0, 100) : null;
}

function createFallbackProviderEventId(integrationId: string, event: DnsEvent): string {
  const seed = [
    integrationId,
    event.timestamp.toISOString(),
    event.domain,
    event.queryType,
    event.action,
    event.sourceIp ?? '',
    event.sourceHostname ?? ''
  ].join('|');
  return createHash('sha256').update(seed).digest('hex').slice(0, 48);
}

function normalizePolicyDomains(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const output: string[] = [];

  for (const item of value) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const domain = normalizeDomain((item as DnsPolicyDomain).domain);
    if (!domain || seen.has(domain)) continue;
    seen.add(domain);
    output.push(domain);
  }

  return output;
}

/**
 * Policy domains the provider may not have seen: never-synced policy, or a
 * domain whose `addedAt` is after `lastSynced` (or unparseable). Pure.
 */
export function unsyncedPolicyDomains(value: unknown, lastSynced: Date | null | undefined): string[] {
  if (!Array.isArray(value)) return [];
  const cutoff = lastSynced ? lastSynced.getTime() : null;
  const out: string[] = [];
  for (const item of value) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const entry = item as DnsPolicyDomain;
    const domain = normalizeDomain(entry.domain);
    if (!domain) continue;
    const added = entry.addedAt ? Date.parse(entry.addedAt) : NaN;
    if (cutoff === null || Number.isNaN(added) || added > cutoff) out.push(domain);
  }
  return out;
}

function normalizeDomainList(domains: string[] | undefined): string[] {
  if (!Array.isArray(domains)) return [];
  const seen = new Set<string>();
  const output: string[] = [];
  for (const domain of domains) {
    const normalized = normalizeDomain(domain);
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    output.push(normalized);
  }
  return output;
}

function toDateKey(value: Date): string {
  const iso = value.toISOString();
  const match = DATE_KEY_RE.exec(iso);
  return match?.[1] ?? iso.slice(0, 10);
}

function chunk<T>(items: T[], size: number): T[][] {
  if (items.length === 0) return [];
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

/**
 * Apply a per-domain provider mutation strictly sequentially — one provider
 * API call at a time, never concurrently.
 *
 * The DNS provider add/remove domain methods are NOT safe to run in parallel:
 * several providers expose only a "replace the entire rule array" API (e.g.
 * AdGuard Home's `set_rules`), so each method performs a read-modify-write
 * (GET current rules -> mutate -> POST full array). Running N of these
 * concurrently means all N read the same baseline and each POSTs its own
 * array — last write wins and silently drops the other N-1 domains' changes,
 * while the policy-sync job still records `sync_status='synced'`. That is
 * silent tenant data loss (issue #827).
 *
 * Sequential execution guarantees every call observes the previous call's
 * write. Domain counts per policy are small and these are cheap HTTP calls,
 * so serialization has negligible cost. Do NOT reintroduce concurrency here
 * without a per-provider guarantee that the mutation API is incremental
 * rather than full-array.
 */
export async function runSequentialDomainMutations(
  domains: string[],
  operation: (domain: string) => Promise<void>
): Promise<void> {
  for (const domain of domains) {
    await operation(domain);
  }
}

async function addUniqueJob(
  queue: Queue<DnsSyncJobData>,
  name: string,
  data: DnsSyncJobData,
  jobId: string,
  opts: Omit<JobsOptions, 'jobId'> = {}
): Promise<string> {
  const existing = await queue.getJob(jobId);
  if (existing) {
    const state = await existing.getState();
    if (isReusableState(state)) {
      return String(existing.id);
    }
    await existing.remove().catch((err) => {
      console.warn(`[DnsSyncJob] Failed to remove stale job ${jobId}:`, err instanceof Error ? err.message : err);
    });
  }

  const job = await queue.add(name, data, {
    jobId,
    ...opts
  });
  return String(job.id);
}

async function persistAggregationDeltas(deltas: EventAggregationDelta[]): Promise<void> {
  if (deltas.length === 0) return;
  for (const batch of chunk(deltas, 500)) {
    await db.insert(dnsEventAggregations).values(batch);
  }
}

async function mapDevicesByIp(orgId: string): Promise<Map<string, string>> {
  const rows = await db
    .select({
      deviceId: deviceNetwork.deviceId,
      ipAddress: deviceNetwork.ipAddress
    })
    .from(deviceNetwork)
    .innerJoin(devices, eq(deviceNetwork.deviceId, devices.id))
    .where(
      and(
        eq(devices.orgId, orgId),
        isNotNull(deviceNetwork.ipAddress)
      )
    );

  const byIp = new Map<string, string>();
  for (const row of rows) {
    if (!row.ipAddress) continue;
    byIp.set(row.ipAddress, row.deviceId);
  }
  return byIp;
}

export async function scheduleDnsEventSync(integrationId?: string): Promise<string> {
  const queue = getDnsSyncQueue();
  if (integrationId) {
    return addUniqueJob(
      queue,
      'sync-integration',
      { type: 'sync-integration', integrationId },
      `sync-integration-${integrationId}`,
      { removeOnComplete: true, removeOnFail: true }
    );
  }

  return addUniqueJob(
    queue,
    'sync-all',
    { type: 'sync-all' },
    'sync-all-manual',
    { removeOnComplete: true, removeOnFail: true }
  );
}

export async function schedulePolicySync(
  policyId: string,
  operations?: Partial<PolicySyncOperation>
): Promise<string> {
  const queue = getDnsSyncQueue();
  return addUniqueJob(
    queue,
    'sync-policy',
    {
      type: 'sync-policy',
      policyId,
      // Only the additions travel with the job; removals are read from the
      // policy's server-side record when the job runs.
      operations: operations
        ? { add: normalizeDomainList(operations.add) }
        : undefined
    },
    bullmqJobId('sync-policy', policyId),
    { removeOnComplete: true, removeOnFail: true }
  );
}

/** A push that was queued with the change has its time; after this the regular sync takes it. */
const POLICY_PENDING_GRACE_MINUTES = 2;
/** A change that waited longer than this is not sent any more; its author decides again. */
const POLICY_PENDING_MAX_AGE_HOURS = 24;
const POLICY_SWEEP_LIMIT = 500;
export const POLICY_CHANGE_TOO_OLD =
  'This change was not sent to the DNS provider within a day. Add or remove a domain to send all changes.';

/** A change that was given up, or that the next sweep gives up. An edit makes the policy `pending` again, from now. */
const policyChangeIsTooOld = (policy: { syncStatus: string | null; syncError: string | null; updatedAt: Date }): boolean =>
  (policy.syncStatus === 'error' && policy.syncError === POLICY_CHANGE_TOO_OLD)
  || (policy.syncStatus === 'pending' && Date.now() - policy.updatedAt.getTime() > POLICY_PENDING_MAX_AGE_HOURS * 3_600_000);

const hasUnsentChange = (policy: { domains: unknown; pendingRemovals: unknown; lastSynced: Date | null }): boolean =>
  parsePendingRemovals(policy.pendingRemovals).length > 0 || unsyncedPolicyDomains(policy.domains, policy.lastSynced).length > 0;

/**
 * Policies whose last change has not reached the provider (`sync_status`
 * 'pending') are pushed by the regular sync, so a change does not depend on the
 * one job that was queued with it. The push works from the policy itself; it is
 * told to send only what the provider has not seen yet (`operations`).
 *
 * A change that has waited for more than a day is not sent: the filter at the
 * provider would change at a moment nobody expects. The policy shows an error
 * that says so. A policy that is `pending` although the provider has everything
 * becomes `synced`. Policies of a connection that is switched off stay as they are.
 */
async function sweepPendingPolicies(): Promise<{ queued: number; tooOld: number }> {
  const { due, tooOld } = await runWithSystemDbAccess(async () => {
    const waiting = and(
      eq(dnsPolicies.syncStatus, 'pending'),
      sql`${dnsPolicies.integrationId} IN (SELECT ${dnsFilterIntegrations.id} FROM ${dnsFilterIntegrations} WHERE ${dnsFilterIntegrations.isActive})`,
    );
    const waitedTooLong = and(waiting, sql`${dnsPolicies.updatedAt} < (now() AT TIME ZONE 'UTC') - ${POLICY_PENDING_MAX_AGE_HOURS}::int * interval '1 hour'`);
    const old = await db
      .select({ id: dnsPolicies.id, domains: dnsPolicies.domains, pendingRemovals: dnsPolicies.pendingRemovals, lastSynced: dnsPolicies.lastSynced })
      .from(dnsPolicies)
      .where(waitedTooLong)
      .orderBy(dnsPolicies.updatedAt)
      .limit(POLICY_SWEEP_LIMIT);
    const unsent = new Set(old.filter((policy) => hasUnsentChange(policy)).map((policy) => policy.id));
    // The age is asked again, so that an edit made meanwhile stays pending.
    const close = async (ids: string[], values: { syncStatus: 'error' | 'synced'; syncError: string | null }) => {
      if (ids.length > 0) await db.update(dnsPolicies).set(values).where(and(waitedTooLong, inArray(dnsPolicies.id, ids)));
    };
    await close([...unsent], { syncStatus: 'error', syncError: POLICY_CHANGE_TOO_OLD });
    await close(old.filter((policy) => !unsent.has(policy.id)).map((policy) => policy.id), { syncStatus: 'synced', syncError: null });
    const rows = await db
      .select({ id: dnsPolicies.id })
      .from(dnsPolicies)
      .where(and(
        waiting,
        sql`${dnsPolicies.updatedAt} < (now() AT TIME ZONE 'UTC') - ${POLICY_PENDING_GRACE_MINUTES}::int * interval '1 minute'`,
        sql`${dnsPolicies.updatedAt} >= (now() AT TIME ZONE 'UTC') - ${POLICY_PENDING_MAX_AGE_HOURS}::int * interval '1 hour'`,
      ))
      .orderBy(dnsPolicies.updatedAt)
      .limit(POLICY_SWEEP_LIMIT);
    return { due: rows, tooOld: unsent.size };
  });
  if (tooOld > 0) console.warn(`[DnsSyncJob] ${tooOld} policy change(s) waited for more than ${POLICY_PENDING_MAX_AGE_HOURS} h and were not sent`);
  let queued = 0;
  for (const policy of due) {
    try {
      await schedulePolicySync(policy.id, { add: [] });
      queued += 1;
    } catch (error) {
      console.error(`[DnsSyncJob] Failed to queue the pending changes of policy ${policy.id}:`, error);
      captureException(error instanceof Error ? error : new Error(String(error)));
    }
  }
  return { queued, tooOld };
}

async function processSyncAll(): Promise<{ queued: number; policiesQueued: number }> {
  const queue = getDnsSyncQueue();
  // On its own: a failure here must not stop the event sync, nor the other way round.
  const policiesQueued = await sweepPendingPolicies().then((sweep) => sweep.queued).catch((error: unknown) => {
    console.error('[DnsSyncJob] Reading the pending policies failed:', error);
    captureException(error instanceof Error ? error : new Error(String(error)));
    return 0;
  });
  const now = Date.now();

  // Read inside a short DB context — dns_filter_integrations is tenant-scoped,
  // so a contextless read under breeze_app RLS silently returns 0 rows (#1375).
  // The enqueue below then runs with no transaction held (#1105/#1697).
  const integrations = await runWithSystemDbAccess(() =>
    db
      .select({
        id: dnsFilterIntegrations.id,
        lastSync: dnsFilterIntegrations.lastSync,
        config: dnsFilterIntegrations.config
      })
      .from(dnsFilterIntegrations)
      .where(eq(dnsFilterIntegrations.isActive, true))
  );

  const dueIntegrations = integrations.filter((integration) => {
    const config = parseIntegrationConfig(integration.config);
    const intervalMinutes = syncIntervalMinutesFromConfig(config);
    if (!integration.lastSync) return true;
    const elapsedMs = now - integration.lastSync.getTime();
    return elapsedMs >= intervalMinutes * 60 * 1000;
  });

  if (dueIntegrations.length === 0) {
    return { queued: 0, policiesQueued };
  }

  await Promise.all(
    dueIntegrations.map((integration) => addUniqueJob(
      queue,
      'sync-integration',
      { type: 'sync-integration', integrationId: integration.id },
      `sync-integration-${integration.id}`,
      { removeOnComplete: true, removeOnFail: true }
    ))
  );

  return { queued: dueIntegrations.length, policiesQueued };
}

// Phase 3 of a DNS event sync: turn the fetched provider events into security
// event rows + aggregation deltas, and mark the
// integration synced — all inside a single DB context. Extracted so the
// provider fetch in processSyncIntegration runs OUTSIDE any held transaction
// (#1697); the caller wraps this in runWithSystemDbAccess. Returns the number
// of newly-inserted security events.
async function persistDnsEventSync(params: {
  orgId: string;
  integrationId: string;
  config: DnsIntegrationConfig;
  events: DnsEvent[];
  until: Date;
}): Promise<number> {
  const { orgId, integrationId, config, events, until } = params;

  const categoriesFilter = new Set(
    (config.categories ?? [])
      .map((item) => normalizeThreatCategory(item))
      .filter((item): item is DnsThreatCategory => item !== null)
  );
  const devicesByIp = await mapDevicesByIp(orgId);

  const values = events.flatMap((event) => {
    const domain = normalizeDomain(event.domain);
    if (!domain) return [];

    const action = normalizeAction(event.action);
    // #10054 — allowed queries are stored only when the integration opted in.
    // Every provider reports an action per event (Cloudflare per sampled
    // group), so this is safe to apply before insert for all of them.
    if (!isStoredDnsAction(action, config)) return [];
    const category = normalizeThreatCategory(event.category);

    if (categoriesFilter.size > 0) {
      if (!category || !categoriesFilter.has(category)) {
        return [];
      }
    }

    const sourceIp = normalizeSourceIp(event.sourceIp);
    const deviceId = sourceIp ? (devicesByIp.get(sourceIp) ?? null) : null;

    return [{
      orgId,
      integrationId,
      deviceId,
      timestamp: event.timestamp,
      domain,
      queryType: normalizeQueryType(event.queryType),
      action,
      category,
      threatType: normalizeThreatType(event.threatType),
      sourceIp,
      sourceHostname: normalizeSourceHost(event.sourceHostname),
      providerEventId: normalizeSourceHost(event.providerEventId) ?? createFallbackProviderEventId(integrationId, event),
      metadata: event.metadata ?? null
    }];
  });

  let insertedCount = 0;
  const aggregationMap = new Map<string, EventAggregationDelta>();
  const threats: StagedEvent[] = [];

  for (const batch of chunk(values, 500)) {
    const inserted = await db
      .insert(dnsSecurityEvents)
      .values(batch)
      .onConflictDoNothing({
        target: [dnsSecurityEvents.integrationId, dnsSecurityEvents.providerEventId]
      })
      .returning({
        orgId: dnsSecurityEvents.orgId,
        integrationId: dnsSecurityEvents.integrationId,
        deviceId: dnsSecurityEvents.deviceId,
        timestamp: dnsSecurityEvents.timestamp,
        domain: dnsSecurityEvents.domain,
        category: dnsSecurityEvents.category,
        action: dnsSecurityEvents.action,
        providerEventId: dnsSecurityEvents.providerEventId
      });

    insertedCount += inserted.length;

    for (const row of inserted) {
      const day = toDateKey(row.timestamp);
      const category = row.category as DnsThreatCategory | null;
      const key = [
        row.orgId,
        day,
        row.integrationId ?? '',
        row.deviceId ?? '',
        row.domain ?? '',
        category ?? ''
      ].join('|');

      const current = aggregationMap.get(key) ?? {
        orgId: row.orgId,
        date: day,
        integrationId: row.integrationId,
        deviceId: row.deviceId,
        domain: row.domain,
        category,
        totalQueries: 0,
        blockedQueries: 0,
        allowedQueries: 0
      };

      current.totalQueries += 1;
      if (row.action === 'blocked') current.blockedQueries += 1;
      if (row.action === 'allowed') current.allowedQueries += 1;
      aggregationMap.set(key, current);

      // #829 — emit dns.threat.blocked so the existing event-bus
      // subscribers (webhookDelivery, automationWorker, alert rules) can
      // consume the signal. Only fire for actually-blocked THREAT events
      // (#6692): content-policy blocks (social_media, streaming, gambling,
      // adult_content) and `unknown` are the filter enforcing policy, not a
      // security incident, and publish nothing. An "allowed" query never
      // publishes.
      if (row.action === 'blocked' && isDnsThreatCategory(category)) {
        threats.push({
          type: EVENT_TYPES.DNS_THREAT_BLOCKED,
          orgId: row.orgId,
          payload: {
            deviceId: row.deviceId,
            domain: row.domain,
            category,
            integrationId: row.integrationId,
            timestamp: row.timestamp.toISOString(),
          },
          source: 'dns-sync-job',
          // The provider's id of the query; the same pair is unique on the table.
          options: { eventId: stableEventId('dns.threat.blocked', integrationId, row.providerEventId), priority: 'high' },
        });
      }
    }
  }
  // Stored with the rows and published after the slice has committed.
  await stageEvents(threats);

  await persistAggregationDeltas(Array.from(aggregationMap.values()));

  // Retention (config.retentionDays) is applied by the daily batched sweep in
  // jobs/dnsSecurityRetention.ts, to events AND aggregations (#10020) — not
  // here, where an unbatched DELETE rode on every successful slice.

  await db
    .update(dnsFilterIntegrations)
    .set({
      lastSync: until,
      lastSyncStatus: 'success',
      lastSyncError: null,
      totalEventsProcessed: sql`${dnsFilterIntegrations.totalEventsProcessed} + ${insertedCount}`,
      updatedAt: new Date()
    })
    // #10019 — never overwrite the 'deleting' marker of a row a DELETE has stopped.
    .where(and(eq(dnsFilterIntegrations.id, integrationId), eq(dnsFilterIntegrations.isActive, true)));

  return insertedCount;
}

/** Truncated windows named in `lastSyncError`; the rest are counted. */
const MAX_LISTED_TRUNCATIONS = 3;

/**
 * Tenant-visible account of the windows a walk could only partly fetch
 * (#10047). Built only from timestamps and counts — never provider response
 * text, which must not reach `lastSyncError`.
 */
function describeTruncations(truncations: readonly DnsEventSliceTruncation[]): string {
  const listed = truncations
    .slice(0, MAX_LISTED_TRUNCATIONS)
    .map((t) => `${t.from.toISOString()}..${t.to.toISOString()} (${t.reachableRecords} fetched)`)
    .join(', ');
  const more = truncations.length - MAX_LISTED_TRUNCATIONS;
  return (
    `${truncations.length} ${truncations.length === 1 ? 'window' : 'windows'} held more records than the ` +
    'provider lets a sync page through; records past that limit were not fetched and will not be retried: ' +
    listed +
    (more > 0 ? `, and ${more} more` : '')
  );
}

function describeStoppedShort(stoppedShort: { from: Date; to: Date }): string {
  return (
    `Reached the per-run request budget; ${stoppedShort.from.toISOString()}..` +
    `${stoppedShort.to.toISOString()} not yet fetched, resumes next run`
  );
}

/**
 * Record how a sliced walk ended, in one write after its slices are persisted:
 *
 * - Some slice could only be partly fetched (#10047) → `lastSyncStatus =
 *   'truncated'`, with the affected windows in `lastSyncError`. Those records
 *   are past the provider's paging limit and are never fetched, so this is
 *   data loss, not a catch-up: it is distinct from `partial`, and outranks it
 *   when a run is both (the message then carries both). The slices were still
 *   checkpointed — re-fetching them would hit the same limit.
 * - Stopped short at the provider's request budget (#10018) → `lastSyncStatus
 *   = 'partial'` with the unfetched range in `lastSyncError`. `lastSync` is
 *   left at the last completed slice (or where it was, if none completed), so
 *   the next run resumes there. Without this the row kept the previous run's
 *   `success` while it fell days behind.
 * - A new slice width → merged into `config.syncSliceWidthMs` with jsonb `||`
 *   (no read-modify-write of the tenant's settings), to seed the next run.
 *
 * Both statuses describe the LAST run: the next run's first completed slice
 * writes `success` again, and a run that reaches `until` cleanly leaves it.
 */
async function recordSliceWalkEnd(
  integrationId: string,
  config: DnsIntegrationConfig,
  end: DnsEventSliceWalkEnd,
  truncations: readonly DnsEventSliceTruncation[]
): Promise<void> {
  const { stoppedShort, sliceWidthMs } = end;
  const widthChanged = sliceWidthMs !== undefined && sliceWidthMs !== config.syncSliceWidthMs;

  let status: { lastSyncStatus: 'truncated' | 'partial'; lastSyncError: string } | undefined;
  if (truncations.length > 0) {
    status = {
      lastSyncStatus: 'truncated',
      lastSyncError:
        describeTruncations(truncations) + (stoppedShort ? `. Also: ${describeStoppedShort(stoppedShort)}` : '')
    };
  } else if (stoppedShort) {
    status = { lastSyncStatus: 'partial', lastSyncError: describeStoppedShort(stoppedShort) };
  }
  if (!status && !widthChanged) return;

  await db
    .update(dnsFilterIntegrations)
    .set({
      ...(status ?? {}),
      ...(widthChanged
        ? {
            config: sql`${dnsFilterIntegrations.config} || jsonb_build_object('syncSliceWidthMs', ${sliceWidthMs}::bigint)`
          }
        : {}),
      updatedAt: new Date()
    })
    // #10019 — never overwrite the 'deleting' marker of a row a DELETE has stopped.
    .where(and(eq(dnsFilterIntegrations.id, integrationId), eq(dnsFilterIntegrations.isActive, true)));
}

// Exported for focused catch-block coverage (#1035 item 2): a unit test mocks
// the provider to throw a DnsProviderHttpError carrying a distinctive upstream
// body marker and asserts the SSRF read-oracle invariant — the tenant-visible
// `lastSyncError` column gets only the body-free status line while the full
// (redacted) body lands in the server-side log.
export async function processSyncIntegration(data: SyncIntegrationJobData): Promise<{
  integrationId: string;
  fetched: number;
  inserted: number;
}> {
  // Phase 1 — read the integration row in its own short DB context, so the
  // provider fetch (Phase 2) holds no open transaction (#1697).
  const [integration] = await runWithSystemDbAccess(() =>
    db
      .select()
      .from(dnsFilterIntegrations)
      .where(eq(dnsFilterIntegrations.id, data.integrationId))
      .limit(1)
  );

  if (!integration || !integration.isActive) {
    return { integrationId: data.integrationId, fetched: 0, inserted: 0 };
  }

  const config = parseIntegrationConfig(integration.config);
  // Windows the provider could only partly fetch (#10047), recorded on the
  // integration once the walk ends — after every slice's `success` write — or,
  // if the run fails after one, in the error it records instead.
  const truncations: DnsEventSliceTruncation[] = [];

  try {
    const provider = createDnsProvider({
      provider: integration.provider,
      apiKey: decryptForColumn('dns_filter_integrations', 'api_key', integration.apiKey),
      apiSecret: decryptForColumn('dns_filter_integrations', 'api_secret', integration.apiSecret),
      config
    });

    const since = integration.lastSync
      ? new Date(integration.lastSync.getTime() - 60 * 1000)
      : new Date(Date.now() - 24 * 60 * 60 * 1000);
    const until = new Date();

    // A provider either hands back its whole window at once (one slice ending
    // at `until`) or yields it in chronological slices (Umbrella, whose API
    // cannot page past ~10k events per window — #7207). A sliced walk starts
    // at the width the previous run ended on and returns how it ended (#10018).
    const iterator: AsyncGenerator<DnsEventSlice, DnsEventSliceWalkEnd | void, undefined> =
      provider.syncEventSlices
        ? provider.syncEventSlices(since, until, { initialSliceMs: config.syncSliceWidthMs })
        : (async function* () {
            yield { events: await provider.syncEvents(since, until), until };
          })();

    let fetched = 0;
    let inserted = 0;
    let walkEnd: DnsEventSliceWalkEnd | undefined;
    try {
      for (;;) {
        // Phase 2 — fetch the next slice with NO DB context held
        // (#1105/#1697). The ~20s-timeout HTTP must not pin a pooled
        // connection, so each resume of the provider's walk runs outside one.
        const step = await dbModule.runOutsideDbContext(() => iterator.next());
        if (step.done) {
          walkEnd = step.value || undefined;
          break;
        }
        const slice = step.value;

        // Phase 3 — persist this slice in ONE context (security events,
        // aggregations, and `lastSync` advanced to the
        // slice's end commit together). Per slice, not per run: a failure on
        // a later slice keeps every earlier one, and the next run resumes
        // from the last checkpoint instead of retrying — and re-losing — the
        // whole window (#7207). Overlap between slices, and the one-minute
        // `since` overlap above, is deduped by the providerEventId conflict.
        inserted += await runWithSystemDbAccess(() =>
          persistDnsEventSync({
            orgId: integration.orgId,
            integrationId: integration.id,
            config,
            events: slice.events,
            until: slice.until,
          })
        );
        fetched += slice.events.length;
        if (slice.truncated) truncations.push(slice.truncated);
      }
    } finally {
      // Release any provider-held session (best-effort; see
      // DnsProvider.dispose — relevant for the seat-limited Pi-hole v6
      // client). Closing the walk first runs the provider's own cleanup when
      // a persist failed mid-walk. Cleanup failures are logged, never thrown:
      // a throw from a `finally` would replace the error that got us here,
      // and a failed cleanup must not fail a sync that otherwise succeeded.
      await dbModule.runOutsideDbContext(async () => {
        for (const [step, cleanup] of [
          ['close event walk', () => iterator.return?.()],
          ['dispose provider', () => provider.dispose?.()],
        ] as const) {
          try {
            await cleanup();
          } catch (cleanupErr) {
            console.error(
              `[DnsSyncJob] ${step} failed for integration ${integration.id}:`,
              redactLogMessage(cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr))
            );
            captureException(cleanupErr instanceof Error ? cleanupErr : new Error(String(cleanupErr)));
          }
        }
      });
    }

    if (walkEnd || truncations.length > 0) {
      const end = walkEnd ?? {};
      await runWithSystemDbAccess(() => recordSliceWalkEnd(integration.id, config, end, truncations));
    }

    return {
      integrationId: integration.id,
      fetched,
      inserted
    };
  } catch (error) {
    // Full detail (including the upstream response body, redacted) goes to the
    // SERVER-SIDE log only.
    logSyncFailureServerSide({ integrationId: integration.id, orgId: integration.orgId }, error);
    // Store ONLY a body-free, redacted message in the tenant-visible column.
    // Pi-hole puts the API key in the URL query string (?auth=<key>) and an
    // upstream body could echo arbitrary public-host content (SSRF read
    // oracle) — neither may land in dnsFilterIntegrations.lastSyncError.
    // Record on a FRESH transaction so it survives Phase 3's rollback. Guard the
    // write itself so a failure to record the status can't mask the original
    // sync error (which is re-thrown below, except a recorded SsrfBlockedError — #8023).
    let recorded = false;
    try {
      await dbModule.runOutsideDbContext(() =>
        runWithSystemDbAccess(() =>
          db
            .update(dnsFilterIntegrations)
            .set({
              lastSyncStatus: 'error',
              // A truncated slice is already checkpointed, so the next run
              // starts past it: if the loss is not named here, it is never
              // recorded at all (#10047).
              lastSyncError:
                truncations.length > 0
                  ? `${tenantVisibleSyncError(error)}. Earlier in this run: ${describeTruncations(truncations)}`
                  : tenantVisibleSyncError(error),
              updatedAt: new Date()
            })
            .where(and(eq(dnsFilterIntegrations.id, integration.id), eq(dnsFilterIntegrations.isActive, true)))
        )
      );
      recorded = true;
    } catch (dbErr) {
      console.error(`[DnsSyncJob] Failed to record sync error for integration ${integration.id}:`, dbErr);
      captureException(dbErr instanceof Error ? dbErr : new Error(String(dbErr)));
    }
    // #8023: a blocked host is user-visible configuration state (recorded
    // above), not a job failure — don't fail the job / report to Sentry.
    // Only when the status write succeeded; otherwise fall through and throw
    // so the condition isn't lost.
    if (error instanceof SsrfBlockedError && recorded) {
      return { integrationId: integration.id, fetched: 0, inserted: 0 };
    }
    throw error;
  }
}

// Exported for focused catch-block coverage (#1035 item 2) — same invariant as
// processSyncIntegration, but for the policy-sync path's tenant-visible
// `dns_policies.syncError` column.
export async function processPolicySync(data: SyncPolicyJobData): Promise<{
  policyId: string;
  added: number;
  removed: number;
}> {
  // Phase 1 — read the policy + its integration in a short DB context, so the
  // provider mutations (Phase 2) hold no open transaction (#1697).
  const [row] = await runWithSystemDbAccess(() =>
    db
      .select({
        policy: dnsPolicies,
        integration: dnsFilterIntegrations
      })
      .from(dnsPolicies)
      .innerJoin(dnsFilterIntegrations, eq(dnsPolicies.integrationId, dnsFilterIntegrations.id))
      .where(eq(dnsPolicies.id, data.policyId))
      .limit(1)
  );

  if (!row) {
    return { policyId: data.policyId, added: 0, removed: 0 };
  }
  // The queue can hold a job for longer than its change is good for. The sweep
  // (sweepPendingPolicies) records what became of the change; nothing is sent.
  if (row.integration.isActive === false || policyChangeIsTooOld(row.policy)) {
    console.warn(`[DnsSyncJob] The change of policy ${row.policy.id} is not sent: its connection is switched off, or it waited too long`);
    return { policyId: data.policyId, added: 0, removed: 0 };
  }

  const config = parseIntegrationConfig(row.integration.config);
  // Stamped as last_synced on success: a domain added while this run is in
  // flight has addedAt > this, so the next run still treats it as unsynced.
  const syncStartedAt = new Date();

  // The policy as this run read it: an edit since then has its own outcome.
  const unchanged = and(
    eq(dnsPolicies.id, row.policy.id),
    sql`date_trunc('milliseconds', ${dnsPolicies.updatedAt}) = ${row.policy.updatedAt.toISOString()}::timestamp`
  );

  try {
    const provider = createDnsProvider({
      provider: row.integration.provider,
      apiKey: decryptForColumn('dns_filter_integrations', 'api_key', row.integration.apiKey),
      apiSecret: decryptForColumn('dns_filter_integrations', 'api_secret', row.integration.apiSecret),
      config
    });

    // #8404: reconcile only what the provider has not seen. Before #8337 policy
    // sync jobs never enqueued, so earlier edits sat unsynced; a delta-only push
    // would reach the provider for the latest edit, then mark the whole policy
    // `synced` while older domains were never pushed. `sync_status` cannot tell
    // us (every edit resets it to `pending`), so we compare each domain's
    // `addedAt` against `last_synced`: a healthy policy yields no backlog and
    // keeps today's delta-only push (no re-adds, O(delta) provider calls). A
    // never-synced policy, or one whose last attempt failed (last_synced is not
    // advanced on error), carries a backlog that is pushed alongside the delta.
    const policyDomains = normalizePolicyDomains(row.policy.domains);
    const stillPresent = new Set(policyDomains);
    let addDomains: string[];
    if (data.operations) {
      const wanted = new Set([
        ...normalizeDomainList(data.operations.add),
        ...unsyncedPolicyDomains(row.policy.domains, row.policy.lastSynced)
      ]);
      addDomains = policyDomains.filter((domain) => wanted.has(domain));
    } else {
      addDomains = policyDomains;
    }
    // Removals come only from the server's record of domains this policy
    // dropped (written by the edit paths), never from the queued job: a job
    // cannot name a domain for removal that this policy never held. A
    // recorded domain that is back in the policy is not removed.
    const recordedRemovals = parsePendingRemovals(row.policy.pendingRemovals);
    const removeDomains = normalizeDomainList(recordedRemovals.map((entry) => entry.domain))
      .filter((domain) => !stillPresent.has(domain));
    // A job queued before the record existed may list removals the record
    // never received. They are not acted on (see above), and the policy must
    // not read as synced while they may still be on the provider's list.
    const recordedDomains = new Set(normalizeDomainList(recordedRemovals.map((entry) => entry.domain)));
    const unrecordedRemovals = normalizeDomainList(data.operations?.remove ?? [])
      .filter((domain) => !recordedDomains.has(domain) && !stillPresent.has(domain));

    // Phase 2 — push domain mutations to the provider with NO DB context held
    // (#1105/#1697): this is a sequential loop of ~20s-timeout HTTP calls and
    // must not pin a pooled connection across the whole run. Mutations MUST run
    // sequentially — see runSequentialDomainMutations for why concurrency here
    // causes silent rule clobbering (issue #827).
    await dbModule.runOutsideDbContext(async () => {
      try {
        if (row.policy.type === 'blocklist') {
          await runSequentialDomainMutations(addDomains, (domain) => provider.addBlocklistDomain(domain));
          await runSequentialDomainMutations(removeDomains, (domain) => provider.removeBlocklistDomain(domain));
        } else {
          await runSequentialDomainMutations(addDomains, (domain) => provider.addAllowlistDomain(domain));
          await runSequentialDomainMutations(removeDomains, (domain) => provider.removeAllowlistDomain(domain));
        }
      } finally {
        // Release any provider-held session (best-effort; Pi-hole v6 only).
        await provider.dispose?.();
      }
    });

    // Phase 3 — mark the policy synced (or flag unrecorded removals) in a short context.
    // Clear exactly the record entries this run acted on; an edit that
    // recorded a removal while it ran keeps its entry for the next run.
    const removalsDone = recordedRemovals.length > 0 ? { pendingRemovals: pendingRemovalsAfterSync(recordedRemovals) } : null;
    await runWithSystemDbAccess(async () => {
      const marked = await db
        .update(dnsPolicies)
        .set({
          ...(unrecordedRemovals.length > 0
            ? { syncStatus: 'error' as const, syncError: unrecordedRemovalsSyncError(unrecordedRemovals) }
            : { syncStatus: 'synced' as const, syncError: null }),
          lastSynced: syncStartedAt,
          ...removalsDone,
          updatedAt: new Date()
        })
        .where(unchanged)
        .returning({ id: dnsPolicies.id });
      // An edit that was saved while this run pushed the older state stays
      // 'pending': its own job found this one running and was not queued, so the
      // regular sync takes it. last_synced stays too: a domain of that edit can
      // have been stamped just before this run began.
      if (marked.length === 0 && removalsDone) {
        await db.update(dnsPolicies).set(removalsDone).where(eq(dnsPolicies.id, row.policy.id));
      }
    });

    return {
      policyId: row.policy.id,
      added: addDomains.length,
      removed: removeDomains.length
    };
  } catch (error) {
    // Full detail (including the upstream response body, redacted) goes to the
    // SERVER-SIDE log only; the tenant-visible column gets a body-free message.
    // Record on a FRESH transaction so it survives any Phase 3 rollback. Guard
    // the write itself so a failure to record the status can't mask the original
    // sync error (which is re-thrown below, except a recorded SsrfBlockedError — #8023).
    logSyncFailureServerSide({ policyId: row.policy.id, orgId: row.integration.orgId }, error);
    let recorded = false;
    try {
      await dbModule.runOutsideDbContext(() =>
        runWithSystemDbAccess(() =>
          db
            .update(dnsPolicies)
            .set({
              syncStatus: 'error',
              syncError: tenantVisibleSyncError(error),
              updatedAt: new Date()
            })
            // An edit that was saved meanwhile stays 'pending', and is tried by itself.
            .where(unchanged)
        )
      );
      recorded = true;
    } catch (dbErr) {
      console.error(`[DnsSyncJob] Failed to record sync error for policy ${row.policy.id}:`, dbErr);
      captureException(dbErr instanceof Error ? dbErr : new Error(String(dbErr)));
    }
    // #8023: see processSyncIntegration — config condition, not a job failure.
    if (error instanceof SsrfBlockedError && recorded) {
      return { policyId: row.policy.id, added: 0, removed: 0 };
    }
    throw error;
  }
}

function createDnsSyncWorker(): Worker<DnsSyncJobData> {
  return new Worker<DnsSyncJobData>(
    DNS_SYNC_QUEUE,
    async (job: Job<DnsSyncJobData>) => {
      // No blanket withSystemDbAccessContext wrap — each path self-scopes its DB
      // contexts so the external DNS provider HTTP (event fetch / domain
      // mutations) runs with no pooled connection held in an open transaction
      // (#1105/#1697).
      switch (job.data.type) {
        case 'sync-all':
          return processSyncAll();
        case 'sync-integration':
          return processSyncIntegration(job.data);
        case 'sync-policy':
          return processPolicySync(job.data);
        default:
          throw new Error(`Unknown DNS sync job type: ${(job.data as { type: string }).type}`);
      }
    },
    {
      connection: getBullMQConnection(),
      concurrency: 4,
      lockDuration: 300_000,
      stalledInterval: 60_000,
      maxStalledCount: 2,
    }
  );
}

async function scheduleRepeatSyncAllJob(): Promise<void> {
  const queue = getDnsSyncQueue();
  const repeatables = await queue.getRepeatableJobs();
  for (const repeatable of repeatables) {
    if (repeatable.name === 'sync-all') {
      await queue.removeRepeatableByKey(repeatable.key);
    }
  }

  await queue.add(
    'sync-all',
    { type: 'sync-all' },
    {
      repeat: { every: DEFAULT_SYNC_INTERVAL_MINUTES * 60 * 1000 },
      removeOnComplete: { count: 10 },
      removeOnFail: { count: 20 }
    }
  );
}

/** The provider refused the customer's key. The sync error is already on the integration or policy row. */
function isDnsCredentialFailure(error: unknown): boolean {
  return error instanceof DnsProviderHttpError && (error.status === 401 || error.status === 403);
}

export async function initializeDnsSyncJob(): Promise<void> {
  dnsSyncWorker = createDnsSyncWorker();
  attachWorkerObservability(dnsSyncWorker, 'dnsSyncWorker', { isRecordedElsewhere: isDnsCredentialFailure });

  dnsSyncWorker.on('error', (error) => {
    console.error('[DnsSyncJob] Worker error:', error);
    captureException(error);
  });

  await scheduleRepeatSyncAllJob();
  await scheduleDnsEventSync();

  console.log('[DnsSyncJob] DNS sync worker initialized');
}

export async function shutdownDnsSyncJob(): Promise<void> {
  if (dnsSyncWorker) {
    await dnsSyncWorker.close();
    dnsSyncWorker = null;
  }

  if (dnsSyncQueue) {
    await dnsSyncQueue.close();
    dnsSyncQueue = null;
  }

  console.log('[DnsSyncJob] DNS sync worker shut down');
}

export const __testOnly = { processSyncAll };
