/**
 * Script Monitor Worker (#5291 W04)
 *
 * DESIGN — this is the DISPATCH half of the `script` monitor kind; the
 * BREACH/VERDICT half is `alertConditions/handlers/scriptMonitor.ts`. Unlike
 * every other monitor kind (evaluated against data the agent already
 * reports, or an agent-delivered watch), a `script` monitor's evidence does
 * not exist until something runs the probe script — this worker is that
 * "something". It never decides breach/no-breach itself; it only keeps
 * `script_executions` freshly populated for the handler to read. The two
 * halves are deliberately decoupled through that table, not a shared
 * in-memory object, so neither has to assume anything about the other's
 * schedule.
 *
 * DEVICE RESOLUTION is DEVICE-first only, via `resolveMonitorsForDevices` (the
 * per-device resolver over policies read in batches). There is no
 * monitor-first ("which devices does monitor X apply to") index anywhere in
 * this codebase; building one here would be a SECOND resolution algorithm that
 * could drift from the resolver's winner-per-monitor / override semantics
 * (config-policy attachment, closest-wins-per-monitor, parent inheritance).
 *
 * COST (#14572): a tick resolves each candidate device ONCE, whatever the
 * number of monitors, and asks once per monitor which of its devices are due.
 * Nothing is kept between ticks: a policy, membership or status change counts
 * from the next one.
 *
 * OFFLINE devices are not candidates: only `devices.status = 'online'`, the
 * test `dispatchScriptToDevice` applies to a `reject` probe, so a device it
 * would refuse is no longer resolved first. A skipped tick writes nothing, and
 * due-ness is the age of the newest execution, so a device that comes back is
 * probed on the next tick if its interval has passed (once, however many
 * intervals it missed) and otherwise when the rest of it has.
 *
 * SINGLE FLIGHT: a tick reads every due device first and sends afterwards, so
 * two ticks at the same time would both find, and probe, the same devices. Each
 * takes `pg_try_advisory_xact_lock('monitor-script-tick')` first and gives way
 * when it is held (a tick may outlast its schedule, and several worker
 * processes may run one). A tick that gave way is a skipped tick like the one
 * above: the next one probes what is due then, once.
 *
 * EACH MONITOR AND EACH DEVICE ON ITS OWN: one tick serves every customer, so
 * nothing a single monitor meets may cost another one its turn, and nothing a
 * single device meets may cost the other devices of its monitor theirs (a
 * partner-wide monitor runs with each organization's own values). Both run in a
 * savepoint of their own (`isolated`): what throws leaves no rows and no
 * delivery behind, counts as one error, and the tick goes on. So a check that
 * was queued stays queued; its audit entry is written at once, on another
 * connection, and would outlive a later rollback. Only the reads made once for
 * all monitors (the monitors, their online devices' policies) can still end a
 * tick, and those fail on the database, not on anything a customer stored.
 *
 * OVERRIDES: a config-policy attachment can override `intervalMinutes` /
 * `timeoutSeconds` per device (scriptKind.overridableKeys) — see
 * `alertService.ts`'s own `applyOverrides(spec, base, effective.overrides)`
 * call on the EVALUATION side. This worker mirrors that on the DISPATCH
 * side: using the monitor's raw, un-overridden `intervalMinutes` here would
 * desync the two — a device overridden to a SHORTER interval would still
 * only get re-probed on the monitor's baseline cadence, so the handler's
 * staleness window (3x the EFFECTIVE interval) would go stale well before
 * this worker ever dispatches again.
 *
 * REGISTRATION: `initializeMonitorScriptWorker` / `shutdownMonitorScriptWorker`
 * below are wired into `services/workerRegistry.ts` (which decides which
 * process role actually starts a worker) and `jobs/workerReadinessManifest.ts`
 * (which CI asserts covers every `attachWorkerObservability` name). Both edits
 * have to land in the SAME change as the `Worker` itself or
 * workerReadinessCoverage.test.ts / workerReadinessManifest.test.ts fail.
 */
