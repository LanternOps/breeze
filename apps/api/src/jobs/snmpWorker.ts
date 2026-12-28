/**
 * SNMP Worker
 *
 * BullMQ worker that dispatches SNMP poll commands to agents
 * and processes metric results when they come back via WebSocket.
 */

import { Queue, Worker, Job } from 'bullmq';
import * as dbModule from '../db';
import { deviceNetwork, discoveredAssets, snmpDevices, snmpMetrics, snmpTemplates, devices } from '../db/schema';
import { eq, and, or, sql, asc, isNotNull, like } from 'drizzle-orm';
import { getBullMQConnection } from '../services/redis';
import { createInstrumentedQueue } from '../services/bullmqQueue';
import { isReusableState } from '../services/bullmqUtils';
import { buildAgentTenantActivePredicate, getAgentTenantState } from '../services/tenantStatus';
import { consumePendingSnmpPoll, countRefusedSnmpPollResult, newSnmpPollId } from '../services/snmpPendingPoll';
import { attachWorkerObservability } from './workerObservability';
import { dispatchCommandToAgent, isAgentConnectedAnywhere } from '../services/agentCommandRelay';
import type { AgentCommand } from '../routes/agentWs';
import { decryptSnmpSecret } from '../services/snmpSecrets';
import { buildOidSpecs, selectOidSpecsForSeq, POLL_LIMITS, type OidSpec } from '../services/snmpOidSpecs';
import { notParkedDeviceCondition } from '../services/unassignedPool/selectorPredicate';
import { ipv4Slash24Prefix } from '../services/networkExecutorSelection';
import { buildSnmpAgentCandidates, pickSnmpAgent } from './snmpAgentSelection';
import { recordPrinterPoll } from '../services/networkPrinterReadings';

const { db } = dbModule;
const runWithSystemDbAccess = async <T>(fn: () => Promise<T>): Promise<T> => {
  const withSystem = dbModule.withSystemDbAccessContext;
  return typeof withSystem === 'function' ? withSystem(fn) : fn();
};

const SNMP_QUEUE = 'snmp';

/**
 * Bounds on the two agent-selection reads (#8950). The candidate list is
 * ordered server-first in SQL with the same keys the ranker uses, so its head
 * is always the best off-subnet pick; the cap only stops a large legacy
 * org-wide row from loading every online device in the org. The on-/24 read is
 * expected to be small; it is capped at 500 interface rows, and since it uses
 * the same order, truncation only drops lower-ranked agents, never the pick.
 */
const SNMP_AGENT_CANDIDATE_LIMIT = 20;
const SNMP_AGENT_SUBNET_ROW_LIMIT = 500;

/**
 * Failure backoff for SNMP polling (issue #3217).
 *
 * A device's effective polling interval is multiplied by 2^consecutiveFailures,
 * shift-capped so the multiplier cannot run away, then absolute-capped, then
 * floored back at the configured pollingInterval so backoff can only ever slow
 * polling down.
 *
 * Because the floor is applied outside the cap, a device already configured at
 * or above MAX_BACKOFF_SECONDS gets no backoff at all — it simply keeps its own
 * interval. That is intentional: such a device was never polling often enough to
 * be worth backing off.
 */
const MAX_BACKOFF_SHIFT = 6; // multiplier caps at 2^6 = 64x
const MAX_BACKOFF_SECONDS = 3600; // sub-hour intervals never stretch past an hour

/**
 * Consecutive failed polls before the device is surfaced as offline. One missed
 * poll is noise; three in a row is worth showing in the UI. 'offline' is an
 * existing lastStatus value the monitoring dashboard already styles and flags
 * as needing attention.
 */
const FAILURE_STATUS_THRESHOLD = 3;

/**
 * `snmp_devices.last_status` values for the three site-authority refusals below.
 *
 * These are NOT the same class of event as "the org has no online agent". That
 * one is a transient Breeze-side condition — an MSP's only agent host rebooting
 * — and `markPollDispatched` deliberately refuses to count it, so a healthy
 * switch is not marked offline for an hour every reboot.
 *
 * A site-authority refusal is different: nothing else will poll this device.
 * Before asset-site authority existed, any online agent in the org picked the
 * poll up, so these devices kept reporting. Now they do not, and leaving
 * `last_status` at its last-known value would show a green switch that has not
 * been polled since the asset moved — silent monitoring loss. Each cause gets
 * its own value (rather than the generic 'offline') so the dashboard can say
 * WHY, and `consecutive_failures` is incremented so the existing backoff and
 * failure/alert path treats it like any other sustained polling failure. A
 * genuine successful poll clears both.
 *
 * All three fit `last_status varchar(20)`.
 */
const SITE_AUTHORITY_STATUS = {
  assetMissing: 'asset_missing',
  assetNoSite: 'asset_no_site',
  noAgentInSite: 'no_agent_in_site',
} as const;

/**
 * Record a site-authority refusal durably against the SNMP device.
 *
 * Runs in its own short system DB context: phase 1's context has already closed
 * by the time the outcome switch runs, and phase 2 deliberately holds no
 * context across the agent socket. This path is a failure path only, so the
 * extra connection acquisition is not on the hot poll.
 */
async function recordSiteAuthorityFailure(
  deviceId: string,
  status: (typeof SITE_AUTHORITY_STATUS)[keyof typeof SITE_AUTHORITY_STATUS],
): Promise<void> {
  await runWithSystemDbAccess(() =>
    db
      .update(snmpDevices)
      .set({
        consecutiveFailures: sql`${snmpDevices.consecutiveFailures} + 1`,
        lastStatus: status,
      })
      .where(eq(snmpDevices.id, deviceId))
  );
}

/**
 * Spec §6.1 (F2) — the device is configured for SNMP but has no template, so
 * `buildSnmpPollCommand` would carry zero OIDs and the poll would ask the
 * device nothing. Before this, that logged a console.warn and left
 * `last_status` NULL forever: every page said "SNMP monitoring: Enabled" about
 * a device that had never collected a single value.
 *
 * Deliberately NOT routed through recordSiteAuthorityFailure: this must not
 * touch `consecutive_failures`. The poll never left the building, so counting
 * it would multiply the polling interval by 2^n and eventually stamp 'offline'
 * on a device nobody ever asked anything — and it would break the #3217
 * scheduler contract that snmpWorkerScheduler.test.ts pins.
 *
 * A later successful poll clears it like any other status (processPollResults
 * sets last_status = 'online' unconditionally on success).
 */
async function recordNoTemplate(deviceId: string): Promise<void> {
  await runWithSystemDbAccess(() =>
    db
      .update(snmpDevices)
      .set({ lastStatus: 'no_template', lastPollAttemptedAt: new Date() })
      .where(eq(snmpDevices.id, deviceId))
  );
}

