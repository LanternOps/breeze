import { and, arrayOverlaps, desc, eq, gt, inArray, isNotNull, isNull, lt, ne, or, sql } from 'drizzle-orm';
import { db } from '../db';
import {
  automationRunDeviceResults,
  automationRuns,
  configPolicyAutomations,
  configPolicyAutomationTriggers,
} from '../db/schema';
import type { DbExecutor } from './monitors/monitorCompiler';
import { configPolicyOccurrenceSlotInstant } from '../jobs/configPolicyAutomationJobShapes';
import {
  AUTOMATION_LATEST_START_MINUTES,
  CONFIG_POLICY_RUN_CLAIM_WINDOW_SECONDS,
  runDevicesActedOn,
} from './automationRunExecutionClaim';
import { readItemTriggers, type ConfigPolicyTrigger, type StoredTriggerRow } from './configPolicyAutomationTriggers';

/**
 * #13838 (B1b, C10) — what the automation worker reads to run every trigger
 * of a configuration-policy automation item: each row's trigger list as read
 * (`readItemTriggers`: its trigger rows, else its legacy columns' single
 * trigger keyed by the item's own key, for an item saved by code that writes
 * no trigger rows), and whether an occurrence already has a run.
 *
 * Runs in the caller's DB context (the worker's system context).
 */

type AutomationRow = Pick<
  typeof configPolicyAutomations.$inferSelect,
  'id' | 'itemKey' | 'triggerType' | 'cronExpression' | 'timezone' | 'eventType'
>;

const ID_CHUNK = 1000;

/** Each row's trigger list, by automation row id. One read per 1,000 rows. */
export async function loadItemTriggers(
  automations: readonly AutomationRow[],
  executor: DbExecutor = db,
): Promise<Map<string, ConfigPolicyTrigger[]>> {
  const ids = [...new Set(automations.map((automation) => automation.id))];
  const stored = new Map<string, StoredTriggerRow[]>();
  for (let start = 0; start < ids.length; start += ID_CHUNK) {
    const chunk = ids.slice(start, start + ID_CHUNK);
    const rows = await executor
      .select({
        automationId: configPolicyAutomationTriggers.automationId,
        triggerKey: configPolicyAutomationTriggers.triggerKey,
        kind: configPolicyAutomationTriggers.kind,
        cronExpression: configPolicyAutomationTriggers.cronExpression,
        timezone: configPolicyAutomationTriggers.timezone,
        eventType: configPolicyAutomationTriggers.eventType,
        sortOrder: configPolicyAutomationTriggers.sortOrder,
      })
      .from(configPolicyAutomationTriggers)
      .where(inArray(configPolicyAutomationTriggers.automationId, chunk));
    for (const { automationId, ...row } of rows) {
      const list = stored.get(automationId) ?? [];
      list.push(row);
      stored.set(automationId, list);
    }
  }
  const out = new Map<string, ConfigPolicyTrigger[]>();
  for (const automation of automations) {
    out.set(automation.id, readItemTriggers(stored.get(automation.id) ?? [], {
      triggerType: automation.triggerType,
      cronExpression: automation.cronExpression,
      timezone: automation.timezone,
      eventType: automation.eventType,
    }, automation.itemKey));
  }
  return out;
}

/** One row's trigger list. */
export async function loadItemTriggerList(
  automation: AutomationRow,
  executor: DbExecutor = db,
): Promise<ConfigPolicyTrigger[]> {
  return (await loadItemTriggers([automation], executor)).get(automation.id) ?? [];
}

/**
 * The trigger a slot job queued before #13838 names: such a job carries no
 * trigger key, and the code that queued it ran the item's legacy columns. It
 * is the schedule trigger of the list with the legacy schedule, else the
 * first schedule trigger, else (no schedule in the list) none. The legacy
 * columns describe the list's first trigger on every save since #13837.
 */