import { Queue, Worker } from 'bullmq';
import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import * as dbModule from '../db';
import { devices, monitorDefinitions, organizations, scriptExecutions, scripts } from '../db/schema';
import { dispatchScriptToDevice } from '../services/scriptDispatch';
import { resolveMonitorsForDevices } from '../services/monitors/monitorBatchResolver';
import type { MonitorResolution } from '../services/monitors/monitorResolver';
import { safeDbErrorDetail } from '../services/aiModels/safeDbError';
import { scriptNeedsVariableScope } from '../services/sourcedParameters';
import { loadTenantVariableScope } from '../services/tenantVariableResolution';
import { applyOverrides } from '../services/monitors/kinds';
import { scriptKind } from '../services/monitors/kinds/script';
import { getBullMQConnection } from '../services/redis';
import { createInstrumentedQueue } from '../services/bullmqQueue';
import { assertQueueJobName } from '../services/bullmqValidation';
import { excludeEphemeralDevices, excludeQuickSupportOrgs } from '../services/quickSupportOrg';
import { withQueueMeta, type QueueActorMeta } from './queueSchemas';
import { attachWorkerObservability } from './workerObservability';
import { captureException } from '../services/sentry';
import { notHoldingOrgCondition, notParkedDeviceCondition } from '../services/unassignedPool/selectorPredicate';

const { db } = dbModule;
// Same pattern as monitorWorker.ts: a background worker legitimately reads
// under system scope (never the request-path escalation CLAUDE.md forbids).
const runWithSystemDbAccess = async <T>(fn: () => Promise<T>): Promise<T> => {
  const withSystem = dbModule.withSystemDbAccessContext;
  return typeof withSystem === 'function' ? withSystem(fn) : fn();
};

// Mirrors monitorWorker.ts's PARTNER_FANOUT_ORG_LIMIT: one misconfigured
// partner-wide script monitor must not be able to flood a single tick with
// thousands of per-device dispatch attempts.
const PARTNER_FANOUT_ORG_LIMIT = 500;

const LAST_PROBE_BATCH_SIZE = 500;

const PROBLEM_LOG_EVERY_MS = 60 * 60_000;

/** When a problem was last written to the log, by what it is about (`reportProblem`). */
const problemLoggedAt = new Map<string, number>();

export interface ScriptMonitorTickResult {
  /** Another tick was still running, so this one did nothing. */
  overlapped: boolean;
  monitorsConsidered: number;
  /** Online devices only (#14572), once per monitor whose organizations hold them. */
  devicesConsidered: number;
  dispatched: number;
  /** Not due yet, disabled for this device, or dispatchScriptToDevice's own skip (offline/maintenance/decommissioned/etc). */
  skipped: number;
  errors: number;
}

interface PendingDelivery {
  commandId: string;
  deviceId: string;
  deliver: () => Promise<unknown>;
}

/** What one monitor did in a tick; added to the tick only when all of it stands. */
interface MonitorProbeResult extends Pick<ScriptMonitorTickResult, 'devicesConsidered' | 'dispatched' | 'skipped' | 'errors'> {
  deliveries: PendingDelivery[];
}

type ScriptCondition = ReturnType<(typeof scriptKind)['conditionSchema']['parse']>;

interface MonitorPlan {
  monitor: typeof monitorDefinitions.$inferSelect;
  condition: ScriptCondition;
  orgIds: string[];
}

type CandidateDevice = Pick<
  typeof devices.$inferSelect,
  'id' | 'orgId' | 'osType' | 'status' | 'agentId' | 'hostname' | 'siteId' | 'customFields'
>;

function firstStackFrame({ stack = '', message }: Error): string | undefined {
  return /^ +at (.*)$/m.exec(stack.slice(stack.indexOf(message) + message.length))?.[1];
}

/**
 * Logs a problem of one monitor, at most one line an hour for each `subject`:
 * the tick meets the same problem again every minute. Ids and the kind of
 * error only. A message can carry values (a failed query's holds its
 * parameters), so the first frame of the stack says where instead.
 */
function reportProblem(subject: string, problem: string, ids: Record<string, string>, err?: unknown): void {
  const now = Date.now();
  if (now - (problemLoggedAt.get(subject) ?? -Infinity) < PROBLEM_LOG_EVERY_MS) return;
  for (const [key, at] of problemLoggedAt) if (now - at >= PROBLEM_LOG_EVERY_MS) problemLoggedAt.delete(key);
  problemLoggedAt.set(subject, now);
  if (err === undefined) {
    console.error(`[monitorScriptWorker] ${problem}`, ids);
    return;
  }
  const { kind, code } = safeDbErrorDetail(err);
  const at = err instanceof Error ? firstStackFrame(err) : undefined;
  console.error(`[monitorScriptWorker] ${problem}`, { ...ids, error: kind, ...(code ? { code } : {}), ...(at ? { at } : {}) });
  captureException(new Error(`[monitorScriptWorker] ${problem}: ${kind}${code ? ` (${code})` : ''}`), undefined, ids);
}