let snmpQueue: Queue | null = null;

export function getSnmpQueue(): Queue {
  if (!snmpQueue) {
    // Instrumented so an `add`/`addBulk` made inside a held DB context trips the
    // #1105 tripwire instead of silently pinning a pooled connection
    // idle-in-transaction.
    //
    // Partial coverage, deliberately stated: createInstrumentedQueue wraps only
    // Queue.add/addBulk. `enqueueSnmpPoll` does up to three Redis round-trips
    // BEFORE that (`queue.getJob`, then `job.getState` / `job.remove` on the Job
    // object, which a Queue-level factory cannot reach), and on the reusable-state
    // dedupe path it returns without ever calling add. In the steady state of a
    // busy poll queue that is most iterations — so the tripwire alone would NOT
    // have caught the 51-second scheduler hold. The depth assertions in
    // snmpWorker.dbcontext.test.ts are the real regression fence; this is
    // defense-in-depth on top of them.
    snmpQueue = createInstrumentedQueue(SNMP_QUEUE);
  }
  return snmpQueue;
}

// Job data types

interface PollDeviceJobData {
  type: 'poll-device';
  deviceId: string;
  /**
   * The device's org as it stood WHEN THE JOB WAS ENQUEUED — advisory only
   * (issue #3226).
   *
   * Nothing in the dispatch path may use this to select data or a delivery
   * target. It exists purely as a staleness tripwire: `loadPollDispatchInputs`
   * compares it against the live `snmp_devices` row and refuses the dispatch if
   * they disagree. See the org-authority note on `loadPollDispatchInputs` for
   * why a stale value here is a credential-disclosure hazard rather than a
   * cosmetic inconsistency.
   */
  orgId: string;
}

/**
 * One metric from an agent poll.
 *
 * Fields beyond `oid`/`name`/`value`/`timestamp` are protocol 2 (spec §7.2,
 * shipped by W02 agents). A payload without them is legacy and is normalised on
 * the way in: baseOid = oid, instance = ''. There is deliberately no version
 * discriminator on the ROW — `protocol: 2` rides the result envelope, and every
 * field here is independently optional, so a partially-upgraded fleet needs no
 * branch.
 */
export interface SnmpMetricResult {
  oid: string;
  name: string;
  value: unknown;
  timestamp: string;
  baseOid?: string;
  instance?: string;
  error?: string;
}

/**
 * The closed set of per-OID failure codes (spec §7.2). Anything else an agent
 * sends is stored as 'unknown': `snmp_metrics.error` is varchar(32) and is
 * classified `included` in the tenant export, so it must never become a channel
 * for arbitrary agent-supplied text.
 */
export const SNMP_ERROR_CODES = ['noSuchObject', 'noSuchInstance', 'endOfMib', 'timeout', 'truncated', 'snmpError', 'walkFailed'] as const;
const SNMP_ERROR_CODE_SET: ReadonlySet<string> = new Set(SNMP_ERROR_CODES);

function normalizeSnmpError(error: unknown): string | null {
  if (typeof error !== 'string' || error.length === 0) return null;
  return SNMP_ERROR_CODE_SET.has(error) ? error : 'unknown';
}

interface ProcessPollResultsJobData {
  type: 'process-poll-results';
  deviceId: string;
  pollId?: string;
  protocol?: number;
  metrics: SnmpMetricResult[];
}

interface PollSchedulerJobData {
  type: 'poll-scheduler';
}

type SnmpJobData = PollDeviceJobData | ProcessPollResultsJobData | PollSchedulerJobData;

export function createSnmpWorker(): Worker<SnmpJobData> {
  return new Worker<SnmpJobData>(
    SNMP_QUEUE,
    async (job: Job<SnmpJobData>) => {
      // #1105: every job type below manages its OWN short-lived system DB
      // context, so the Redis fan-out (poll-scheduler) and the agent WebSocket
      // dispatch (poll-device) run with no pooled connection pinned
      // idle-in-transaction.
      //
      // Do NOT reintroduce an outer runWithSystemDbAccess here:
      // withDbAccessContext re-entry is a no-op (`if (dbContextStorage.getStore())
      // return fn()`), so an outer wrap silently defeats every inner scope and
      // restores the whole-job hold this fix removed.
      switch (job.data.type) {
        case 'poll-scheduler':
          return await processScheduler();
        case 'poll-device':
          return await processPollDevice(job.data);
        case 'process-poll-results':
          // Receipt time is the job's enqueue time (spec §5.4): a backlog must not move printer readings onto the
          // day the queue drained, and agent-supplied timestamps are not trusted for it.
          return await processPollResults(
            job.data,
            Number.isFinite(job.timestamp) ? new Date(job.timestamp) : new Date(),
          );
        default:
          throw new Error(`Unknown job type: ${(job.data as { type: string }).type}`);
      }
    },
    {
      connection: getBullMQConnection(),
      concurrency: 10,
      lockDuration: 300_000,
      stalledInterval: 60_000,
      maxStalledCount: 2,
    }
  );
}

/**
 * Record that the scheduler acted on this device (issue #3217).
 *
 * Stamped for *every* poll job, including the ones that turn out to be
 * undispatchable, because this timestamp is what the scheduler's due-check
 * reads. Without it a device whose poll never leaves the building stays NULL
 * and is re-selected on every 60s tick — the original bug.
 *
 * Deliberately separate from `markPollDispatched`: this says "we looked at the
 * device", not "the device failed".
 *
 * Errors are not swallowed. This is a single-row UPDATE against the same table
 * the scheduler just read from, so a failure here means the database is not
 * writable — dispatching a poll we cannot account for would leave the device
 * with no record that it was attempted. Letting the job fail routes it to
 * `attachWorkerObservability` instead of degrading silently.
 */
async function markPollAttempted(deviceId: string): Promise<void> {
  await db
    .update(snmpDevices)
    .set({ lastPollAttemptedAt: new Date() })
    .where(eq(snmpDevices.id, deviceId));
}

/**
 * Count a poll as failed the moment it is handed to an agent (issue #3217).
 *
 * The counter is incremented *before* dispatch and cleared only by
 * `processPollResults`, once metrics are actually persisted. That inversion is
 * the point: a poll can die in places no catch block in this worker covers. The
 * agent may accept the command and never reply (unreachable target, bad
 * credentials), or it may reply and result persistence may throw on the way to
 * the database — the production incident behind #3217 was exactly that second
 * case, a failure *after* dispatch. Marking up front means every one of those
 * outcomes backs the device off; only a genuine end-to-end success clears it.
 *
 * It must also run before `sendCommandToAgent`, not after: a fast agent on a
 * local switch can round-trip the result and reset the counter to 0 while this
 * worker is still running, and a post-dispatch increment would then leave a
 * perfectly healthy device stuck at 1 failure forever.
 *
 * Callers must only reach this once the poll is genuinely going out. A device
 * with no OIDs configured, or an org with no online agent, is a Breeze-side
 * condition — counting it would mark healthy switches offline and back them off
 * for an hour every time an MSP's only agent host reboots.
 */
