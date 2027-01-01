/**
 * Remove one title from the devices the user confirmed (#8959 W3a).
 *
 * The server re-resolves the set from the posted ids only: a posted id outside
 * the caller's sites refuses the whole request before any write; a posted id
 * that no longer reports the title is dropped and counted; nothing the client
 * did not post is ever added. It writes one run per organization and one
 * target per resolved device (skipped devices with their reason), then queues
 * one `software_uninstall` per device and installed version.
 *
 * An automatic uninstall of the title that a maintenance window holds does not
 * stop a person's removal (#14841): it is cancelled in this transaction once
 * the person's uninstall is queued on the device, under the row locks
 * `findOpenUninstalls` took. The cancel settles its compliance row without
 * counting a failed attempt.
 *
 * Nothing is pushed before the commit: every uninstall is written with its push
 * deferred, and the pushes run once the request's transaction committed. A
 * rollback therefore leaves no uninstall on its way to a device.
 *
 * Locks, in this order: policy (keep removing), device, command, removal run,
 * run target, compliance row.
 *
 * Runs in the request's DB context. Commands are queued one at a time (the
 * dispatch seam may open a savepoint on the shared connection), in batches of
 * REMOVAL_QUEUE_BATCH_SIZE.
 */
import { and, eq, inArray, sql, type SQL } from 'drizzle-orm';
import type { SoftwareRemovalSkipReason } from '@breeze/shared';
import { db, runAfterDbContextCommit } from '../../db';
import { deviceCommands, devices, softwareRemovalRuns, softwareRemovalRunTargets } from '../../db/schema';
import { cancelDeviceCommands } from '../commandCancelPropagation';
import { CommandTypes, queueCommandForExecution } from '../commandQueue';
import { complianceRowIdsOfCommands, lockComplianceRows } from '../softwareComplianceRowLock';
import { resolveSkips } from './preview';
import { loadRemovalCandidates, type RemovalScope, type RemovalTitle } from './scope';

export const REMOVAL_QUEUE_BATCH_SIZE = 50;

/** Recorded on a held automatic uninstall that a person's removal replaced. */
export const REPLACED_BY_REMOVAL_REASON = 'Replaced by a removal a person started';

/** One device to queue for: an uninstall per installed version (one without a version when none is reported). */
export interface RemovalCommandPlan {
  runId: string;
  orgId: string;
  deviceId: string;
  hostname: string;
  versions: string[];
}

export interface QueuedRemovalCommand {
  commandId: string;
  version: string | null;
  payload: Record<string, unknown>;
}

/** A version whose uninstall will not run: refused by the dispatch seam, or cancelled by it at once. */
export interface RefusedRemovalCommand {
  version: string | null;
  refusal: string | null;
  error: string;
  /** Set when the seam wrote the row and cancelled it immediately (`refusal: 'cancelled'`). */
  commandId: string | null;
}

export interface RemovalQueueOutcome extends RemovalCommandPlan {
  /** Commands that will run. */
  commandIds: string[];
  commands: QueuedRemovalCommand[];
  refused: RefusedRemovalCommand[];
  /** The pushes, left to the caller to run after its transaction committed; none for a device that takes its commands with the heartbeat. */
  deliveries: Array<() => Promise<unknown>>;
  /** Every refused version's reason, joined; absent when all queued. */
  error?: string;
}

/** The queueing seam: the request path's `queueCommandForExecution`, or the AI lane (`aiQueueCommandForExecution`). */
export type QueueFn = typeof queueCommandForExecution;

