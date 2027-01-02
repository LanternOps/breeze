/**
 * Removal outcomes (#8959 W3b): each run target moves to its true state from
 * the uninstall commands it sent, and the run's counters and status follow its
 * targets.
 *
 * A target's state is DERIVED from every `software_uninstall` command of its
 * run on its device (matched by `payload.removalRunId` and the device, never by
 * `device_command_id` alone: a device with several versions has one command per
 * version). Re-deriving on every event, and recounting the run from its
 * targets rather than adding to its counters, makes a repeated or late result
 * a no-op and lets a late real result repair a server timeout.
 *
 *   commands -> target  (results, cancel, expiry, timeout: settleRemovalTarget)
 *   claim, release -> running or queued (syncOpenRemovalTargets; counters unchanged)
 *   complete inventory report -> uninstalled becomes removed or still_present
 *     (settleRemovalTargetsFromInventory), also when the report was stored
 *     before the last result was
 *
 * Counters, recounted from the targets: removed = uninstalled + removed;
 * failed = failed + expired + still_present; cancelled = cancelled. Targeted
 * and skipped are set when the run is created and never change. A run is
 * finished when no target is queued or running: a `running` run becomes
 * `completed`; a `stopped` run keeps its status and still settles its targets
 * (an agent may have claimed a command before the stop). `uninstalled` counts
 * as finished: the uninstall ran, and the next complete inventory report says
 * whether the title is gone.
 *
 * Lock order: command rows, then the run row, then the target row. A result,
 * cancel or expiry already holds its command row when it settles; stop locks
 * the run's pending commands before the run row for the same reason. Every
 * writer that changes counters takes the run lock, so concurrent results for
 * one run serialize and each recount sees the others.
 *
 * A target belongs to its run's organization; its device may not stay there.
 * Every hook that finds targets by device touches a target only while the
 * device is still in the run's organization (the devices row is read under
 * the caller's context). A device that moved away or is gone closes its open
 * target as `cancelled` with REMOVAL_TARGET_DEVICE_LEFT_REASON: from the move's
 * own cancel of its pending commands, from the reaper's timeout, or from the
 * repair pass below. Nothing the device reports after it left (a result, an
 * inventory report) judges the old organization's run. An `uninstalled`
 * target stays `uninstalled`: the uninstall ran while the device was there.
 *
 * A settle that fails is caught by its caller and logged. The stale command
 * reaper's `removalTargets` pass (repairRemovalTargets) re-derives any open
 * target that no longer matches its commands, so a lost settle is repaired on
 * the next reaper cycle rather than left open.
 */
import { sql } from 'drizzle-orm';
import { shortenSoftwareRemovalReason, type SoftwareRemovalTargetStatus } from '@breeze/shared';
import { db, withDbTransaction } from '../../db';
import { redactOptionalSecretText } from '../secretRedaction';
import { captureException } from '../sentry';

/** The reason on an open target whose device left the run's organization. */
export const REMOVAL_TARGET_DEVICE_LEFT_REASON = 'The device is no longer in this organization';

/** The stored agent reason is cut to this many characters (shortenSoftwareRemovalReason: it keeps the hint). */
export const REMOVAL_RESULT_SUMMARY_MAX = 500;

/**
 * A report that still lists the title is evidence of a failed removal only
 * when it was received at least this long after the target became
 * `uninstalled`: the agent stops reading a source of installed applications
 * after 30 s (collectorLongCommandTimeout) and stops sending the report after
 * another 30 s (sendInventoryData), so one that arrives sooner may have been
 * read before the uninstall finished.
 */
export const STILL_PRESENT_MIN_REPORT_AGE_MS = 60_000;

/** Target states a command event may re-derive. `uninstalled` and later move only on an inventory report. */
const COMMAND_SETTLEABLE_STATUSES: readonly SoftwareRemovalTargetStatus[] = [
  'queued', 'running', 'failed', 'expired', 'cancelled',
];

type Executor = Pick<typeof db, 'execute'>;
type SavepointExecutor = Executor & Pick<typeof db, 'transaction'>;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const rows = <T>(result: unknown): T[] =>
  (Array.isArray(result) ? result : ((result as { rows?: T[] } | null)?.rows ?? [])) as T[];

