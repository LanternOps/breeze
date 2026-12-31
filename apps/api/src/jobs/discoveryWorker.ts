/**
 * Discovery Worker
 *
 * BullMQ worker that dispatches network discovery scan commands to agents
 * and processes results when they come back via WebSocket.
 */

import { Queue, Worker, Job, type JobsOptions } from 'bullmq';
import * as dbModule from '../db';
import {
  discoveryProfiles,
  discoveryJobs,
  discoveredAssets,
  networkTopology,
  networkBaselines,
  networkKnownGuests,
  networkChangeEvents,
  organizations,
  devices,
  deviceNetwork,
  deviceHardwareComponents
} from '../db/schema';
import type { DiscoveryProfileAlertSettings } from '../db/schema';
import { eq, ne, and, or, sql, inArray, asc, type SQL } from 'drizzle-orm';
import { normalizeMac, buildApprovalDecision } from '../services/assetApproval';
import { getBullMQConnection } from '../services/redis';
import { isReusableState } from '../services/bullmqUtils';
import { attachWorkerObservability } from './workerObservability';
import { dispatchCommandToAgent, isAgentConnectedAnywhere } from '../services/agentCommandRelay';
import type { AgentCommand } from '../routes/agentWs';
import { isCronDue } from '../services/cronDue';
import { scheduleIsEvaluable } from '../services/unevaluableScheduleReport';
import { lookupMacVendor, inferAssetTypeFromVendor } from '../services/macVendorLookup';
import { resolveAssetIdentity, type ResolvedAssetIdentity } from '../services/assetIdentity';
import {
  buildClassificationWrite,
  type DiscoveredAssetDetectionSource,
} from '../services/discoveredAssetClassification';
import type { discoveredAssetTypeEnum } from '../db/schema';
import type { PgUpdateSetSource } from 'drizzle-orm/pg-core';
import { buildEventFingerprint, compareBaselineScan, normalizeBaselineScanSchedule } from '../services/networkBaseline';
import { linkBmcAssetFromAgentReport, normalizeBmcMac } from '../services/discovery/agentReportedBmcLink';
import { reconcilePlacementOnLinkOrThrow } from '../services/assetPlacement';
import { lockDeviceBeforeLinkedAsset } from '../services/deviceAssetLockOrder';
import { captureException } from '../services/sentry';
import { PRIVILEGED_AGENT_ROLE_TARGETS } from '../services/agentReportedDeviceRole';
import { createDiscoveryJobIfIdle } from '../services/discoveryJobCreation';
import { assertQueueJobName, parseQueueJobData } from '../services/bullmqValidation';
import { decryptSnmpCommunities, decryptSnmpCredentials } from '../services/snmpSecrets';
import {
  discoveryQueueJobDataSchema,
  type DiscoveryQueueJobData,
  type QueueActorMeta,
  withQueueMeta,
} from './queueSchemas';
import { reconcileTopology } from './reconcileTopology';
import { withLegacyCollectorAbsence } from '../services/topology/legacyDeleteCause';
import { markTopologyIdentityDirty } from '../services/topology/identityDirty';
import {
  loadDeviceAddresses,
  loadSiteDiscoveryAgentCandidates,
  pinnedAgentNotConnectedMessage,
  rankDiscoveryAgentCandidates,
  resolvePinnedDiscoveryAgent,
} from './discoveryAgentSelection';
import { prepareDiscoveryTopologyDispatch, readDiscoveryJobTargets, type DiscoveryTopologyCommandBlock } from '../services/topology/discoveryDispatch';
import { notParkedDeviceCondition } from '../services/unassignedPool/selectorPredicate';
import type { DiscoveryJobError, ExpectedNetwork, IneligibleReason, VerifiedNetwork } from '@breeze/shared';
import { lockSitesForNetworkGate } from '../services/learnedNetworks/siteLock';
import { buildAgentTenantActivePredicate, getAgentTenantState } from '../services/tenantStatus';
import { evaluateDiscoveryGate, gateProfileFromRow } from '../services/learnedNetworks/gate';
import {
  explainGuardedAgent, explainNoEligibleAgent, loadEligibleGuardedAgents,
} from '../services/learnedNetworks/eligibility';
import { buildDiscoveryScanCommand, DISCOVERY_SCAN_FAMILY } from '../services/learnedNetworks/scanCommand';
import { loadProfileForDispatch, recordDispatchAttempt } from '../services/learnedNetworks/attempt';
import { attemptFromRecord, verifyDiscoveryResult } from '../services/learnedNetworks/verify';
import { CROSS_NETWORK_WINDOW_DAYS } from '../services/learnedNetworks/constants';
import { agentNotEligibleMessage, NO_AGENT_MESSAGES } from '../services/learnedNetworks/messages';

const { db } = dbModule;
const runWithSystemDbAccess = async <T>(fn: () => Promise<T>): Promise<T> => {
  const withSystem = dbModule.withSystemDbAccessContext;
  return typeof withSystem === 'function' ? withSystem(fn) : fn();
};

// Queue name
const DISCOVERY_QUEUE = 'discovery';

// Singleton queue instance
let discoveryQueue: Queue | null = null;

/**
 * Get or create the discovery queue
 */
export function getDiscoveryQueue(): Queue {
  if (!discoveryQueue) {
    discoveryQueue = new Queue(DISCOVERY_QUEUE, {
      connection: getBullMQConnection()
    });
  }
  return discoveryQueue;
}

// Job data types

interface DispatchScanJobData {
  type: 'dispatch-scan';
  jobId: string;
  profileId: string;
  orgId: string;
  siteId: string;
  agentId?: string | null;
}

interface ScheduleProfilesJobData {
  type: 'schedule-profiles';
}

interface ProcessResultsJobData {
  type: 'process-results';
  jobId: string;
  profileId?: string;
  orgId: string;
  siteId: string;
  hosts: DiscoveredHostResult[];
  hostsScanned: number;
  hostsDiscovered: number;
  adjacency?: DeviceAdjacency[];
  /** Learned networks (#12369): set only for a guarded result; processResults verifies it again before storing. */
  verifiedNetwork?: VerifiedNetwork;
}

// LLDP/CDP adjacency contract (mirrors the agent payload; see issue #1728).
export interface LldpNeighbor {
  localPort: string;
  localIfName?: string;
  remoteChassisId: string;
  remotePortId: string;
  remoteSysName?: string;
}
export interface CdpNeighbor {
  localPort: string;
  remoteDeviceId: string;
  remotePortId: string;
  remoteAddress?: string;
}
export interface FdbEntry {
  mac: string;
  bridgePort: number;
  ifName?: string;
  vlan?: number;
}
export interface DeviceAdjacency {
  sourceDeviceIp: string;
  sourceChassisId?: string;
  lldp: LldpNeighbor[];
  cdp: CdpNeighbor[];
  fdb: FdbEntry[];
}

export interface DiscoveredHostResult {
  ip: string;
  mac?: string;
  hostname?: string;
  netbiosName?: string;
  assetType: string;
  manufacturer?: string;
  model?: string;
  openPorts?: Array<{ port: number; service: string }>;
  osFingerprint?: string;
  snmpData?: {
    sysDescr?: string;
    sysObjectId?: string;
    sysName?: string;
  };
  responseTimeMs?: number;
  methods: string[];
  firstSeen?: string;
  lastSeen?: string;
}
type DiscoveryJobData = DiscoveryQueueJobData;
type DiscoveredAssetType = typeof discoveredAssetTypeEnum.enumValues[number];

/**
 * The privileged roles as a SQL list. Every device row carries an agent
 * identity (devices.agent_id is NOT NULL), so a scan's classification never
 * moves a device into or out of one of these roles, as the device's own
 * report does not (services/agentReportedDeviceRole.ts). The asset keeps the
 * classification; an admin sets the device's role.
 */
function privilegedDeviceRoleList(): SQL {
  return sql.join([...PRIVILEGED_AGENT_ROLE_TARGETS].map((role) => sql`${role}`), sql`, `);
}

const PRIVILEGED_JOB_OPTIONS = {
  attempts: 3,
  backoff: {
    type: 'exponential' as const,
    delay: 1_000,
  },
};

const DISCOVERY_REPEATABLE_META: QueueActorMeta = {
  actorType: 'system',
  actorId: null,
  source: 'worker:discovery:schedule-profiles',
};

const DISCOVERY_DISPATCH_META: QueueActorMeta = {
  actorType: 'system',
  actorId: null,
  source: 'worker:discovery:dispatch-scan',
};

const DISCOVERY_RESULT_META: QueueActorMeta = {
  actorType: 'agent',
  actorId: null,
  source: 'route:agentWs:discovery-result',
};

/**
 * Create the discovery worker
 */
export function createDiscoveryWorker(): Worker<DiscoveryJobData> {
  return new Worker<DiscoveryJobData>(
    DISCOVERY_QUEUE,
    async (job: Job<DiscoveryJobData>) => {
      const data = parseQueueJobData(DISCOVERY_QUEUE, job, discoveryQueueJobDataSchema);
      // dispatch-scan is handled OUTSIDE the blanket context below (final-review
      // fix, #4084/#1105): processDispatchScan calls the agentCommandRelay
      // facade (isAgentConnectedAnywhere, dispatchCommandToAgent — Redis/WS
      // I/O) and manages its own short-lived system DB contexts around just
      // its reads/writes, so no pooled connection sits idle-in-transaction
      // across that I/O.
      if (data.type === 'dispatch-scan') {
        assertQueueJobName(DISCOVERY_QUEUE, job, 'dispatch-scan');
        return await processDispatchScan(data);
      }
      // process-results also leaves the blanket context (#12502): its storing
      // transaction holds the shared site lock, so the baseline comparison is
      // enqueued only after that transaction has committed.
      if (data.type === 'process-results') {
        assertQueueJobName(DISCOVERY_QUEUE, job, 'process-results');
        return await processResultsJob(data);
      }
      return runWithSystemDbAccess(async () => {
        switch (data.type) {
          case 'schedule-profiles':
            assertQueueJobName(DISCOVERY_QUEUE, job, 'schedule-profiles');
            return await processScheduleProfiles();
          default:
            throw new Error(`Unknown job type: ${(data as { type: string }).type}`);
        }
      });
    },
    {
      connection: getBullMQConnection(),
      concurrency: 5,
      lockDuration: 300_000,
      stalledInterval: 60_000,
      maxStalledCount: 2,
    }
  );
}

type ProfileSchedule = {
  type?: 'manual' | 'cron' | 'interval';
  cron?: string;
  intervalMinutes?: number;
  timezone?: string;
};

function normalizeSchedule(raw: unknown): ProfileSchedule | null {
  if (!raw || typeof raw !== 'object') return null;
  const record = raw as Record<string, unknown>;
  const type = typeof record.type === 'string' ? record.type : '';
  if (type !== 'manual' && type !== 'cron' && type !== 'interval') return null;

  const intervalMinutesRaw = typeof record.intervalMinutes === 'number' || typeof record.intervalMinutes === 'string'
    ? Number(record.intervalMinutes)
    : NaN;
  const intervalMinutes = Number.isFinite(intervalMinutesRaw) && intervalMinutesRaw > 0
    ? Math.floor(intervalMinutesRaw)
    : undefined;

  return {
    type,
    cron: typeof record.cron === 'string' ? record.cron : undefined,
    intervalMinutes,
    timezone: typeof record.timezone === 'string' ? record.timezone : undefined
  };
}

function resolveScheduleTimeZone(value?: string): string {
  const candidate = value?.trim() || 'UTC';
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: candidate });
    return candidate;
  } catch {
    return 'UTC';
  }
}

async function validateRequestedAgentForDiscovery(
  requestedAgentId: string,
  orgId: string,
  siteId: string
): Promise<{ ok: true; deviceId: string } | { ok: false; message: string }> {
  const [agentDevice] = await db
    .select({
      deviceId: devices.id,
      agentId: devices.agentId,
      orgId: devices.orgId,
      siteId: devices.siteId,
      status: devices.status,
      isEphemeral: devices.isEphemeral
    })
    .from(devices)
    // A device parked in its partner's holding org never runs a scan (the
    // command would carry SNMP credentials): it resolves as not found.
    .where(and(eq(devices.agentId, requestedAgentId), notParkedDeviceCondition()))
    .limit(1);

  // Same rule as automatic and pinned selection (discoveryAgentSelection.ts):
  // a Quick Support session machine is never a scan source.
  if (!agentDevice || agentDevice.isEphemeral) {
    return { ok: false, message: 'Requested agent not found' };
  }

  if (agentDevice.orgId !== orgId) {
    return { ok: false, message: 'Requested agent does not belong to this organization' };
  }

  if (agentDevice.siteId !== siteId) {
    return { ok: false, message: 'Requested agent does not belong to this site' };
  }

  if (agentDevice.status !== 'online') {
    return { ok: false, message: 'Requested agent is not online' };
  }

  return { ok: true, deviceId: agentDevice.deviceId };
}