async function markPollDispatched(deviceId: string, pollId: string): Promise<void> {
  const nextFailures = sql`${snmpDevices.consecutiveFailures} + 1`;
  await db
    .update(snmpDevices)
    .set({
      // The one poll whose result may be stored (services/snmpPendingPoll.ts).
      // A later poll replaces it, so an earlier poll's late result is refused.
      pendingPollId: pollId,
      consecutiveFailures: nextFailures,
      // Advance cadence with the dispatch counter so early returns do not
      // rotate a device past its slow specs without sending a poll.
      pollSeq: sql`${snmpDevices.pollSeq} + 1`,
      // Only surface 'offline' once the device has failed repeatedly; leave the
      // existing status alone before that so one slow poll doesn't flap the UI.
      lastStatus: sql`CASE WHEN ${nextFailures} >= ${FAILURE_STATUS_THRESHOLD} THEN 'offline' ELSE ${snmpDevices.lastStatus} END`
    })
    .where(eq(snmpDevices.id, deviceId));
}

/**
 * Outcome of the poll-device read phase.
 *
 * Discriminated on purpose: `{ device: null }`, "no OIDs" and "no online agent"
 * are three different causes, and a bare `{device, oids, agentId}` struct only
 * distinguishes them via the ORDER the caller happens to check them in. That
 * made the log line a function of guard order rather than of the actual cause —
 * reorder the guards and "No OIDs configured" silently becomes "No online
 * agent", pointing ops at agent connectivity for a template misconfiguration.
 * Note `agentId` is also genuinely *unknown* (not "none found") on the no-OIDs
 * path, because the agent query is skipped there.
 */
type PollDispatchInputs =
  | { status: 'device-missing' }
  | { status: 'inactive' }
  | { status: 'org-mismatch'; payloadOrgId: string; deviceOrgId: string }
  | { status: 'no-oids' }
  | { status: 'asset-missing'; assetId: string; orgId: string }
  | { status: 'asset-site-missing'; assetId: string; orgId: string }
  | { status: 'no-agent'; orgId: string; siteId: string | null }
  | {
      status: 'ok';
      device: typeof snmpDevices.$inferSelect;
      oids: string[];
      oidSpecs: OidSpec[];
      agentId: string;
    };

/**
 * Phase 1 of a poll-device job: read every row the dispatch needs inside ONE
 * short-lived system DB context. Nothing here talks to Redis or the agent
 * WebSocket, so the pooled connection is released before dispatch (#1105).
 *
 * ORG AUTHORITY (issue #3226) — the live `snmp_devices` row is the ONLY source
 * of the org for this dispatch. Both the template scope and the online-agent
 * pick read `device.orgId`; neither may read `data.orgId`.
 *
 * This used to be split: the template was scoped on the row while the agent was
 * picked on the job payload. The payload is captured at enqueue time and, because
 * `enqueueSnmpPoll` reuses a job with the stable id `snmp-poll-<deviceId>` while
 * it sits in a reusable state, a payload built before an org change SURVIVES
 * later enqueues rather than being superseded. The command this function feeds
 * carries decrypted SNMP credentials (v1/v2c community, v3 auth/priv passwords),
 * so picking the agent off the stale value handed a now-org-B device's secrets
 * to an online agent in org A — a durable cross-tenant disclosure, not a race.
 *
 * Do NOT "harden" the device load above by adding `eq(snmpDevices.orgId,
 * data.orgId)`. That re-introduces payload trust through the back door: a moved
 * device would report as `device-missing`, hiding the very divergence the
 * mismatch guard exists to surface. Load by primary key, then reconcile.
 */