/** Runs the part of one monitor, or of one device of it, in a savepoint. Null when it threw: nothing of it was written. */
async function isolated<T>(ids: { monitorId: string } & Record<string, string>, work: () => Promise<T>): Promise<T | null> {
  try {
    return await dbModule.withDbTransaction(work);
  } catch (err) {
    reportProblem(ids.monitorId, 'a script monitor could not be checked', ids, err);
    return null;
  }
}

/**
 * The orgs a `script` monitor row must be evaluated against: itself, for an
 * org-owned row; every org under its partner, for a partner-wide row (Partner
 * Wide First — CLAUDE.md). Mirrors `monitorWorker.ts`'s identical fan-out for
 * partner-wide network monitors, including the same safety cap.
 */
async function resolveCandidateOrgIds(monitor: {
  id: string;
  orgId: string | null;
  partnerId: string | null;
}): Promise<string[]> {
  if (monitor.orgId) return [monitor.orgId];
  if (!monitor.partnerId) {
    // monitor_definitions_one_owner_chk is supposed to make this unreachable.
    // "Should never happen" is exactly the category this wave stopped trusting
    // silently: unlogged, the monitor would drop out of every tick forever.
    reportProblem(monitor.id, 'a script monitor has neither an organization nor a partner; skipping it', { monitorId: monitor.id });
    return [];
  }

  // Exclude the hidden per-partner 'quick_support' org: its devices are a
  // stranger's own machine mid support-session, not fleet the partner's
  // library of monitor probes is authored against. Mirrors
  // automationWorker.ts's/featureConfigResolver.ts's identical partner-wide
  // fan-out exclusion.
  const rows = await db
    .select({ id: organizations.id })
    .from(organizations)
    .where(and(eq(organizations.partnerId, monitor.partnerId), excludeQuickSupportOrgs(), notHoldingOrgCondition()));

  if (rows.length > PARTNER_FANOUT_ORG_LIMIT) {
    reportProblem(
      monitor.id,
      `a partner-wide script monitor reaches ${rows.length} organizations (> ${PARTNER_FANOUT_ORG_LIMIT}); skipping it`,
      { monitorId: monitor.id },
    );
    return [];
  }
  return rows.map((r) => r.id);
}

/**
 * When each device was last sent this monitor's probe (absent: never). One
 * statement per 500 devices, which finds each device's newest row on its own,
 * as the single read before it did.
 *
 * Throttles on `createdAt` (when the dispatch was INITIATED),
 * not `completedAt` — an in-flight run (`completedAt IS NULL`) must still
 * count as "recently dispatched" so this worker never fires a second probe
 * on top of one that just hasn't finished yet. This is a separate question
 * from the scriptMonitor condition handler's own staleness check (which
 * reads `completedAt` and asks "is the newest VERDICT too old"); throttling
 * dispatch and judging staleness are different concerns read off different
 * columns of the same table on purpose.
 */
async function lastProbedAt(monitorId: string, deviceIds: readonly string[]): Promise<Map<string, Date>> {
  const newest = new Map<string, Date>();
  for (let i = 0; i < deviceIds.length; i += LAST_PROBE_BATCH_SIZE) {
    const latest = db
      .select({ createdAt: scriptExecutions.createdAt })
      .from(scriptExecutions)
      .where(and(eq(scriptExecutions.monitorId, monitorId), eq(scriptExecutions.deviceId, devices.id)))
      .orderBy(desc(scriptExecutions.createdAt))
      .limit(1)
      .as('latest_probe');
    const rows = await db
      .select({ deviceId: devices.id, createdAt: latest.createdAt })
      .from(devices)
      .innerJoinLateral(latest, sql`true`)
      .where(inArray(devices.id, deviceIds.slice(i, i + LAST_PROBE_BATCH_SIZE)));
    for (const row of rows) newest.set(row.deviceId, row.createdAt);
  }
  return newest;
}

function isDue(lastProbe: Date | undefined, intervalMinutes: number): boolean {
  return !lastProbe || Date.now() - lastProbe.getTime() >= intervalMinutes * 60_000;
}