export function legacyScheduleTrigger(
  automation: Pick<AutomationRow, 'cronExpression' | 'timezone'>,
  triggers: readonly ConfigPolicyTrigger[],
): Extract<ConfigPolicyTrigger, { kind: 'schedule' }> | null {
  const schedules = triggers.filter((trigger): trigger is Extract<ConfigPolicyTrigger, { kind: 'schedule' }> => trigger.kind === 'schedule');
  return schedules.find((trigger) => trigger.cron === automation.cronExpression
    && trigger.timezone === (automation.timezone || 'UTC')) ?? schedules[0] ?? null;
}

/** Whether the policy already has a run recorded under this occurrence key (a real run, not a not-run record). */
export async function configPolicyOccurrenceRecorded(
  configPolicyId: string,
  occurrence: string,
  executor: DbExecutor = db,
): Promise<boolean> {
  const [row] = await executor
    .select({ id: automationRuns.id })
    .from(automationRuns)
    .where(and(
      isNull(automationRuns.automationId),
      eq(automationRuns.configPolicyId, configPolicyId),
      eq(automationRuns.occurrenceKey, occurrence),
    ))
    .limit(1);
  return Boolean(row);
}

/**
 * The run recorded under this occurrence key (a real run, not a not-run
 * record), with whether an execute job has claimed it; null when none.
 */
export async function configPolicyOccurrenceRun(
  configPolicyId: string,
  occurrence: string,
  executor: DbExecutor = db,
): Promise<{ id: string; status: string; executionClaimed: boolean } | null> {
  const [row] = await executor
    .select({ id: automationRuns.id, status: automationRuns.status, executionClaimedAt: automationRuns.executionClaimedAt })
    .from(automationRuns)
    .where(and(
      isNull(automationRuns.automationId),
      eq(automationRuns.configPolicyId, configPolicyId),
      eq(automationRuns.occurrenceKey, occurrence),
    ))
    .limit(1);
  return row ? { id: row.id, status: row.status, executionClaimed: row.executionClaimedAt !== null } : null;
}

/** Above this many devices they are matched here, not in SQL, so a fleet-sized claim adds no query parameters. */
const DEVICE_FILTER_LIMIT = 100;

/**
 * For the quiet period (automationQuietPeriod.ts): of `deviceIds`, those
 * another run of this item under this policy has, with that run's id. The run
 * rows answer it, so it holds when the quiet-period key is gone.
 *
 *  - A run an execute job is really executing holds its devices until it ends:
 *    `running` and claimed (`claimConfigPolicyRunExecution`) within the claim
 *    window (CONFIG_POLICY_RUN_CLAIM_WINDOW_SECONDS, the window in which that
 *    job may still resume it).
 *  - A run that was triggered less than the quiet period away holds them for
 *    that period, once a job claimed it.
 *  - So does a run no job has claimed yet, while it can still start: its job
 *    may do that until AUTOMATION_LATEST_START_MINUTES. One without a job is
 *    closed by the run sweep before, and holds nothing from then on.
 *  - A finished run holds only the devices it sent something to. One that was
 *    closed before that holds none, and no run holds a device it left out (in
 *    a maintenance window, moved away).
 *
 * The run that owns this occurrence (`excludeOccurrenceKey`, whatever its id,
 * as an older replica gives a row a random id) and the claiming run's own id
 * are never counted: a run is not covered by itself.
 */