export async function queueRemovalCommands(
  plans: readonly RemovalCommandPlan[],
  opts: {
    name: string;
    userId: string;
    /**
     * Keep removing (#8959 W4a): the default list that holds the flag, whose compliance row
     * the uninstall's result then settles. The command names no row, so the
     * policy's pass does not take it for its own.
     */
    policyId?: string;
    onBatch?: (size: number) => void;
  },
  queue: QueueFn = queueCommandForExecution,
): Promise<RemovalQueueOutcome[]> {
  const outcomes: RemovalQueueOutcome[] = [];
  for (let i = 0; i < plans.length; i += REMOVAL_QUEUE_BATCH_SIZE) {
    const batch = plans.slice(i, i + REMOVAL_QUEUE_BATCH_SIZE);
    opts.onBatch?.(batch.length);
    for (const plan of batch) {
      const outcome: RemovalQueueOutcome = { ...plan, commandIds: [], commands: [], refused: [], deliveries: [] };
      const versions: Array<string | null> = plan.versions.length > 0 ? plan.versions : [null];
      for (const version of versions) {
        const payload: Record<string, unknown> = {
          name: opts.name,
          ...(version ? { version } : {}),
          source: 'software_inventory',
          removalRunId: plan.runId,
          ...(opts.policyId ? { policyId: opts.policyId } : {}),
        };
        const queued = await queue(plan.deviceId, CommandTypes.SOFTWARE_UNINSTALL, payload, {
          userId: opts.userId,
          preferHeartbeat: false,
          deferDelivery: true,
        });
        // A refusal can come with a row the seam already cancelled: it will
        // never run, so it is a refusal, not a queued command.
        if (!queued.command || queued.refusal || queued.error) {
          outcome.refused.push({
            version,
            refusal: queued.refusal ?? null,
            error: queued.error || 'The uninstall could not be queued',
            commandId: queued.command?.id ?? null,
          });
          continue;
        }
        outcome.commandIds.push(queued.command.id);
        outcome.commands.push({ commandId: queued.command.id, version, payload });
        if (queued.deliver) outcome.deliveries.push(queued.deliver);
      }
      if (outcome.refused.length > 0) {
        outcome.error = outcome.refused
          .map((r) => (versions.length > 1 && r.version ? `${r.version}: ${r.error}` : r.error))
          .join('; ');
      }
      outcomes.push(outcome);
    }
  }
  return outcomes;
}

export interface CreatedRemovalRun {
  runId: string;
  orgId: string;
  /** Devices of this organization the request named and that still report the title. */
  requested: number;
  /** Devices with at least one uninstall queued. */
  queued: number;
  skipped: number;
  skippedByReason: Partial<Record<SoftwareRemovalSkipReason, number>>;
  /** Devices none of whose uninstalls could be queued. */
  failed: number;
  /** Devices whose automatic uninstall, held by a maintenance window, this removal replaced (#14841). */
  replaced: number;
  commands: Array<QueuedRemovalCommand & { deviceId: string; hostname: string }>;
}

/** The keep-removing step a request with `keepRemoving` runs before anything is queued (#8959 W4a). */
export type KeepRemovingStep = () => Promise<
  /** `notes`: what the keep-removing write wants the person to know (a warning, an unlinked or inactive list). */
  | {
    ok: true;
    policyId: string;
    notes: Record<string, unknown>;
    /** Restarts the list's given-up devices, writes the audit and queues the check; takes how many the removal restarted itself, answers all of them. */
    finish?: (alreadyRestarted: number) => Promise<{ devicesRestarted: number; warning?: string }>;
  }
  | { ok: false; status: 400 | 403 | 409 | 500 | 503; body: Record<string, unknown> }
>;

export type CreateRemovalRunsResult =
  | { ok: true; runs: CreatedRemovalRun[]; dropped: number; keepRemoving?: Record<string, unknown> }
  | { ok: false; reason: 'outside_sites' | 'nothing_to_remove' }
  | { ok: false; reason: 'keep_removing_refused'; refusal: { status: 400 | 403 | 409 | 500 | 503; body: Record<string, unknown> } };

/**
 * The site check on the posted ids, before anything else is read or written.
 * A caller with a site ceiling may only name devices they can see in their
 * sites (an id they cannot see at all is refused the same way, as the
 * remediate route does); a caller without one is not checked here.
 */
