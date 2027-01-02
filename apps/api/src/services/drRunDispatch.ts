/**
 * How the restores of a DR run leave the server: each device of a step gets one
 * command, whatever happens to the worker.
 *
 * - The command rows are written in the transaction of the reconcile tick, and
 *   their ids are stored with the step in the same transaction. A tick that
 *   fails leaves neither; a tick that commits leaves both.
 * - The rows are sent after the commit. A row that was not sent waits for the
 *   next contact of its device, for DR_COMMAND_DELIVERY_MAX_MS at most.
 * - A run that waited too long starts nothing more. Its people may have gone on
 *   by hand, and a restore that begins hours later writes over their work.
 *
 * Before this, the commands were written after the tick, each id in one more
 * transaction. `adoptSentDrWork` takes over what a run of that kind sent.
 */
import { createHash } from 'node:crypto';
import { and, desc, eq, gte, inArray, sql, type SQL } from 'drizzle-orm';
import { DR_STEP_TYPES } from '@breeze/shared/constants';
import { db } from '../db';
import { bareMetalRecoveries, deviceCommands, drExecutions, type drPlanGroups } from '../db/schema';
import { queueBareMetalRebuild, type BareMetalRebuildPayload } from './bareMetalRebuildCommand';
import { BareMetalRecoveryError, cancelBareMetalRecovery } from './bareMetalRecoveryService';
import { deliveryTtlMs } from './commandOfflinePolicy';
import { queueCommandForExecution } from './commandQueue';
import { DR_STEP_BARE_METAL_REBUILD, isBareMetalRebuildConfig } from './drBareMetalRebuildStep';
import { DR_COMMAND_DELIVERY_MAX_MS } from './drRehearsalDelivery';

const MINUTE_MS = 60_000;

/** A run whose first step has not begun by now is ended; nothing of it was sent. */
export const DR_RUN_START_MAX_AGE_MS = 10 * MINUTE_MS;
/** A step that has not begun this long after the step before it ended is not started. */
export const DR_NEXT_STEP_MAX_AGE_MS = 30 * MINUTE_MS;
/** How long a worker of an earlier version may still be sending the devices of a step. */
export const DR_EARLIER_DISPATCH_GRACE_MS = 5 * MINUTE_MS;
/** How long a restore waits for its device: the device is here now, or this never happens. A setting can only make it shorter. */
export const drCommandDeliveryMs = (): number => Math.min(deliveryTtlMs('live_only'), DR_COMMAND_DELIVERY_MAX_MS);

export const DR_DEVICE_NOT_SENT_MESSAGE =
  'The restore of this device was not sent: the run was interrupted while this step started. Check the device, then start a new run.';

type DrGroup = Pick<typeof drPlanGroups.$inferSelect, 'id' | 'name' | 'sequence' | 'devices' | 'restoreConfig'>;
type DrExecution = Pick<
  typeof drExecutions.$inferSelect,
  'id' | 'orgId' | 'status' | 'startedAt' | 'createdAt' | 'authorizationCheckedAt'
>;

export type PendingCommandDispatch = {
  kind: 'command';
  groupId: string;
  groupName: string;
  deviceId: string;
  commandType: string;
  payload: Record<string, unknown>;
  userId?: string;
  expectedOrgId: string;
};

export type PendingBareMetalRebuildDispatch = {
  kind: 'bare_metal_rebuild';
  groupId: string;
  groupName: string;
  deviceId: string;
  recoveryId: string;
  hostDeviceId: string;
  orgId: string;
  userId: string | null;
  payload: BareMetalRebuildPayload;
  /** The recovery row's createdAt, threaded through for its queuedRecoveries entry. */
  createdAt: string;
};

export type PendingDrDispatch = PendingCommandDispatch | PendingBareMetalRebuildDispatch;

/** Sends one committed command row. Runs after the commit, with no context held; never rejects. */
export type DrDelivery = () => Promise<unknown>;

export type QueuedDrCommand = {
  groupId: string;
  groupName: string;
  deviceId: string;
  commandId: string;
  commandType: string;
  status: string;
};