async function loadPollDispatchInputs(data: PollDeviceJobData): Promise<PollDispatchInputs> {
  // Load the device config. Keyed on the primary key alone — see the org
  // authority note above for why no org predicate belongs here.
  const [device] = await db
    .select()
    .from(snmpDevices)
    .where(eq(snmpDevices.id, data.deviceId))
    .limit(1);

  if (!device) {
    return { status: 'device-missing' };
  }

  // Reconcile the advisory payload org against the authoritative row BEFORE any
  // further read, so a stale job does no work and — critically — never reaches
  // the credential decrypt in `buildSnmpPollCommand`. Checked before the
  // active flag so a stale job still fails loudly for a switched-off device.
  if (device.orgId !== data.orgId) {
    return { status: 'org-mismatch', payloadOrgId: data.orgId, deviceOrgId: device.orgId };
  }

  // The scheduler selects only active devices, but a device switched off while
  // its poll sat queued must not be polled: re-read the flag on the live row.
  if (device.isActive === false) {
    return { status: 'inactive' };
  }

  // Load template OIDs if device has a template
  let oids: string[] = [];
  let oidSpecs: OidSpec[] = [];
  if (device.templateId) {
    const [template] = await db
      .select({ oids: snmpTemplates.oids })
      .from(snmpTemplates)
      .where(and(
        eq(snmpTemplates.id, device.templateId),
        or(eq(snmpTemplates.isBuiltIn, true), eq(snmpTemplates.orgId, device.orgId))!
      ))
      .limit(1);

    if (template && Array.isArray(template.oids)) {
      oids = (template.oids as Array<{ oid: string }>).map((o) => o.oid);
      oidSpecs = buildOidSpecs(template.oids);
    }
  }

  if (oids.length === 0) {
    return { status: 'no-oids' };
  }

  // Asset-bound SNMP polls are a site-scoped operation. Resolve and lock the
  // CURRENT asset row before selecting an executor so a concurrent site move
  // cannot split the authorization read from the agent-selection read. The
  // lock is released with this short phase-1 DB context, before connectivity,
  // credential decryption, or WebSocket dispatch.
  //
  // Legacy SNMP rows without an assetId predate discovered-asset binding and
  // retain their established org-wide executor selection. New route-created
  // rows are always asset-bound.
  let executionSiteId: string | null = null;
  if (device.assetId) {
    const assetRows = await db
      .select({ siteId: discoveredAssets.siteId })
      .from(discoveredAssets)
      .where(and(
        eq(discoveredAssets.id, device.assetId),
        eq(discoveredAssets.orgId, device.orgId),
      ))
      .for('update');
    const asset = assetRows[0];
    if (!asset) {
      return { status: 'asset-missing', assetId: device.assetId, orgId: device.orgId };
    }
    if (typeof asset.siteId !== 'string') {
      return { status: 'asset-site-missing', assetId: device.assetId, orgId: device.orgId };
    }
    executionSiteId = asset.siteId;
  }

  // The eligible-agent scope: online agents in this org — and, for asset-bound
  // rows, the current asset site. Which of them polls is ranked below.
  // `device.orgId` is the live row, never the job payload (#3226).
  //
  // Quick Support exclusion: ephemeral devices (`devices.isEphemeral`) live in
  // the hidden per-partner 'quick_support' org and are a stranger's personal
  // machine borrowed for one ~20-minute session. That org stays inside
  // technicians' accessibleOrgIds for RLS reasons, so a bare "any online device
  // in this org" pick could conscript a home PC into polling SNMP targets.
  const agentConditions = [
    eq(devices.orgId, device.orgId),
    eq(devices.isEphemeral, false),
    // Never a device parked in its partner's holding org: the poll command
    // carries SNMP credentials.
    notParkedDeviceCondition(),
    eq(devices.status, 'online'),
  ];
  // Strict null check, not truthiness: `executionSiteId` is `string | null`,
  // and an empty-string site (unreachable today since site_id is a UUID FK,
  // but not guaranteed forever) must still scope the agent lookup rather than
  // falling back to an org-wide pick (#5777).
  if (executionSiteId !== null) agentConditions.push(eq(devices.siteId, executionSiteId));

  // Which eligible agent polls (#8950, interim): an agent on the target's
  // private /24 first, then servers, then oldest enrolment and device id. Both
  // reads below use `candidateScope`, i.e. exactly the conditions above, so the
  // preference only re-orders agents that were already eligible; it never
  // widens the org/site scope. See `snmpAgentSelection.ts`.
  const candidateScope = and(...agentConditions, isNotNull(devices.agentId));
  const candidateColumns = {
    deviceId: devices.id,
    agentId: devices.agentId,
    deviceRole: devices.deviceRole,
    enrolledAt: devices.enrolledAt,
  };
  // Same key order as `rankSnmpAgentCandidates` minus the subnet step, so the
  // head of this bounded list always holds the best off-subnet candidate.
  const candidateOrder = [
    sql`case when ${devices.deviceRole} = 'server' then 0 else 1 end`,
    asc(devices.enrolledAt),
    asc(devices.id),
  ];

  const candidateRows = await db
    .select(candidateColumns)
    .from(devices)
    .where(candidateScope)
    .orderBy(...candidateOrder)
    .limit(SNMP_AGENT_CANDIDATE_LIMIT);

  const targetPrefix = ipv4Slash24Prefix(device.ipAddress);
  const onSubnetRows = targetPrefix
    ? await db
      .select({ ...candidateColumns, ipAddress: deviceNetwork.ipAddress })
      .from(devices)
      .innerJoin(deviceNetwork, eq(deviceNetwork.deviceId, devices.id))
      .where(and(candidateScope, like(deviceNetwork.ipAddress, `${targetPrefix}%`)))
      .orderBy(...candidateOrder)
      .limit(SNMP_AGENT_SUBNET_ROW_LIMIT)
    : [];

  const agentId = pickSnmpAgent(buildSnmpAgentCandidates(candidateRows, onSubnetRows), device.ipAddress);
  if (!agentId) {
    return { status: 'no-agent', orgId: device.orgId, siteId: executionSiteId };
  }

  return { status: 'ok', device, oids, oidSpecs, agentId };
}

/**
 * Dispatch an SNMP poll command to an agent
 */
