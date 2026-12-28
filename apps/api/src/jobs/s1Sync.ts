import { Job, Queue, Worker, type JobsOptions } from 'bullmq';
import { and, eq, inArray, isNotNull, notInArray, sql } from 'drizzle-orm';
import * as dbModule from '../db';
import {
  devices,
  deviceNetwork,
  organizations,
  s1Actions,
  s1Agents,
  s1Integrations,
  s1OrgMappings,
  s1Threats
} from '../db/schema';
import { getBullMQConnection } from '../services/redis';
import { isReusableState } from '../services/bullmqUtils';
import { decryptForColumn, encryptSecret } from '../services/secretCrypto';
import { S1_THREAT_ACTIONS, SentinelOneClient, SentinelOneHttpError, type S1ThreatAction, type S1ThreatStatus, type S1ActionStatus } from '../services/sentinelOne/client';
import { captureException } from '../services/sentry';
import { redactLogMessage } from '../services/logRedaction';
import { publishEvent } from '../services/eventBus';
import {
  recordS1ActionDispatch,
  recordS1ActionPollTransition,
  recordS1SyncRun
} from '../services/sentinelOne/metrics';
import { attachWorkerObservability } from './workerObservability';

const { db } = dbModule;
const runWithSystemDbAccess = async <T>(fn: () => Promise<T>): Promise<T> => {
  if (typeof dbModule.withSystemDbAccessContext !== 'function') {
    throw new Error('[S1SyncJob] withSystemDbAccessContext is unavailable');
  }
  return dbModule.withSystemDbAccessContext(fn);
};

const S1_SYNC_QUEUE = 's1-sync';
const AGENT_SYNC_EVERY_MS = 15 * 60 * 1000;
const THREAT_SYNC_EVERY_MS = 5 * 60 * 1000;
const ACTION_POLL_EVERY_MS = 60 * 1000;
const DEFAULT_JOB_ATTEMPTS = 3;
const DEFAULT_JOB_BACKOFF_MS = 2_000;
const MAX_ACTION_POLL_FAILURES = 5;
// Must stay well under VENDOR_VIEW_STALE_MS (24h) so absence is noticed before the
// coverage view would go stale.
const S1_FULL_AGENT_LISTING_EVERY_MS = 6 * 60 * 60 * 1000;
// s1_agents.status for a row the console no longer returns.
export const S1_AGENT_STATUS_ABSENT = 'absent';
// Key in s1_org_mappings.metadata: when this integration read all its threats again
// after the sync learned the v2.1 record form (before, it skipped every such threat
// and moved on). Any site row of the integration that has it means "done".
const S1_THREATS_REREAD_KEY = 'threatsRereadAt';

interface SyncIntegrationJobData {
  type: 'sync-integration';
  integrationId: string;
  syncAgents: boolean;
  syncThreats: boolean;
}

interface SyncAllAgentsJobData {
  type: 'sync-all-agents';
}

interface SyncAllThreatsJobData {
  type: 'sync-all-threats';
}

interface PollActionsJobData {
  type: 'poll-actions';
}

type S1SyncJobData =
  | SyncIntegrationJobData
  | SyncAllAgentsJobData
  | SyncAllThreatsJobData
  | PollActionsJobData;

let s1SyncQueue: Queue<S1SyncJobData> | null = null;
let s1SyncWorker: Worker<S1SyncJobData> | null = null;

interface IntegrationForSync {
  id: string;
  partnerId: string;
  managementUrl: string;
  isActive: boolean;
  lastSyncAt: Date | null;
  lastFullAgentSyncAt?: Date | null;
  threatRereadDue?: boolean;
}

interface DeviceCandidates {
  byHostname: Map<string, string>;
  byIp: Map<string, string>;
}

interface AgentContext {
  orgId: string;
  deviceId: string | null;
}

function toObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return {};
  }
  return { ...(value as Record<string, unknown>) };
}

function toDateOrNull(value: unknown): Date | null {
  if (typeof value !== 'string' || value.length === 0) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

export function normalizeSeverity(value: unknown): string {
  const normalized = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (normalized.includes('critical')) return 'critical';
  if (normalized.includes('high')) return 'high';
  if (normalized.includes('medium')) return 'medium';
  if (normalized.includes('low')) return 'low';
  return 'unknown';
}

/** What each mitigation status means. A word that is not here is an active threat. */
const THREAT_STATUS_BY_MITIGATION = new Map<string, S1ThreatStatus>([
  ['not_mitigated', 'active'],
  ['unmitigated', 'active'],
  ['unresolved', 'active'],
  ['active', 'active'],
  ['new', 'active'],
  ['quarantine_failed', 'active'],
  ['failed_quarantine', 'active'],
  ['in_progress', 'in_progress'],
  ['pending', 'in_progress'],
  ['quarantine_pending', 'in_progress'],
  ['pending_quarantine', 'in_progress'],
  ['quarantine_in_progress', 'in_progress'],
  ['quarantined', 'quarantined'],
  ['quarantine', 'quarantined'],
  ['mitigated', 'resolved'],
  ['marked_as_benign', 'resolved'],
  ['resolved', 'resolved'],
  ['suspicious_resolved', 'resolved'],
  ['clean', 'resolved'],
  ['cleaned', 'resolved'],
  ['closed', 'resolved'],
]);

function statusWord(value: unknown): string {
  return typeof value === 'string' ? value.trim().toLowerCase().replace(/[\s-]+/g, '_') : '';
}

/**
 * State of a threat from its mitigation status and its incident status. An
 * incident that someone resolved or is working on decides; otherwise
 * (`unresolved`, unknown or none) the mitigation status does.
 */
export function normalizeThreatStatus(mitigationStatus: unknown, incidentStatus?: unknown): S1ThreatStatus {
  const incident = statusWord(incidentStatus);
  if (incident === 'resolved' || incident === 'in_progress') return incident;
  return THREAT_STATUS_BY_MITIGATION.get(statusWord(mitigationStatus)) ?? 'active';
}

function isThreatAction(value: string): value is S1ThreatAction {
  return (S1_THREAT_ACTIONS as readonly string[]).includes(value);
}

export function truncateError(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  // Redact before truncating. S1 bearer tokens go in headers (not URL), but
  // an HTTP error message can still echo back a Cookie or Authorization
  // header — strip those before persisting to DB. For a SentinelOneHttpError
  // the `.message` is body-free by construction (status line only), so the
  // upstream response body never reaches the tenant-visible column.
  return redactLogMessage(message).slice(0, 2_000);
}

/**
 * Log full failure detail to the SERVER-SIDE log only. For an upstream HTTP
 * error this includes the (redacted) response body that we deliberately keep
 * out of the tenant-visible column (`s1_integrations.lastSyncError` /
 * `s1_actions.error`). The tenant column is written separately via
 * {@link truncateError}, which reads only the body-free `.message`.
 */
export function logSyncFailureServerSide(
  context: Record<string, unknown>,
  error: unknown
): void {
  if (error instanceof SentinelOneHttpError) {
    console.error(
      '[S1SyncJob] sync failed (upstream HTTP error)',
      JSON.stringify({
        ...context,
        status: error.status,
        // Redacted defense-in-depth: an upstream body could echo back a header.
        responseBody: redactLogMessage(error.responseBody),
      })
    );
    return;
  }
  console.error(
    '[S1SyncJob] sync failed',
    JSON.stringify({
      ...context,
      error: redactLogMessage(error instanceof Error ? error.message : String(error)),
    })
  );
}

export function dedupeThreatDetections<T extends { s1ThreatId: string }>(rows: T[]): T[] {
  const seen = new Set<string>();
  const deduped: T[] = [];
  for (const row of rows) {
    if (seen.has(row.s1ThreatId)) continue;
    seen.add(row.s1ThreatId);
    deduped.push(row);
  }
  return deduped;
}

export function applyPollFailure(
  payload: unknown,
  error: unknown,
  maxFailures = MAX_ACTION_POLL_FAILURES
): {
  payload: Record<string, unknown>;
  shouldFail: boolean;
  failureCount: number;
  error: string;
} {
  const current = toObject(payload);
  const priorCountRaw = Number(current.pollFailureCount ?? 0);
  const priorCount = Number.isFinite(priorCountRaw) ? Math.max(0, Math.round(priorCountRaw)) : 0;
  const failureCount = priorCount + 1;
  const errorMessage = truncateError(error);

  current.pollFailureCount = failureCount;
  current.lastPollError = errorMessage;
  current.lastPollAt = new Date().toISOString();

  return {
    payload: current,
    shouldFail: failureCount >= maxFailures,
    failureCount,
    error: errorMessage
  };
}

function getS1SyncQueue(): Queue<S1SyncJobData> {
  if (!s1SyncQueue) {
    s1SyncQueue = new Queue<S1SyncJobData>(S1_SYNC_QUEUE, {
      connection: getBullMQConnection()
    });
  }
  return s1SyncQueue;
}

async function addUniqueJob(
  queue: Queue<S1SyncJobData>,
  name: string,
  data: S1SyncJobData,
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
      console.warn(`[S1SyncJob] Failed to remove stale job ${jobId}:`, err instanceof Error ? err.message : err);
    });
  }

  const job = await queue.add(name, data, {
    jobId,
    attempts: DEFAULT_JOB_ATTEMPTS,
    backoff: {
      type: 'exponential',
      delay: DEFAULT_JOB_BACKOFF_MS
    },
    ...opts
  });
  return String(job.id);
}