/** The removal run a `software_uninstall` command belongs to, or null for any other uninstall. */
export function removalRunIdFromPayload(payload: unknown): string | null {
  if (!isObject(payload)) return null;
  const value = payload.removalRunId;
  return typeof value === 'string' && UUID_RE.test(value.trim()) ? value.trim() : null;
}

export interface RemovalCommandState {
  status: string;
  result: unknown;
}

export interface DerivedRemovalTargetState {
  status: Extract<SoftwareRemovalTargetStatus, 'queued' | 'running' | 'uninstalled' | 'failed' | 'expired' | 'cancelled'>;
  /** The reason shown for a failed, expired or cancelled target; redacted and truncated. */
  reason: string | null;
  /** No command can still run. */
  terminal: boolean;
}

function commandReason(result: unknown): string | null {
  if (!isObject(result)) return null;
  const pick = (value: unknown) => (typeof value === 'string' && value.trim() ? value.trim() : null);
  return redactOptionalSecretText(pick(result.error) ?? pick(result.stderr));
}

function joinReasons(reasons: Array<string | null>): string | null {
  const distinct = Array.from(new Set(reasons.filter((r): r is string => !!r)));
  if (distinct.length === 0) return null;
  return shortenSoftwareRemovalReason(distinct.join('; '), REMOVAL_RESULT_SUMMARY_MAX);
}

type CommandOutcome = 'queued' | 'running' | 'completed' | 'failed' | 'expired' | 'cancelled';

function commandOutcome(command: RemovalCommandState): CommandOutcome {
  const result = isObject(command.result) ? command.result : null;
  switch (command.status) {
    case 'pending': return 'queued';
    case 'sent': return 'running';
    // The device tab reads a completed row whose result says failed as a failure.
    case 'completed': return result?.status === 'failed' ? 'failed' : 'completed';
    case 'cancelled': return 'cancelled';
    // The reaper keeps status 'timeout' on both clocks; the delivery clock
    // (never claimed) is an expiry, the execution clock a failure.
    case 'failed': return result?.status === 'timeout' && result.clock === 'delivery' ? 'expired' : 'failed';
    default: return 'failed';
  }
}

/**
 * The target's state from its commands. `expectedCommands` is one per installed
 * version (one when none is reported): a version whose uninstall was never
 * queued keeps the device from counting as removed, with `queueError` (the
 * reason recorded when the run was created) as its reason. Null when the target
 * has no command at all, which leaves it as it is.
 */
export function deriveRemovalTargetState(
  commands: readonly RemovalCommandState[],
  opts: { expectedCommands: number; queueError?: string | null },
): DerivedRemovalTargetState | null {
  if (commands.length === 0) return null;
  const outcomes = commands.map((c) => ({ outcome: commandOutcome(c), reason: commandReason(c.result) }));
  const has = (o: CommandOutcome) => outcomes.some((x) => x.outcome === o);
  const reasonsOf = (o: CommandOutcome) => joinReasons(outcomes.filter((x) => x.outcome === o).map((x) => x.reason));

  if (has('running')) return { status: 'running', reason: null, terminal: false };
  if (has('queued')) return { status: 'queued', reason: null, terminal: false };
  if (has('failed')) return { status: 'failed', reason: reasonsOf('failed'), terminal: true };
  if (commands.length < opts.expectedCommands) {
    return { status: 'failed', reason: joinReasons([opts.queueError ?? 'An uninstall could not be queued']), terminal: true };
  }
  if (has('expired')) return { status: 'expired', reason: reasonsOf('expired'), terminal: true };
  if (has('cancelled')) return { status: 'cancelled', reason: reasonsOf('cancelled'), terminal: true };
  return { status: 'uninstalled', reason: null, terminal: true };
}

/**
 * Recount one run from its targets and close it when no target is queued or
 * running. The caller holds the run row lock (or this statement takes it).
 */
export async function recountRemovalRun(executor: Executor, runId: string): Promise<void> {
  await executor.execute(sql`
    WITH counts AS (
      SELECT
        count(*) FILTER (WHERE status IN ('uninstalled', 'removed'))::int AS removed,
        count(*) FILTER (WHERE status IN ('failed', 'expired', 'still_present'))::int AS failed,
        count(*) FILTER (WHERE status = 'cancelled')::int AS cancelled,
        count(*) FILTER (WHERE status IN ('queued', 'running'))::int AS active
      FROM software_removal_run_targets
      WHERE run_id = ${runId}::uuid
    )
    UPDATE software_removal_runs r SET
      devices_removed = counts.removed,
      devices_failed = counts.failed,
      devices_cancelled = counts.cancelled,
      status = CASE WHEN r.status = 'running' AND counts.active = 0 THEN 'completed' ELSE r.status END,
      completed_at = CASE WHEN counts.active = 0 THEN coalesce(r.completed_at, now()) ELSE r.completed_at END
    FROM counts
    WHERE r.id = ${runId}::uuid`);
}