async function insertDiscoveryChangeEvent(values: typeof networkChangeEvents.$inferInsert): Promise<boolean> {
  const now = new Date();
  const profilePredicate = values.profileId
    ? eq(networkChangeEvents.profileId, values.profileId)
    : sql`${networkChangeEvents.profileId} IS NULL`;
  const fingerprint = buildEventFingerprint(values.eventType, values.ipAddress, {
    macAddress: values.macAddress,
    hostname: values.hostname,
    assetType: values.assetType ?? null,
    previousState: values.previousState,
    currentState: values.currentState
  });

  const recentEvents = await db
    .select({
      eventType: networkChangeEvents.eventType,
      ipAddress: networkChangeEvents.ipAddress,
      macAddress: networkChangeEvents.macAddress,
      hostname: networkChangeEvents.hostname,
      assetType: networkChangeEvents.assetType,
      previousState: networkChangeEvents.previousState,
      currentState: networkChangeEvents.currentState
    })
    .from(networkChangeEvents)
    .where(and(
      eq(networkChangeEvents.baselineId, values.baselineId),
      profilePredicate,
      eq(networkChangeEvents.eventType, values.eventType),
      eq(networkChangeEvents.ipAddress, values.ipAddress),
      sql`${networkChangeEvents.detectedAt} >= ${new Date(now.getTime() - 24 * 60 * 60 * 1000).toISOString()}`
    ))
    .limit(25);

  const duplicate = recentEvents.some((event) => (
    buildEventFingerprint(event.eventType, event.ipAddress, {
      macAddress: event.macAddress,
      hostname: event.hostname,
      assetType: event.assetType ?? null,
      previousState: event.previousState,
      currentState: event.currentState
    }) === fingerprint
  ));

  if (duplicate) {
    return false;
  }

  await db.insert(networkChangeEvents).values(values);
  return true;
}

async function hasActiveJob(profileId: string): Promise<boolean> {
  const [active] = await db
    .select({ id: discoveryJobs.id })
    .from(discoveryJobs)
    .where(
      and(
        eq(discoveryJobs.profileId, profileId),
        sql`${discoveryJobs.status} in ('scheduled', 'running')`
      )
    )
    .limit(1);
  return Boolean(active);
}

async function enqueueScheduledProfileRun(
  profileId: string,
  orgId: string,
  siteId: string
): Promise<{ queued: boolean; jobId: string | null }> {
  const created = await createDiscoveryJobIfIdle({
    profileId,
    orgId,
    siteId,
  });

  const createdJobId = created?.job.id ?? null;
  if (!created || !createdJobId) {
    return { queued: false, jobId: null };
  }

  if (!created.created) {
    return { queued: false, jobId: createdJobId };
  }

  // The schedule-profiles handler runs inside one system transaction, so the
  // job row is not visible to the dispatch worker until that commits. Enqueue
  // after it does (see enqueueDiscoveryScanAfterCommit).
  enqueueDiscoveryScanAfterCommit({
    jobId: createdJobId,
    profileId,
    orgId,
    siteId,
    agentId: null,
  });
  return { queued: true, jobId: createdJobId };
}

async function expireStaleRunningJobs(): Promise<number> {
  const staleThreshold = new Date(Date.now() - 15 * 60 * 1000); // 15 minutes
  const staleJobs = await db
    .select({ id: discoveryJobs.id })
    .from(discoveryJobs)
    .where(
      and(
        eq(discoveryJobs.status, 'running'),
        sql`${discoveryJobs.updatedAt} < ${staleThreshold.toISOString()}::timestamptz`
      )
    );

  if (staleJobs.length === 0) return 0;

  for (const job of staleJobs) {
    await db
      .update(discoveryJobs)
      .set({
        status: 'failed',
        completedAt: new Date(),
        errors: { message: 'Job timed out after 15 minutes without completing' },
        updatedAt: new Date()
      })
      // Re-tested in the write: a job that completed, was cancelled or was
      // refreshed after the read above keeps what that writer set.
      .where(and(
        eq(discoveryJobs.id, job.id),
        eq(discoveryJobs.status, 'running'),
        sql`${discoveryJobs.updatedAt} < ${staleThreshold.toISOString()}::timestamptz`
      ));
  }

  console.warn(`[DiscoveryWorker] Expired ${staleJobs.length} stale running job(s)`);
  return staleJobs.length;
}

/**
 * A job normally leaves 'scheduled' within seconds: the dispatch worker either
 * flips it to 'running' or fails it (no agent, send failed). One still
 * 'scheduled' after REDISPATCH_AFTER_MINUTES may have lost its dispatch: the
 * enqueue failed after commit, or the queue job was dropped. Because
 * `hasActiveJob` counts it as active, it would block its profile forever, so the
 * schedule tick re-enqueues its dispatch.
 *
 * - Safe against a dispatch that is merely slow: the dispatch queue job id is
 *   fixed (`discovery-dispatch-<jobId>`), and a queued or running one is left
 *   alone (redispatchIfLost, addUniqueDiscoveryJob). The SAME row is dispatched,
 *   never a replacement, and the dispatch handler proceeds only while the row
 *   is still 'scheduled'.
 * - Bounded and fair: each tick claims at most REDISPATCH_BATCH_LIMIT of the
 *   longest-untouched rows and stamps their `updated_at`, so the next tick
 *   moves on to the rest instead of re-reading the same rows.
 * - Nothing is failed here. A re-dispatched job reaches a terminal state
 *   through the dispatch handler (running, or failed with no agent / send
 *   failed), so there is no race between a queue check and a status write.
 */
export const REDISPATCH_AFTER_MINUTES = 2;
export const REDISPATCH_BATCH_LIMIT = 100;

async function sweepUndispatchedScheduledJobs(): Promise<number> {
  const threshold = new Date(Date.now() - REDISPATCH_AFTER_MINUTES * 60 * 1000);
  const oldestUntouched = db
    .select({ id: discoveryJobs.id })
    .from(discoveryJobs)
    .where(
      and(
        eq(discoveryJobs.status, 'scheduled'),
        sql`${discoveryJobs.updatedAt} < ${threshold.toISOString()}::timestamptz`
      )
    )
    .orderBy(asc(discoveryJobs.updatedAt))
    .limit(REDISPATCH_BATCH_LIMIT);
  const claimed = await db
    .update(discoveryJobs)
    .set({ updatedAt: new Date() })
    .where(and(inArray(discoveryJobs.id, oldestUntouched), eq(discoveryJobs.status, 'scheduled')))
    .returning({
      id: discoveryJobs.id,
      profileId: discoveryJobs.profileId,
      orgId: discoveryJobs.orgId,
      siteId: discoveryJobs.siteId,
      agentId: discoveryJobs.agentId,
    });

  // Queue I/O must not run inside this handler's transaction (#1105).
  for (const job of claimed) {
    deferAfterCommit(`discovery: re-dispatch stale job ${job.id}`, () => redispatchIfLost(job));
  }
  if (claimed.length > 0) {
    console.warn(`[DiscoveryWorker] Checking ${claimed.length} undispatched scheduled job(s) for a lost dispatch`);
  }
  return claimed.length;
}

async function redispatchIfLost(job: {
  id: string;
  profileId: string;
  orgId: string;
  siteId: string;
  agentId: string | null;
}): Promise<'in-flight' | 'requeued'> {
  const existing = await getDiscoveryQueue().getJob(`discovery-dispatch-${job.id}`);
  if (existing && isReusableState(await existing.getState())) return 'in-flight';
  await enqueueDiscoveryScan(job.id, job.profileId, job.orgId, job.siteId, job.agentId);
  return 'requeued';
}

/**
 * Whether an interval-scheduled discovery profile is due, given the most
 * recent job's run timestamp.
 *
 * `discovery_jobs.scheduled_at` / `.created_at` are offsetless `timestamp`
 * columns; Drizzle decodes them as UTC, so `latestRunAt` is the stored instant
 * on any host and the elapsed interval is a plain subtraction.
 */
export function isIntervalScheduleDue(
  latestRunAt: Date | null,
  now: Date,
  thresholdMs: number,
): boolean {
  if (!latestRunAt) return true;
  return now.getTime() - latestRunAt.getTime() >= thresholdMs;
}

async function processScheduleProfiles(): Promise<{ enqueued: number }> {
  const now = new Date();
  const minuteStart = new Date(now);
  minuteStart.setSeconds(0, 0);
  const minuteEnd = new Date(minuteStart.getTime() + 60 * 1000);

  // Clean up stale running and never-dispatched jobs that may be blocking scheduled scans
  try {
    await expireStaleRunningJobs();
  } catch (err) {
    console.error('[DiscoveryWorker] Failed to expire stale jobs:', err);
  }
  try {
    await sweepUndispatchedScheduledJobs();
  } catch (err) {
    console.error('[DiscoveryWorker] Failed to sweep undispatched scheduled jobs:', err);
  }

  const profiles = await db
    .select({
      id: discoveryProfiles.id,
      orgId: discoveryProfiles.orgId,
      siteId: discoveryProfiles.siteId,
      schedule: discoveryProfiles.schedule
    })
    .from(discoveryProfiles)
    // No new scheduled scans for an org or partner that is not active.
    .where(and(eq(discoveryProfiles.enabled, true), buildAgentTenantActivePredicate(discoveryProfiles.orgId)));

  if (profiles.length === 0) return { enqueued: 0 };

  let enqueued = 0;

  for (const profile of profiles) {
    const schedule = normalizeSchedule(profile.schedule);
    if (!schedule || schedule.type === 'manual') continue;

    if (await hasActiveJob(profile.id)) {
      continue;
    }

    if (schedule.type === 'interval') {
      const intervalMinutes = schedule.intervalMinutes ?? 60;
      const thresholdMs = intervalMinutes * 60 * 1000;

      const [latest] = await db
        .select({
          scheduledAt: discoveryJobs.scheduledAt,
          createdAt: discoveryJobs.createdAt
        })
        .from(discoveryJobs)
        .where(eq(discoveryJobs.profileId, profile.id))
        .orderBy(sql`${discoveryJobs.scheduledAt} desc nulls last, ${discoveryJobs.createdAt} desc`)
        .limit(1);

      const latestRunAt = latest?.scheduledAt ?? latest?.createdAt ?? null;
      if (!isIntervalScheduleDue(latestRunAt, now, thresholdMs)) continue;

      const result = await enqueueScheduledProfileRun(profile.id, profile.orgId, profile.siteId);
      if (result.queued) enqueued++;
      continue;
    }

    if (schedule.type === 'cron') {
      const cronExpression = schedule.cron?.trim();
      if (!cronExpression) continue;

      const timeZone = resolveScheduleTimeZone(schedule.timezone);
      if (!scheduleIsEvaluable({ kind: 'discovery_profile', id: profile.id }, cronExpression, timeZone)) continue;
      if (!isCronDue(cronExpression, timeZone, now)) continue;

      const [existingMinuteJob] = await db
        .select({ id: discoveryJobs.id })
        .from(discoveryJobs)
        .where(
          and(
            eq(discoveryJobs.profileId, profile.id),
            sql`${discoveryJobs.scheduledAt} >= ${minuteStart.toISOString()}::timestamptz`,
            sql`${discoveryJobs.scheduledAt} < ${minuteEnd.toISOString()}::timestamptz`
          )
        )
        .limit(1);

      if (existingMinuteJob) continue;

      const result = await enqueueScheduledProfileRun(profile.id, profile.orgId, profile.siteId);
      if (result.queued) enqueued++;
    }
  }

  if (enqueued > 0) {
    console.log(`[DiscoveryWorker] Scheduled ${enqueued} discovery profile scan job(s)`);
  }

  return { enqueued };
}

/**
 * Outcome of the dispatch-scan read/select phase (final-review fix, #4084 /
 * #1105). Discriminated so each terminal cause (profile missing, gate failed,
 * requested agent invalid, no candidate agent) is distinct rather than
 * inferred from guard order.
 */
type DispatchScanInputs =
  | { status: 'profile-missing' }
  | { status: 'gate-failed' }
  | { status: 'invalid-agent' }
  | { status: 'no-agent' }
  | { status: 'not-scheduled' }
  | {
      status: 'ok';
      profile: typeof discoveryProfiles.$inferSelect;
      /**
       * Agents to try, best first (#7969). Exactly one for 'requested' and
       * 'pinned' — those never fall back. For the site paths, phase 2 walks
       * this list until one is websocket-connected.
       */
      candidates: DispatchAgentCandidate[];
      requestedAgentId: string | null;
      selectionSource: DiscoveryAgentSelectionSource;
      /** Snapshot prepared for candidates[0]; re-prepared if phase 2 picks another. */
      topology: DiscoveryTopologyCommandBlock | null;
      /** The job row's own placement (#12369): the gate and every later read use it, not the queue payload. */
      job: { orgId: string; siteId: string };
      /** Site locks phase 3 takes again: the job's site and the profile's. */
      lockSiteIds: string[];
    };

/**
 * How the dispatch agent was chosen (#7969):
 * - requested: an explicit agent on a manual scan (wins over the pin)
 * - pinned: the profile's pinned device — fails rather than falls back
 * - subnet-match: unpinned; top candidate has an address in a profile subnet
 * - site-auto: unpinned; no candidate overlaps a profile subnet
 */
type DiscoveryAgentSelectionSource = 'requested' | 'pinned' | 'subnet-match' | 'site-auto';

type DispatchAgentCandidate = { agentId: string; deviceId: string; label: string };

/** Cap on websocket-connectivity probes per dispatch (Redis round-trips). */
const MAX_CONNECTIVITY_PROBES = 25;