async function listActiveIntegrations(): Promise<IntegrationForSync[]> {
  return db
    .select({
      id: s1Integrations.id,
      partnerId: s1Integrations.partnerId,
      managementUrl: s1Integrations.managementUrl,
      isActive: s1Integrations.isActive,
      lastSyncAt: s1Integrations.lastSyncAt,
      lastFullAgentSyncAt: s1Integrations.lastFullAgentSyncAt
    })
    .from(s1Integrations)
    .where(eq(s1Integrations.isActive, true));
}

/**
 * Match an S1 agent to a Breeze device by hostname (case-insensitive) then
 * by IP from any network interface. Returns null for unmatched agents, which
 * are still persisted with a null deviceId.
 */
export function resolveDeviceIdForAgent(
  agent: Record<string, unknown>,
  candidates: DeviceCandidates
): string | null {
  const hostname = typeof agent.computerName === 'string'
    ? agent.computerName.trim().toLowerCase()
    : null;

  if (hostname && candidates.byHostname.has(hostname)) {
    return candidates.byHostname.get(hostname) ?? null;
  }

  if (Array.isArray(agent.networkInterfaces)) {
    for (const iface of agent.networkInterfaces) {
      if (!iface || typeof iface !== 'object') continue;
      const inet = (iface as { inet?: unknown }).inet;
      if (!Array.isArray(inet)) continue;
      for (const ip of inet) {
        if (typeof ip !== 'string') continue;
        const deviceId = candidates.byIp.get(ip);
        if (deviceId) return deviceId;
      }
    }
  }

  return null;
}

/**
 * Load s1_org_mappings rows that have a mapped org, keyed by s1_site_id.
 * Only includes rows with non-null org_id (mirrors huntressSync loadMappedOrgIds).
 * Excludes provisional rows (s1_site_id starting with 'name:') which will be
 * reconciled by reconcileProvisionalSiteMappings before this is called.
 */
export async function mapSiteOrgIds(integrationId: string): Promise<Map<string, string>> {
  const rows = await db
    .select({
      s1SiteId: s1OrgMappings.s1SiteId,
      orgId: s1OrgMappings.orgId
    })
    .from(s1OrgMappings)
    .where(
      and(
        eq(s1OrgMappings.integrationId, integrationId),
        isNotNull(s1OrgMappings.orgId)
      )
    );

  const result = new Map<string, string>();
  for (const row of rows) {
    if (row.orgId) {
      result.set(row.s1SiteId, row.orgId);
    }
  }
  return result;
}

/**
 * Lock the integration row until the current transaction ends and return
 * whether it is active (null when it does not exist). NO KEY UPDATE, not
 * SHARE: the sync later updates this row (lastFullAgentSyncAt) in the same
 * transaction, and upgrading a share lock while a disconnect waits could
 * deadlock.
 */
async function lockIntegrationRow(integrationId: string): Promise<boolean | null> {
  const [row] = await db
    .select({ isActive: s1Integrations.isActive })
    .from(s1Integrations)
    .where(eq(s1Integrations.id, integrationId))
    .for('no key update');
  return row ? row.isActive : null;
}

/**
 * Upsert discovered sites (derived from the fetched agent list) into s1_org_mappings.
 * Sites are keyed on (integration_id, s1_site_id). On conflict, updates s1_site_name,
 * agents_count, and last_seen_at but DOES NOT overwrite a mapped org_id with null —
 * preserving any existing mapping.
 */
export async function upsertDiscoveredSites(params: {
  integrationId: string;
  partnerId: string;
  sites: Array<{ siteId: string; siteName: string | null; count: number; registrationToken: string | null }>;
}): Promise<void> {
  if (params.sites.length === 0) return;

  // A sync can fetch tokens just before the integration is disconnected. Lock
  // the integration row until this transaction ends and store tokens only
  // while it is active, so a disconnect either waits for this write and then
  // clears it, or has already committed and no token is written (#12691).
  // The sync already holds this lock in the same transaction (see
  // syncAgentsForIntegration), so this adds no new wait; the read decides storeTokens.
  const storeTokens = (await lockIntegrationRow(params.integrationId)) === true;

  const now = new Date();
  const values = params.sites.map((site) => ({
    integrationId: params.integrationId,
    partnerId: params.partnerId,
    s1SiteId: site.siteId,
    s1SiteName: site.siteName ?? null,
    agentsCount: site.count,
    registrationToken: storeTokens && site.registrationToken
      ? encryptSecret(site.registrationToken, { aad: 's1_org_mappings.registration_token' })
      : null,
    lastSeenAt: now,
    updatedAt: now,
  }));

  await db
    .insert(s1OrgMappings)
    .values(values)
    .onConflictDoUpdate({
      target: [s1OrgMappings.integrationId, s1OrgMappings.s1SiteId],
      set: {
        s1SiteName: sql`excluded.s1_site_name`,
        agentsCount: sql`excluded.agents_count`,
        // COALESCE so a sync that returns no token (listSites failed or omitted it)
        // preserves the existing one — never clobber a working deploy credential with NULL.
        registrationToken: sql`COALESCE(excluded.registration_token, s1_org_mappings.registration_token)`,
        lastSeenAt: sql`excluded.last_seen_at`,
        updatedAt: sql`excluded.updated_at`,
        // partnerId is updated in case the composite FK partner changes (rare)
        partnerId: sql`excluded.partner_id`,
        // org_id is NOT included here — COALESCE preserves the existing mapped value.
        // The full formula `COALESCE(s1_org_mappings.org_id, excluded.org_id)` would
        // require a raw SET expression; omitting org_id from the set clause achieves
        // the same effect (Drizzle leaves the column unchanged on conflict update).
      }
    });
}