/**
 * Re-derive one target from its run's commands on its device and recount the
 * run. Idempotent. Returns whether the target changed.
 *
 * Runs in the caller's context and transaction (`executor`): a run or target it
 * cannot see (another organization's, or deleted) is left alone.
 */
export async function settleRemovalTarget(
  executor: SavepointExecutor,
  input: { runId: string; deviceId: string },
): Promise<boolean> {
  const [run] = rows<{ id: string; org_id: string }>(await executor.execute(sql`
    SELECT id, org_id FROM software_removal_runs WHERE id = ${input.runId}::uuid FOR UPDATE`));
  if (!run) return false;

  const [target] = rows<{ status: SoftwareRemovalTargetStatus; versions: string[] | null; result_summary: string | null }>(
    await executor.execute(sql`
      SELECT status, versions, result_summary
      FROM software_removal_run_targets
      WHERE run_id = ${input.runId}::uuid AND target_device_uuid = ${input.deviceId}::uuid
      FOR UPDATE`),
  );
  if (!target || !COMMAND_SETTLEABLE_STATUSES.includes(target.status)) return false;

  // A device no longer in the run's organization closes an open target; its
  // commands' later outcomes are not the old organization's to record.
  const [owned] = rows<{ ok: number }>(await executor.execute(sql`
    SELECT 1 AS ok FROM devices WHERE id = ${input.deviceId}::uuid AND org_id = ${run.org_id}::uuid`));
  if (!owned) {
    if (target.status !== 'queued' && target.status !== 'running') return false;
    await executor.execute(sql`
      UPDATE software_removal_run_targets SET
        status = 'cancelled',
        result_summary = ${REMOVAL_TARGET_DEVICE_LEFT_REASON},
        completed_at = now()
      WHERE run_id = ${input.runId}::uuid AND target_device_uuid = ${input.deviceId}::uuid
        AND status IN ('queued', 'running')`);
    await recountRemovalRun(executor, input.runId);
    return true;
  }

  const commands = rows<RemovalCommandState>(await executor.execute(sql`
    SELECT status, result
    FROM device_commands
    WHERE device_id = ${input.deviceId}::uuid
      AND type = 'software_uninstall'
      AND payload ->> 'removalRunId' = ${input.runId}`));
  const derived = deriveRemovalTargetState(commands, {
    expectedCommands: Math.max(1, target.versions?.length ?? 0),
    queueError: target.result_summary,
  });
  if (!derived) return false;

  const settleable = sql.join(COMMAND_SETTLEABLE_STATUSES.map((s) => sql`${s}`), sql`, `);
  const changed = rows<{ run_id: string }>(await executor.execute(sql`
    UPDATE software_removal_run_targets SET
      status = ${derived.status},
      result_summary = CASE
        WHEN ${derived.reason}::text IS NOT NULL THEN ${derived.reason}::text
        WHEN ${derived.status} = 'uninstalled' THEN NULL
        ELSE result_summary END,
      completed_at = CASE
        WHEN NOT ${derived.terminal} THEN NULL
        WHEN status IS DISTINCT FROM ${derived.status} THEN now()
        ELSE coalesce(completed_at, now()) END
    WHERE run_id = ${input.runId}::uuid
      AND target_device_uuid = ${input.deviceId}::uuid
      AND status IN (${settleable})
      AND (status IS DISTINCT FROM ${derived.status}
           OR (${derived.reason}::text IS NOT NULL AND result_summary IS DISTINCT FROM ${derived.reason}::text))
    RETURNING run_id`));
  if (changed.length === 0) return false;

  await recountRemovalRun(executor, input.runId);
  if (derived.status === 'uninstalled') await settleFromStoredReport(executor, input);
  return true;
}

/**
 * The agent sends its result and its inventory report at the same moment, so
 * the report may be stored first, while the target was still `running`. This
 * reads the stored report for the target that just became `uninstalled`. The
 * caller holds the run lock, which a report also takes for a `running` target
 * (settleRemovalTargetsFromInventory), so one of the two sees the other. In a
 * savepoint with the catch outside: a failure leaves the target `uninstalled`
 * for the next report and never costs the result just recorded.
 */