async function prepareTopologyForAgent(
  data: DispatchScanJobData,
  profile: typeof discoveryProfiles.$inferSelect,
  agentId: string,
): Promise<DiscoveryTopologyCommandBlock | null> {
  // M2 D7: persist the topology dispatch authorization snapshot BEFORE the
  // command can leave the server. A failure here degrades to a legacy-only
  // dispatch; it never blocks discovery.
  try {
    return await prepareDiscoveryTopologyDispatch({ jobId: data.jobId, orgId: data.orgId, siteId: data.siteId, profile, agentId });
  } catch (err) {
    console.error(`[DiscoveryWorker] Topology dispatch snapshot failed for job ${data.jobId}; dispatching legacy-only:`, err);
    captureException(err);
    return null;
  }
}

function candidateLabel(row: { displayName: string | null; hostname: string | null; deviceId: string }): string {
  return row.displayName?.trim() || row.hostname?.trim() || row.deviceId;
}

function agentNotEligibleError(verdict: { reason: IneligibleReason; label: string }): DiscoveryJobError {
  return { code: 'agent_not_eligible', reason: verdict.reason, message: agentNotEligibleMessage(verdict.label, verdict.reason) };
}

/**
 * Phase 1 of a dispatch-scan job: load the profile, decide under the shared
 * site lock (#12369 spec §8.2), and resolve/validate the execution agent,
 * inside ONE short system DB context. Every early-failure write
 * (`markJobFailed`) that can be determined from these reads alone happens
 * here too, since none of it involves Redis or the agent WebSocket. The
 * connectivity check (`isAgentConnectedAnywhere`) is NOT here — that is Redis
 * I/O via the agentCommandRelay facade and must run with no context held
 * (#1105).
 */
async function loadDispatchScanInputs(data: DispatchScanJobData): Promise<DispatchScanInputs> {
  // The cancel route (routes/discovery.ts) can only best-effort remove the
  // queued BullMQ job; a job already picked up for processing when cancel ran
  // still reaches here. Re-read the row's live status instead of trusting the
  // queue payload, so a cancelled job neither decrypts SNMP credentials nor
  // dispatches to the agent, and its 'cancelled' status is not overwritten.
  const [jobRow] = await db
    .select({ status: discoveryJobs.status, orgId: discoveryJobs.orgId, siteId: discoveryJobs.siteId })
    .from(discoveryJobs)
    .where(eq(discoveryJobs.id, data.jobId))
    .limit(1);
  if (!jobRow || jobRow.status !== 'scheduled') {
    console.log(`[DiscoveryWorker] Skipping dispatch for job ${data.jobId}: status is ${jobRow?.status ?? 'missing'}, not 'scheduled'`);
    return { status: 'not-scheduled' };
  }
  // The job records the organization and site it was queued for; agents are
  // chosen and results are filed against those.
  const job = { orgId: jobRow.orgId, siteId: jobRow.siteId };

  const [profile] = await db
    .select()
    .from(discoveryProfiles)
    .where(eq(discoveryProfiles.id, data.profileId))
    .limit(1);

  if (!profile) {
    await markJobFailed(data.jobId, 'Profile not found');
    return { status: 'profile-missing' };
  }

  // The gate (#12369 spec §8.2), under the shared lock of both sites, ascending.
  // Row 1 fails a job whose profile moved to another site or organization after
  // it was queued (nothing is re-queued: the next run is created from the
  // profile's current site); it is decided before any credential is decrypted.
  const lockSiteIds = [job.siteId, profile.siteId];
  await lockSitesForNetworkGate(lockSiteIds, 'shared');
  const decision = await evaluateDiscoveryGate({
    orgId: job.orgId, siteId: job.siteId, profile: gateProfileFromRow(profile), job,
  });
  if (decision.kind === 'fail') {
    console.warn(
      `[DiscoveryWorker] Job ${data.jobId} (profile=${profile.id}, org=${job.orgId}, site=${job.siteId}) failed the network gate: ${decision.error.code ?? 'unknown'}; not dispatching`
    );
    await markJobFailed(data.jobId, decision.error);
    return { status: 'gate-failed' };
  }

  // Resolve who runs the scan (#7969). Precedence: an explicit agent on a
  // manual scan, then the profile's pinned device, then the best site agent.
  const requestedAgentId = data.agentId ?? null;
  let selectionSource: DiscoveryAgentSelectionSource;
  let candidates: DispatchAgentCandidate[];
  if (decision.kind === 'guarded') {
    // Guarded (#12369 spec §8.2): the same eligibility rule for a requested, a
    // pinned and a site agent; a named agent that is not eligible fails naming
    // it, with no fallback.
    const guard = {
      orgId: job.orgId, siteId: job.siteId, commandType: DISCOVERY_SCAN_FAMILY,
      allowedGatewayIds: decision.allowed.map((g) => g.gatewayId),
    };
    if (requestedAgentId || profile.pinnedDeviceId) {
      const verdict = requestedAgentId
        ? await explainGuardedAgent({ ...guard, agentId: requestedAgentId })
        : await explainGuardedAgent({ ...guard, deviceId: profile.pinnedDeviceId! });
      if (!verdict.eligible) {
        // Another org's or a parked device's agent id is not recorded on the job.
        const knownAgentId = requestedAgentId && verdict.reason !== 'not_found' && verdict.reason !== 'parked' ? requestedAgentId : null;
        console.warn(`[DiscoveryWorker] Scan agent not eligible for guarded job ${data.jobId} (profile=${profile.id}): ${verdict.reason}`);
        await markJobFailed(data.jobId, agentNotEligibleError(verdict), knownAgentId);
        return { status: 'invalid-agent' };
      }
      selectionSource = requestedAgentId ? 'requested' : 'pinned';
      candidates = [{ agentId: verdict.agent.agentId, deviceId: verdict.agent.deviceId, label: candidateLabel(verdict.agent) }];
    } else {
      const eligible = await loadEligibleGuardedAgents(guard);
      if (eligible.length === 0) {
        const reason = await explainNoEligibleAgent(guard);
        console.warn(`[DiscoveryWorker] No eligible agent for guarded job ${data.jobId} (profile=${profile.id}, site=${job.siteId}): ${reason}`);
        await markJobFailed(data.jobId, { code: 'no_agent_on_network', reason, message: NO_AGENT_MESSAGES[reason] });
        return { status: 'no-agent' };
      }
      const addresses = await loadDeviceAddresses(eligible.map((a) => a.deviceId));
      const ranked = rankDiscoveryAgentCandidates(
        eligible.map((a) => ({ deviceId: a.deviceId, agentId: a.agentId, label: candidateLabel(a), addresses: addresses.get(a.deviceId) ?? [] })),
        profile.subnets ?? [],
      );
      selectionSource = ranked[0]?.subnetMatch ? 'subnet-match' : 'site-auto';
      candidates = ranked.map(({ agentId, deviceId, label }) => ({ agentId, deviceId, label }));
    }
  } else if (requestedAgentId) {
    const validation = await validateRequestedAgentForDiscovery(requestedAgentId, job.orgId, job.siteId);
    if (!validation.ok) {
      await markJobFailed(data.jobId, validation.message);
      return { status: 'invalid-agent' };
    }
    selectionSource = 'requested';
    candidates = [{ agentId: requestedAgentId, deviceId: validation.deviceId, label: requestedAgentId }];
  } else if (profile.pinnedDeviceId) {
    // Pinned: that device or nothing. Falling back would scan from a network
    // the operator explicitly ruled out, and hide that the pin is broken.
    const pinned = await resolvePinnedDiscoveryAgent(profile.pinnedDeviceId, job.orgId, job.siteId);
    if (!pinned.ok) {
      console.warn(
        `[DiscoveryWorker] Pinned agent unavailable for job ${data.jobId} (profile=${data.profileId}, pinnedDevice=${profile.pinnedDeviceId}): ${pinned.message}`
      );
      await markJobFailed(data.jobId, pinned.message, pinned.agentId);
      return { status: 'invalid-agent' };
    }
    selectionSource = 'pinned';
    candidates = [{ agentId: pinned.agentId, deviceId: pinned.deviceId, label: pinned.label }];
  } else {
    const ranked = rankDiscoveryAgentCandidates(
      await loadSiteDiscoveryAgentCandidates(job.orgId, job.siteId),
      profile.subnets ?? [],
    );
    selectionSource = ranked[0]?.subnetMatch ? 'subnet-match' : 'site-auto';
    candidates = ranked.map(({ agentId, deviceId, label }) => ({ agentId, deviceId, label }));
  }

  if (candidates.length === 0) {
    console.warn(
      `[DiscoveryWorker] No candidate agent found for job ${data.jobId} (profile=${data.profileId}, org=${job.orgId}, site=${job.siteId}, source=${selectionSource})`
    );
    await markJobFailed(data.jobId, 'No online agent available for this site');
    return { status: 'no-agent' };
  }

  // In this same short context, prepared for the top candidate. Phase 2
  // re-prepares in a fresh context only if it falls through to another agent.
  const topology = await prepareTopologyForAgent(data, profile, candidates[0]!.agentId);

  return { status: 'ok', profile, candidates, requestedAgentId, selectionSource, topology, job, lockSiteIds };
}

/** Today's network_discovery payload, built from the live profile row (decrypting the saved secrets). */
function buildDiscoveryScanPayload(
  jobId: string,
  profile: typeof discoveryProfiles.$inferSelect,
  topology: DiscoveryTopologyCommandBlock | null,
): Record<string, unknown> {
  return {
    jobId,
    subnets: profile.subnets ?? [],
    excludeIps: profile.excludeIps ?? [],
    methods: profile.methods ?? [],
    portRanges: profile.portRanges ?? [],
    snmpCommunities: decryptSnmpCommunities(profile.snmpCommunities),
    snmpCredentials: decryptSnmpCredentials(profile.snmpCredentials),
    deepScan: profile.deepScan ?? false,
    identifyOS: profile.identifyOS ?? false,
    resolveHostnames: profile.resolveHostnames ?? false,
    timeout: profile.timeout ?? 2,
    concurrency: profile.concurrency ?? 128,
    // Advertised only when the authorization snapshot was persisted.
    ...(topology ? { topology } : {}),
  };
}

/**
 * Phase 3 (#12369 spec §8.2, index E9): under the shared site lock again,
 * re-read the live profile FOR SHARE, re-decide, build the command from THAT
 * decision and row (never phase 1's), and record the attempt — the job's
 * 'running' write — before anything is sent. Null: nothing may be sent (the
 * job was failed here, or it is no longer 'scheduled').
 */
async function decideAndRecordDispatch(
  data: DispatchScanJobData,
  inputs: Extract<DispatchScanInputs, { status: 'ok' }>,
  chosen: DispatchAgentCandidate,
  topology: DiscoveryTopologyCommandBlock | null,
): Promise<AgentCommand | null> {
  const { job } = inputs;
  await lockSitesForNetworkGate(inputs.lockSiteIds, 'shared');
  const profile = await loadProfileForDispatch(data.profileId);
  if (!profile) {
    await markJobFailed(data.jobId, 'Profile not found');
    return null;
  }
  const decision = await evaluateDiscoveryGate({ orgId: job.orgId, siteId: job.siteId, profile: gateProfileFromRow(profile), job });
  if (decision.kind === 'fail') {
    await markJobFailed(data.jobId, decision.error);
    return null;
  }

  // Unrestricted: the chosen agent is a site agent that is online, not Quick
  // Support and not parked. Guarded: it must be eligible for what is allowed now.
  let agentGatewayIds: string[] = [];
  if (decision.kind === 'guarded') {
    const verdict = await explainGuardedAgent({
      orgId: job.orgId, siteId: job.siteId, commandType: DISCOVERY_SCAN_FAMILY,
      allowedGatewayIds: decision.allowed.map((g) => g.gatewayId), agentId: chosen.agentId,
    });
    if (!verdict.eligible) {
      await markJobFailed(data.jobId, agentNotEligibleError(verdict), chosen.agentId);
      return null;
    }
    agentGatewayIds = verdict.agent.gatewayIds;
  }

  const command = buildDiscoveryScanCommand({
    commandId: data.jobId, // Use job ID as command ID so results correlate
    payload: buildDiscoveryScanPayload(data.jobId, profile, topology),
    decision,
    agentGatewayIds,
  });
  const sent = decision.kind === 'guarded' ? (command.payload.expectedNetwork as ExpectedNetwork).gateways : [];
  const recorded = await recordDispatchAttempt(data.jobId, {
    version: 1,
    mode: decision.kind,
    agentId: chosen.agentId,
    deviceId: chosen.deviceId,
    allowedNetworkIds: [...new Set(sent.map((g) => g.networkId))],
    allowedGatewayIds: sent.map((g) => g.gatewayId),
    decidedAt: new Date().toISOString(),
  });
  if (!recorded) {
    console.log(`[DiscoveryWorker] Not sending job ${data.jobId}: it left 'scheduled' before the attempt was recorded`);
    return null;
  }
  return command;
}

/**
 * Dispatch a discovery scan command to an agent
 */