/**
 * W05b: one entry per (group, device) whose step created a `bare_metal_recoveries`
 * row instead of (failover/failback) or in addition to (rehearsal) a device
 * command. The dedupe key at dispatch is `(groupId, deviceId)`, so reconcile
 * can never mint a second recovery for a device. `commandId` is the
 * rehearsal's `bare_metal_rebuild` command on the HOST, or null.
 */
export type QueuedDrRecovery = {
  groupId: string;
  groupName: string;
  deviceId: string;
  recoveryId: string;
  executingDeviceId: string | null;
  commandId: string | null;
  createdAt: string;
};

export type FailedDispatch = {
  groupId: string;
  groupName: string;
  deviceId?: string;
  commandType?: string;
  error: string;
};

type DispatchRecord = {
  queuedCommands: QueuedDrCommand[];
  queuedRecoveries: QueuedDrRecovery[];
  failedDispatches: FailedDispatch[];
};

/**
 * The command id of one device in one step of one run. Fixed, so the primary
 * key refuses a second row for it: the last guard behind the row lock of the
 * tick and the stored ids.
 */
export function drCommandId(executionId: string, groupId: string, deviceId: string): string {
  const h = createHash('sha256').update(['dr-command', executionId, groupId, deviceId].join('\0')).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/**
 * Writes the command rows of a step into the open transaction and stores each
 * outcome in `results`. Returns what to send once that transaction has
 * committed. A refusal (an offline device, trust, an old helper) becomes a
 * failed dispatch; anything else throws and takes the whole tick with it.
 */
export async function writeDrCommands(
  executionId: string,
  items: readonly PendingDrDispatch[],
  results: DispatchRecord,
): Promise<DrDelivery[]> {
  const deliveries: DrDelivery[] = [];
  for (const item of items) {
    const at = { groupId: item.groupId, groupName: item.groupName, deviceId: item.deviceId };
    const options = {
      commandId: drCommandId(executionId, item.groupId, item.deviceId),
      deferDelivery: true,
      deliverWithinMs: drCommandDeliveryMs(),
    };
    if (item.kind === 'command') {
      const { command, error, deliver } = await queueCommandForExecution(item.deviceId, item.commandType, item.payload, {
        ...(item.userId ? { userId: item.userId } : {}),
        expectedOrgId: item.expectedOrgId,
        ...options,
      });
      if (command) {
        results.queuedCommands.push({ ...at, commandId: command.id, commandType: item.commandType, status: command.status });
      } else {
        results.failedDispatches.push({ ...at, commandType: item.commandType, error: error ?? 'Failed to queue DR command' });
      }
      if (deliver) deliveries.push(deliver);
      continue;
    }

    const { command, error, deliver } = await queueBareMetalRebuild({
      orgId: item.orgId,
      hostDeviceId: item.hostDeviceId,
      ...(item.userId ? { userId: item.userId } : {}),
      payload: item.payload,
    }, options);
    if (command) {
      results.queuedRecoveries.push({
        ...at, recoveryId: item.recoveryId, executingDeviceId: item.hostDeviceId, commandId: command.id, createdAt: item.createdAt,
      });
    } else {
      // Frees the "one non-terminal recovery per device" slot, so a new run can proceed.
      await cancelBareMetalRecovery({
        recoveryId: item.recoveryId, orgId: item.orgId, userId: item.userId, reason: error ?? 'dispatch_failed',
      });
      results.failedDispatches.push({
        ...at, commandType: DR_STEP_BARE_METAL_REBUILD, error: error ?? 'Failed to queue bare-metal rebuild',
      });
    }
    if (deliver) deliveries.push(deliver);
  }
  return deliveries;
}

/**
 * Takes over what a run sent without storing it, and ends the devices of a
 * started step that were never sent anything. Only a run of an earlier version
 * leaves such devices: today a step stores an outcome for every device in the
 * transaction that starts it, so nothing is read here.
 *
 * Returns true while that earlier version may still be sending: nothing is
 * started then.
 */
export async function adoptSentDrWork(
  execution: DrExecution,
  groups: readonly DrGroup[],
  results: DispatchRecord & { activeGroupId?: string | null },
  now: Date,
): Promise<boolean> {
  // `pending` is a run whose first step was never planned.
  if (execution.status !== 'running') return false;
  let mayStillSend = false;
  for (const group of groups) {
    const outcomes = [...results.queuedCommands, ...results.queuedRecoveries, ...results.failedDispatches]
      .filter((entry) => entry.groupId === group.id);
    if (outcomes.length === 0 && results.activeGroupId !== group.id) continue; // not started
    if (outcomes.some((entry) => !entry.deviceId)) continue; // refused as a whole
    const stored = new Set(outcomes.map((entry) => entry.deviceId));
    const missing = [...new Set(group.devices ?? [])].filter((deviceId) => !stored.has(deviceId));
    if (missing.length === 0) continue;

    const rebuild = isBareMetalRebuildConfig(group.restoreConfig);
    const sent = rebuild ? await createdRecoveries(execution, group) : await sentCommands(execution, group);
    const unsent: Array<{ deviceId: string; recoveryId?: string }> = [];
    for (const deviceId of missing) {
      const at = { groupId: group.id, groupName: group.name, deviceId };
      const found = sent.find((entry) => entry.deviceId === deviceId);
      if (found?.kind === 'command') {
        results.queuedCommands.push({ ...at, commandId: found.id, commandType: found.type, status: found.status });
      } else if (found?.kind === 'recovery' && (found.commandId || !found.executingDeviceId)) {
        results.queuedRecoveries.push({
          ...at, recoveryId: found.id, executingDeviceId: found.executingDeviceId, commandId: found.commandId,
          createdAt: found.createdAt.toISOString(),
        });
      } else {
        unsent.push({ deviceId, ...(found ? { recoveryId: found.id } : {}) });
      }
    }
    if (unsent.length === 0) continue;

    // The tick that planned the step stamped `authorizationCheckedAt`. Later ticks move it while a device
    // runs, so it does not count for a step whose stored command is gone from the table.
    const planned = outcomes.some((entry) => 'commandId' in entry) ? execution.startedAt : execution.authorizationCheckedAt;
    const since = Math.max(...sent.map((entry) => entry.createdAt.getTime()), 0)
      || (planned ?? execution.startedAt ?? execution.createdAt).getTime();
    if (now.getTime() - since < DR_EARLIER_DISPATCH_GRACE_MS) {
      mayStillSend = true;
      continue;
    }
    for (const { deviceId, recoveryId } of unsent) {
      if (recoveryId) {
        try {
          await cancelBareMetalRecovery({ recoveryId, orgId: execution.orgId, userId: null, reason: 'dispatch_interrupted' });
        } catch (error) {
          if (!(error instanceof BareMetalRecoveryError)) throw error; // else it has ended already
        }
      }
      results.failedDispatches.push({ groupId: group.id, groupName: group.name, deviceId, error: DR_DEVICE_NOT_SENT_MESSAGE });
    }
  }
  return mayStillSend;
}

/**
 * Gives the waiting restores and rebuilds of DR runs that have no deadline the
 * one they would get today. An earlier version wrote none, and it honours one
 * that is there: so the limit also holds while its API still serves devices, and
 * after a return to it. The organization goes with the deadline, because a
 * command that has a deadline and no organization is cancelled at delivery.
 */
export async function stampDrCommandDeadlines(): Promise<void> {
  const types = sql.join(DR_STEP_TYPES.map((type) => sql`${type.toLowerCase()}`), sql`, `);
  const stamp = (from: SQL, orgId: SQL, of: SQL) => db.execute(sql`
    UPDATE device_commands AS c
    SET deliver_by = (c.created_at AT TIME ZONE 'UTC') + make_interval(secs => ${DR_COMMAND_DELIVERY_MAX_MS / 1000}),
        submitted_org_id = coalesce(c.submitted_org_id, ${orgId})
    FROM ${from}
    WHERE c.status = 'pending' AND c.deliver_by IS NULL AND lower(btrim(c.type)) IN (${types}) AND ${of}`);
  await stamp(sql`dr_executions AS e`, sql`e.org_id`, sql`e.id::text = c.payload->>'drExecutionId'`);
  await stamp(sql`bare_metal_recoveries AS r`, sql`r.org_id`, sql`r.id::text = c.payload->>'recoveryId' AND r.dr_execution_id IS NOT NULL`);
}

/** The restore commands of one step of this run, newest first. */
async function sentCommands(execution: DrExecution, group: DrGroup) {
  const devices = group.devices ?? [];
  if (devices.length === 0) return [];
  const rows = await db.select({
    id: deviceCommands.id, deviceId: deviceCommands.deviceId, type: deviceCommands.type, status: deviceCommands.status,
    createdAt: deviceCommands.createdAt,
  }).from(deviceCommands).where(and(
    inArray(deviceCommands.deviceId, devices),
    gte(deviceCommands.createdAt, startOf(execution)),
    sql`${deviceCommands.payload}->>'drExecutionId' = ${execution.id}`,
    sql`${deviceCommands.payload}->>'drGroupId' = ${group.id}`,
  )).orderBy(desc(deviceCommands.createdAt));
  return rows.map((row) => ({ kind: 'command' as const, ...row }));
}

/** The recoveries of one step of this run, newest first, each with the rebuild command its host got. */
async function createdRecoveries(execution: DrExecution, group: DrGroup) {
  const rows = await db.select({
    id: bareMetalRecoveries.id, deviceId: bareMetalRecoveries.deviceId, status: bareMetalRecoveries.status,
    executingDeviceId: bareMetalRecoveries.executingDeviceId, createdAt: bareMetalRecoveries.createdAt,
  }).from(bareMetalRecoveries).where(and(
    eq(bareMetalRecoveries.drExecutionId, execution.id),
    eq(bareMetalRecoveries.drGroupId, group.id),
  )).orderBy(desc(bareMetalRecoveries.createdAt));
  const hosts = [...new Set(rows.map((row) => row.executingDeviceId).filter((id): id is string => id !== null))];
  const rebuilds = hosts.length === 0 ? [] : await db.select({
    id: deviceCommands.id, recoveryId: sql<string | null>`${deviceCommands.payload}->>'recoveryId'`,
  }).from(deviceCommands).where(and(
    inArray(deviceCommands.deviceId, hosts),
    gte(deviceCommands.createdAt, startOf(execution)),
    inArray(sql`${deviceCommands.payload}->>'recoveryId'`, rows.map((row) => row.id)),
  ));
  return rows.map((row) => ({
    kind: 'recovery' as const, ...row, commandId: rebuilds.find((rebuild) => rebuild.recoveryId === row.id)?.id ?? null,
  }));
}

/** The two clocks (this process, the database) may differ a little. */
const startOf = (execution: DrExecution): Date =>
  new Date(Math.min(execution.startedAt?.getTime() ?? Infinity, execution.createdAt.getTime()) - 5 * MINUTE_MS);

const minutes = (ms: number) => Math.round(ms / MINUTE_MS);

/** Why this run may not begin any more, or null. Only a run that has sent nothing is asked. */
export function drRunStartRefusal(execution: DrExecution, now: Date): string | null {
  const age = now.getTime() - (execution.startedAt ?? execution.createdAt).getTime();
  return execution.status === 'pending' && age > DR_RUN_START_MAX_AGE_MS
    ? `The run did not start within ${minutes(DR_RUN_START_MAX_AGE_MS)} minutes. Nothing was sent to a device. Start a new run.`
    : null;
}

/** Why the next step of a run may not begin any more, or null. */
export function drNextStepRefusal(
  next: DrGroup,
  groupResults: ReadonlyArray<{ name: string; completedAt: string | null }>,
  now: Date,
): string | null {
  // One group runs at a time, so the last one that ended is the one before this.
  const before = groupResults
    .filter((group) => group.completedAt)
    .sort((a, b) => Date.parse(b.completedAt!) - Date.parse(a.completedAt!))[0];
  if (!before) return null;
  return now.getTime() - Date.parse(before.completedAt!) > DR_NEXT_STEP_MAX_AGE_MS
    ? `Group ${next.name} was not started: group ${before.name} had ended more than ${minutes(DR_NEXT_STEP_MAX_AGE_MS)} minutes before. Check the devices, then restore the rest or start a new run.`
    : null;
}