async function settleFromStoredReport(executor: SavepointExecutor, input: { runId: string; deviceId: string }): Promise<void> {
  try {
    await executor.transaction(async (sp) => {
      const [report] = rows<{ observed_at: Date | string; received_at: Date | string }>(await sp.execute(sql`
        SELECT o.observed_at, o.received_at
        FROM device_software_inventory_state s
        JOIN software_inventory_observations o ON o.id = s.latest_accepted_observation_id
        -- Only while software_inventory holds that report's applications.
        WHERE s.device_id = ${input.deviceId}::uuid AND s.visible_observation_id = s.latest_accepted_observation_id`));
      if (!report) return;
      await settleRemovalTargetsFromInventory(
        sp,
        input.deviceId,
        { observedAt: new Date(report.observed_at), receivedAt: new Date(report.received_at) },
        input.runId,
      );
    });
  } catch (err) {
    console.error('[softwareRemoval] could not judge a removal target from the stored inventory report', {
      ...input,
      error: err instanceof Error ? err.message : String(err),
    });
    captureException(err instanceof Error ? err : new Error(String(err)), undefined, { area: 'softwareRemoval.storedReport' });
  }
}

/**
 * `settleRemovalTarget` for a hook that has the command but not its device
 * (cancel propagation). Reads the device from the command row.
 */
export async function settleRemovalTargetForCommand(
  executor: SavepointExecutor,
  input: { commandId: string; payload: unknown },
): Promise<boolean> {
  const runId = removalRunIdFromPayload(input.payload);
  if (!runId) return false;
  const [command] = rows<{ device_id: string }>(await executor.execute(sql`
    SELECT device_id FROM device_commands WHERE id = ${input.commandId}::uuid`));
  if (!command) return false;
  return settleRemovalTarget(executor, { runId, deviceId: command.device_id });
}

/**
 * Claim and release keep an open target (`queued` or `running`) in step with
 * its run's commands on its device: `running` while one of them is claimed
 * (`sent`), `queued` otherwise. Called with the claimed or released rows from
 * the claim transaction (after the flip to `sent`) and from both release paths
 * (a push whose socket write failed or was refused puts the row back to
 * `pending`). Counters do not change. Runs in a savepoint and never throws, so a
 * failure here can only leave the mark stale, never cost the delivery; the
 * next result re-derives the target anyway.
 */
export async function syncOpenRemovalTargets(
  tx: SavepointExecutor,
  commands: ReadonlyArray<{ type: string; deviceId: string; payload: unknown }>,
): Promise<void> {
  const pairs = new Map<string, { runId: string; deviceId: string }>();
  for (const row of commands) {
    if (row.type !== 'software_uninstall') continue;
    const runId = removalRunIdFromPayload(row.payload);
    if (runId) pairs.set(`${runId}:${row.deviceId}`, { runId, deviceId: row.deviceId });
  }
  if (pairs.size === 0) return;
  const values = sql.join([...pairs.values()].map((p) => sql`(${p.runId}::uuid, ${p.deviceId}::uuid)`), sql`, `);
  try {
    await tx.transaction(async (sp) => {
      await sp.execute(sql`
        UPDATE software_removal_run_targets t SET status = n.status
        FROM (
          SELECT v.run_id, v.device_id, CASE WHEN EXISTS (
              SELECT 1 FROM device_commands c
              WHERE c.device_id = v.device_id
                AND c.type = 'software_uninstall'
                AND c.status = 'sent'
                AND c.payload ->> 'removalRunId' = v.run_id::text
            ) THEN 'running' ELSE 'queued' END AS status
          FROM (VALUES ${values}) AS v(run_id, device_id)
        ) n
        WHERE t.run_id = n.run_id AND t.target_device_uuid = n.device_id
          AND t.status IN ('queued', 'running') AND t.status IS DISTINCT FROM n.status
          AND EXISTS (SELECT 1 FROM devices d WHERE d.id = t.target_device_uuid AND d.org_id = t.org_id)`);
    });
  } catch (err) {
    console.error('[softwareRemoval] could not sync open removal targets with their commands', {
      targets: [...pairs.values()].slice(0, 10),
      error: err instanceof Error ? err.message : String(err),
    });
    captureException(err instanceof Error ? err : new Error(String(err)), undefined, { area: 'softwareRemoval.claimSync' });
  }
}