async function postedIdsOutsideSites(scope: RemovalScope, deviceIds: readonly string[]): Promise<boolean> {
  if (!scope.allowedSiteIds) return false;
  if (scope.allowedSiteIds.length === 0) return deviceIds.length > 0;
  const conditions = [inArray(devices.id, [...deviceIds])];
  if (scope.orgCondition) conditions.push(scope.orgCondition);
  const rows = await db.select({ id: devices.id, siteId: devices.siteId }).from(devices).where(and(...conditions));
  const allowed = new Set(scope.allowedSiteIds);
  const inSites = new Set(rows.filter((r) => allowed.has(r.siteId)).map((r) => r.id));
  return deviceIds.some((id) => !inSites.has(id));
}

/** Compliance rows of the devices with attempts to reset, whose unauthorized violations name the title (any policy). */
const rowsToReset = (deviceIds: readonly string[], name: string): SQL => sql`(
  device_id IN (${sql.join(deviceIds.map((id) => sql`${id}::uuid`), sql`, `)})
  AND (uninstall_remediation_attempts > 0 OR remediation_status = 'gave_up')
  AND EXISTS (
    SELECT 1 FROM jsonb_array_elements(
      CASE WHEN jsonb_typeof(violations) = 'array' THEN violations ELSE '[]'::jsonb END
    ) AS v
     WHERE v ->> 'type' = 'unauthorized'
       AND lower(v -> 'software' ->> 'name') = lower(${name})
  ))`;

/**
 * What the queued removals mean for the policies' own attempts, after every
 * command, run and target of the request is written:
 *  - the held automatic uninstalls they replace are cancelled (#14841), which
 *    settles each one's compliance row without counting a failed attempt;
 *  - the devices' rows that name the title leave `gave_up` and count from zero:
 *    a person's removal starts the automatic path's attempt budget again on
 *    the devices it reached (spec §4.4).
 * The rows of both are locked first, in one statement by id
 * (`softwareComplianceRowLock.ts`), and no other: a row that names the title
 * and was never attempted is not written, so a compliance pass that holds it
 * is not waited for.
 *
 * Answers how many of `policyId`'s devices had given up and start again.
 */
async function settleAutomaticAttempts(
  deviceIds: readonly string[], name: string, replacedCommandIds: readonly string[], policyId: string | undefined,
): Promise<number> {
  if (deviceIds.length === 0) return 0;
  const toReset = rowsToReset(deviceIds, name);
  const replaced = inArray(deviceCommands.id, [...replacedCommandIds]);
  const locked = await lockComplianceRows(replacedCommandIds.length > 0 ? await complianceRowIdsOfCommands(replaced) : [], toReset);
  if (replacedCommandIds.length > 0) {
    await cancelDeviceCommands({
      where: and(replaced, eq(deviceCommands.status, 'pending'))!,
      result: { status: 'cancelled', error: REPLACED_BY_REMOVAL_REASON },
    });
  }
  if (locked.length === 0) return 0;
  const lockedRows = sql`id IN (${sql.join(locked.map((id) => sql`${id}::uuid`), sql`, `)})`;
  const [givenUp] = policyId
    ? await db.execute<{ n: number }>(sql`
      SELECT count(*)::int AS n FROM software_compliance_status
       WHERE ${lockedRows} AND ${toReset} AND policy_id = ${policyId}::uuid AND remediation_status = 'gave_up'`)
    : [];
  await db.execute(sql`
    UPDATE software_compliance_status
       SET uninstall_remediation_attempts = 0,
           remediation_status = CASE WHEN remediation_status = 'gave_up' THEN 'none' ELSE remediation_status END
     WHERE ${lockedRows} AND ${toReset}`);
  return givenUp?.n ?? 0;
}