async function processPollDevice(data: PollDeviceJobData): Promise<{
  dispatched: boolean;
  agentId: string | null;
}> {
  // Phase 1 — the attempt stamp plus all DB reads inside ONE short system DB
  // context, which then CLOSES.
  //
  // `markPollAttempted` runs first and shares the context with the reads on
  // purpose (#3217 + #1105). It must precede every early return below, because
  // the scheduler's due-check reads `lastPollAttemptedAt` — a device whose poll
  // never leaves the building must still be stamped, or it stays NULL and is
  // re-selected on every 60s tick, which is the original bug. Sharing one
  // context keeps that write atomic with the reads without adding a second
  // connection acquisition per poll.
  const inputs = await runWithSystemDbAccess(async () => {
    await markPollAttempted(data.deviceId);
    return loadPollDispatchInputs(data);
  });

  // Phase 2 — connectivity check, credential decrypt and the agent WebSocket
  // dispatch, all with NO DB context open (#1105). sendCommandToAgent writes to
  // a socket whose peer may be slow or wedged; holding the transaction across
  // it is what pinned pooled connections for tens of seconds.
  switch (inputs.status) {
    case 'device-missing':
      console.error(`[SnmpWorker] Device ${data.deviceId} not found`);
      return { dispatched: false, agentId: null };
    case 'inactive':
      console.log(`[SnmpWorker] Device ${data.deviceId} is inactive, skipping poll`);
      return { dispatched: false, agentId: null };
    case 'org-mismatch': {
      // Fail the job LOUDLY rather than returning a quiet `dispatched: false`
      // (issue #3226). This is a tenant-isolation anomaly, so it must reach
      // `attachWorkerObservability` and the worker's 'failed' handler instead of
      // scrolling past as one more console line among the routine no-agent
      // warnings.
      //
      // Throwing here — after phase 1 has COMMITTED — is deliberate. The same
      // throw raised inside the phase-1 callback would roll that transaction
      // back and take `markPollAttempted`'s stamp with it, leaving
      // `lastPollAttemptedAt` NULL so the scheduler re-selects this device on
      // every 60s tick: exactly the hot loop #3217 fixed.
      //
      // The failure is self-healing, on the device's own polling cadence rather
      // than the scheduler's. Nothing retries this payload (no `attempts` option
      // is set), so the job settles in 'failed'. The attempt stamp above is what
      // keeps this device off the next few 60s ticks, so recovery lands the next
      // time it is genuinely DUE — one `pollingInterval` later (300s by default;
      // `consecutiveFailures` is untouched here, so no backoff multiplier
      // applies). At that point `enqueueSnmpPoll` sees the non-reusable 'failed'
      // state, removes it, and enqueues a fresh job carrying the current org.
      //
      // In practice this branch is the backstop, not the usual route: the
      // enqueue-side check in `enqueueSnmpPoll` normally replaces a drifted
      // payload before a worker ever picks it up. Reaching here means the job
      // was already 'active' when the org changed, or that replacement failed.
      const message =
        `[SnmpWorker] Refusing SNMP poll for device ${data.deviceId}: stale job payload org `
        + `${inputs.payloadOrgId} does not match live device org ${inputs.deviceOrgId}. `
        + 'No credentials were decrypted or dispatched.';
      console.error(message);
      throw new Error(message);
    }
    case 'no-oids':
      console.warn(`[SnmpWorker] No OIDs configured for device ${data.deviceId}`);
      await recordNoTemplate(data.deviceId);
      return { dispatched: false, agentId: null };
    case 'asset-missing':
      console.warn(`[SnmpWorker] Asset ${inputs.assetId} not found in org ${inputs.orgId}; refusing asset-bound SNMP poll`);
      await recordSiteAuthorityFailure(data.deviceId, SITE_AUTHORITY_STATUS.assetMissing);
      return { dispatched: false, agentId: null };
    case 'asset-site-missing':
      console.warn(`[SnmpWorker] Asset ${inputs.assetId} has no site in org ${inputs.orgId}; refusing asset-bound SNMP poll`);
      await recordSiteAuthorityFailure(data.deviceId, SITE_AUTHORITY_STATUS.assetNoSite);
      return { dispatched: false, agentId: null };
    case 'no-agent':
      console.warn(inputs.siteId
        ? `[SnmpWorker] No online agent for org ${inputs.orgId} in site ${inputs.siteId}`
        : `[SnmpWorker] No online agent for org ${inputs.orgId}`);
      // Site-scoped only. The org-wide branch keeps its established
      // don't-count-it behaviour (see SITE_AUTHORITY_STATUS above): that is a
      // transient Breeze-side condition, not a device that nothing will poll.
      if (inputs.siteId) {
        await recordSiteAuthorityFailure(data.deviceId, SITE_AUTHORITY_STATUS.noAgentInSite);
      }
      return { dispatched: false, agentId: null };
  }

  const { device, oids, oidSpecs, agentId } = inputs;

  if (!(await isAgentConnectedAnywhere(agentId))) {
    console.warn(`[SnmpWorker] No online agent for org ${device.orgId}`);
    return { dispatched: false, agentId: null };
  }

  // Every source of this job (scheduler, the enable/update routes, a job
  // queued before a status change) passes here: send only for an active org
  // under an active partner, before any credential is decrypted. Not counted
  // against the device.
  if ((await getAgentTenantState(device.orgId)) !== 'active') {
    console.warn(`[SnmpWorker] Not sending poll for device ${data.deviceId}: org ${device.orgId} is not active`);
    return { dispatched: false, agentId: null };
  }

  // From here the poll is genuinely going out, so it counts against the device
  // until results come back and clear it (issue #3217).
  //
  // Its own short context, not the phase-1 one: this write has to land AFTER
  // the `isAgentConnected` guard above (a device we never dispatch to must not
  // be counted as failing), and phase 1 has to close before that guard so the
  // WebSocket dispatch below holds no pooled connection (#1105). One single-row
  // UPDATE per genuinely-dispatched poll is the cost of keeping both.
  const pollId = newSnmpPollId(data.deviceId);
  await runWithSystemDbAccess(() => markPollDispatched(data.deviceId, pollId));

  // Gate on the PRE-increment value loaded in phase 1, independent of the
  // stored counter that markPollDispatched has already advanced above.
  const command = buildSnmpPollCommand(data.deviceId, device, oids, 'snmp', {
    oidSpecs,
    pollSeq: device.pollSeq ?? 0,
    commandId: pollId,
  });
  const outcome = await dispatchCommandToAgent(agentId, command, { priority: 'probe' });
  if (outcome.status !== 'sent') {
    console.error(`[SnmpWorker] Poll dispatch ${outcome.status} for agent ${agentId}`);
    return { dispatched: false, agentId };
  }

  console.log(`[SnmpWorker] Poll dispatched to agent ${agentId} for device ${data.deviceId} (${outcome.via})`);
  return { dispatched: true, agentId };
}

/**
 * `snmp_metrics` varchar widths, mirroring apps/api/src/db/schema/snmp.ts.
 *
 * #6108: a poll is persisted as ONE multi-row INSERT, so a single value wider
 * than its column aborts the whole statement with 22001 and the entire poll is
 * lost. `oid`, `base_oid` and `instance` identify the row — a clipped instance
 * suffix would silently merge two distinct rows of a walked table — so an
 * over-long one drops that metric alone and is reported on the device.
 */
const SNMP_METRIC_IDENTITY_LIMITS = { oid: 200, baseOid: 200, instance: 200 } as const;
const SNMP_METRIC_NAME_LIMIT = 100;
const SNMP_DROP_SAMPLE_LIMIT = 3;

interface SnmpMetricInsertRow {
  deviceId: string;
  orgId: string;
  oid: string;
  baseOid: string;
  instance: string;
  name: string;
  value: string | null;
  valueType: string;
  error: string | null;
  timestamp: Date;
}

function clipToColumn(value: string, limit: number): string {
  return value.length > limit ? value.slice(0, limit) : value;
}

function findOverLongIdentityColumn(
  row: SnmpMetricInsertRow
): { field: string; value: string; length: number; limit: number } | null {
  for (const [field, limit] of Object.entries(SNMP_METRIC_IDENTITY_LIMITS)) {
    const value = row[field as keyof typeof SNMP_METRIC_IDENTITY_LIMITS];
    if (typeof value === 'string' && value.length > limit) {
      return { field, value, length: value.length, limit };
    }
  }
  return null;
}

const legacyWalkWarningAt = new Map<string, number>();
const LEGACY_WALK_WARNING_INTERVAL_MS = 60 * 60 * 1000;

/**
 * Process SNMP poll results — write metrics to DB
 *
 * `receivedAt` is the server's receipt time (the result job's enqueue time). Only the printer phase reads it.
 */
