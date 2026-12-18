import { and, eq, inArray, isNull } from 'drizzle-orm';
import { db } from '../db';
import { automationRuns, configPolicyAutomations, configPolicyAutomationTriggers } from '../db/schema';
import type { DbExecutor } from './monitors/monitorCompiler';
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