/**
 * For each discovered real site, find a provisional row
 * (s1_site_id = 'name:' || siteName AND metadata->>'provisional' IS TRUE) for this
 * integration and reconcile it:
 *
 * Collision rule:
 *   - If NO real row yet exists for the discovered siteId: UPDATE the provisional row
 *     → set s1_site_id to the real id, clear provisional flag, preserve org_id.
 *   - If a real row ALREADY exists (would violate the unique index): DELETE the
 *     provisional row instead (the real row wins). We do not attempt to merge org_id
 *     because: (a) the real row was presumably created with the correct org_id or is
 *     awaiting manual mapping; (b) the provisional org_id came from a name-match
 *     heuristic and should not silently overwrite a deliberately-set real mapping.
 *
 * Run this BEFORE upsertDiscoveredSites so the carried org_id survives the upsert.
 */
export async function reconcileProvisionalSiteMappings(
  integrationId: string,
  discoveredSites: Array<{ siteId: string; siteName: string }>
): Promise<void> {
  if (discoveredSites.length === 0) return;

  for (const site of discoveredSites) {
    const provisionalKey = `name:${site.siteName}`;

    // Find a provisional row for this integration + name
    const [provisionalRow] = await db
      .select({
        id: s1OrgMappings.id,
        orgId: s1OrgMappings.orgId,
      })
      .from(s1OrgMappings)
      .where(
        and(
          eq(s1OrgMappings.integrationId, integrationId),
          eq(s1OrgMappings.s1SiteId, provisionalKey),
          // Only target rows flagged as provisional
          sql`(${s1OrgMappings.metadata}->>'provisional')::boolean IS TRUE`
        )
      )
      .limit(1);

    if (!provisionalRow) continue;

    // Check whether a real row for this siteId already exists
    const [existingReal] = await db
      .select({ id: s1OrgMappings.id })
      .from(s1OrgMappings)
      .where(
        and(
          eq(s1OrgMappings.integrationId, integrationId),
          eq(s1OrgMappings.s1SiteId, site.siteId)
        )
      )
      .limit(1);

    if (existingReal) {
      // Real row already exists — delete the provisional row (real wins).
      await db
        .delete(s1OrgMappings)
        .where(eq(s1OrgMappings.id, provisionalRow.id));
    } else {
      // No real row yet — rewrite provisional row to real site id.
      await db
        .update(s1OrgMappings)
        .set({
          s1SiteId: site.siteId,
          orgId: provisionalRow.orgId, // preserve mapped org
          metadata: sql`${s1OrgMappings.metadata} - 'provisional'`,
          updatedAt: new Date(),
        })
        .where(eq(s1OrgMappings.id, provisionalRow.id));
    }
  }
}

/**
 * Resolve an S1 agent's sync target (orgId + deviceId) using the stable S1 site id.
 * Returns null if the agent has no siteId or the site is not mapped to an org.
 * A null return means the agent should be SKIPPED (counted but not written).
 */
export function resolveAgentSyncTargetById(
  agent: { siteId: string | null; computerName?: string | null; networkInterfaces?: Array<{ inet?: string[] }> },
  siteOrgIds: Map<string, string>,
  candidatesByOrg: Map<string, DeviceCandidates>
): AgentContext | null {
  if (!agent.siteId) return null;
  const orgId = siteOrgIds.get(agent.siteId);
  if (!orgId) return null;
  const candidates = candidatesByOrg.get(orgId) ?? { byHostname: new Map(), byIp: new Map() };
  return {
    orgId,
    deviceId: resolveDeviceIdForAgent(agent as Record<string, unknown>, candidates)
  };
}

async function mapDeviceCandidatesByOrg(orgIds: string[]): Promise<Map<string, DeviceCandidates>> {
  const uniqueOrgIds = Array.from(new Set(orgIds));
  if (uniqueOrgIds.length === 0) return new Map();

  const rows = await db
    .select({
      orgId: devices.orgId,
      deviceId: devices.id,
      hostname: devices.hostname,
      ipAddress: deviceNetwork.ipAddress
    })
    .from(devices)
    .leftJoin(deviceNetwork, eq(deviceNetwork.deviceId, devices.id))
    .where(inArray(devices.orgId, uniqueOrgIds));

  const byOrg = new Map<string, DeviceCandidates>();
  for (const orgId of uniqueOrgIds) {
    byOrg.set(orgId, { byHostname: new Map(), byIp: new Map() });
  }

  for (const row of rows) {
    const candidates = byOrg.get(row.orgId);
    if (!candidates) continue;
    if (row.hostname) {
      candidates.byHostname.set(row.hostname.trim().toLowerCase(), row.deviceId);
    }
    if (row.ipAddress) {
      candidates.byIp.set(row.ipAddress, row.deviceId);
    }
  }

  return byOrg;
}