async function processDispatchScan(data: DispatchScanJobData): Promise<{
  dispatched: boolean;
  agentId: string | null;
  durationMs: number;
}> {
  const startTime = Date.now();

  // Phase 1 — profile load, the gate, agent validation/selection and every
  // terminal failure write reachable from those reads alone: ONE short system
  // DB context, which then CLOSES before any Redis or WS I/O.
  const inputs = await runWithSystemDbAccess(() => loadDispatchScanInputs(data));

  if (inputs.status !== 'ok') {
    return { dispatched: false, agentId: null, durationMs: Date.now() - startTime };
  }

  const { profile, candidates, requestedAgentId, selectionSource } = inputs;

  // Phase 2 — connectivity check with NO DB context open (#1105). Requested
  // and pinned dispatches have one candidate and never fall back; the site
  // paths walk the ranked list past agents whose DB row says online but whose
  // websocket is gone, so a stale top pick cannot fail every scheduled run.
  let chosen: DispatchAgentCandidate | null = null;
  if (candidates.length > MAX_CONNECTIVITY_PROBES) {
    console.warn(
      `[DiscoveryWorker] Probing only the top ${MAX_CONNECTIVITY_PROBES} of ${candidates.length} candidate agents for job ${data.jobId} (source=${selectionSource})`
    );
  }
  for (const candidate of candidates.slice(0, MAX_CONNECTIVITY_PROBES)) {
    if (await isAgentConnectedAnywhere(candidate.agentId)) {
      chosen = candidate;
      break;
    }
    console.warn(
      `[DiscoveryWorker] Candidate agent is not websocket-connected for job ${data.jobId} (agent=${candidate.agentId}, requestedAgent=${requestedAgentId ?? 'none'}, source=${selectionSource})`
    );
  }
  if (!chosen) {
    const pinnedCandidate = selectionSource === 'pinned' ? candidates[0]! : null;
    await runWithSystemDbAccess(() =>
      pinnedCandidate
        ? markJobFailed(data.jobId, pinnedAgentNotConnectedMessage(pinnedCandidate.label), pinnedCandidate.agentId)
        : markJobFailed(data.jobId, 'No online agent available for this site')
    );
    return { dispatched: false, agentId: null, durationMs: Date.now() - startTime };
  }
  const agentId = chosen.agentId;
  // The phase-1 snapshot names candidates[0]'s device; re-bind it to the
  // agent actually used, in its own short context.
  let topology = inputs.topology;
  if (chosen !== candidates[0]) {
    topology = await runWithSystemDbAccess(async () => {
      const rebound = await prepareTopologyForAgent(data, profile, agentId);
      if (!rebound) {
        // No snapshot for the agent actually used: drop the one phase 1 wrote
        // for the skipped agent so the job row does not name a device that
        // never ran it.
        await db
          .update(discoveryJobs)
          .set({ topologyDispatch: null, topologyDeadlineAt: null, topologyConfigGeneration: null, updatedAt: new Date() })
          .where(eq(discoveryJobs.id, data.jobId));
      }
      return rebound;
    });
  }

  console.log(
    `[DiscoveryWorker] Selected agent ${agentId} (${chosen.label}) for job ${data.jobId} (profile=${data.profileId}, org=${inputs.job.orgId}, site=${inputs.job.siteId}, source=${selectionSource}${requestedAgentId ? `, requestedAgent=${requestedAgentId}` : ''})`
  );

  // Every source of this job (profile scheduler, baseline scheduler, the
  // undispatched-job sweep, the scan route, a job queued before a status
  // change) passes here: run only for an active org under an active partner.
  // The job is failed so the sweep does not send it again.
  if ((await getAgentTenantState(inputs.job.orgId)) !== 'active') {
    console.warn(`[DiscoveryWorker] Not sending job ${data.jobId}: org ${inputs.job.orgId} is not active`);
    await runWithSystemDbAccess(() =>
      markJobFailed(data.jobId, 'The organization is not active, so the scan was not run.')
    );
    return { dispatched: false, agentId: null, durationMs: Date.now() - startTime };
  }

  // Phase 3 — re-decide and record the attempt ('running', its agent and the
  // network_dispatch record) in one short system context, BEFORE the send. A
  // job recorded here whose send never completes is failed by the 15-minute
  // running expiry; it is not 'scheduled', so the lost-dispatch sweep does not
  // send it again.
  const pickedAgent = chosen;
  const command = await runWithSystemDbAccess(() => decideAndRecordDispatch(data, inputs, pickedAgent, topology));
  if (!command) {
    return { dispatched: false, agentId: null, durationMs: Date.now() - startTime };
  }

  // Phase 4 — the WS/relay dispatch itself, no DB context open (#1105).
  const outcome = await dispatchCommandToAgent(agentId, command);
  if (outcome.status !== 'sent') {
    await runWithSystemDbAccess(() =>
      markJobFailed(
        data.jobId,
        selectionSource === 'pinned'
          ? `Failed to send command to pinned scan agent "${pickedAgent.label}" (dispatch outcome ${outcome.status}); the scan was not run from any other agent.`
          : outcome.status === 'offline'
            ? 'Failed to send command to agent'
            : `Failed to send command to agent (dispatch outcome ${outcome.status})`,
        agentId,
      )
    );
    return { dispatched: false, agentId, durationMs: Date.now() - startTime };
  }

  console.log(`[DiscoveryWorker] Scan dispatched to agent ${agentId} for job ${data.jobId}`);
  return { dispatched: true, agentId, durationMs: Date.now() - startTime };
}

// Exposed for the wave 3.5b (#4084) dispatch-facade migration tests — mirrors
// snmpWorker.ts's __testables pattern. Each handler here manages its own
// short-lived system DB context(s) around just its reads/writes (final-review
// fix, #1105), so calling it directly is safe from a context standpoint.
export const __testables = {
  processDispatchScan,
  processScheduleProfiles,
  recordWorkerJobFailure,
};

/**
 * Identity for one scanned host (spec §9, D6).
 *
 * Exported so it can be unit-tested without a database; `processResults` is the
 * only caller, and it is the single point BOTH the INSERT and the UPDATE branch
 * read manufacturer/model from. Manual precedence is enforced afterwards, in
 * SQL, by buildScanUpdateSet — not here.
 */
export function resolveScanIdentity(
  host: DiscoveredHostResult,
  nicVendor: string | null,
): ResolvedAssetIdentity {
  return resolveAssetIdentity({
    sysObjectId: host.snmpData?.sysObjectId ?? null,
    sysDescr: host.snmpData?.sysDescr ?? null,
    snmpData: (host.snmpData ?? null) as Record<string, unknown> | null,
    macVendor: nicVendor,
    current: { manufacturer: host.manufacturer ?? null, model: host.model ?? null },
  });
}

/** A MAC without case and separators, so that only the address itself is compared. */
const macKey = (mac: string): string => mac.trim().toLowerCase().replace(/[:.-]/g, '');

/**
 * The scan's UPDATE set for an already-known asset (#5213).
 *
 * A scan re-finding a manual row updates it IN PLACE — one identity, no
 * duplicate, which is the whole point of keeping the (org_id, ip_address)
 * index — but it must not overwrite what the operator typed. `asset_type` is
 * already covered by `type_source = 'manual'`
 * (services/discoveredAssetClassification.ts). `hostname` / `manufacturer` /
 * `model` were NOT, and they are exactly the fields an operator fills in on a
 * printer that DNS does not resolve, so each is written as a guarded CASE
 * evaluated by Postgres against the STORED row (never against the SELECT above,
 * which can go stale mid-scan — the same race #3011 was about).
 *
 * On every other row a scan without a value keeps the stored one (#15530): no
 * answer to a name lookup does not mean that the device has no name. Not when the
 * scan brings a MAC that is not the stored one: the address may belong to another
 * device now, and a missing name is better than a wrong one.
 *
 * `label` needs no guard: the scan never writes it (assetData has no `label`
 * key). Do not add one.
 */
export function buildScanUpdateSet(
  assetData: Record<string, unknown>,
  classification: { type: DiscoveredAssetType; source: DiscoveredAssetDetectionSource } | null,
): PgUpdateSetSource<typeof discoveredAssets> {
  const updateSet: PgUpdateSetSource<typeof discoveredAssets> = {
    ...(assetData as PgUpdateSetSource<typeof discoveredAssets>),
  };
  // Spec §4.3 — every writer of `is_online` dates and attributes its verdict.
  // A scan sighting is a `scan`-sourced observation taken now; `last_seen_at`
  // keeps its own meaning (last POSITIVE sighting) and is untouched here.
  updateSet.statusObservedAt = new Date();
  updateSet.statusSource = 'scan';
  const mac = typeof assetData.macAddress === 'string' ? macKey(assetData.macAddress) : '';
  for (const col of ['hostname', 'manufacturer', 'model'] as const) {
    const proposed = assetData[col] || null;
    if (proposed === null && !mac) {
      delete updateSet[col];
    } else if (proposed === null) {
      updateSet[col] = sql`case when ${discoveredAssets.source} = 'manual'
                                  or lower(translate(trim(${discoveredAssets.macAddress}), ':.-', '')) = ${mac}
                                then ${discoveredAssets[col]} end`;
    } else {
      updateSet[col] = sql`case when ${discoveredAssets.source} = 'manual'
                                then ${discoveredAssets[col]}
                                else ${proposed} end`;
    }
  }
  if (classification) {
    const write = buildClassificationWrite(classification.source, {
      assetType: sql`${classification.type}`,
      detectedAssetType: sql`${classification.type}`,
    });
    updateSet.assetType = write.assetType;
    updateSet.detectedAssetType = write.detectedAssetType;
    updateSet.detectedTypeSource = write.detectedTypeSource;
  }
  return updateSet;
}

/**
 * Conditions selecting the assets the "went offline" sweep may consider (#5213).
 *
 * The `is_online = true` condition ALREADY excludes a never-scanned manual row
 * (born `is_online = false`), so the `last_seen_at IS NOT NULL` condition is
 * belt and braces — but it is the condition that states the intent, and it
 * survives someone "helpfully" defaulting `is_online` to true later. The create
 * route must never set `is_online`; the route test (W02) asserts that.
 *
 * Site-scoped on purpose, unlike the identity lookups in processResults (which
 * match on org + ip, the unique key): the sweep flips every monitored asset
 * this scan did NOT see to offline, and a scan of site A has no evidence about
 * site B's hosts. Widening it to the org would let each site's scan mark every
 * other site's assets offline.
 */
export function buildMonitoredAssetConditions(
  orgId: string,
  siteId: string,
  profileSubnets: string[],
): SQL<unknown>[] {
  const conditions: SQL<unknown>[] = [
    eq(discoveredAssets.orgId, orgId),
    eq(discoveredAssets.siteId, siteId),
    eq(discoveredAssets.approvalStatus, 'approved'),
    eq(discoveredAssets.isOnline, true),
    sql`${discoveredAssets.lastSeenAt} is not null`,
  ];
  const subnetPredicates = profileSubnets
    .map((subnet) => subnet.trim())
    .filter(Boolean)
    .map((subnet) => sql`${discoveredAssets.ipAddress} <<= ${subnet}::inet`);
  if (subnetPredicates.length > 0) {
    conditions.push(or(...subnetPredicates)!);
  }
  return conditions;
}

/**
 * Process discovery results — upsert discovered assets
 */
/** The baseline whose comparison a stored scan owes: the one whose `lastScanJobId` is still this job. */
type BaselineComparisonTarget = { baselineId: string; orgId: string; siteId: string; lastScanAt: Date | null };

async function loadBaselineComparisonTarget(jobId: string): Promise<BaselineComparisonTarget | undefined> {
  const [baseline] = await db
    .select({
      id: networkBaselines.id,
      orgId: networkBaselines.orgId,
      siteId: networkBaselines.siteId,
      lastScanAt: networkBaselines.lastScanAt
    })
    .from(networkBaselines)
    .where(eq(networkBaselines.lastScanJobId, jobId))
    .limit(1);
  return baseline
    ? { baselineId: baseline.id, orgId: baseline.orgId, siteId: baseline.siteId, lastScanAt: baseline.lastScanAt ?? null }
    : undefined;
}

/**
 * The process-results job (#12502): stores the scan, and compares it with the baseline it was run for, in one
 * system transaction under the shared site lock. No queue I/O follows the commit.
 */
async function processResultsJob(data: ProcessResultsJobData): Promise<{
  newAssets: number;
  updatedAssets: number;
  durationMs: number;
}> {
  return runWithSystemDbAccess(() => processResults(data));
}

/**
 * The storing transaction of a process-results job. Runs inside the caller's DB context and does no queue I/O.
 * The baseline comparison the scan owes runs at the end, in the same transaction (`compareOwedBaseline`).
 */