/** The online devices of `orgIds` a probe may run on. */
async function onlineDevicesOf(orgIds: string[]): Promise<CandidateDevice[]> {
  return db
    .select({
      id: devices.id,
      orgId: devices.orgId,
      osType: devices.osType,
      status: devices.status,
      agentId: devices.agentId,
      hostname: devices.hostname,
      siteId: devices.siteId,
      customFields: devices.customFields,
    })
    .from(devices)
    // Defense in depth alongside the quick_support org exclusion above:
    // an ephemeral (Quick Support session) device must never be a
    // candidate for an unattended monitor probe, same exclusion
    // automationWorker.ts/featureConfigResolver.ts apply.
    .where(and(
      inArray(devices.orgId, orgIds),
      eq(devices.status, 'online'),
      excludeEphemeralDevices(),
      notParkedDeviceCondition(),
    ));
}

/** Sends one monitor's probe to every device it applies to and is due on. Runs inside the tick's transaction. */
async function probeMonitor(
  { monitor, condition: authoredCondition, orgIds }: MonitorPlan,
  devicesByOrg: ReadonlyMap<string, CandidateDevice[]>,
  resolutions: ReadonlyMap<string, MonitorResolution>,
): Promise<MonitorProbeResult> {
  const result: MonitorProbeResult = { devicesConsidered: 0, dispatched: 0, skipped: 0, errors: 0, deliveries: [] };

  // The devices this monitor is the enabled winner for, with their
  // effective condition. A disabled-for-this-device winner (an explicit
  // override lower in the hierarchy) contributes no dispatch, same as it
  // contributes no alert rule on the evaluation side. A device that
  // vanished between the device read and the resolution (raced a delete)
  // is `device_missing`, not a fabricated "zero monitors" — same
  // no-dispatch outcome for this tick either way (#5677).
  const targets: Array<{ device: CandidateDevice; effectiveCondition: ScriptCondition }> = [];
  for (const device of orgIds.flatMap((id) => devicesByOrg.get(id) ?? [])) {
    result.devicesConsidered++;
    const resolution = resolutions.get(device.id);
    const match =
      resolution?.kind === 'resolved'
        ? resolution.monitors.find((m) => m.monitorId === monitor.id)
        : undefined;
    if (!match || !match.enabled) {
      result.skipped++;
      continue;
    }
    try {
      targets.push({ device, effectiveCondition: applyOverrides(scriptKind, authoredCondition, match.overrides) });
    } catch (err) {
      reportProblem(monitor.id, 'override merge failed validation', { monitorId: monitor.id, deviceId: device.id }, err);
      result.errors++;
    }
  }
  if (targets.length === 0) return result;

  const lastProbes = await lastProbedAt(monitor.id, targets.map(({ device }) => device.id));
  const due = targets.filter(({ device, effectiveCondition }) =>
    isDue(lastProbes.get(device.id), effectiveCondition.intervalMinutes));
  result.skipped += targets.length - due.length;
  if (due.length === 0) return result;

  // `scriptId` is not overridable per device (scriptKind.overridableKeys).
  const [scriptRow] = await db.select().from(scripts).where(eq(scripts.id, authoredCondition.scriptId)).limit(1);
  if (!scriptRow) {
    reportProblem(monitor.id, 'monitor references a missing script', { monitorId: monitor.id, scriptId: authoredCondition.scriptId });
    result.errors += due.length;
    return result;
  }

  // On this transaction, which is system-scoped already: a second connection
  // would be waited for while this one holds the tick's locks.
  const variableScope = await loadTenantVariableScope(
    scriptNeedsVariableScope(scriptRow) ? due.map(({ device }) => device.orgId) : [],
    {
      database: db,
      onUnreadable: (tenantVariableId, err) =>
        reportProblem(`variable ${tenantVariableId}`, 'a variable cannot be read', { tenantVariableId }, err),
    },
  );

  for (const { device, effectiveCondition } of due) {
    // Maintenance windows, decommissioning and a device that went offline
    // since the device read are all handled inside dispatchScriptToDevice
    // (which reads the live status) — never re-checked here. A refusal there
    // (any `ok: false` code) is an ordinary skip from this worker's point
    // of view, not an error.
    //
    // The offline check only happens because we pass `reject`: the SCRIPT
    // default is the 7-day `standard` queue. A probe is periodic, and the
    // due check above only looks at the newest execution's createdAt, so
    // queueing would park a fresh probe for an offline device every
    // interval (~288/day at 5 minutes) and replay that backlog when it
    // comes back. Skipping is right: the next tick probes it once it is
    // online again.
    const dispatchResult = await isolated({ monitorId: monitor.id, deviceId: device.id }, () => dispatchScriptToDevice({
      device,
      source: { kind: 'saved', script: scriptRow },
      parameters: effectiveCondition.parameters,
      triggerType: 'monitor',
      monitorId: monitor.id,
      timeoutSeconds: effectiveCondition.timeoutSeconds,
      deferDelivery: true,
      offlinePolicy: { kind: 'reject' },
      variableScope,
    }));

    if (!dispatchResult) {
      result.errors++;
    } else if (dispatchResult.ok) {
      result.dispatched++;
      if (dispatchResult.deliver) {
        result.deliveries.push({
          commandId: dispatchResult.commandId,
          deviceId: device.id,
          deliver: dispatchResult.deliver,
        });
      }
    } else {
      result.skipped++;
    }
  }

  return result;
}