async function syncAgentsForIntegration(
  integration: IntegrationForSync,
  client: SentinelOneClient
): Promise<{ fetched: number; upserted: number; skipped: number; truncated: boolean }> {
  // Phase 1 — fetch agents from SentinelOne with NO DB context held (#1896).
  // The HTTP round-trip must not pin a pooled connection in an open transaction.
  // Incremental fetches (updatedAt >= lastSyncAt) cannot show which agents are gone,
  // so a full listing runs periodically; only a complete one may mark absentees (#9248).
  const fullListing =
    !integration.lastSyncAt ||
    !integration.lastFullAgentSyncAt ||
    Date.now() - integration.lastFullAgentSyncAt.getTime() >= S1_FULL_AGENT_LISTING_EVERY_MS;
  const agentResult = await dbModule.runOutsideDbContext(() =>
    client.listAgents(fullListing ? undefined : integration.lastSyncAt ?? undefined)
  );
  // Site registration tokens are an additive capability (deploy-time enrollment);
  // a failure here (e.g. the API token lacks sites:read) must NOT abort the core
  // agent/threat sync. Degrade to no tokens this run — the COALESCE upsert preserves
  // any previously-synced token, and the next successful sync backfills.
  let tokenBySite = new Map<string, string | null>();
  try {
    const siteTokens = await dbModule.runOutsideDbContext(() => client.listSites());
    tokenBySite = new Map(siteTokens.map((s) => [s.siteId, s.registrationToken]));
  } catch (error) {
    console.error('[s1-sync] listSites failed; continuing agent sync without token refresh:', error);
    captureException(error instanceof Error ? error : new Error(String(error)));
  }
  const fetchedAgents = agentResult.results;

  // Phase 2 — all reconcile/mapping/upsert DB work runs in ONE short context.
  return runWithSystemDbAccess(async () => {
  // Lock the integration row before writing any mapping row. Disconnect locks
  // the integration first and its mappings second; taking the locks in the
  // other order here deadlocked against it (#12691). The fetches above are
  // done, so the lock is never held across a call to SentinelOne.
  // upsertDiscoveredSites reads the state again under this lock.
  await lockIntegrationRow(integration.id);
  // Derive distinct sites from the fetched agent list (skip agents with no siteId).
  const siteCountMap = new Map<string, { siteName: string | null; count: number }>();
  for (const agent of fetchedAgents) {
    if (!agent.siteId) continue;
    const existing = siteCountMap.get(agent.siteId);
    if (existing) {
      existing.count += 1;
    } else {
      siteCountMap.set(agent.siteId, { siteName: agent.siteName, count: 1 });
    }
  }
  const discoveredSites = Array.from(siteCountMap.entries()).map(([siteId, info]) => ({
    siteId,
    siteName: info.siteName,
    count: info.count,
    registrationToken: tokenBySite.get(siteId) ?? null,
  }));

  // Step 1: Reconcile provisional mappings BEFORE upsert so carried org_id survives.
  // Skip sites with no siteName — a null siteName can never match a provisional row
  // (which is keyed as 'name:<siteName>'), so attempting reconciliation would silently
  // miss and build a 'name:<siteId>' key that matches nothing.
  await reconcileProvisionalSiteMappings(
    integration.id,
    discoveredSites
      .filter((s): s is { siteId: string; siteName: string; count: number; registrationToken: string | null } => typeof s.siteName === 'string' && s.siteName.length > 0)
      .map((s) => ({ siteId: s.siteId, siteName: s.siteName }))
  );

  // Step 2: Upsert discovered sites (sets agents_count, last_seen_at; preserves org_id).
  await upsertDiscoveredSites({
    integrationId: integration.id,
    partnerId: integration.partnerId,
    sites: discoveredSites,
  });

  // Step 3: Load the org mapping keyed by s1_site_id (only rows with mapped org_id).
  const siteOrgIds = await mapSiteOrgIds(integration.id);
  const candidatesByOrg = await mapDeviceCandidatesByOrg([...siteOrgIds.values()]);

  let upserted = 0;
  let skipped = 0;
  for (let i = 0; i < fetchedAgents.length; i += 300) {
    const batch = fetchedAgents.slice(i, i + 300);

    const values: Array<{
      orgId: string;
      integrationId: string;
      s1AgentId: string;
      deviceId: string | null;
      status: string;
      infected: boolean;
      threatCount: number;
      policyName: string | null;
      lastSeenAt: Date | null;
      metadata: Record<string, unknown>;
      updatedAt: Date;
    }> = [];

    for (const agent of batch) {
      // Resolve the agent to an org via its stable siteId (no fallback default org).
      const target = resolveAgentSyncTargetById(agent, siteOrgIds, candidatesByOrg);
      if (!target) {
        skipped += 1;
        continue;
      }
      const threatCount = Number(agent.activeThreats ?? 0);
      values.push({
        orgId: target.orgId,
        integrationId: integration.id,
        s1AgentId: agent.id,
        deviceId: target.deviceId,
        status: agent.isActive === false ? 'offline' : 'online',
        infected: agent.infected === true,
        threatCount: Number.isFinite(threatCount) ? Math.max(0, Math.round(threatCount)) : 0,
        policyName: agent.policyName ?? null,
        lastSeenAt: toDateOrNull(agent.lastSeen),
        metadata: {
          uuid: agent.uuid ?? null,
          computerName: agent.computerName ?? null,
          osName: agent.osName ?? null,
          siteName: agent.siteName ?? null,
          siteId: agent.siteId ?? null,
        },
        updatedAt: new Date()
      });
    }

    if (values.length === 0) continue;

    const inserted = await db
      .insert(s1Agents)
      .values(values)
      .onConflictDoUpdate({
        target: [s1Agents.integrationId, s1Agents.s1AgentId],
        set: {
          orgId: sql`excluded.org_id`,
          integrationId: sql`excluded.integration_id`,
          deviceId: sql`excluded.device_id`,
          status: sql`excluded.status`,
          infected: sql`excluded.infected`,
          threatCount: sql`excluded.threat_count`,
          policyName: sql`excluded.policy_name`,
          lastSeenAt: sql`excluded.last_seen_at`,
          metadata: sql`excluded.metadata`,
          updatedAt: sql`excluded.updated_at`
        }
      })
      .returning({ id: s1Agents.id });

    upserted += inserted.length;
  }

  // Mark absent: only after a complete (non-truncated) full listing. An empty listing
  // is not trusted (revoked scope / wrong console would otherwise mark everything).
  if (fullListing && !agentResult.truncated) {
    // The id list is a bound NOT IN; stay under the driver's parameter cap.
    if (fetchedAgents.length > 0 && fetchedAgents.length <= 50_000) {
      const returnedIds = fetchedAgents.map((a) => a.id);
      await db
        .update(s1Agents)
        // Also unlink/clear so every other s1_agents reader (posture evidence, device
        // read model, status summaries, action targeting) stops matching the row; a
        // returning agent is re-linked by the upsert.
        .set({ status: S1_AGENT_STATUS_ABSENT, deviceId: null, infected: false, threatCount: 0, updatedAt: new Date() })
        .where(and(
          eq(s1Agents.integrationId, integration.id),
          sql`${s1Agents.status} IS DISTINCT FROM ${S1_AGENT_STATUS_ABSENT}`,
          notInArray(s1Agents.s1AgentId, returnedIds)
        ));
      await db
        .update(s1Integrations)
        .set({ lastFullAgentSyncAt: new Date() })
        .where(eq(s1Integrations.id, integration.id));
    }
  }

    return {
      fetched: fetchedAgents.length,
      upserted,
      skipped,
      truncated: agentResult.truncated
    };
  });
}