export async function processResults(data: ProcessResultsJobData): Promise<{
  newAssets: number;
  updatedAssets: number;
  durationMs: number;
}> {
  const startTime = Date.now();

  // The job row, not the queue payload, says which org, site and profile a result belongs to. Both result paths
  // enqueue the row's own values, so a payload that names a missing job or disagrees with the row is not one of
  // them: it is dropped without touching the job, which stays the row's honest result path to settle.
  const [currentJob] = await db
    .select({
      status: discoveryJobs.status,
      orgId: discoveryJobs.orgId,
      siteId: discoveryJobs.siteId,
      profileId: discoveryJobs.profileId,
      networkDispatch: discoveryJobs.networkDispatch,
      topologyDispatch: discoveryJobs.topologyDispatch,
      completedAt: discoveryJobs.completedAt,
    })
    .from(discoveryJobs)
    .where(eq(discoveryJobs.id, data.jobId))
    .limit(1);

  if (!currentJob) {
    console.warn(`[DiscoveryWorker] Discarding results for job ${data.jobId}: no such discovery job`);
    return { newAssets: 0, updatedAssets: 0, durationMs: Date.now() - startTime };
  }

  if (currentJob.status === 'cancelled') {
    console.log(`[DiscoveryWorker] Job ${data.jobId} was cancelled — skipping result processing`);
    return { newAssets: 0, updatedAssets: 0, durationMs: Date.now() - startTime };
  }

  if (
    currentJob.orgId !== data.orgId
    || currentJob.siteId !== data.siteId
    || (data.profileId !== undefined && data.profileId !== currentJob.profileId)
  ) {
    console.warn(
      `[DiscoveryWorker] Discarding results for job ${data.jobId}: the result names org ${data.orgId}, site ${data.siteId}`
      + ` but the job belongs to org ${currentJob.orgId}, site ${currentJob.siteId}`
    );
    return { newAssets: 0, updatedAssets: 0, durationMs: Date.now() - startTime };
  }

  // A redelivered job whose scan is already stored. Its comparison committed with it, so nothing is owed,
  // unless an earlier release stored the scan and then failed to queue its comparison (it retried the whole job):
  // the baseline that launched the scan has then not been compared since the scan completed. Compared once here,
  // reporting no disappeared device, since a later scan may have re-stamped the rows read as this scan's hosts.
  if (currentJob.status === 'completed') {
    await compareOwedBaseline(data.jobId, { completedAt: currentJob.completedAt ?? null });
    console.log(`[DiscoveryWorker] Job ${data.jobId} already completed — nothing to store`);
    return { newAssets: 0, updatedAssets: 0, durationMs: Date.now() - startTime };
  }

  // Learned networks (#12369 spec §8.4): verify again in the storing
  // transaction, under the shared site lock held until the assets are written,
  // so a result admitted under an older assignment cannot write anything the
  // current state does not allow. Uncaught on purpose: a failed read fails the
  // transaction rather than being caught next to a later write.
  const resultSiteId = currentJob.siteId;
  await lockSitesForNetworkGate([resultSiteId], 'shared');
  const verification = await verifyDiscoveryResult({
    orgId: currentJob.orgId,
    siteId: resultSiteId,
    profileId: currentJob.profileId,
    attempt: attemptFromRecord(currentJob.networkDispatch ?? null),
    verifiedNetwork: data.verifiedNetwork,
  });
  if (!verification.ok) {
    console.warn(`[DiscoveryWorker] Discarding results for job ${data.jobId}: ${verification.error.code}`);
    await markJobFailed(data.jobId, verification.error);
    return { newAssets: 0, updatedAssets: 0, durationMs: Date.now() - startTime };
  }
  // Set only for a verified guarded result: the network every asset this scan writes is stamped with.
  const scanNetworkId = verification.networkId;
  const crossNetworkSince = Date.now() - CROSS_NETWORK_WINDOW_DAYS * 24 * 60 * 60 * 1000;
  let crossNetworkCount = 0;

  // ── Resolve profileId ─────────────────────────────────────────────────
  let profileId = data.profileId;
  if (!profileId) {
    const [jobRow] = await db
      .select({ profileId: discoveryJobs.profileId })
      .from(discoveryJobs)
      .where(eq(discoveryJobs.id, data.jobId))
      .limit(1);
    profileId = jobRow?.profileId;
  }

  // ── Load profile alertSettings ────────────────────────────────────────
  const defaultAlertSettings: DiscoveryProfileAlertSettings = {
    enabled: false, alertOnNew: false, alertOnDisappeared: false, alertOnChanged: false, changeRetentionDays: 90
  };
  let alertSettings: DiscoveryProfileAlertSettings = defaultAlertSettings;
  let profileSubnets: string[] = [];
  if (profileId) {
    const [profile] = await db
      .select({
        alertSettings: discoveryProfiles.alertSettings,
        id: discoveryProfiles.id,
        subnets: discoveryProfiles.subnets
      })
      .from(discoveryProfiles)
      .where(eq(discoveryProfiles.id, profileId))
      .limit(1);
    alertSettings = (profile?.alertSettings as DiscoveryProfileAlertSettings | null) ?? defaultAlertSettings;
    profileSubnets = profile?.subnets ?? [];
  }

  // ── Load known guest MACs ─────────────────────────────────────────────
  const [org] = await db
    .select({ partnerId: organizations.partnerId })
    .from(organizations)
    .where(eq(organizations.id, data.orgId))
    .limit(1);

  const knownGuests = org?.partnerId ? await db
    .select({ macAddress: networkKnownGuests.macAddress })
    .from(networkKnownGuests)
    .where(eq(networkKnownGuests.partnerId, org.partnerId))
  : [];
  const knownGuestMacs = new Set(knownGuests.map(g => g.macAddress));

  // ── Load existing assets for approval comparison ──────────────────────
  // Asset identity is (org, ip) — `discovered_assets_org_ip_unique` — NOT
  // (org, site, ip). An asset can be moved between sites of the same org by
  // hand, so a scan from one site may re-find an asset whose stored site is
  // another. Filtering on the job's site here would miss that row, the
  // per-host INSERT below would then hit 23505, and the host error would be
  // swallowed — freezing the asset forever. Match on org + ip only; the map is
  // keyed by ip alone for the same reason (one row per ip per org).
  const scannedIps = data.hosts.map(h => h.ip).filter(Boolean);
  const scannedExistingAssets = scannedIps.length > 0
    ? await db.select({
        id: discoveredAssets.id,
        ipAddress: discoveredAssets.ipAddress,
        macAddress: discoveredAssets.macAddress,
        hostname: discoveredAssets.hostname,
        approvalStatus: discoveredAssets.approvalStatus,
        isOnline: discoveredAssets.isOnline
      }).from(discoveredAssets).where(
        and(
          eq(discoveredAssets.orgId, data.orgId),
          inArray(discoveredAssets.ipAddress, scannedIps),
        )
      )
    : [];
  const existingByIp = new Map(scannedExistingAssets.map(a => [a.ipAddress, a]));

  // The "went offline" sweep, by contrast, MUST stay scoped to the job's site:
  // it marks every monitored asset this scan did not see as offline, and a
  // scan of site A knows nothing about site B's hosts. (Consequence: an asset
  // moved to site B that site A's profile still scans is kept fresh by A's
  // scans but is only ever swept offline by B's — accepted.)
  const monitoredAssetConditions = buildMonitoredAssetConditions(
    data.orgId,
    data.siteId,
    profileSubnets,
  );
  const monitoredExistingAssets = await db
    .select({
      id: discoveredAssets.id,
      ipAddress: discoveredAssets.ipAddress,
      macAddress: discoveredAssets.macAddress,
      hostname: discoveredAssets.hostname,
      approvalStatus: discoveredAssets.approvalStatus,
      isOnline: discoveredAssets.isOnline
    })
    .from(discoveredAssets)
    .where(and(...monitoredAssetConditions));

  // ── Resolve or auto-create baseline for change event tracking ────────
  let resolvedBaselineId: string | null = null;
  try {
    const [existing] = await db
      .select({ id: networkBaselines.id })
      .from(networkBaselines)
      .where(and(eq(networkBaselines.orgId, data.orgId), eq(networkBaselines.siteId, data.siteId)))
      .limit(1);

    if (existing) {
      resolvedBaselineId = existing.id;
    } else if (profileId && data.hosts.length > 0) {
      // Derive subnet from the first host's IP (assume /24)
      const firstIp = data.hosts[0]!.ip;
      const parts = firstIp.split('.');
      const subnet = parts.length === 4 ? `${parts[0]}.${parts[1]}.${parts[2]}.0/24` : '0.0.0.0/0';

      const [created] = await db
        .insert(networkBaselines)
        .values({
          orgId: data.orgId,
          siteId: data.siteId,
          subnet,
          // This baseline is created by the system on the
          // back of a scan, so there is no principal whose revocation could ever
          // stop a recurring schedule on it. Leaving scan_schedule NULL was not
          // neutral: normalizeBaselineScanSchedule reads NULL back as
          // `enabled: true` and compareBaselineScan then PERSISTS that, turning
          // the row into an enabled recurring schedule with no envelope —
          // permanently blocked by the dispatch gate and invisible to the
          // migration's quarantine sweep. Start it explicitly disabled; an
          // operator arms it (and becomes its authority) by saving the schedule.
          scanSchedule: normalizeBaselineScanSchedule({ enabled: false }),
        })
        .onConflictDoNothing()
        .returning({ id: networkBaselines.id });

      if (created) {
        resolvedBaselineId = created.id;
        console.log(`[DiscoveryWorker] Auto-created baseline ${resolvedBaselineId} for org=${data.orgId} site=${data.siteId} subnet=${subnet}`);
      } else {
        // Race: another process created it — re-fetch
        const [refetched] = await db
          .select({ id: networkBaselines.id })
          .from(networkBaselines)
          .where(and(eq(networkBaselines.orgId, data.orgId), eq(networkBaselines.siteId, data.siteId)))
          .limit(1);
        resolvedBaselineId = refetched?.id ?? null;
      }
    }
  } catch (baselineErr) {
    console.error('[DiscoveryWorker] Failed to resolve/create baseline — network change events for this scan will be dropped:', baselineErr instanceof Error ? baselineErr.message : baselineErr);
  }

  let newCount = 0;
  let updatedCount = 0;
  let changeEventsCreated = 0;
  let hostErrors = 0;

  for (const host of data.hosts) {
    if (!host.ip) continue;

    try {
    // Check if asset already exists (by org + IP — the unique key; see the
    // approval pre-load above for why the job's site is deliberately NOT a
    // predicate here). The stored site is read back because link decisions
    // below are made relative to where the asset LIVES, not where the scan
    // came from.
    const [existing] = await db
      .select({
        id: discoveredAssets.id,
        siteId: discoveredAssets.siteId,
        typeSource: discoveredAssets.typeSource,
        detectedTypeSource: discoveredAssets.detectedTypeSource,
        autoLinkSuppressedAt: discoveredAssets.autoLinkSuppressedAt,
        linkSource: discoveredAssets.linkSource,
        linkedDeviceId: discoveredAssets.linkedDeviceId,
        lastNetworkId: discoveredAssets.lastNetworkId,
        lastSeenAt: discoveredAssets.lastSeenAt
      })
      .from(discoveredAssets)
      .where(
        and(
          eq(discoveredAssets.orgId, data.orgId),
          sql`${discoveredAssets.ipAddress} = ${host.ip}`
        )
      )
      .limit(1);

    // The site an auto-link must be same-site WITH: the stored site for a row
    // that already exists (it may have been moved), the job's site for a row
    // this scan is about to create.
    const assetSiteId = existing?.siteId ?? data.siteId;

    // Identity is resolved SERVER-side now (spec §9): the IANA enterprise arc
    // of the sysObjectID outranks the NIC OUI, and the raw sysObjectID can no
    // longer reach `model`. The OUI vendor is still computed — it remains the
    // last manufacturer fallback and W01 exposes it separately as `nicVendor`.
    const nicVendor = host.mac ? lookupMacVendor(host.mac) : null;
    const identity = resolveScanIdentity(host, nicVendor);
    const resolvedManufacturer = identity.manufacturer;

    // What did this scan actually manage to classify, and how strong is that
    // evidence? The agent's own classification is real observation (ports, SNMP,
    // OS fingerprint); falling back to the MAC OUI vendor string is a guess that
    // only narrows the product CATEGORY. They rank differently (#3187), so the
    // difference has to be recorded, not flattened into one 'auto'.
    //
    // `null` means "this scan has no opinion" — NOT "the device is of unknown
    // type". `mapAssetType` returns 'unknown' for both the agent saying it
    // couldn't tell and for an unrecognised type string, and writing that back
    // would erase a classification made by a better-informed source. PR #3185
    // fixed exactly this on the UniFi path; this is the agent-scan half.
    const agentType = mapAssetType(host.assetType);
    const classification: { type: DiscoveredAssetType; source: DiscoveredAssetDetectionSource } | null =
      agentType !== 'unknown'
        ? { type: agentType, source: 'agent_scan' }
        : (() => {
            const inferred = resolvedManufacturer
              ? inferAssetTypeFromVendor(resolvedManufacturer)
              : null;
            return inferred ? { type: inferred, source: 'vendor_oui' as const } : null;
          })();

    // assetType/detectedAssetType are deliberately NOT in here — they are applied
    // per-branch below, guarded by the precedence rules (#3011, #3187).
    const assetData = {
      ipAddress: host.ip,
      macAddress: host.mac ?? null,
      hostname: host.hostname ?? null,
      netbiosName: host.netbiosName ?? null,
      manufacturer: resolvedManufacturer,
      model: identity.model,
      openPorts: host.openPorts ?? null,
      osFingerprint: host.osFingerprint ? { os: host.osFingerprint } : null,
      snmpData: host.snmpData ?? null,
      responseTimeMs: host.responseTimeMs ?? null,
      discoveryMethods: host.methods?.map(mapMethod) ?? [],
      lastSeenAt: new Date(),
      lastJobId: data.jobId,
      updatedAt: new Date()
    };

    let upsertedAssetId: string | null = null;
    let alreadyLinked = false;
    // Set when the asset was linked to a device this transaction does not hold
    // between the unlocked read and the asset write (see linkedDeviceHeld).
    let linkMadeInWindow = false;
    let autoLinkedDeviceId: string | null = null;
    let bmcIdentityMatched = existing?.linkSource === 'agent_report';

    if (existing) {
      // A scan with no opinion writes neither type column, leaving whatever a
      // better-informed source already decided. When it does have one, all three
      // type columns are written as guarded SQL CASE expressions: the manual
      // override and the classifier ranking are both resolved against the stored
      // row inside the UPDATE, never from the SELECT above, because both can
      // change in between (a user saving a manual type mid-scan is precisely the
      // race #3011 was about).
      // Typed against the real column list, and the classification columns are
      // assigned one at a time: drizzle silently DROPS set keys that name no
      // column, and `Object.assign` would defeat the check (its signature does
      // not constrain the source's keys to the target's).
      // #5213: hostname/manufacturer/model are additionally guarded against
      // clobbering an operator's manual row. See buildScanUpdateSet.
      // `site_id` is deliberately NOT in the update set: the site is owned by
      // the first insert and by manual moves. A scan re-finding an asset that
      // was moved to a sibling site must not drag it back.
      const updateSet = buildScanUpdateSet(assetData, classification);
      // A verified guarded scan stamps the sighting with its network (#12369),
      // and counts an asset it last saw on a different network within the window.
      if (scanNetworkId) {
        updateSet.lastNetworkId = scanNetworkId;
        if (existing.lastNetworkId && existing.lastNetworkId !== scanNetworkId
          && existing.lastSeenAt && existing.lastSeenAt.getTime() >= crossNetworkSince) {
          crossNetworkCount++;
        }
      }
      // Device before asset (services/deviceAssetLockOrder.ts): the device
      // this asset links, read above without a lock, is locked before the
      // asset row. The link is read again below, under the asset lock.
      if (existing.linkedDeviceId) {
        await lockDeviceBeforeLinkedAsset(db, existing.linkedDeviceId);
      }
      // The sighting is stored by this write. The approval write below also
      // sets it, and is skipped when the link changed in the window.
      updateSet.isOnline = true;
      await db
        .update(discoveredAssets)
        .set(updateSet)
        .where(eq(discoveredAssets.id, existing.id));
      upsertedAssetId = existing.id;
      updatedCount++;

      // Preserve only same-site links. Older code could auto-link an asset to
      // an org-sibling site's device when private IPs or MACs collided.
      // "Same site" is judged against the asset's STORED site (`existing.siteId`),
      // not the scanning job's: a scan from site A re-finding an asset that
      // lives in site B must keep its link to a site-B device.
      const [currentAsset] = await db
        .select({
          linkedDeviceId: discoveredAssets.linkedDeviceId,
          linkSource: discoveredAssets.linkSource,
          linkedDeviceSiteId: devices.siteId,
        })
        .from(discoveredAssets)
        .leftJoin(devices, eq(devices.id, discoveredAssets.linkedDeviceId))
        .where(eq(discoveredAssets.id, existing.id))
        .limit(1);
      alreadyLinked = !!currentAsset?.linkedDeviceId
        && currentAsset.linkedDeviceSiteId === existing.siteId;
      // A link made between the read above and the asset lock names a device
      // this transaction does not hold. The asset row is not written again for
      // this host: a second write of a row this transaction already wrote makes
      // Postgres re-check the link's foreign key, which locks that device after
      // the asset. The MAC check and the auto-link below are skipped for it too;
      // the next scan sees the link from the start.
      const linkedDeviceHeld = !currentAsset?.linkedDeviceId
        || currentAsset.linkedDeviceId === existing.linkedDeviceId;
      linkMadeInWindow = alreadyLinked && !linkedDeviceHeld;
      if (currentAsset?.linkedDeviceId && !alreadyLinked) {
        // Keyed by id alone: a site predicate pinned to the job's site would
        // silently match zero rows for a moved asset and leave the stale
        // cross-site link in place.
        await db
          .update(discoveredAssets)
          .set({ linkedDeviceId: null, linkSource: null })
          .where(eq(discoveredAssets.id, existing.id));
      }

      // An auto-link stands only while the asset's MAC is one of the linked
      // device's NICs. The worker used to match on MAC OR IP, and an IP is not
      // an identity: DHCP hands a workstation's old address to a printer, which
      // was then linked to the workstation — dropped from the Devices list and
      // its type stamped onto the workstation's role. A scan that sees a MAC the
      // device does not own drops the link (the auto-link below may then find
      // the device that does). A scan without a MAC is no new evidence, so the
      // link stays. Manual, agent_report and pre-provenance (NULL) links are
      // never touched.
      if (alreadyLinked && linkedDeviceHeld && currentAsset?.linkSource === 'auto' && assetData.macAddress) {
        const linkedDeviceId = currentAsset.linkedDeviceId!;
        const [ownedNic] = await db
          .select({ deviceId: deviceNetwork.deviceId })
          .from(deviceNetwork)
          .innerJoin(devices, eq(devices.id, deviceNetwork.deviceId))
          .where(and(
            eq(deviceNetwork.deviceId, linkedDeviceId),
            ne(devices.status, 'decommissioned'),
            nicMacMatches(assetData.macAddress),
          ))
          .limit(1);
        if (!ownedNic) {
          await db.transaction(async (tx) => {
            await tx
              .update(discoveredAssets)
              .set({ linkedDeviceId: null, linkSource: null })
              .where(and(
                eq(discoveredAssets.id, existing.id),
                eq(discoveredAssets.linkSource, 'auto'),
                eq(discoveredAssets.linkedDeviceId, linkedDeviceId),
              ));
            // Undo the role this link propagated (see the propagation below):
            // only a discovery-owned role that still equals this asset's type
            // and that no other asset linked to the device also carries. Back
            // to 'auto' so the heartbeat re-applies the agent's role. A
            // privileged role stays as it is (privilegedDeviceRoleList): only
            // an admin moves a device out of one.
            // own-device-row-allowlisted: discovery-role-unlink-reset
            await tx
              .update(devices)
              .set({ deviceRole: 'unknown', deviceRoleSource: 'auto', updatedAt: new Date() })
              .where(and(
                eq(devices.id, linkedDeviceId),
                eq(devices.deviceRoleSource, 'discovery'),
                sql`${devices.deviceRole}::text not in (${privilegedDeviceRoleList()})`,
                sql`${devices.deviceRole}::text = (select ${discoveredAssets.assetType}::text from ${discoveredAssets} where ${discoveredAssets.id} = ${existing.id})`,
                sql`not exists (select 1 from ${discoveredAssets} where ${discoveredAssets.linkedDeviceId} = ${linkedDeviceId}
                  and ${discoveredAssets.id} <> ${existing.id} and ${discoveredAssets.assetType}::text = ${devices.deviceRole}::text)`,
              ));
          });
          alreadyLinked = false;
        }
      }
    } else {
      // Net-new row, so there is nothing to outrank — write the classification
      // straight in. With no opinion, asset_type falls to its 'unknown' column
      // default and both detection columns stay NULL, which is what lets the
      // next classifier of any strength claim the row.
      const [inserted] = await db.insert(discoveredAssets).values({
        orgId: data.orgId,
        siteId: data.siteId,
        ...assetData,
        ...(classification
          ? {
              assetType: classification.type,
              detectedAssetType: classification.type,
              detectedTypeSource: classification.source,
            }
          : {}),
        typeSource: 'auto',
        // #5213 — insert side only. A scan that later re-finds a manual row
        // must not relabel it (see buildScanUpdateSet, which omits `source`).
        source: 'scan',
        ...(scanNetworkId ? { lastNetworkId: scanNetworkId } : {}),
      }).returning({ id: discoveredAssets.id });
      upsertedAssetId = inserted?.id ?? null;
      newCount++;
    }

    // Auto-link: match discovered asset to enrolled device by MAC.
    // Skip entirely (no match attempt, no write) when a user has manually
    // unlinked this asset — auto_link_suppressed_at is cleared only by a
    // manual (re-)link, never by this worker. See design doc A.3.
    const autoLinkSuppressed = !!existing?.autoLinkSuppressedAt;
    if (upsertedAssetId && !alreadyLinked && !autoLinkSuppressed && assetData.macAddress) {
      try {
        // Reconcile against agent-reported BMC MACs BEFORE ordinary NIC
        // identity. This is an additional identity source, not an OR with the
        // device NICs check below — mixing them would lose the agent_report
        // provenance a direct linkBmcAssetFromAgentReport call would have set.
        // Multiple hosts reporting the same controller MAC are deliberately
        // not guessed at (ambiguous — no safe single-device association).
        const normalizedBmcMac = assetData.macAddress ? normalizeBmcMac(assetData.macAddress) : null;
        if (normalizedBmcMac) {
          const bmcMatches = await db
            .select({ deviceId: deviceHardwareComponents.deviceId })
            .from(deviceHardwareComponents)
            .innerJoin(devices, eq(devices.id, deviceHardwareComponents.deviceId))
            .where(and(
              eq(devices.orgId, data.orgId),
              eq(devices.siteId, data.siteId),
              eq(deviceHardwareComponents.orgId, data.orgId),
              eq(deviceHardwareComponents.componentType, 'bmc'),
              eq(deviceHardwareComponents.stale, false),
              sql`lower(regexp_replace(${deviceHardwareComponents.attributes}->>'mac', '[:.\-]', '', 'g')) = ${normalizedBmcMac}`,
            ));
          const candidates = [...new Set(bmcMatches.map((row) => row.deviceId))];
          // bmcIdentityMatched is set as soon as ANY host reports this MAC as its
          // BMC, independent of whether the link write below runs or succeeds —
          // a MAC a host claims as its own BMC must never fall through to NIC
          // identity matching, ambiguous (candidates.length > 1) or not, and
          // that must hold even if the write throws (see the catch below).
          if (candidates.length) {
            bmcIdentityMatched = true;
            if (candidates.length === 1) {
              try {
                await db.transaction((tx) => linkBmcAssetFromAgentReport(tx, {
                  deviceId: candidates[0]!,
                  orgId: data.orgId,
                  siteId: data.siteId,
                  mac: assetData.macAddress!,
                  ip: assetData.ipAddress,
                }));
              } catch (bmcLinkErr) {
                console.warn(`[DiscoveryWorker] BMC link failed for ${host.ip}`, bmcLinkErr);
                captureException(bmcLinkErr instanceof Error ? bmcLinkErr : new Error(String(bmcLinkErr)));
              }
            }
          }
        }

        // NIC identity is the MAC alone, never the IP (see the re-scan repair
        // above). A MAC that two devices both report (a cloned VM, a USB NIC
        // moved between laptops) is ambiguous and links nothing.
        if (!bmcIdentityMatched) {
          const nicMatches = await db
            .select({ deviceId: deviceNetwork.deviceId })
            .from(deviceNetwork)
            .innerJoin(devices, eq(devices.id, deviceNetwork.deviceId))
            .where(and(
              eq(devices.orgId, data.orgId),
              // Same-site relative to where the asset lives (see assetSiteId).
              eq(devices.siteId, assetSiteId),
              // Re-enrolling a decommissioned machine mints a new device row
              // and leaves the old one's NICs in place; it is not a second owner.
              ne(devices.status, 'decommissioned'),
              nicMacMatches(assetData.macAddress),
            ));
          const candidateDeviceIds = [...new Set(nicMatches.map((row) => row.deviceId))];
          const match = candidateDeviceIds.length === 1 ? { deviceId: candidateDeviceIds[0]! } : undefined;

          if (match) {
            // Conditional-returning write: never reassign a link an
            // agent_report association (or an earlier auto-link, or a
            // suppressed asset) already occupies. Only a row this update
            // actually touched may go on to flip approval / propagate
            // classification below.
            //
            // The link write and the placement reconcile share one savepoint
            // (as the BMC link paths do): if the reconcile fails, the link is
            // undone with it and the catch below logs it, instead of a failed
            // statement aborting the scan's whole transaction.
            const linked = await db.transaction(async (tx) => {
              const rows = await tx
                .update(discoveredAssets)
                .set({ linkedDeviceId: match.deviceId, approvalStatus: 'approved', linkSource: 'auto' })
                .where(and(
                  eq(discoveredAssets.id, upsertedAssetId),
                  sql`${discoveredAssets.linkSource} IS DISTINCT FROM 'agent_report'`,
                  sql`${discoveredAssets.linkedDeviceId} IS NULL`,
                  sql`${discoveredAssets.autoLinkSuppressedAt} IS NULL`,
                ))
                .returning({ id: discoveredAssets.id });
              if (rows.length) {
                // One physical box, one authoritative placement (spec §5.1): the
                // device keeps its own; a placement held only by the asset moves
                // to the device. An automatic link never reports a conflict.
                await reconcilePlacementOnLinkOrThrow({
                  discoveredAssetId: upsertedAssetId,
                  deviceId: match.deviceId,
                  mode: 'automatic',
                  executor: tx,
                });
              }
              return rows;
            });

            if (linked.length) {
              autoLinkedDeviceId = match.deviceId;

              // Mirror the asset's type onto the linked device — but only onto a
              // role discovery itself owns or that nobody has set yet; never over
              // an agent-detected, manual or Fleet Design role (#7971).
              //
              // The value is read back OUT OF THE ASSET ROW inside this statement
              // rather than taken from `classification`. The asset write above is
              // precedence-guarded in SQL, so the type that actually landed may not
              // be the one this scan proposed — propagating our own guess would put
              // the rejected value on the device and reintroduce the flap one table
              // over (#3187). Reading the settled value instead means every scan
              // re-converges device_role on the asset, so a device can never be
              // stranded on a stale role by a classifier that is now outranked.
              //
              // Both guards are in the statement too, for the same reason the asset
              // write's are: `existing` was read before the asset UPDATE and a user
              // can pin a type in between. This also replaces the separate SELECT
              // that used to fetch device_role_source, so the whole propagation is
              // now one statement. IS DISTINCT FROM rather than <>: the column is
              // NOT NULL DEFAULT 'auto' today, but a null-safe comparison keeps the
              // carve-out correct if that ever relaxes.
              if (classification) {
                // own-device-row-allowlisted: discovery-role-propagation
                await db.update(devices)
                  .set({
                    deviceRole: sql`(select ${discoveredAssets.assetType} from ${discoveredAssets} where ${discoveredAssets.id} = ${upsertedAssetId})`,
                    deviceRoleSource: 'discovery',
                    updatedAt: new Date(),
                  })
                  .where(and(
                    eq(devices.id, match.deviceId),
                    // A positive allowlist, not a deny-list (#7971): discovery
                    // may overwrite only its own earlier write, or an agent-
                    // sourced row that still carries no role. An agent-detected
                    // role ('auto' + a real value, e.g. OS-derived 'server')
                    // outranks a port-scan guess — the classifier calls any
                    // RDP/SMB host without SSH a 'workstation', and a demotion
                    // sticks because the heartbeat stops re-applying the agent
                    // role once the source is no longer 'auto'. A technician's
                    // ('manual') or Fleet Design ('ai', W03 #5653) role, and any
                    // source added later, is excluded by construction.
                    sql`(coalesce(${devices.deviceRoleSource}, 'auto') = 'discovery'
                      or (coalesce(${devices.deviceRoleSource}, 'auto') = 'auto'
                        and coalesce(${devices.deviceRole}, 'unknown') = 'unknown'))`,
                    // Never into or out of a privileged role, whatever the
                    // source (privilegedDeviceRoleList): the asset keeps a
                    // server classification, the device keeps its role.
                    sql`${devices.deviceRole}::text not in (${privilegedDeviceRoleList()})`,
                    // D14: never propagate a BMC association's classification
                    // onto the host device — the SQL guard is load-bearing,
                    // not just the JS-side branch above.
                    sql`exists (select 1 from ${discoveredAssets} where ${discoveredAssets.id} = ${upsertedAssetId}
                      and ${discoveredAssets.linkedDeviceId} = ${match.deviceId}
                      and ${discoveredAssets.linkSource} IS DISTINCT FROM 'agent_report'
                      and ${discoveredAssets.typeSource} <> 'manual' and ${discoveredAssets.assetType} <> 'unknown'
                      and ${discoveredAssets.assetType}::text not in (${privilegedDeviceRoleList()}))`,
                  ));
              }
            }
          }
        }
      } catch (linkErr) {
        console.warn(`[DiscoveryWorker] Auto-link failed for ${host.ip}:`, linkErr);
      }
    }

    // ── Approval decision ─────────────────────────────────────────────────
    const existingForApproval = existingByIp.get(host.ip) ?? null;
    const guestMac = normalizeMac(host.mac);
    const isGuest = !!guestMac && knownGuestMacs.has(guestMac);

    const decision = !bmcIdentityMatched && existing?.linkSource !== 'agent_report' && (autoLinkedDeviceId || alreadyLinked)
      ? { approvalStatus: 'approved' as const, shouldAlert: false }
      : buildApprovalDecision({
          existingAsset: existingForApproval
            ? { approvalStatus: existingForApproval.approvalStatus, macAddress: existingForApproval.macAddress }
            : null,
          incomingMac: host.mac,
          isKnownGuest: isGuest,
          alertSettings
        });

    // Update approvalStatus and isOnline. Not when the link changed in the
    // window (see linkMadeInWindow): the linking writer set the approval, and
    // the asset write above already stored the sighting.
    if (upsertedAssetId && !linkMadeInWindow) {
      await db.update(discoveredAssets)
        .set({
          // Guards against a concurrent agent_report ingest link made after
          // this worker's earlier SELECTs (those reads are not locked): a
          // pending BMC association stays pending, an operator-approved one
          // stays approved, regardless of what this scan's own decision was.
          approvalStatus: sql`CASE WHEN ${discoveredAssets.linkSource} = 'agent_report'
            THEN ${discoveredAssets.approvalStatus} ELSE ${decision.approvalStatus}::discovered_asset_approval_status END`,
          isOnline: true,
          // Spec §4.3 — this is the second place a scan writes is_online, and
          // it runs AFTER buildScanUpdateSet's upsert, so it would otherwise
          // leave a newer verdict wearing the older stamp.
          statusObservedAt: new Date(),
          statusSource: 'scan',
        })
        .where(eq(discoveredAssets.id, upsertedAssetId));
    }

    // Log change event if needed
    if (decision.shouldAlert && decision.eventType && profileId && resolvedBaselineId) {
      try {
        const inserted = await insertDiscoveryChangeEvent({
          orgId: data.orgId,
          siteId: data.siteId,
          baselineId: resolvedBaselineId,
          profileId: profileId,
          eventType: decision.eventType,
          ipAddress: host.ip,
          macAddress: host.mac ?? null,
          hostname: host.hostname ?? null,
          assetType: mapAssetType(host.assetType),
          previousState: existingForApproval
            ? { macAddress: existingForApproval.macAddress, hostname: existingForApproval.hostname }
            : null,
          currentState: { macAddress: host.mac, hostname: host.hostname, assetType: host.assetType }
        });
        if (inserted) {
          changeEventsCreated++;
        }
      } catch (changeErr) {
        console.warn(
          `[DiscoveryWorker] Failed to log change event for ${host.ip}:`,
          changeErr instanceof Error ? changeErr.message : changeErr
        );
      }
    }
    } catch (hostErr) {
      hostErrors++;
      console.error(
        `[DiscoveryWorker] Failed to process discovered host ${host.ip}:`,
        hostErr instanceof Error ? hostErr.message : hostErr
      );
    }
  }

  if (hostErrors > 0) {
    console.warn(`[DiscoveryWorker] ${hostErrors}/${data.hosts.length} host(s) failed to process for job ${data.jobId}`);
  }

  // ── Bootstrap change events when alerts are first enabled ────────────
  // If alerts are enabled with alertOnNew, zero change events were created
  // during this scan, and no events have EVER been created for this profile,
  // generate new_device events for all hosts in this scan. This handles the
  // case where alerts are enabled after assets already exist.
  if (
    alertSettings.enabled &&
    alertSettings.alertOnNew &&
    changeEventsCreated === 0 &&
    profileId &&
    resolvedBaselineId &&
    data.hosts.length > 0
  ) {
    try {
      const [anyExistingEvent] = await db
        .select({ id: networkChangeEvents.id })
        .from(networkChangeEvents)
        .where(eq(networkChangeEvents.profileId, profileId))
        .limit(1);

      if (!anyExistingEvent) {
        let bootstrapped = 0;
        for (const host of data.hosts) {
          if (!host.ip) continue;
          try {
            const inserted = await insertDiscoveryChangeEvent({
              orgId: data.orgId,
              siteId: data.siteId,
              baselineId: resolvedBaselineId,
              profileId,
              eventType: 'new_device',
              ipAddress: host.ip,
              macAddress: host.mac ?? null,
              hostname: host.hostname ?? null,
              assetType: mapAssetType(host.assetType),
              previousState: null,
              currentState: { macAddress: host.mac, hostname: host.hostname, assetType: host.assetType }
            });
            if (inserted) {
              bootstrapped++;
            }
          } catch (bootstrapErr) {
            console.warn(
              `[DiscoveryWorker] Failed to bootstrap change event for ${host.ip}:`,
              bootstrapErr instanceof Error ? bootstrapErr.message : bootstrapErr
            );
          }
        }
        if (bootstrapped > 0) {
          console.log(
            `[DiscoveryWorker] Bootstrapped ${bootstrapped} new_device change event(s) for profile ${profileId} (first alert-enabled scan)`
          );
        }
      }
    } catch (bootstrapQueryErr) {
      console.warn(
        '[DiscoveryWorker] Failed to check for existing change events during bootstrap:',
        bootstrapQueryErr instanceof Error ? bootstrapQueryErr.message : bootstrapQueryErr
      );
    }
  }

  // ── Mark approved assets not seen in this scan as offline ─────────────
  if (scannedIps.length > 0) {
    const seenIps = new Set(data.hosts.map(h => h.ip));
    for (const asset of monitoredExistingAssets) {
      // #5213: ip_address is nullable now, while network_change_events.ip_address
      // is inet NOT NULL. An IP-less asset can never legitimately reach here (it
      // cannot have been "seen" by an IP scan — buildMonitoredAssetConditions
      // requires is_online = true AND last_seen_at IS NOT NULL, and only the
      // IP-matched scan branch ever sets those), so this narrows the type AND
      // states the guard. It is unreachable by design, which is exactly why it
      // LOGS rather than skipping silently: if it ever fires, an invariant broke
      // (e.g. a writer started defaulting is_online to true on a manual row) and
      // a bare `continue` would hide that regression instead of surfacing it.
      if (!asset.ipAddress) {
        console.warn(
          `[DiscoveryWorker] Invariant violated: monitored asset ${asset.id} reached the ` +
          'disappeared sweep with a NULL ip_address — skipping. A row with no IP should ' +
          'never be is_online=true with a non-null last_seen_at (#5213).'
        );
        continue;
      }
      if (!seenIps.has(asset.ipAddress) && asset.approvalStatus === 'approved' && asset.isOnline) {
        await db.update(discoveredAssets)
          .set({
            isOnline: false,
            // Spec §4.3 — THE stamp that matters most. Before this, the sweep
            // wrote is_online = false without touching any timestamp, so the
            // row said "offline" with no way to tell whether that verdict was
            // five minutes or five weeks old. deriveReachability refuses to
            // rank an undated negative at all, so an unstamped sweep result is
            // silently ignored — this line is what makes the sweep count.
            statusObservedAt: new Date(),
            statusSource: 'scan',
          })
          .where(eq(discoveredAssets.id, asset.id));

        // Log disappeared event if configured
        if (alertSettings.enabled && alertSettings.alertOnDisappeared && profileId && resolvedBaselineId) {
          try {
            await insertDiscoveryChangeEvent({
              orgId: data.orgId,
              siteId: data.siteId,
              baselineId: resolvedBaselineId,
              profileId,
              eventType: 'device_disappeared',
              ipAddress: asset.ipAddress,
              macAddress: asset.macAddress ?? null,
              hostname: asset.hostname ?? null,
              previousState: { approvalStatus: asset.approvalStatus, isOnline: true },
              currentState: { isOnline: false }
            });
          } catch (disappearedErr) {
            console.warn(
              `[DiscoveryWorker] Failed to log disappeared event for ${asset.ipAddress}:`,
              disappearedErr instanceof Error ? disappearedErr.message : disappearedErr
            );
          }
        }
      }
    }
  }

  // Adjacency sources are bound to the targets the server recorded for this
  // job (its dispatch snapshot, else its own profile's ranges), not to the
  // result's host list alone. Read outside the catch below, like the reads above.
  const [jobProfile] = currentJob?.profileId ? await db
    .select({ subnets: discoveryProfiles.subnets, excludeIps: discoveryProfiles.excludeIps })
    .from(discoveryProfiles)
    .where(eq(discoveryProfiles.id, currentJob.profileId))
    .limit(1) : [];
  const { targets: adjacencyTargets, unreadableSnapshot } = readDiscoveryJobTargets(currentJob, jobProfile);
  if (unreadableSnapshot) {
    // Fail closed, but say why: reconciliation below sees no allowed target and
    // drops every adjacency block of this job. Reported once per job.
    const adjacencyBlocks = data.adjacency?.length ?? 0;
    console.warn('[DiscoveryWorker] Topology dispatch snapshot unreadable; adjacency refused for this job', {
      jobId: data.jobId, orgId: data.orgId, siteId: data.siteId, snapshotVersion: unreadableSnapshot.version, adjacencyBlocks,
    });
    captureException(
      new Error(`[DiscoveryWorker] Topology dispatch snapshot unreadable for job ${data.jobId}; ${adjacencyBlocks} adjacency block(s) refused`),
      undefined,
      { discovery_site: 'adjacency.unreadable_snapshot' },
      { fingerprint: ['discovery', 'adjacency.unreadable_snapshot'] },
    );
  }

  // Reconcile topology: materialize measured infra↔infra edges from LLDP/CDP adjacency.
  try {
    await reconcileTopology(data.orgId, data.siteId, data.hosts, data.adjacency ?? [], adjacencyTargets);
  } catch (err) {
    console.error(`[DiscoveryWorker] Topology reconciliation failed for job ${data.jobId}:`, err);
  }

  // M2 D15.2: a new discovered asset can become the subject of an SNMP target
  // (`snmp:<ip>` resolves to the scoped asset at that address), so the physical
  // publisher must re-resolve. Refreshes of existing rows keep the IP (the
  // lookup key) and change no identity the publisher uses.
  if (newCount > 0) {
    try {
      await markTopologyIdentityDirty(db, { orgId: data.orgId, siteId: data.siteId });
    } catch (err) {
      console.error(`[DiscoveryWorker] Topology identity dirty mark failed for job ${data.jobId}:`, err);
      captureException(err);
    }
  }

  // Update the job record. A cancel that landed while the results were being
  // stored wins: the stored assets stay, the job stays cancelled.
  await db
    .update(discoveryJobs)
    .set({
      status: 'completed',
      completedAt: new Date(),
      hostsScanned: data.hostsScanned,
      hostsDiscovered: data.hostsDiscovered,
      newAssets: newCount,
      // The network a verified guarded scan ran on, and its cross-network count (#12369 spec §8.4).
      ...(scanNetworkId ? { networkId: scanNetworkId, crossNetworkAssetUpdates: crossNetworkCount } : {}),
      updatedAt: new Date()
    })
    .where(and(eq(discoveryJobs.id, data.jobId), ne(discoveryJobs.status, 'cancelled')));

  await compareOwedBaseline(data.jobId);

  console.log(`[DiscoveryWorker] Job ${data.jobId} completed: ${newCount} new, ${updatedCount} updated`);
  return { newAssets: newCount, updatedAssets: updatedCount, durationMs: Date.now() - startTime };
}