async function processPollResults(data: ProcessPollResultsJobData, receivedAt: Date = new Date()): Promise<{
  metricsWritten: number;
}> {
  const now = new Date();

  // A result is stored only for the poll the server is waiting on for this
  // device (services/snmpPendingPoll.ts).
  const pollId = data.pollId;
  if (!pollId) {
    countRefusedSnmpPollResult('no_poll_id');
    console.warn(`[SnmpWorker] Refusing SNMP result for device ${data.deviceId}: it names no poll`);
    return { metricsWritten: 0 };
  }

  // Phase 1 — look up orgId from the SNMP device so every metric row carries it
  // for RLS. Its own short context, which then closes. A read only: the
  // pending poll is consumed in phase 3, in the same transaction as the metric
  // insert, so a result whose write fails (or whose job stalls before it)
  // leaves the poll pending and a re-run of the job still stores it.
  const [snmpDevice] = await runWithSystemDbAccess(() => db
    .select({ orgId: snmpDevices.orgId, templateId: snmpDevices.templateId })
    .from(snmpDevices)
    .where(eq(snmpDevices.id, data.deviceId))
    .limit(1));

  if (!snmpDevice) {
    countRefusedSnmpPollResult('device_missing');
    console.error(`[SnmpWorker] SNMP device ${data.deviceId} not found; cannot write metrics`);
    return { metricsWritten: 0 };
  }

  const lastWarning = legacyWalkWarningAt.get(data.deviceId);
  if ((data.protocol === undefined || data.protocol < 2) && snmpDevice.templateId &&
      (lastWarning === undefined || now.getTime() - lastWarning >= LEGACY_WALK_WARNING_INTERVAL_MS)) {
    const [template] = await runWithSystemDbAccess(() => db
      .select({ oids: snmpTemplates.oids })
      .from(snmpTemplates)
      .where(and(
        eq(snmpTemplates.id, snmpDevice.templateId!),
        or(eq(snmpTemplates.isBuiltIn, true), eq(snmpTemplates.orgId, snmpDevice.orgId))!
      ))
      .limit(1));
    if (buildOidSpecs(template?.oids).some((spec) => spec.mode === 'walk')) {
      // Recheck after the DB await so simultaneous results do not both warn.
      const latestWarning = legacyWalkWarningAt.get(data.deviceId);
      if (latestWarning === undefined || now.getTime() - latestWarning >= LEGACY_WALK_WARNING_INTERVAL_MS) {
        legacyWalkWarningAt.set(data.deviceId, now.getTime());
        console.warn('[SnmpWorker] legacy agent result for a walk template', {
          deviceId: data.deviceId, orgId: snmpDevice.orgId,
        });
      }
    }
  }

  // Phase 2 — parse/shape the agent-supplied metrics with NO DB context open.
  // An agent can return thousands of OIDs; this is pure CPU work and must not
  // run while a pooled connection sits idle-in-transaction (#1105).
  let nonErrorRows = 0;
  let droppedRows = 0;
  const dropSamples: string[] = [];
  const rows: SnmpMetricInsertRow[] = [];

  for (const metric of data.metrics) {
    const error = normalizeSnmpError(metric.error);
    const row: SnmpMetricInsertRow = {
      deviceId: data.deviceId,
      orgId: snmpDevice.orgId,
      oid: metric.oid,
      // Spec §7.3 — a legacy row IS its own base OID with no instance suffix.
      // Normalising here (rather than COALESCEing at every read) keeps the
      // §6.2 derivation and the §6.3 history query from each inventing a rule.
      baseOid: typeof metric.baseOid === 'string' && metric.baseOid.length > 0 ? metric.baseOid : metric.oid,
      instance: typeof metric.instance === 'string' ? metric.instance : '',
      // Display text, not identity — clipping it loses nothing that would make
      // two rows indistinguishable, so it never costs a row.
      name: clipToColumn(metric.name || metric.oid, SNMP_METRIC_NAME_LIMIT),
      value: error ? null : (metric.value != null ? String(metric.value) : null),
      valueType: error ? 'error' : resolveValueType(metric.value),
      error,
      timestamp: metric.timestamp ? new Date(metric.timestamp) : now
    };

    const overLong = findOverLongIdentityColumn(row);
    if (overLong) {
      droppedRows++;
      if (dropSamples.length < SNMP_DROP_SAMPLE_LIMIT) {
        dropSamples.push(`${overLong.field} is ${overLong.length} chars (max ${overLong.limit}): ${overLong.value.slice(0, 60)}…`);
      }
      continue;
    }

    if (!error) nonErrorRows++;
    rows.push(row);
  }

  // #6108 — the insert below is ONE multi-row statement, so before this guard a
  // single unstorable row aborted it with 22001 and every metric from the poll
  // was lost with no user-visible trace (the agent had reported success, so
  // #6066's last_error never fired). Report the loss on the device instead.
  const dropNotice = droppedRows > 0
    ? `Dropped ${droppedRows} unstorable metric row(s) from this poll — ${dropSamples.join('; ')}`.slice(0, 500)
    : null;
  if (dropNotice) {
    console.warn('[SnmpWorker] dropped unstorable metric rows', {
      deviceId: data.deviceId, orgId: snmpDevice.orgId, droppedRows, kept: rows.length,
    });
  }

  // Phase 3 — the writes, in one context so the poll consume, the metric
  // insert and the device status stamp commit together. The consume is one
  // conditional UPDATE, so of two copies of one result only one is stored.
  const stored = await runWithSystemDbAccess(async () => {
    const consumed = await consumePendingSnmpPoll({ deviceId: data.deviceId, orgId: snmpDevice.orgId, pollId });
    if (!consumed) return false;

    if (rows.length > 0) {
      await db.insert(snmpMetrics).values(rows);
    }

    if (nonErrorRows > 0) {
      // At least one real value arrived. Clearing consecutiveFailures here is
      // the only thing that cancels the backoff started at dispatch (#3217) —
      // it must stay after the metric insert, and inside the same context, so a
      // persistence failure rolls back the clear and keeps the count.
      await db
        .update(snmpDevices)
        .set({
          lastPolled: now, lastPollAttemptedAt: now, lastStatus: 'online', consecutiveFailures: 0,
          ...(dropNotice ? { lastError: dropNotice, lastErrorAt: now } : {}),
        })
        .where(eq(snmpDevices.id, data.deviceId));
    } else {
      // Spec §7.3 — every row was an error (or there were none at all). The
      // device ANSWERED, so this is not 'offline'; but nothing was collected,
      // so `last_polled` must not move and the backoff must not be cleared.
      // 'warning' is the existing value the Redis-unavailable path already
      // uses for "we heard from it but stored nothing".
      await db
        .update(snmpDevices)
        .set({
          lastPollAttemptedAt: now, lastStatus: 'warning',
          ...(dropNotice ? { lastError: dropNotice, lastErrorAt: now } : {}),
        })
        .where(eq(snmpDevices.id, data.deviceId));
    }
    return true;
  });
  if (!stored) {
    countRefusedSnmpPollResult('not_pending');
    console.warn(`[SnmpWorker] Refusing SNMP result for device ${data.deviceId}: poll ${pollId} is not the poll pending for it`);
    return { metricsWritten: 0 };
  }

  // Phase 4 — printer readings (#13018, spec §5.4). Only after Phase 3 has committed, in its own context, and
  // never throws: a failure is logged and dropped, so it cannot touch the raw poll or the device stamp. A poll
  // without printer OIDs opens no context and issues no query.
  if (nonErrorRows > 0) {
    await recordPrinterPoll({ snmpDeviceId: data.deviceId, orgId: snmpDevice.orgId, observedAt: receivedAt, rows });
  }

  console.log(`[SnmpWorker] Wrote ${rows.length} metrics (${nonErrorRows} with values, ${droppedRows} dropped) for device ${data.deviceId}`);
  return { metricsWritten: rows.length };
}