/** When an inventory report was collected (the agent's clock) and received (the server's clock). */
export interface InventoryReportTimes {
  observedAt: Date;
  receivedAt: Date;
}

/**
 * After an accepted complete (absence-eligible) inventory report, in the ingest
 * transaction after the projection was replaced: an `uninstalled` target of the
 * device becomes `removed`, or `still_present` when the report still lists the
 * title (name, and vendor when the run named one, compared lowercased).
 *
 * The agent's result carries no time of its own: `completed_at` is the
 * server's stamp, a moment after the uninstall finished, and the report the
 * agent sends right after the uninstall is collected before that stamp
 * (#14839). Whether a report was collected before or after the uninstall
 * finished therefore cannot be read off close times, so each verdict asks only
 * for what makes it certain:
 *
 *   not listed -> `removed` when the report was received after the uninstall
 *     was sent. The uninstall succeeded and the title is gone, whichever of
 *     the two the agent did first. Both times are the server's, so a wrong
 *     agent clock changes nothing.
 *   listed -> `still_present` when the report was received at least
 *     STILL_PRESENT_MIN_REPORT_AGE_MS after `completed_at` (server clock, so an
 *     agent clock that runs ahead cannot pass off an earlier report) and
 *     collected at or after it (a computer that slept while sending). An agent
 *     clock that runs behind delays this verdict by as much.
 *
 * Any other report leaves the target for the next one.
 *
 * The run of a `running` target is locked too: its result may be committing
 * right now (settleFromStoredReport). `onlyRunId` limits the pass to one run,
 * for a caller that already holds that run's lock and must not take others.
 * Returns the number of targets moved.
 */
export async function settleRemovalTargetsFromInventory(
  executor: Executor,
  deviceId: string,
  report: InventoryReportTimes,
  onlyRunId?: string,
): Promise<number> {
  const observed = sql`${report.observedAt.toISOString()}::timestamptz`;
  const received = sql`${report.receivedAt.toISOString()}::timestamptz`;
  const oneRun = onlyRunId ? sql`AND run_id = ${onlyRunId}::uuid` : sql``;
  const runIds = rows<{ run_id: string }>(await executor.execute(sql`
    SELECT r.id AS run_id
    FROM software_removal_runs r
    WHERE r.id IN (
      SELECT run_id FROM software_removal_run_targets
      WHERE target_device_uuid = ${deviceId}::uuid AND status IN ('running', 'uninstalled') ${oneRun}
    )
      -- Only the device's current organization's runs: a report sent after a
      -- move is the new owner's and never judges an earlier organization's run.
      AND EXISTS (SELECT 1 FROM devices d WHERE d.id = ${deviceId}::uuid AND d.org_id = r.org_id)
    ORDER BY r.id
    FOR UPDATE OF r`)).map((r) => r.run_id);
  if (runIds.length === 0) return 0;

  const ids = sql.join(runIds.map((id) => sql`${id}::uuid`), sql`, `);
  const moved = rows<{ run_id: string }>(await executor.execute(sql`
    WITH judged AS (
      SELECT t.run_id, t.completed_at,
        EXISTS (
          SELECT 1 FROM software_inventory si
          WHERE si.device_id = t.target_device_uuid
            AND coalesce(si.scope, 'machine') = 'machine'
            AND lower(si.name) = lower(r.software_name)
            AND (r.vendor IS NULL OR lower(coalesce(si.vendor, '')) = lower(r.vendor))
        ) AS listed,
        (
          -- Stored as UTC without a time zone.
          SELECT max(c.executed_at) AT TIME ZONE 'UTC' FROM device_commands c
          WHERE c.device_id = t.target_device_uuid
            AND c.type = 'software_uninstall'
            AND c.payload ->> 'removalRunId' = t.run_id::text
        ) AS sent_at
      FROM software_removal_run_targets t
      JOIN software_removal_runs r ON r.id = t.run_id
      WHERE t.target_device_uuid = ${deviceId}::uuid
        AND t.status = 'uninstalled'
        AND t.run_id IN (${ids})
        AND EXISTS (SELECT 1 FROM devices d WHERE d.id = t.target_device_uuid AND d.org_id = r.org_id)
    )
    UPDATE software_removal_run_targets t SET
      status = CASE WHEN j.listed THEN 'still_present' ELSE 'removed' END,
      completed_at = coalesce(t.completed_at, now())
    FROM judged j
    WHERE t.run_id = j.run_id
      AND t.target_device_uuid = ${deviceId}::uuid
      AND t.status = 'uninstalled'
      AND CASE
        WHEN j.listed THEN j.completed_at IS NULL OR (
          ${received} >= j.completed_at + ${STILL_PRESENT_MIN_REPORT_AGE_MS} * interval '1 millisecond'
          AND ${observed} >= j.completed_at
        )
        ELSE ${received} >= coalesce(j.sent_at, j.completed_at, '-infinity')
      END
    RETURNING t.run_id`));
  for (const runId of new Set(moved.map((m) => m.run_id))) await recountRemovalRun(executor, runId);
  return moved.length;
}