export async function createRemovalRuns(params: {
  scope: RemovalScope;
  title: RemovalTitle;
  deviceIds: readonly string[];
  userId: string;
  /** Keep removing (#8959 W4a): sets the flag on the default list first; its id is stamped on each command. */
  keepRemoving?: KeepRemovingStep;
  /** #8959 W7: an AI removal queues through the AI lane, which stamps the AI origin on every command. */
  queue?: QueueFn;
}): Promise<CreateRemovalRunsResult> {
  const { scope, title, deviceIds, userId } = params;

  if (await postedIdsOutsideSites(scope, deviceIds)) return { ok: false, reason: 'outside_sites' };

  const candidates = await loadRemovalCandidates(scope, title, { deviceIds });
  if (candidates.length === 0) return { ok: false, reason: 'nothing_to_remove' };

  // Before the per-title lock below: keep removing takes the organization's
  // default-list lock, and no path takes the two in the other order.
  let policyId: string | undefined;
  let keepRemovingNotes: Record<string, unknown> | undefined;
  let finishKeepRemoving: Extract<Awaited<ReturnType<KeepRemovingStep>>, { ok: true }>['finish'];
  if (params.keepRemoving) {
    const armed = await params.keepRemoving();
    if (!armed.ok) return { ok: false, reason: 'keep_removing_refused', refusal: { status: armed.status, body: armed.body } };
    policyId = armed.policyId;
    keepRemovingNotes = armed.notes;
    finishKeepRemoving = armed.finish;
  }

  // Serialize removals of one title per organization until this request
  // commits, so two overlapping requests cannot both pass the already_queued
  // check and queue the same uninstall twice. Taken in a fixed order.
  for (const orgId of Array.from(new Set(candidates.map((c) => c.orgId))).sort()) {
    await db.execute(sql`
      SELECT pg_advisory_xact_lock(hashtextextended(${`software-removal:${orgId}:${title.name.toLowerCase()}`}, 0))`);
  }
  const { skips, held } = await resolveSkips(candidates, title, scope.allowedSiteIds, { lock: true });

  const byOrg = new Map<string, typeof candidates>();
  for (const c of candidates) {
    const list = byOrg.get(c.orgId) ?? [];
    list.push(c);
    byOrg.set(c.orgId, list);
  }

  const runs: CreatedRemovalRun[] = [];
  const reachedDevices: string[] = [];
  const replacedCommandIds: string[] = [];
  const deliveries: Array<() => Promise<unknown>> = [];
  for (const [orgId, list] of [...byOrg.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const toQueue = list.filter((c) => !skips.has(c.deviceId));
    const skippedByReason: Partial<Record<SoftwareRemovalSkipReason, number>> = {};
    for (const c of list) {
      const reason = skips.get(c.deviceId);
      if (reason) skippedByReason[reason] = (skippedByReason[reason] ?? 0) + 1;
    }
    const skipped = list.length - toQueue.length;
    const now = new Date();

    // Counters are set at creation; W3b settles removed/failed from results.
    // With keep removing the run records the default list it armed
    // (#14781). Both callers narrow a keep-removing request to the one
    // organization whose list the step armed, so that list is this run's.
    const [run] = await db.insert(softwareRemovalRuns).values({
      orgId,
      softwareName: title.name,
      vendor: title.vendor ?? null,
      keepRemoving: policyId !== undefined,
      policyId: policyId ?? null,
      requestedByUserId: userId,
      devicesTargeted: toQueue.length,
      devicesSkipped: skipped,
      status: toQueue.length > 0 ? 'running' : 'completed',
      ...(toQueue.length > 0 ? {} : { completedAt: now }),
    }).returning({ id: softwareRemovalRuns.id });
    const runId = run!.id;

    await db.insert(softwareRemovalRunTargets).values(list.map((c) => {
      const reason = skips.get(c.deviceId);
      return {
        runId,
        orgId,
        targetDeviceUuid: c.deviceId,
        hostnameSnapshot: c.hostname,
        siteIdSnapshot: c.siteId,
        versions: c.versions,
        status: reason ? ('skipped' as const) : ('queued' as const),
        skipReason: reason ?? null,
        queuedAt: reason ? null : now,
        completedAt: reason ? now : null,
      };
    }));

    const outcomes = await queueRemovalCommands(
      toQueue.map((c) => ({ runId, orgId, deviceId: c.deviceId, hostname: c.hostname, versions: c.versions })),
      { name: title.name, userId, ...(policyId ? { policyId } : {}) },
      params.queue,
    );

    const reached = outcomes.filter((o) => o.commandIds.length > 0).map((o) => o.deviceId);
    const replacedOn = reached.filter((id) => held.has(id));
    reachedDevices.push(...reached);
    replacedCommandIds.push(...replacedOn.flatMap((id) => held.get(id)!));
    deliveries.push(...outcomes.flatMap((o) => o.deliveries));

    let failed = 0;
    for (const outcome of outcomes) {
      const lastCommandId = outcome.commandIds.at(-1) ?? null;
      if (lastCommandId === null) failed += 1;
      if (lastCommandId === null || outcome.error) {
        await db.update(softwareRemovalRunTargets)
          .set(lastCommandId === null
            ? { status: 'failed', deviceCommandId: null, resultSummary: outcome.error ?? null, completedAt: new Date() }
            : { deviceCommandId: lastCommandId, resultSummary: outcome.error ?? null })
          .where(and(eq(softwareRemovalRunTargets.runId, runId), eq(softwareRemovalRunTargets.targetDeviceUuid, outcome.deviceId)));
      }
    }
    // One statement for the targets whose every command was queued.
    const fullyQueued = outcomes.filter((o) => o.commandIds.length > 0 && !o.error);
    for (let i = 0; i < fullyQueued.length; i += 500) {
      const slice = fullyQueued.slice(i, i + 500);
      const values = sql.join(slice.map((o) => sql`(${o.deviceId}::uuid, ${o.commandIds.at(-1)!}::uuid)`), sql`, `);
      await db.execute(sql`
        UPDATE software_removal_run_targets t
        SET device_command_id = v.command_id
        FROM (VALUES ${values}) AS v(device_id, command_id)
        WHERE t.run_id = ${runId}::uuid AND t.target_device_uuid = v.device_id`);
    }

    if (failed > 0) {
      const allFailed = failed === toQueue.length;
      await db.update(softwareRemovalRuns)
        .set({ devicesFailed: failed, ...(allFailed ? { status: 'completed', completedAt: new Date() } : {}) })
        .where(eq(softwareRemovalRuns.id, runId));
    }

    runs.push({
      runId,
      orgId,
      requested: list.length,
      queued: toQueue.length - failed,
      skipped,
      skippedByReason,
      failed,
      replaced: replacedOn.length,
      commands: outcomes.flatMap((o) => o.commands.map((cmd) => ({ ...cmd, deviceId: o.deviceId, hostname: o.hostname }))),
    });
  }

  // After every organization's runs. A device where nothing could be queued
  // keeps its held uninstall; the others' stay locked by this transaction until it commits.
  const restarted = await settleAutomaticAttempts(reachedDevices, title.name, replacedCommandIds, policyId);
  // Last: it takes the list's other compliance rows, and waits for none of them.
  const finished = finishKeepRemoving ? await finishKeepRemoving(restarted) : null;
  if (keepRemovingNotes && finished) {
    keepRemovingNotes = {
      ...keepRemovingNotes,
      ...(finished.devicesRestarted > 0 ? { devicesRestarted: finished.devicesRestarted } : {}),
      ...(finished.warning ? { warning: finished.warning } : {}),
    };
  }
  // One at a time; a push that fails leaves the committed command for the heartbeat.
  if (deliveries.length > 0) {
    runAfterDbContextCommit('software removal push', async () => {
      for (const deliver of deliveries) await deliver();
    });
  }

  return {
    ok: true,
    runs,
    dropped: deviceIds.length - candidates.length,
    ...(keepRemovingNotes ? { keepRemoving: keepRemovingNotes } : {}),
  };
}