function resolveValueType(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'number') return 'number';
  if (typeof value === 'string') return 'string';
  return 'object';
}

/**
 * Extra, purely additive poll-command inputs (spec §7.1).
 *
 * Separate from the positional parameters so the existing call sites — and
 * `snmpQueue.test.ts`, which passes `idPrefix` positionally — keep compiling.
 */
export interface SnmpPollCommandExtras {
  /** Acquisition specs from the device's template; empty means "legacy only". */
  oidSpecs?: OidSpec[];
  /** Pre-increment `snmp_devices.poll_seq`, gating the `slow` specs. */
  pollSeq?: number;
  /** The command id; the poll worker passes the pending poll id it recorded. */
  commandId?: string;
}

export function buildSnmpPollCommand(
  deviceId: string,
  device: {
    ipAddress: string;
    port: number | null;
    snmpVersion: string | null;
    community: string | null;
    username: string | null;
    authProtocol: string | null;
    authPassword: string | null;
    privProtocol: string | null;
    privPassword: string | null;
    consecutiveFailures?: number | null;
  },
  oids: string[],
  idPrefix = 'snmp',
  extras: SnmpPollCommandExtras = {}
): AgentCommand {
  const specs = extras.oidSpecs ?? [];
  // Only devices with template entries get the new fields. Without them the
  // payload is byte-for-byte what it has always been, which is what the poll
  // `/test` route and every agent released before this wave expect.
  // Retry slow specs after a failure, even if dispatch advanced past their slot.
  const dispatchSpecs = (device.consecutiveFailures ?? 0) > 0
    ? specs
    : selectOidSpecsForSeq(specs, extras.pollSeq ?? 0);

  return {
    id: extras.commandId ?? `${idPrefix}-${deviceId}-${Date.now()}`,
    type: 'snmp_poll',
    payload: {
      deviceId,
      target: device.ipAddress,
      port: device.port ?? 161,
      version: device.snmpVersion ?? 'v2c',
      community: decryptSnmpSecret(device.community, { table: 'snmp_devices', column: 'community' }) ?? 'public',
      username: device.username ?? '',
      authProtocol: device.authProtocol ?? '',
      authPassword: decryptSnmpSecret(device.authPassword, { table: 'snmp_devices', column: 'auth_password' }) ?? '',
      privProtocol: device.privProtocol ?? '',
      privPassword: decryptSnmpSecret(device.privPassword, { table: 'snmp_devices', column: 'priv_password' }) ?? '',
      // NEVER cadence-gated and never reordered: this is the only field an
      // agent released before W02 reads (`tools.GetPayloadStringSlice`).
      oids,
      ...(dispatchSpecs.length > 0 ? { oidSpecs: dispatchSpecs, limits: { ...POLL_LIMITS } } : {})
    }
  };
}

/**
 * Enqueue a single device poll
 */
export async function enqueueSnmpPoll(
  deviceId: string,
  orgId: string
): Promise<string> {
  const queue = getSnmpQueue();
  // BullMQ rejects a custom jobId containing ':' (unless it has exactly two, a
  // legacy repeatable-job carve-out), so use '-' as the separator. A ':' here
  // makes queue.add throw "Custom Id cannot contain :" and polling never runs.
  const stableJobId = `snmp-poll-${deviceId}`;
  const existing = await queue.getJob(stableJobId);
  if (existing) {
    const state = await existing.getState();
    if (isReusableState(state)) {
      // Reuse only while the queued payload still describes the device's CURRENT
      // org (issue #3226). Callers pass the org they just read from the live row,
      // so a disagreement means the device changed org while this job sat
      // queued. Left alone, the stable jobId would keep that stale payload alive
      // across every subsequent enqueue — the reuse branch returns before `add`
      // is ever reached, so a fresh org can never overwrite it.
      //
      // 'active' is reusable but NOT removable: the worker holds a lock on it and
      // BullMQ rejects the removal. That job is already in flight, and
      // `loadPollDispatchInputs` will refuse it on the same mismatch, so leave it
      // to the worker-side guard rather than racing the lock.
      //
      // A payload with no `orgId` at all counts as drifted, not as a match. It
      // cannot be reconciled against the live row, so the worker would refuse it
      // anyway; replacing it here turns a guaranteed job failure into a correct
      // poll.
      const existingOrgId = (existing.data as Partial<PollDeviceJobData> | undefined)?.orgId;
      const orgDrifted = existingOrgId !== orgId;
      if (!orgDrifted || state === 'active') {
        return existing.id as string;
      }
      console.warn(
        `[SnmpWorker] Replacing queued poll for device ${deviceId}: payload org ${existingOrgId} `
        + `is stale (device is now in org ${orgId}).`
      );
      try {
        await existing.remove();
      } catch (err) {
        // The `state === 'active'` check above is a snapshot: with concurrency 10
        // a 'waiting' job can be picked up and locked between `getState()` and
        // here, and BullMQ then rejects the removal ("locked by another worker").
        // Terminal-state removals below cannot hit this — only this new
        // drifted-reuse path exposes `remove()` to a lockable job.
        //
        // Handled, not swallowed: the race collapses into the case the branch
        // above already delegates. The job is now in flight with a payload we
        // know to be stale, and `loadPollDispatchInputs` refuses exactly that on
        // the same mismatch, so no credentials go out either way. Falling through
        // to `add()` would be pointless — BullMQ returns the existing job for a
        // duplicate jobId rather than replacing it — so report the job that is
        // actually queued and let the worker-side fence finish the job.
        console.warn(
          `[SnmpWorker] Could not replace the stale-org poll for device ${deviceId} `
          + '(it became active mid-replacement); the worker-side org guard will refuse it:',
          err
        );
        return existing.id as string;
      }
    } else if (state === 'completed' || state === 'failed') {
      await existing.remove();
    }
  }
  const job = await queue.add(
    'poll-device',
    {
      type: 'poll-device',
      deviceId,
      orgId
    },
    {
      jobId: stableJobId,
      removeOnComplete: { count: 100 },
      removeOnFail: { count: 200 }
    }
  );
  return job.id!;
}

/**
 * Enqueue processing of poll results
 */
export async function enqueueSnmpPollResults(
  deviceId: string,
  metrics: SnmpMetricResult[],
  pollId?: string,
  protocol?: number,
): Promise<string> {
  const queue = getSnmpQueue();
  // '-' separator, not ':', so BullMQ does not reject the custom jobId (see enqueueSnmpPoll).
  const stableJobId = pollId ? `snmp-result-${pollId}` : null;
  if (stableJobId) {
    const existing = await queue.getJob(stableJobId);
    if (existing) {
      const state = await existing.getState();
      if (isReusableState(state)) {
        return existing.id as string;
      }
      if (state === 'completed' || state === 'failed') {
        await existing.remove();
      }
    }
  }
  const job = await queue.add(
    'process-poll-results',
    {
      type: 'process-poll-results',
      deviceId,
      pollId,
      metrics,
      ...(protocol !== undefined ? { protocol } : {}),
    },
    {
      ...(stableJobId ? { jobId: stableJobId } : {}),
      removeOnComplete: { count: 100 },
      removeOnFail: { count: 200 }
    }
  );
  return job.id!;
}