async function syncThreatsForIntegration(
  integration: IntegrationForSync,
  client: SentinelOneClient
): Promise<{ fetched: number; upserted: number; skipped: number; emitted: number; emitFailures: number; truncated: boolean }> {
  // Phase 1 — fetch threats from SentinelOne with NO DB context held (#1896).
  const reread = integration.threatRereadDue === true;
  const threatResult = await dbModule.runOutsideDbContext(() =>
    client.listThreats(reread ? undefined : integration.lastSyncAt ?? undefined)
  );
  const fetchedThreats = threatResult.results;

  // Phase 2 — load contexts + upsert threats in ONE short context; collect the
  // detections to emit so the event-bus publishes (Phase 3) run OUTSIDE it.
  const { upserted, skipped, threatsToEmit } = await runWithSystemDbAccess(async () => {
  // The reread ends with a write to the mapping rows. Take the integration lock
  // first, in the order the agent sync and a disconnect use (#12691).
  if (reread) await lockIntegrationRow(integration.id);

  // Load agent contexts from already-synced s1_agents rows.
  // If an agent was skipped during agent sync (unmapped site), it won't appear here
  // and its threats will be skipped too — consistent with the partner-wide model.
  const agentRows = await db
    .select({
      s1AgentId: s1Agents.s1AgentId,
      orgId: s1Agents.orgId,
      deviceId: s1Agents.deviceId
    })
    .from(s1Agents)
    .where(eq(s1Agents.integrationId, integration.id));

  const agentContextByAgentId = new Map<string, AgentContext>();
  for (const row of agentRows) {
    agentContextByAgentId.set(row.s1AgentId, { orgId: row.orgId, deviceId: row.deviceId });
  }

  // Not widened for a reread: threats of the past are stored without an event.
  const emitSince = integration.lastSyncAt ?? new Date(Date.now() - (24 * 60 * 60 * 1000));
  const threatsToEmit: Array<{ s1ThreatId: string; orgId: string; severity: string; deviceId: string | null; detectedAt: Date | null }> = [];

  let upserted = 0;
  let skipped = 0;
  for (let i = 0; i < fetchedThreats.length; i += 300) {
    const batch = fetchedThreats.slice(i, i + 300);
    const values: Array<{
      orgId: string;
      integrationId: string;
      deviceId: string | null;
      s1ThreatId: string;
      classification: string | null;
      severity: string;
      threatName: string | null;
      processName: string | null;
      filePath: string | null;
      mitreTactics: unknown;
      status: string;
      detectedAt: Date | null;
      resolvedAt: Date | null;
      details: unknown;
      updatedAt: Date;
    }> = [];

    for (const threat of batch) {
      const detectedAt = toDateOrNull(threat.detectedAt);
      const reportedAt = toDateOrNull(threat.reportedAt) ?? detectedAt;
      const status = normalizeThreatStatus(threat.mitigationStatus, threat.incidentStatus);
      // A v2.1 record has no resolution date; its last change is the nearest one.
      const resolvedAt = toDateOrNull(threat.resolvedAt)
        ?? (status === 'resolved' ? toDateOrNull(threat.updatedAt) : null);
      const severity = normalizeSeverity(threat.threatSeverity);

      // Resolve the threat's org via its parent agent's already-written context.
      // If the agent has no context (was skipped because its site is unmapped),
      // skip this threat too — there is no fallback "default org" in the partner-wide model.
      const agentContext = agentContextByAgentId.get(threat.agentId ?? '');
      if (!agentContext) {
        skipped += 1;
        continue;
      }

      if (status === 'active' && reportedAt && reportedAt >= emitSince) {
        threatsToEmit.push({
          s1ThreatId: threat.id,
          orgId: agentContext.orgId,
          severity,
          deviceId: agentContext.deviceId,
          detectedAt
        });
      }

      values.push({
        orgId: agentContext.orgId,
        integrationId: integration.id,
        deviceId: agentContext.deviceId,
        s1ThreatId: threat.id,
        classification: threat.classification ?? null,
        severity,
        threatName: threat.threatName ?? null,
        processName: threat.processName ?? null,
        filePath: threat.filePath ?? null,
        mitreTactics: threat.mitreTechniques ?? null,
        status,
        detectedAt,
        resolvedAt,
        details: threat,
        updatedAt: new Date()
      });
    }

    if (values.length === 0) continue;

    const inserted = await db
      .insert(s1Threats)
      .values(values)
      .onConflictDoUpdate({
        target: [s1Threats.integrationId, s1Threats.s1ThreatId],
        set: {
          orgId: sql`excluded.org_id`,
          integrationId: sql`excluded.integration_id`,
          deviceId: sql`excluded.device_id`,
          classification: sql`excluded.classification`,
          severity: sql`excluded.severity`,
          threatName: sql`excluded.threat_name`,
          processName: sql`excluded.process_name`,
          filePath: sql`excluded.file_path`,
          mitreTactics: sql`excluded.mitre_tactics`,
          status: sql`excluded.status`,
          detectedAt: sql`excluded.detected_at`,
          // Without a date from the vendor, a later change to a threat that is
          // already resolved must not move the date it was resolved.
          resolvedAt: sql`CASE
            WHEN excluded.status = 'resolved' AND s1_threats.status = 'resolved'
              AND excluded.details->>'resolvedAt' IS NULL
            THEN COALESCE(s1_threats.resolved_at, excluded.resolved_at)
            ELSE excluded.resolved_at END`,
          details: sql`excluded.details`,
          updatedAt: sql`excluded.updated_at`
        }
      })
      .returning({ id: s1Threats.id });

    upserted += inserted.length;
  }

  // Same transaction as the threats: a failed reread is not marked and runs again.
  // A truncated one is marked, because a repeat would read the same pages.
  if (reread) {
    await db
      .update(s1OrgMappings)
      .set({
        metadata: sql`COALESCE(${s1OrgMappings.metadata}, '{}'::jsonb)
          || jsonb_build_object(${S1_THREATS_REREAD_KEY}::text, ${new Date().toISOString()}::text)`
      })
      .where(eq(s1OrgMappings.integrationId, integration.id));
  }

    return { upserted, skipped, threatsToEmit };
  });

  // Phase 3 — publish threat-detected events OUTSIDE any DB context (#1896): the
  // event-bus (Redis) round-trips must not hold a pooled connection.
  let emitted = 0;
  let emitFailures = 0;
  for (const threat of dedupeThreatDetections(threatsToEmit)) {
    try {
      await publishEvent(
        's1.threat_detected',
        threat.orgId,
        {
          integrationId: integration.id,
          s1ThreatId: threat.s1ThreatId,
          severity: threat.severity,
          deviceId: threat.deviceId,
          detectedAt: threat.detectedAt?.toISOString() ?? null
        },
        's1-sync-worker'
      );
      emitted += 1;
    } catch (error) {
      emitFailures += 1;
      console.error('[S1SyncJob] Failed to publish s1.threat_detected:', error);
      captureException(error);
    }
  }

  return {
    fetched: fetchedThreats.length,
    upserted,
    skipped,
    emitted,
    emitFailures,
    truncated: threatResult.truncated
  };
}