export async function itemRunsHolding(
  input: {
    configPolicyId: string;
    itemKey: string;
    excludeRunId: string;
    excludeOccurrenceKey: string;
    deviceIds: readonly string[];
    /** When the claiming run was triggered. */
    at: Date;
    quietMs: number;
    /** How long after its slot a run may still be recorded. */
    lateMs: number;
  },
  executor: DbExecutor = db,
): Promise<Map<string, string>> {
  if (input.deviceIds.length === 0) return new Map();
  const wanted = new Set(input.deviceIds.map((id) => id.toLowerCase()));
  const ofItem = and(
    isNull(automationRuns.automationId),
    eq(automationRuns.configPolicyId, input.configPolicyId),
    eq(automationRuns.configItemKey, input.itemKey),
    ne(automationRuns.id, input.excludeRunId),
    sql`${automationRuns.occurrenceKey} IS DISTINCT FROM ${input.excludeOccurrenceKey}`,
    wanted.size <= DEVICE_FILTER_LIMIT ? arrayOverlaps(automationRuns.targetDeviceIds, [...wanted]) : undefined,
  );

  const executing = await executor
    .select({ id: automationRuns.id, status: automationRuns.status, targetDeviceIds: automationRuns.targetDeviceIds })
    .from(automationRuns)
    .where(and(
      ofItem,
      eq(automationRuns.status, 'running'),
      isNotNull(automationRuns.executionClaimedAt),
      sql`${automationRuns.executionClaimedAt} > now() - make_interval(secs => ${CONFIG_POLICY_RUN_CLAIM_WINDOW_SECONDS})`,
    ));

  const recent = await executor
    .select({
      id: automationRuns.id,
      status: automationRuns.status,
      targetDeviceIds: automationRuns.targetDeviceIds,
      occurrenceKey: automationRuns.occurrenceKey,
      startedAt: automationRuns.startedAt,
      executionClaimedAt: automationRuns.executionClaimedAt,
    })
    .from(automationRuns)
    .where(and(
      ofItem,
      gt(automationRuns.startedAt, new Date(input.at.getTime() - input.quietMs)),
      lt(automationRuns.startedAt, new Date(input.at.getTime() + input.quietMs + input.lateMs)),
      or(
        isNotNull(automationRuns.executionClaimedAt),
        and(
          eq(automationRuns.status, 'running'),
          sql`${automationRuns.createdAt} > now() - ${AUTOMATION_LATEST_START_MINUTES} * interval '1 minute'`,
        ),
      ),
    ))
    .orderBy(desc(automationRuns.startedAt));
  const inPeriod = recent.filter((run) => {
    // A slot counts from its own time, an event from when it was processed.
    const triggeredAt = configPolicyOccurrenceSlotInstant(run.occurrenceKey ?? '')?.getTime()
      ?? Math.min(run.startedAt.getTime(), run.executionClaimedAt?.getTime() ?? Infinity);
    return Math.abs(input.at.getTime() - triggeredAt) < input.quietMs;
  });

  const runs = [...executing, ...inPeriod];
  if (runs.length === 0) return new Map();
  const runIds = runs.map((run) => run.id);
  const actedOn = await runDevicesActedOn(executor, runIds);
  const ended = await devicesEndedInRuns(executor, runIds);
  const held = new Map<string, string>();
  for (const run of runs) {
    for (const id of run.targetDeviceIds ?? []) {
      const deviceId = id.toLowerCase();
      if (!wanted.has(deviceId) || held.has(deviceId)) continue;
      const pair = `${run.id}|${deviceId}`;
      if (actedOn.has(pair) || (run.status === 'running' && !ended.has(pair))) held.set(deviceId, run.id);
    }
  }
  return new Map([...input.deviceIds].flatMap((id) => (held.has(id.toLowerCase()) ? [[id, held.get(id.toLowerCase())!]] : [])));
}

/** Of these runs, as `<run id>|<device id>`: the devices that already ended without success. */
async function devicesEndedInRuns(executor: DbExecutor, runIds: readonly string[]): Promise<Set<string>> {
  const rows = await executor
    .select({ runId: automationRunDeviceResults.runId, deviceId: automationRunDeviceResults.deviceId })
    .from(automationRunDeviceResults)
    .where(and(
      inArray(automationRunDeviceResults.runId, [...runIds]),
      inArray(automationRunDeviceResults.status, ['skipped', 'failed', 'cancelled']),
    ));
  return new Set(rows.map((row) => `${row.runId}|${row.deviceId}`));
}