/**
 * One tick: dispatch the `script` monitor's probe to every device it
 * currently applies to and is due on. Exported bare (no BullMQ) so it is
 * fully testable — see the REGISTRATION NOTE above for why this file stops
 * short of wiring a `Worker` around it.
 */
export async function processScriptMonitorTick(): Promise<ScriptMonitorTickResult> {
  // #3445: the tick's system transaction stays open across every dispatch
  // below, and each dispatch writes its script_executions + device_commands
  // rows through it. The agent sends are deferred until that transaction has
  // committed; sending inside it lets a fast agent answer against rows the
  // result path cannot see yet, which drops the result and strands the probe
  // until the stale reaper times it out.
  const pendingDeliveries: PendingDelivery[] = [];
  const tick = await runWithSystemDbAccess(async () => {
    const result: ScriptMonitorTickResult = {
      overlapped: false,
      monitorsConsidered: 0,
      devicesConsidered: 0,
      dispatched: 0,
      skipped: 0,
      errors: 0,
    };

    // Held until this transaction ends, when its probes are visible to the next tick.
    const [lock] = (await db.execute(
      sql`SELECT pg_try_advisory_xact_lock(hashtext('monitor-script-tick')) AS locked`,
    )) as unknown as Array<{ locked: boolean }>;
    if (!lock?.locked) {
      console.debug('[monitorScriptWorker] Another script-monitor tick is still running; skipping this one');
      return { ...result, overlapped: true };
    }

    const monitorRows = await db
      .select()
      .from(monitorDefinitions)
      .where(and(eq(monitorDefinitions.kind, 'script'), eq(monitorDefinitions.enabled, true)));

    // Which organizations each usable monitor runs for, then the online
    // devices of those organizations, each organization read once.
    const plans: MonitorPlan[] = [];
    const readOrgIds = new Set<string>();
    // By id, the later read winning: a device moved between two of these reads
    // is in both, and must not be probed twice.
    const onlineDevices = new Map<string, CandidateDevice>();
    for (const monitor of monitorRows) {
      result.monitorsConsidered++;

      let condition: ScriptCondition;
      try {
        condition = scriptKind.conditionSchema.parse(monitor.condition);
      } catch (err) {
        reportProblem(monitor.id, 'invalid script monitor condition', { monitorId: monitor.id }, err);
        result.errors++;
        continue;
      }

      const reach = await isolated({ monitorId: monitor.id }, async () => {
        const orgIds = await resolveCandidateOrgIds(monitor);
        const unread = orgIds.filter((id) => !readOrgIds.has(id));
        return { orgIds, unread, online: unread.length > 0 ? await onlineDevicesOf(unread) : [] };
      });
      if (!reach || reach.orgIds.length === 0) {
        // A failed read, an ownerless row or a fan-out over the cap — all are
        // logged above, and all are operational problems rather than "nothing to do",
        // so the tick result must not report them as a clean zero.
        result.errors++;
        continue;
      }
      plans.push({ monitor, condition, orgIds: reach.orgIds });
      for (const id of reach.unread) readOrgIds.add(id);
      for (const device of reach.online) onlineDevices.set(device.id, device);
    }
    const devicesByOrg = new Map<string, CandidateDevice[]>();
    for (const device of onlineDevices.values()) {
      const list = devicesByOrg.get(device.orgId);
      if (list) list.push(device);
      else devicesByOrg.set(device.orgId, [device]);
    }

    // Winner-per-monitor resolution (device-first, see header), once per
    // device for every monitor of this tick.
    const resolutions = await resolveMonitorsForDevices([...onlineDevices.keys()]);

    for (const plan of plans) {
      const probed = await isolated({ monitorId: plan.monitor.id }, () => probeMonitor(plan, devicesByOrg, resolutions));
      if (!probed) {
        result.errors++;
        continue;
      }
      result.devicesConsidered += probed.devicesConsidered;
      result.dispatched += probed.dispatched;
      result.skipped += probed.skipped;
      result.errors += probed.errors;
      for (const delivery of probed.deliveries) pendingDeliveries.push(delivery);
    }

    return result;
  });

  // Committed. A delivery that throws is not a tick failure: the command row
  // exists, so the heartbeat claim delivers it when the agent next checks in.
  for (const pending of pendingDeliveries) {
    try {
      await dbModule.runOutsideDbContext(pending.deliver);
    } catch (err) {
      console.error('[monitorScriptWorker] deferred probe delivery threw; the committed command stays queued', {
        commandId: pending.commandId,
        deviceId: pending.deviceId,
        error: err instanceof Error ? err.message : String(err),
      });
      captureException(err, undefined, { commandId: pending.commandId, deviceId: pending.deviceId });
    }
  }

  return tick;
}