// Exported for focused catch-block coverage (#1035 item 2): a unit test mocks
// the S1 client to throw a SentinelOneHttpError carrying a distinctive upstream
// body marker and asserts that the tenant-visible `s1_integrations.lastSyncError`
// column receives only the body-free status line (no marker), while the full
// (redacted) body is logged server-side. A regression swapping the column write
// back to `redactLogMessage(error.responseBody)` would otherwise pass every
// existing helper-level test.
export async function processSyncIntegration(data: SyncIntegrationJobData) {
  // Phase 1 — read the integration row in its own SHORT context so the provider
  // fetches (inside syncAgents/syncThreats) hold no open transaction (#1896).
  const [integration] = await runWithSystemDbAccess(() =>
    db
      .select({
        id: s1Integrations.id,
        partnerId: s1Integrations.partnerId,
        managementUrl: s1Integrations.managementUrl,
        apiTokenEncrypted: s1Integrations.apiTokenEncrypted,
        isActive: s1Integrations.isActive,
        lastSyncAt: s1Integrations.lastSyncAt,
        lastFullAgentSyncAt: s1Integrations.lastFullAgentSyncAt,
        // Due once per integration, and only when threats can be stored (it has
        // agents) and the marker can be written (it has a site row).
        threatRereadDue: sql<boolean>`(
          EXISTS (SELECT 1 FROM s1_agents a WHERE a.integration_id = ${data.integrationId})
          AND EXISTS (SELECT 1 FROM s1_org_mappings m WHERE m.integration_id = ${data.integrationId})
          AND NOT EXISTS (
            SELECT 1 FROM s1_org_mappings m
            WHERE m.integration_id = ${data.integrationId}
              AND m.metadata->>${S1_THREATS_REREAD_KEY} IS NOT NULL
          )
        )`
      })
      .from(s1Integrations)
      .where(eq(s1Integrations.id, data.integrationId))
      .limit(1)
  );

  if (!integration || !integration.isActive) {
    console.warn(`[S1SyncJob] Integration ${data.integrationId} not found or inactive; skipping sync`);
    return {
      integrationId: data.integrationId,
      skipped: true,
      fetchedAgents: 0,
      upsertedAgents: 0,
      fetchedThreats: 0,
      upsertedThreats: 0,
      emittedThreatEvents: 0
    };
  }

  const token = decryptForColumn('s1_integrations', 'api_token_encrypted', integration.apiTokenEncrypted);
  if (!token) {
    throw new Error('SentinelOne integration is missing a decryptable API token');
  }

  const client = new SentinelOneClient({
    managementUrl: integration.managementUrl,
    apiToken: token
  });

  try {
    const agentResult = data.syncAgents
      ? await syncAgentsForIntegration(integration, client)
      : { fetched: 0, upserted: 0, truncated: false };
    const threatResult = data.syncThreats
      ? await syncThreatsForIntegration(integration, client)
      : { fetched: 0, upserted: 0, emitted: 0, emitFailures: 0, truncated: false };

    const wasTruncated = agentResult.truncated || threatResult.truncated;
    // Final status write in its own SHORT context (#1896). Only onto an active
    // row: a disconnect that committed while this sync ran keeps its state (#12691).
    await runWithSystemDbAccess(() =>
      db
        .update(s1Integrations)
        .set({
          lastSyncAt: new Date(),
          lastSyncStatus: wasTruncated ? 'partial' : 'success',
          lastSyncError: wasTruncated ? 'Results were truncated due to pagination limits' : null,
          updatedAt: new Date()
        })
        .where(and(eq(s1Integrations.id, integration.id), eq(s1Integrations.isActive, true)))
    );

    return {
      integrationId: integration.id,
      fetchedAgents: agentResult.fetched,
      upsertedAgents: agentResult.upserted,
      fetchedThreats: threatResult.fetched,
      upsertedThreats: threatResult.upserted,
      emittedThreatEvents: threatResult.emitted,
      truncated: wasTruncated
    };
  } catch (error) {
    // Full detail (including the upstream response body, redacted) goes to the
    // SERVER-SIDE log only. The tenant-visible column gets a body-free message
    // via truncateError — a SentinelOneHttpError's `.message` carries no body.
    logSyncFailureServerSide({ integrationId: integration.id, partnerId: integration.partnerId }, error);
    try {
      // Record on a FRESH short context (escape any held/poisoned context first)
      // so the error status survives and holds no connection over slow work (#1896).
      await dbModule.runOutsideDbContext(() =>
        runWithSystemDbAccess(() =>
          db
            .update(s1Integrations)
            .set({
              lastSyncStatus: 'error',
              lastSyncError: truncateError(error),
              updatedAt: new Date()
            })
            .where(and(eq(s1Integrations.id, integration.id), eq(s1Integrations.isActive, true)))
        )
      );
    } catch (dbError) {
      console.error('[S1SyncJob] Failed to persist sync error status:', dbError);
      captureException(dbError);
    }
    throw error;
  }
}

async function processSyncAll(syncAgents: boolean, syncThreats: boolean) {
  const queue = getS1SyncQueue();
  // Read in a SHORT context; the BullMQ/Redis enqueue below runs outside it (#1896).
  const integrations = await runWithSystemDbAccess(() => listActiveIntegrations());

  await Promise.all(
    integrations.map((integration) => addUniqueJob(
      queue,
      'sync-integration',
      {
        type: 'sync-integration',
        integrationId: integration.id,
        syncAgents,
        syncThreats
      },
      `s1-sync-integration-${integration.id}-${syncAgents ? 'agents' : 'none'}-${syncThreats ? 'threats' : 'none'}`,
      { removeOnComplete: true, removeOnFail: true }
    ))
  );

  return { queued: integrations.length };
}