/**
 * Schedule repeatable polling jobs for all active SNMP devices.
 *
 * Runs a "poll-scheduler" job every 60 seconds. That job scans `snmp_devices`
 * for rows whose effective interval has elapsed since the last poll *attempt*
 * (or that have never been attempted) and enqueues individual `poll-device`
 * jobs for each. Keying off attempts rather than successes, and stretching the
 * interval for repeatedly-failing devices, is issue #3217.
 */
async function scheduleSnmpPolling(): Promise<void> {
  const queue = getSnmpQueue();

  // Remove any existing repeatable scheduler jobs
  const existingJobs = await queue.getRepeatableJobs();
  for (const job of existingJobs) {
    if (job.name === 'poll-scheduler') {
      await queue.removeRepeatableByKey(job.key);
    }
  }

  // Run the scheduler every 60 seconds
  await queue.add(
    'poll-scheduler',
    { type: 'poll-scheduler' as const },
    {
      repeat: {
        every: 60 * 1000
      },
      removeOnComplete: { count: 10 },
      removeOnFail: { count: 20 }
    }
  );

  console.log('[SnmpWorker] Scheduled repeatable SNMP poll scheduler (every 60s)');
}

/**
 * The scheduler job: find all active SNMP devices due for polling
 * and enqueue individual poll-device jobs for each.
 */
async function processScheduler(): Promise<{ enqueued: number }> {
  const now = new Date();

  // The due-check runs off the last *attempt*, not the last success (#3217).
  // `lastPolled` is stamped only when results are persisted, so keying off it
  // meant a device that never succeeds stayed NULL forever and matched the
  // `IS NULL` branch on every 60s tick — the broken devices got polled hardest.
  // GREATEST is NULL-tolerant in Postgres, so it yields whichever timestamp is
  // more recent and stays NULL only for devices never touched at all.
  const lastAttempt = sql`GREATEST(${snmpDevices.lastPollAttemptedAt}, ${snmpDevices.lastPolled})`;

  // Effective interval = pollingInterval * 2^min(failures, MAX_BACKOFF_SHIFT),
  // absolute-capped, then floored back at pollingInterval so backoff can only
  // slow a device down — never speed one up past its configured interval.
  // The `::int` casts pin the bind-parameter types; without them Postgres has
  // to infer them through POWER/LEAST overloads and can fail to resolve.
  const effectiveIntervalSeconds = sql`GREATEST(
    ${snmpDevices.pollingInterval},
    LEAST(
      ${snmpDevices.pollingInterval} * POWER(2, LEAST(${snmpDevices.consecutiveFailures}, ${MAX_BACKOFF_SHIFT}::int)),
      ${MAX_BACKOFF_SECONDS}::int
    )
  )`;

  // Phase 1 — read the due devices inside a short system DB context, then let
  // it CLOSE. Everything after this is pure Redis/BullMQ work; the enqueue loop
  // below calls queue.getJob / getState / remove / add per device, and holding
  // those round-trips inside the context is what left this select sitting
  // `idle in transaction` for 51 seconds in production (#1105).
  //
  // Find all active devices whose effective interval has elapsed since the last
  // attempt (or that have never been attempted).
  const dueDevices = await runWithSystemDbAccess(() =>
    db
      .select({
        id: snmpDevices.id,
        orgId: snmpDevices.orgId,
        pollingInterval: snmpDevices.pollingInterval,
        lastPolled: snmpDevices.lastPolled
      })
      .from(snmpDevices)
      .where(
        and(
          eq(snmpDevices.isActive, true),
          // No new polls for an org or partner that is not active.
          buildAgentTenantActivePredicate(snmpDevices.orgId),
          sql`(${lastAttempt} IS NULL OR ${lastAttempt} + make_interval(secs => ${effectiveIntervalSeconds}) <= ${now.toISOString()})`
        )
      )
  );

  if (dueDevices.length === 0) return { enqueued: 0 };

  // Phase 2 — enqueue the per-device polls with NO DB context open.
  let enqueued = 0;
  for (const device of dueDevices) {
    try {
      await enqueueSnmpPoll(device.id, device.orgId);
      enqueued++;
    } catch (err) {
      console.error(`[SnmpWorker] Failed to enqueue poll for device ${device.id}:`, err);
    }
  }

  if (enqueued > 0) {
    console.log(`[SnmpWorker] Scheduler enqueued ${enqueued} device polls`);
  }
  return { enqueued };
}

/**
 * Internal job handlers, exported for tests only. Production code reaches these
 * through the BullMQ worker in `createSnmpWorker`.
 *
 * Each handler opens its own short-lived system DB access context around just
 * its DB statements (#1105/#3215) — the worker deliberately does NOT wrap the
 * job body, so calling these directly is safe from a context standpoint. What
 * you lose is the BullMQ retry/observability envelope.
 */
export const __testables = {
  processScheduler,
  processPollDevice,
  processPollResults,
  MAX_BACKOFF_SHIFT,
  MAX_BACKOFF_SECONDS,
  FAILURE_STATUS_THRESHOLD
};

// Worker instance
let snmpWorkerInstance: Worker<SnmpJobData> | null = null;

export async function initializeSnmpWorker(): Promise<void> {
  try {
    snmpWorkerInstance = createSnmpWorker();
    attachWorkerObservability(snmpWorkerInstance, 'snmpWorker');

    snmpWorkerInstance.on('error', (error) => {
      console.error('[SnmpWorker] Worker error:', error);
    });

    snmpWorkerInstance.on('failed', (job, error) => {
      console.error(`[SnmpWorker] Job ${job?.id} failed:`, error);
    });

    // Schedule the repeatable polling scheduler
    await scheduleSnmpPolling();

    console.log('[SnmpWorker] SNMP worker initialized');
  } catch (error) {
    console.error('[SnmpWorker] Failed to initialize:', error);
    throw error;
  }
}

export async function shutdownSnmpWorker(): Promise<void> {
  if (snmpWorkerInstance) {
    await snmpWorkerInstance.close();
    snmpWorkerInstance = null;
  }
  if (snmpQueue) {
    await snmpQueue.close();
    snmpQueue = null;
  }
  console.log('[SnmpWorker] SNMP worker shut down');
}