// ---------------------------------------------------------------------------
// BullMQ wiring
// ---------------------------------------------------------------------------

const MONITOR_SCRIPT_QUEUE = 'monitor-scripts';
/**
 * The tick cadence, NOT the probe cadence. A `script` monitor's own
 * `intervalMinutes` (5-1440) is enforced per device by `isDue`;
 * this only decides how often we look. One minute keeps the floor honest
 * without making the sweep hot.
 */
const TICK_EVERY_MS = 60 * 1000;

const SCRIPT_MONITOR_TICK_META: QueueActorMeta = {
  actorType: 'system',
  actorId: null,
  source: 'worker:monitorScript:tick',
};

let monitorScriptQueue: Queue | null = null;

function getMonitorScriptQueue(): Queue {
  if (!monitorScriptQueue) {
    monitorScriptQueue = createInstrumentedQueue(MONITOR_SCRIPT_QUEUE);
  }
  return monitorScriptQueue;
}

async function scheduleScriptMonitorTick(): Promise<void> {
  const queue = getMonitorScriptQueue();

  // Re-registering a repeatable job with a changed `every` leaves the OLD
  // schedule running alongside the new one, so clear ours first.
  for (const job of await queue.getRepeatableJobs()) {
    if (job.name === 'monitor-script-tick') {
      await queue.removeRepeatableByKey(job.key);
    }
  }

  await queue.add(
    'monitor-script-tick',
    withQueueMeta({ type: 'monitor-script-tick' as const }, SCRIPT_MONITOR_TICK_META),
    {
      repeat: { every: TICK_EVERY_MS },
      attempts: 1,
      removeOnComplete: { count: 10 },
      removeOnFail: { count: 20 },
    },
  );

  console.log('[monitorScriptWorker] Scheduled repeatable script-monitor tick (every 60s)');
}

let monitorScriptWorkerInstance: Worker | null = null;

export async function initializeMonitorScriptWorker(): Promise<void> {
  try {
    monitorScriptWorkerInstance = new Worker(
      MONITOR_SCRIPT_QUEUE,
      async (job) => {
        assertQueueJobName(MONITOR_SCRIPT_QUEUE, job, 'monitor-script-tick');
        return processScriptMonitorTick();
      },
      { connection: getBullMQConnection(), concurrency: 1 },
    );
    attachWorkerObservability(monitorScriptWorkerInstance, 'monitorScriptWorker');

    monitorScriptWorkerInstance.on('error', (error) => {
      console.error('[monitorScriptWorker] Worker error:', error);
    });
    monitorScriptWorkerInstance.on('failed', (job, error) => {
      console.error(`[monitorScriptWorker] Job ${job?.id} failed:`, error);
    });

    await scheduleScriptMonitorTick();

    console.log('[monitorScriptWorker] Script monitor worker initialized');
  } catch (error) {
    console.error('[monitorScriptWorker] Failed to initialize:', error);
    throw error;
  }
}

export async function shutdownMonitorScriptWorker(): Promise<void> {
  if (monitorScriptWorkerInstance) {
    await monitorScriptWorkerInstance.close();
    monitorScriptWorkerInstance = null;
  }
  if (monitorScriptQueue) {
    await monitorScriptQueue.close();
    monitorScriptQueue = null;
  }
  console.log('[monitorScriptWorker] Script monitor worker shut down');
}