export async function processPollActions() {
  // Phase 1 — read pending actions + resolve per-org SentinelOne clients in ONE
  // SHORT context (#1896). The per-action provider polls (Phase 2) then run with
  // no held transaction so a slow/unresponsive S1 API can't pin the connection.
  const { pendingActions, clientByOrg, clientErrorByOrg } = await runWithSystemDbAccess(async () => {
  const pendingActions = await db
    .select({
      id: s1Actions.id,
      orgId: s1Actions.orgId,
      deviceId: s1Actions.deviceId,
      action: s1Actions.action,
      payload: s1Actions.payload,
      providerActionId: s1Actions.providerActionId
    })
    .from(s1Actions)
    .where(
      and(
        inArray(s1Actions.status, ['queued', 'in_progress']),
        isNotNull(s1Actions.providerActionId)
      )
    )
    .limit(200);

  if (pendingActions.length === 0) {
    return {
      pendingActions,
      clientByOrg: new Map<string, SentinelOneClient | null>(),
      clientErrorByOrg: new Map<string, string>(),
    };
  }

  // Resolve each action's org → partner → active integration.
  // Actions carry org_id; s1_integrations is now partner-axis (legacyOrgId is often NULL).
  // We look up partner_id via the organizations table, then fetch the active integration
  // for each distinct partner. This correctly handles partner-wide integrations whose
  // legacyOrgId is NULL (they would never be found by a legacyOrgId lookup).
  const orgIds = Array.from(new Set(pendingActions.map((row) => row.orgId)));

  // Step 1: Resolve org_id → partner_id
  const orgRows = await db
    .select({
      id: organizations.id,
      partnerId: organizations.partnerId,
    })
    .from(organizations)
    .where(inArray(organizations.id, orgIds));

  const partnerIdByOrg = new Map<string, string>();
  for (const row of orgRows) {
    partnerIdByOrg.set(row.id, row.partnerId);
  }

  // Step 2: Fetch the active integration for each distinct partner (deduplicated)
  const distinctPartnerIds = Array.from(new Set([...partnerIdByOrg.values()]));
  const partnerIntegrations = distinctPartnerIds.length > 0
    ? await db
        .select({
          partnerId: s1Integrations.partnerId,
          managementUrl: s1Integrations.managementUrl,
          apiTokenEncrypted: s1Integrations.apiTokenEncrypted,
        })
        .from(s1Integrations)
        .where(and(inArray(s1Integrations.partnerId, distinctPartnerIds), eq(s1Integrations.isActive, true)))
    : [];

  // Step 3: Build a reusable client per partner to avoid redundant decrypt + instantiation
  const clientByPartner = new Map<string, SentinelOneClient | null>();
  const clientErrorByPartner = new Map<string, string>();
  for (const integration of partnerIntegrations) {
    let token: string | null;
    try {
      token = decryptForColumn('s1_integrations', 'api_token_encrypted', integration.apiTokenEncrypted);
    } catch (cryptoError) {
      clientByPartner.set(integration.partnerId, null);
      clientErrorByPartner.set(integration.partnerId, `Token decryption failed: ${truncateError(cryptoError)}`);
      continue;
    }
    if (!token) {
      clientByPartner.set(integration.partnerId, null);
      clientErrorByPartner.set(integration.partnerId, 'SentinelOne integration token is missing or invalid');
      continue;
    }
    clientByPartner.set(integration.partnerId, new SentinelOneClient({
      managementUrl: integration.managementUrl,
      apiToken: token,
    }));
  }

  // Step 4: Map each org to its partner's client (multiple orgs share one client)
  const clientByOrg = new Map<string, SentinelOneClient | null>();
  const clientErrorByOrg = new Map<string, string>();
  for (const orgId of orgIds) {
    const partnerId = partnerIdByOrg.get(orgId);
    if (!partnerId) continue; // org not found in DB — leave clientByOrg undefined for this org
    if (clientByPartner.has(partnerId)) {
      clientByOrg.set(orgId, clientByPartner.get(partnerId) ?? null);
      const err = clientErrorByPartner.get(partnerId);
      if (err) clientErrorByOrg.set(orgId, err);
    }
    // If partner has no active integration, clientByOrg remains undefined for this org
    // → will hit the "No integration found" branch below
  }

    return { pendingActions, clientByOrg, clientErrorByOrg };
  });

  if (pendingActions.length === 0) {
    return { polled: 0, updated: 0 };
  }

  let updated = 0;
  for (const action of pendingActions) {
    if (!action.providerActionId) continue;
    const client = clientByOrg.get(action.orgId);
    const clientError = clientErrorByOrg.get(action.orgId);

    if (client === undefined) {
      // No integration found for this org
      await runWithSystemDbAccess(() =>
        db
        .update(s1Actions)
        .set({
          status: 'failed',
          error: 'Action status polling failed: no active SentinelOne integration is available for this organization',
          completedAt: new Date()
        })
        .where(eq(s1Actions.id, action.id))
      );
      recordS1ActionPollTransition('failed');
      updated += 1;
      continue;
    }

    if (!client) {
      // Client construction failed (bad token)
      await runWithSystemDbAccess(() =>
        db
        .update(s1Actions)
        .set({
          status: 'failed',
          error: `Action status polling failed: ${clientError ?? 'unknown client error'}`,
          completedAt: new Date()
        })
        .where(eq(s1Actions.id, action.id))
      );
      recordS1ActionPollTransition('failed');
      updated += 1;
      continue;
    }

    try {
      // Provider status poll OUTSIDE any DB context (#1896): the S1 HTTP must not
      // pin a pooled connection in an open transaction.
      const activity = await dbModule.runOutsideDbContext(() =>
        client.getActivityStatus(action.providerActionId!)
      );
      const nextStatus = activity.status;
      const isDone = nextStatus === 'completed' || nextStatus === 'failed';
      const nextPayload = toObject(action.payload);
      nextPayload.pollFailureCount = 0;
      nextPayload.lastPollAt = new Date().toISOString();

      try {
        await runWithSystemDbAccess(() =>
          db
          .update(s1Actions)
          .set({
            status: nextStatus,
            completedAt: isDone ? new Date() : null,
            error: nextStatus === 'failed' ? truncateError(activity.details) : null,
            payload: nextPayload
          })
          .where(eq(s1Actions.id, action.id))
        );
      } catch (dbError) {
        console.error(`[S1SyncJob] Failed to persist poll result for action ${action.id}:`, dbError);
        captureException(dbError);
        // Still count the poll attempt even though DB persist failed
        recordS1ActionPollTransition(nextStatus);
        updated += 1;
        continue;
      }

      recordS1ActionPollTransition(nextStatus);
      updated += 1;

      if (nextStatus === 'completed') {
        if (action.action === 'isolate') {
          await publishEvent(
            's1.device_isolated',
            action.orgId,
            {
              actionId: action.id,
              deviceId: action.deviceId,
              providerActionId: action.providerActionId
            },
            's1-sync-worker'
          ).catch((error) => {
            console.error('[S1SyncJob] Failed to publish s1.device_isolated:', error);
            captureException(error);
          });
        } else {
          await publishEvent(
            's1.threat_action_completed',
            action.orgId,
            {
              actionId: action.id,
              action: action.action,
              deviceId: action.deviceId,
              providerActionId: action.providerActionId
            },
            's1-sync-worker'
          ).catch((error) => {
            console.error('[S1SyncJob] Failed to publish s1.threat_action_completed:', error);
            captureException(error);
          });
        }
      }
    } catch (error) {
      // Full detail (incl. redacted upstream body) → server-side log only. The
      // tenant-visible s1_actions.error is set via applyPollFailure →
      // truncateError, which reads the body-free `.message`.
      logSyncFailureServerSide({ actionId: action.id, orgId: action.orgId }, error);
      const failure = applyPollFailure(action.payload, error);
      const nextStatus: S1ActionStatus = failure.shouldFail ? 'failed' : 'in_progress';

      await runWithSystemDbAccess(() =>
        db
        .update(s1Actions)
        .set({
          status: nextStatus,
          payload: failure.payload,
          error: failure.shouldFail
            ? `Action status polling failed ${failure.failureCount} times: ${failure.error}`
            : null,
          completedAt: failure.shouldFail ? new Date() : null
        })
        .where(eq(s1Actions.id, action.id))
      );

      recordS1ActionPollTransition(nextStatus);
      updated += 1;
    }
  }

  return {
    polled: pendingActions.length,
    updated
  };
}