/**
 * Compares a just-stored scan with the baseline that launched it, inside the storing transaction. The comparison
 * reads the scan as the org's assets whose last writer is this job. The rows this transaction wrote stay locked
 * until it commits, so no later scan of the org can re-stamp one of them before the comparison reads it. The
 * comparison runs in a savepoint of its own (`withDbTransactionIfHeld`, which also binds the ambient `db` its
 * helpers use to that savepoint), with the catch outside it: a failed comparison rolls back alone and is reported;
 * the stored scan is kept, and the baseline's next scan compares again.
 */
async function compareOwedBaseline(
  jobId: string,
  redelivered?: { completedAt: Date | null },
): Promise<void> {
  const target = await loadBaselineComparisonTarget(jobId);
  if (!target) return;
  // A redelivered job compares only when the baseline has not been compared since the scan completed.
  if (redelivered && target.lastScanAt && redelivered.completedAt && target.lastScanAt >= redelivered.completedAt) {
    return;
  }
  try {
    await dbModule.withDbTransactionIfHeld(() => compareBaselineScan({
      baselineId: target.baselineId, orgId: target.orgId, siteId: target.siteId, jobId,
      ...(redelivered ? { reportDisappeared: false } : {}),
    }));
  } catch (error) {
    console.error(
      `[DiscoveryWorker] Baseline comparison failed for baseline=${target.baselineId} job=${jobId}:`,
      error instanceof Error ? error.message : error
    );
    captureException(error);
  }
}

