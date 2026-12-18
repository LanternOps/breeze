import { and, eq, inArray, isNotNull, isNull, ne, sql } from 'drizzle-orm';
import { db } from '../db';
import { automationRuns, configPolicyAutomations, configPolicyAutomationTriggers } from '../db/schema';
import type { DbExecutor } from './monitors/monitorCompiler';
import { CONFIG_POLICY_RUN_CLAIM_WINDOW_SECONDS } from './automationRunExecutionClaim';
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

/**
 * For the quiet period (automationQuietPeriod.ts): of `deviceIds`, those a
 * run of this item under this policy is really executing, with that run's id.
 *
 * A run holds its devices only while it is `running` AND an execute job
 * claimed it (`claimConfigPolicyRunExecution`) within the claim window
 * (CONFIG_POLICY_RUN_CLAIM_WINDOW_SECONDS, the window in which that job may
 * still resume it). A row nobody executes (its execute job was never queued,
 * was refused, or a replica died before queueing it) holds nothing: before a
 * job claims it, the quiet-period key is what covers its devices. The run
 * that owns this occurrence (`excludeOccurrenceKey`, whatever its id, as an
 * older replica gives a row a random id) and the claiming run's own id are
 * never counted: a run is not covered by itself.
 */
export async function runningItemRunsHolding(
  input: {
    configPolicyId: string;
    itemKey: string;
    excludeRunId: string;
    excludeOccurrenceKey: string;
    deviceIds: readonly string[];
  },
  executor: DbExecutor = db,
): Promise<Map<string, string>> {
  const held = new Map<string, string>();
  if (input.deviceIds.length === 0) return held;
  const wanted = new Set(input.deviceIds.map((id) => id.toLowerCase()));
  const rows = await executor
    .select({ id: automationRuns.id, targetDeviceIds: automationRuns.targetDeviceIds })
    .from(automationRuns)
    .where(and(
      isNull(automationRuns.automationId),
      eq(automationRuns.configPolicyId, input.configPolicyId),
      eq(automationRuns.configItemKey, input.itemKey),
      eq(automationRuns.status, 'running'),
      ne(automationRuns.id, input.excludeRunId),
      sql`${automationRuns.occurrenceKey} IS DISTINCT FROM ${input.excludeOccurrenceKey}`,
      isNotNull(automationRuns.executionClaimedAt),
      sql`${automationRuns.executionClaimedAt} > now() - make_interval(secs => ${CONFIG_POLICY_RUN_CLAIM_WINDOW_SECONDS})`,
    ));
  // An item has few running runs at a time; their device lists are matched
  // here rather than in SQL, so a fleet-sized claim adds no query parameters.
  for (const row of rows) {
    for (const id of row.targetDeviceIds ?? []) {
      const deviceId = id.toLowerCase();
      if (wanted.has(deviceId) && !held.has(deviceId)) held.set(deviceId, row.id);
    }
  }
  return new Map([...input.deviceIds].flatMap((id) => (held.has(id.toLowerCase()) ? [[id, held.get(id.toLowerCase())!]] : [])));
}