/**
 * `settleRemovalTargetsFromInventory` for the ingest transaction: runs in a
 * savepoint of `tx` and never throws, so a failure (a lock timeout included)
 * leaves the targets `uninstalled` for the next complete report and never
 * costs the inventory report itself.
 */
export async function settleRemovalTargetsAfterInventoryReport(
  tx: SavepointExecutor,
  deviceId: string,
  report: InventoryReportTimes,
): Promise<void> {
  try {
    await tx.transaction(async (sp) => {
      await settleRemovalTargetsFromInventory(sp, deviceId, report);
    });
  } catch (err) {
    console.error('[softwareRemoval] could not settle removal targets from an inventory report', {
      deviceId,
      error: err instanceof Error ? err.message : String(err),
    });
    captureException(err instanceof Error ? err : new Error(String(err)), undefined, { area: 'softwareRemoval.inventorySettle' });
  }
}

/** Open targets one reaper pass re-derives at most. */
export const REMOVAL_TARGET_REPAIR_BATCH = 100;

/**
 * Reaper pass (`removalTargets`): re-derive every open target (`queued` or
 * `running`) that no longer matches its run's commands on its device: none of
 * them can still run, or the running mark disagrees with whether one is
 * claimed. That happens when a settle or claim sync failed and was logged, or
 * when the device left the run's organization with a claimed command (a result
 * it sends afterwards is not the run's to record, so the target is closed with
 * REMOVAL_TARGET_DEVICE_LEFT_REASON instead). In a healthy system this reads
 * nothing. Each target settles in its
 * own savepoint with the catch outside, so one failure does not cost the rest.
 * Runs in the reaper's system context. Returns the number of targets changed.
 */
export async function repairRemovalTargets(limit = REMOVAL_TARGET_REPAIR_BATCH): Promise<number> {
  const uninstall = (statuses: string) => sql.raw(`
    SELECT 1 FROM device_commands c
    WHERE c.device_id = t.target_device_uuid
      AND c.type = 'software_uninstall'
      AND c.status IN (${statuses})
      AND c.payload ->> 'removalRunId' = t.run_id::text`);
  const stale = rows<{ run_id: string; device_id: string }>(await db.execute(sql`
    SELECT t.run_id, t.target_device_uuid AS device_id
    FROM software_removal_run_targets t
    WHERE t.status IN ('queued', 'running')
      AND (
        -- Its device left the run's organization: settle closes it.
        NOT EXISTS (SELECT 1 FROM devices d WHERE d.id = t.target_device_uuid AND d.org_id = t.org_id)
        OR (
          EXISTS (${uninstall(`'pending', 'sent', 'completed', 'failed', 'cancelled'`)})
          AND (
            NOT EXISTS (${uninstall(`'pending', 'sent'`)})
            OR (t.status = 'running') <> EXISTS (${uninstall(`'sent'`)})
          )
        )
      )
    ORDER BY t.run_id, t.target_device_uuid
    LIMIT ${limit}`));
  let changed = 0;
  for (const row of stale) {
    try {
      if (await withDbTransaction(() => settleRemovalTarget(db, { runId: row.run_id, deviceId: row.device_id }))) changed++;
    } catch (err) {
      console.error('[softwareRemoval] could not repair a removal target', {
        runId: row.run_id,
        deviceId: row.device_id,
        error: err instanceof Error ? err.message : String(err),
      });
      captureException(err instanceof Error ? err : new Error(String(err)), undefined, { area: 'softwareRemoval.repair' });
    }
  }
  return changed;
}