// device_network stores a MAC as the agent reported it; compare in one
// canonical form (lower-case, colon-separated) so case or dashes never decide
// whether a scan finds its device.
function nicMacMatches(mac: string): SQL {
  const canonical = mac.trim().toLowerCase().replace(/-/g, ':');
  return sql`lower(replace(trim(${deviceNetwork.macAddress}), '-', ':')) = ${canonical}`;
}

/**
 * Map agent asset type string to DB enum value
 */
function mapAssetType(agentType: string): DiscoveredAssetType {
  const typeMap: Record<string, DiscoveredAssetType> = {
    workstation: 'workstation',
    server: 'server',
    printer: 'printer',
    router: 'router',
    switch: 'switch',
    firewall: 'firewall',
    access_point: 'access_point',
    phone: 'phone',
    iot: 'iot',
    camera: 'camera',
    nas: 'nas',
    // Fallbacks for older agent versions that send invalid type strings
    windows: 'workstation',
    linux: 'workstation',
    web: 'unknown',
  };
  return typeMap[agentType] ?? 'unknown';
}

/**
 * Map agent method name to DB enum value
 */
function mapMethod(method: string): any {
  const methodMap: Record<string, string> = {
    arp: 'arp',
    ping: 'ping',
    ports: 'port_scan',
    port_scan: 'port_scan',
    snmp: 'snmp',
    wmi: 'wmi',
    ssh: 'ssh',
    mdns: 'mdns',
    netbios: 'netbios',
  };
  return methodMap[method] ?? method;
}