function createS1SyncWorker(): Worker<S1SyncJobData> {
  return new Worker<S1SyncJobData>(
    S1_SYNC_QUEUE,
    async (job: Job<S1SyncJobData>) => {
      // NOT wrapped in one runWithSystemDbAccess: each processor manages its own
      // SHORT system contexts so the SentinelOne HTTP calls (agent/threat fetch,
      // per-action status poll) never pin a pooled connection in an open
      // transaction (#1105/#1896 conn-hold → "held a pooled connection" warnings).
      const start = Date.now();
      const syncType = job.data.type;
      switch (job.data.type) {
        case 'sync-integration': {
          try {
            const result = await processSyncIntegration(job.data);
            recordS1SyncRun(syncType, 'success', Date.now() - start);
            return result;
          } catch (error) {
            recordS1SyncRun(syncType, 'failure', Date.now() - start);
            throw error;
          }
        }
        case 'sync-all-agents': {
          try {
            const result = await processSyncAll(true, false);
            recordS1SyncRun(syncType, 'success', Date.now() - start);
            return result;
          } catch (error) {
            recordS1SyncRun(syncType, 'failure', Date.now() - start);
            throw error;
          }
        }
        case 'sync-all-threats': {
          try {
            const result = await processSyncAll(false, true);
            recordS1SyncRun(syncType, 'success', Date.now() - start);
            return result;
          } catch (error) {
            recordS1SyncRun(syncType, 'failure', Date.now() - start);
            throw error;
          }
        }
        case 'poll-actions': {
          try {
            const result = await processPollActions();
            recordS1SyncRun(syncType, 'success', Date.now() - start);
            return result;
          } catch (error) {
            recordS1SyncRun(syncType, 'failure', Date.now() - start);
            throw error;
          }
        }
        default: {
          recordS1SyncRun(syncType, 'failure', Date.now() - start);
          throw new Error(`Unknown S1 sync job type: ${(job.data as { type?: string }).type ?? 'unknown'}`);
        }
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

async function scheduleRepeatJob(
  name: 'sync-all-agents' | 'sync-all-threats' | 'poll-actions',
  everyMs: number,
  data: SyncAllAgentsJobData | SyncAllThreatsJobData | PollActionsJobData
): Promise<void> {
  const queue = getS1SyncQueue();
  const repeatables = await queue.getRepeatableJobs();
  for (const repeatable of repeatables) {
    if (repeatable.name === name) {
      await queue.removeRepeatableByKey(repeatable.key);
    }
  }

  await queue.add(
    name,
    data,
    {
      repeat: { every: everyMs },
      attempts: DEFAULT_JOB_ATTEMPTS,
      backoff: {
        type: 'exponential',
        delay: DEFAULT_JOB_BACKOFF_MS
      },
      removeOnComplete: { count: 20 },
      removeOnFail: { count: 50 }
    }
  );
}

export async function scheduleS1Sync(integrationId?: string): Promise<string> {
  const queue = getS1SyncQueue();

  if (integrationId) {
    return addUniqueJob(
      queue,
      'sync-integration',
      {
        type: 'sync-integration',
        integrationId,
        syncAgents: true,
        syncThreats: true
      },
      `s1-sync-integration-${integrationId}-full`,
      { removeOnComplete: true, removeOnFail: true }
    );
  }

  return addUniqueJob(
    queue,
    'sync-all-threats',
    { type: 'sync-all-threats' },
    's1-sync-all-manual',
    { removeOnComplete: true, removeOnFail: true }
  );
}

export async function scheduleS1ActionPoll(): Promise<string> {
  const queue = getS1SyncQueue();
  return addUniqueJob(
    queue,
    'poll-actions',
    { type: 'poll-actions' },
    's1-poll-actions-manual',
    { removeOnComplete: true, removeOnFail: true }
  );
}

export async function initializeS1SyncJob(): Promise<void> {
  s1SyncWorker = createS1SyncWorker();
  attachWorkerObservability(s1SyncWorker, 's1SyncWorker');

  s1SyncWorker.on('error', (error) => {
    console.error('[S1SyncJob] Worker error:', error);
    captureException(error);
  });

  s1SyncWorker.on('failed', (job, error) => {
    console.error(`[S1SyncJob] Job ${job?.id} failed:`, error);
    captureException(error);
  });

  await Promise.all([
    scheduleRepeatJob('sync-all-agents', AGENT_SYNC_EVERY_MS, { type: 'sync-all-agents' }),
    scheduleRepeatJob('sync-all-threats', THREAT_SYNC_EVERY_MS, { type: 'sync-all-threats' }),
    scheduleRepeatJob('poll-actions', ACTION_POLL_EVERY_MS, { type: 'poll-actions' })
  ]);

  await scheduleS1Sync();

  console.log('[S1SyncJob] SentinelOne sync worker initialized');
}

export async function shutdownS1SyncJob(): Promise<void> {
  if (s1SyncWorker) {
    await s1SyncWorker.close();
    s1SyncWorker = null;
  }

  if (s1SyncQueue) {
    await s1SyncQueue.close();
    s1SyncQueue = null;
  }

  console.log('[S1SyncJob] SentinelOne sync worker shut down');
}

export async function dispatchS1ThreatAction(
  integrationId: string,
  action: S1ThreatAction,
  threatIds: string[]
): Promise<{ providerActionId: string | null; raw: unknown }> {
  const [integration] = await db
    .select({
      managementUrl: s1Integrations.managementUrl,
      apiTokenEncrypted: s1Integrations.apiTokenEncrypted
    })
    .from(s1Integrations)
    .where(eq(s1Integrations.id, integrationId))
    .limit(1);

  if (!integration) {
    throw new Error('SentinelOne integration not found');
  }

  const token = decryptForColumn('s1_integrations', 'api_token_encrypted', integration.apiTokenEncrypted);
  if (!token) {
    throw new Error('SentinelOne integration token is missing or invalid');
  }

  const client = new SentinelOneClient({
    managementUrl: integration.managementUrl,
    apiToken: token
  });
  try {
    const result = await client.runThreatAction(action, threatIds);
    recordS1ActionDispatch(`threat_${action}`, result.activityId ? 'accepted' : 'untracked');
    return {
      providerActionId: result.activityId,
      raw: result.raw
    };
  } catch (error) {
    recordS1ActionDispatch(`threat_${action}`, 'failed');
    throw error;
  }
}

export async function dispatchS1Isolation(
  integrationId: string,
  agentIds: string[],
  isolate = true
): Promise<{ providerActionId: string | null; raw: unknown }> {
  const [integration] = await db
    .select({
      managementUrl: s1Integrations.managementUrl,
      apiTokenEncrypted: s1Integrations.apiTokenEncrypted
    })
    .from(s1Integrations)
    .where(eq(s1Integrations.id, integrationId))
    .limit(1);

  if (!integration) {
    throw new Error('SentinelOne integration not found');
  }

  const token = decryptForColumn('s1_integrations', 'api_token_encrypted', integration.apiTokenEncrypted);
  if (!token) {
    throw new Error('SentinelOne integration token is missing or invalid');
  }

  const client = new SentinelOneClient({
    managementUrl: integration.managementUrl,
    apiToken: token
  });

  try {
    const result = await client.isolateAgents(agentIds, isolate);
    recordS1ActionDispatch(isolate ? 'isolate' : 'unisolate', result.activityId ? 'accepted' : 'untracked');
    return {
      providerActionId: result.activityId,
      raw: result.raw
    };
  } catch (error) {
    recordS1ActionDispatch(isolate ? 'isolate' : 'unisolate', 'failed');
    throw error;
  }
}

export { isThreatAction };