export async function cleanupSpeculativeTopologyLinks(
  orgId: string,
  siteId: string
): Promise<number> {
  // M2 D5: collector-absence cleanup, not a user/inventory delete.
  const deleted = await withLegacyCollectorAbsence(() => db
    .delete(networkTopology)
    .where(
      and(
        eq(networkTopology.orgId, orgId),
        eq(networkTopology.siteId, siteId),
        eq(networkTopology.sourceType, 'discovered_asset'),
        eq(networkTopology.targetType, 'discovered_asset'),
        or(
          eq(networkTopology.connectionType, 'ethernet'),
          eq(networkTopology.connectionType, 'routed')
        )!
      )
    )
    .returning({ id: networkTopology.id }));

  return deleted.length;
}

async function markJobFailed(jobId: string, error: string | DiscoveryJobError, agentId?: string | null): Promise<void> {
  // Conditional on status: a job the operator already cancelled (or one a
  // concurrent worker attempt already resolved) must not be overwritten with
  // 'failed' — that regression made an explicit cancel invisible in the UI
  // and audit trail.
  await db
    .update(discoveryJobs)
    .set({
      status: 'failed',
      completedAt: new Date(),
      errors: typeof error === 'string' ? { message: error } : error,
      // #7969: a pinned dispatch that could not run records which agent it
      // was bound to, so the job history shows what to fix.
      ...(agentId ? { agentId } : {}),
      updatedAt: new Date()
    })
    .where(and(eq(discoveryJobs.id, jobId), inArray(discoveryJobs.status, ['scheduled', 'running'])));
}

/**
 * Enqueue a discovery scan
 */
export async function enqueueDiscoveryScan(
  jobId: string,
  profileId: string,
  orgId: string,
  siteId: string,
  agentId?: string | null,
  meta: QueueActorMeta = DISCOVERY_DISPATCH_META,
): Promise<string> {
  const queue = getDiscoveryQueue();
  const job = await addUniqueDiscoveryJob(
    queue,
    'dispatch-scan',
    discoveryQueueJobDataSchema.parse(withQueueMeta({
      type: 'dispatch-scan',
      jobId,
      profileId,
      orgId,
      siteId,
      agentId
    }, meta)),
    `discovery-dispatch-${jobId}`,
    {
      ...PRIVILEGED_JOB_OPTIONS,
      removeOnComplete: { count: 50 },
      removeOnFail: { count: 100 }
    }
  );
  return job.id!;
}

/**
 * Run queue work once the caller's transaction has settled, outside any DB
 * context (db/index.ts runAfterDbContextExit). Falls back to starting it now
 * when the DB module provides no deferral (unit-test mocks).
 */
function deferAfterCommit(label: string, work: () => Promise<unknown>): void {
  const run = () => work().catch((error) => {
    console.error(`[DiscoveryWorker] ${label} failed:`, error);
  });
  const defer = dbModule.runAfterDbContextExit;
  if (typeof defer === 'function') {
    defer(label, run);
    return;
  }
  void run();
}

/**
 * Enqueue a scan's dispatch once the caller's transaction has settled.
 *
 * The dispatch worker reads the job row on its own connection
 * (loadDispatchScanInputs) and skips any job that is not 'scheduled'. Enqueued
 * inside the transaction that INSERTed the row, a fast worker finds no row,
 * logs "status is missing", and returns, and the row then stays 'scheduled'
 * (the #7187 enqueue-before-commit hazard). Callers hold a transaction here:
 * the schedule-profiles and baseline handlers run inside runWithSystemDbAccess,
 * and API routes inside the request context.
 *
 * Fire-and-forget. The job row is the durable record: if this enqueue fails,
 * the row stays 'scheduled' and the schedule tick's sweep re-enqueues it
 * (sweepUndispatchedScheduledJobs). On rollback the row never existed and the
 * queued dispatch skips it as missing, which is harmless.
 */
export function enqueueDiscoveryScanAfterCommit(input: {
  jobId: string;
  profileId: string;
  orgId: string;
  siteId: string;
  agentId?: string | null;
}): void {
  deferAfterCommit(`discovery: enqueue dispatch for job ${input.jobId}`, () =>
    enqueueDiscoveryScan(input.jobId, input.profileId, input.orgId, input.siteId, input.agentId ?? null)
  );
}

/**
 * Enqueue processing of discovery results
 */
export async function enqueueDiscoveryResults(
  jobId: string,
  orgId: string,
  siteId: string,
  hosts: DiscoveredHostResult[],
  hostsScanned: number,
  hostsDiscovered: number,
  profileId?: string,
  adjacency?: DeviceAdjacency[],
  meta: QueueActorMeta = DISCOVERY_RESULT_META,
  verifiedNetwork?: VerifiedNetwork | null,
): Promise<string> {
  const queue = getDiscoveryQueue();
  const job = await addUniqueDiscoveryJob(
    queue,
    'process-results',
    discoveryQueueJobDataSchema.parse(withQueueMeta({
      type: 'process-results',
      jobId,
      profileId,
      orgId,
      siteId,
      hosts,
      hostsScanned,
      hostsDiscovered,
      adjacency,
      ...(verifiedNetwork ? { verifiedNetwork } : {}),
    }, meta)),
    `discovery-result-${jobId}`,
    {
      ...PRIVILEGED_JOB_OPTIONS,
      removeOnComplete: { count: 50 },
      removeOnFail: { count: 100 }
    }
  );
  return job.id!;
}

async function addUniqueDiscoveryJob(
  queue: Queue,
  name: string,
  data: DispatchScanJobData | ProcessResultsJobData | ScheduleProfilesJobData,
  jobId: string,
  opts: Omit<JobsOptions, 'jobId'> = {},
) {
  const existing = await queue.getJob(jobId);
  if (existing) {
    const state = await existing.getState();
    if (isReusableState(state)) {
      return existing;
    }
    await existing.remove().catch((error) => {
      console.error(`[DiscoveryWorker] Failed to remove stale job ${jobId}:`, error);
    });
  }

  return queue.add(name, data, {
    jobId,
    ...opts,
  });
}

async function scheduleRecurringProfilePlanner(): Promise<void> {
  const queue = getDiscoveryQueue();

  const newJob = await queue.add(
    'schedule-profiles',
    discoveryQueueJobDataSchema.parse(
      withQueueMeta({ type: 'schedule-profiles' as const }, DISCOVERY_REPEATABLE_META)
    ),
    {
      repeat: {
        every: 60 * 1000
      },
      attempts: 1,
      removeOnComplete: { count: 10 },
      removeOnFail: { count: 20 }
    }
  );

  const repeatable = await queue.getRepeatableJobs();
  for (const job of repeatable) {
    if (job.name === 'schedule-profiles' && job.key !== newJob.repeatJobKey) {
      await queue.removeRepeatableByKey(job.key);
    }
  }

  console.log('[DiscoveryWorker] Scheduled repeatable profile scheduler (every 60s)');
}

/**
 * The worker's `failed` listener: BullMQ emits it after every failed attempt, retried or not. Updates the
 * discoveryJobs row so the UI doesn't show "running" forever. Writes only a `scheduled` or `running` job. Never
 * rewrites a `completed` job: a process-results
 * job whose baseline comparison enqueue failed after its storing transaction committed is retried only to deliver
 * that comparison, and its scan is stored (#12502). Never throws.
 */
async function recordWorkerJobFailure(
  job: { data?: { type?: string; jobId?: unknown } } | undefined,
  error: Error | undefined,
): Promise<void> {
  const jobType = job?.data?.type;
  if (jobType !== 'process-results' && jobType !== 'dispatch-scan') return;
  const jobId = (job!.data as { jobId: string }).jobId;
  try {
    await runWithSystemDbAccess(async () => {
      await db
        .update(discoveryJobs)
        .set({
          status: 'failed',
          completedAt: new Date(),
          errors: { message: error?.message ?? 'Unknown worker error' },
          updatedAt: new Date()
        })
        // Only a job still in flight is failed, so an operator's cancel (or a completion) is never
        // overwritten. A job already failed is included so a retried attempt's last error is the one shown.
        .where(and(eq(discoveryJobs.id, jobId), inArray(discoveryJobs.status, ['scheduled', 'running', 'failed'])));
    });
  } catch (dbErr) {
    console.error(`[DiscoveryWorker] Failed to mark job ${jobId} as failed in DB:`, dbErr);
  }
}

// Worker instance (kept for cleanup)
let discoveryWorkerInstance: Worker<DiscoveryJobData> | null = null;

/**
 * Initialize discovery worker
 * Call this during app startup
 */
export async function initializeDiscoveryWorker(): Promise<void> {
  try {
    discoveryWorkerInstance = createDiscoveryWorker();
    attachWorkerObservability(discoveryWorkerInstance, 'discoveryWorker');

    discoveryWorkerInstance.on('error', (error) => {
      console.error('[DiscoveryWorker] Worker error:', error);
    });

    discoveryWorkerInstance.on('failed', (job, error) => {
      console.error(`[DiscoveryWorker] Job ${job?.id} failed:`, error);
      void recordWorkerJobFailure(job, error);
    });

    discoveryWorkerInstance.on('completed', (job, result) => {
      if (job.data.type === 'process-results' && result && typeof result === 'object' && 'newAssets' in result) {
        const r = result as { newAssets: number; updatedAssets: number };
        if (r.newAssets > 0 || r.updatedAssets > 0) {
          console.log(`[DiscoveryWorker] Results processed: ${r.newAssets} new, ${r.updatedAssets} updated`);
        }
      }
    });

    await scheduleRecurringProfilePlanner();

    console.log('[DiscoveryWorker] Discovery worker initialized');
  } catch (error) {
    console.error('[DiscoveryWorker] Failed to initialize:', error);
    throw error;
  }
}

/**
 * Shutdown discovery worker gracefully
 */
export async function shutdownDiscoveryWorker(): Promise<void> {
  if (discoveryWorkerInstance) {
    await discoveryWorkerInstance.close();
    discoveryWorkerInstance = null;
  }

  if (discoveryQueue) {
    await discoveryQueue.close();
    discoveryQueue = null;
  }

  console.log('[DiscoveryWorker] Discovery worker shut down');
}
