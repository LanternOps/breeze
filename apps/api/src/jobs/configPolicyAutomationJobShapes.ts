/**
 * #13838 (feature #13824 B1b, contract C10) — the queue jobs, BullMQ job ids
 * and occurrence keys of a configuration-policy automation item's runs.
 *
 * Occurrence keys: `<itemKey>:<triggerKey>:schedule:<slot>` and
 * `<itemKey>:<triggerKey>:event:<deviceId>:<eventId>`. The item key survives
 * the policy save that rewrites the automation rows; the trigger key tells two
 * triggers due in one minute apart. A not-run record appends `:not-run`.
 *
 * ROLLING-DEPLOY COMPATIBILITY, one release only. Remove with B3 (#13842), in
 * the release after the one that carries B1b: a replica still on v0.133.0
 * shares the automation queue during the deploy, and it
 *   - rejects a slot job with a field it does not know (its schema is
 *     `.strict()`, and a malformed job fails with no retry), and
 *   - refuses an execute job whose run's occurrence key does not start with
 *     `<automationId>:` (it returns `run_record_mismatch` and leaves the row).
 * So the item's LEGACY trigger (the one its legacy columns describe, the only
 * trigger v0.133.0 runs) keeps every v0.133.0 shape: its slot job carries no
 * `triggerKey` and has the v0.133.0 job id, its runs use the legacy occurrence
 * keys `<automationId>:schedule:<slot>` and `<automationId>:event:<deviceId>:<eventId>`,
 * and its execute jobs the v0.133.0 ids. Only triggers added after it use the
 * new shapes; a v0.133.0 replica never scans them, and their execute jobs are
 * the one shape it can still refuse during the window (see the PR body).
 * B3 drops the legacy shapes: every trigger then uses the new ones.
 */
import { isCronDue } from '../services/cronDue';
import type { ScheduledAutomationWithTarget } from '../services/featureConfigResolver';
import { scheduleIsEvaluable } from '../services/unevaluableScheduleReport';
import type { AutomationAssignmentLevel, AutomationQueueJobData } from './queueSchemas';

type TriggerConfigPolicyScheduleJobData = Extract<AutomationQueueJobData, { type: 'trigger-config-policy-schedule' }>;
type ConfigPolicyAssignmentTarget = { level: AutomationAssignmentLevel; targetId: string };

/** The item columns that name its legacy single trigger. */
interface LegacyTriggerColumns {
  id: string;
  itemKey: string;
  triggerType: string;
  cronExpression: string | null;
  timezone: string | null;
  eventType: string | null;
}

export function configPolicyScheduleOccurrence(itemKey: string, triggerKey: string, slotKey: string): string {
  return `${itemKey}:${triggerKey}:schedule:${slotKey}`;
}
export function configPolicyEventOccurrence(itemKey: string, triggerKey: string, deviceId: string, eventId: string): string {
  return `${itemKey}:${triggerKey}:event:${deviceId}:${eventId}`;
}
/** Compatibility (remove with B3, #13842): the keys v0.133.0 gives a run. */
export function legacyConfigPolicyScheduleOccurrence(automationId: string, slotKey: string): string {
  return `${automationId}:schedule:${slotKey}`;
}
export function legacyConfigPolicyEventOccurrence(automationId: string, deviceId: string, eventId: string): string {
  return `${automationId}:event:${deviceId}:${eventId}`;
}

/** `<itemKey>:<triggerKey>:schedule:<slot>` or `<automationId>:schedule:<slot>`, the slot as `YYYYMMDDHHmm` in UTC. */
const SCHEDULE_OCCURRENCE_RE = /^[^:]+(?::[^:]+)?:schedule:(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})$/;

/**
 * The time of the slot a schedule occurrence key names (either of the two
 * shapes above), or null for an event's key and for anything else. The quiet
 * period counts from it (services/automationQuietPeriod.ts).
 */
export function configPolicyOccurrenceSlotInstant(occurrenceKey: string): Date | null {
  const match = SCHEDULE_OCCURRENCE_RE.exec(occurrenceKey);
  if (!match) return null;
  const [year, month, day, hour, minute] = match.slice(1).map(Number) as [number, number, number, number, number];
  const at = new Date(Date.UTC(year, month - 1, day, hour, minute));
  // Date.UTC rolls an out-of-range field over; a real slot round-trips.
  const real = at.getUTCMonth() === month - 1 && at.getUTCDate() === day
    && at.getUTCHours() === hour && at.getUTCMinutes() === minute;
  return real ? at : null;
}

/** Whether an occurrence key is one of this item's: its own key's or (compatibility, remove with B3) the row's legacy key. */
export function isConfigPolicyOccurrenceOf(key: string, cpAutomation: { id: string; itemKey: string }): boolean {
  return key.startsWith(`${cpAutomation.itemKey}:`) || key.startsWith(`${cpAutomation.id}:`);
}

/**
 * Compatibility (remove with B3, #13842): whether a schedule trigger is the
 * one the item's legacy columns describe, which a v0.133.0 replica runs.
 */
export function isLegacyScheduleTrigger(
  automation: Pick<LegacyTriggerColumns, 'triggerType' | 'cronExpression' | 'timezone'>,
  trigger: { cron: string | null; timezone: string | null },
): boolean {
  return automation.triggerType === 'schedule'
    && automation.cronExpression !== null
    && trigger.cron === automation.cronExpression
    && (trigger.timezone || 'UTC') === (automation.timezone || 'UTC');
}

/** Compatibility (remove with B3, #13842): whether the item's legacy columns name this event trigger. */
export function isLegacyEventTrigger(
  automation: Pick<LegacyTriggerColumns, 'triggerType' | 'eventType'>,
  eventType: string,
): boolean {
  return automation.triggerType === 'event' && automation.eventType === eventType;
}

/**
 * The occurrence key of a slot run: a slot job without a trigger key (the
 * legacy trigger's, or one queued by v0.133.0) runs under the legacy key.
 */
export function configPolicySlotOccurrence(
  automation: Pick<LegacyTriggerColumns, 'id' | 'itemKey'>,
  triggerKey: string | undefined,
  slotKey: string,
): string {
  return triggerKey
    ? configPolicyScheduleOccurrence(automation.itemKey, triggerKey, slotKey)
    : legacyConfigPolicyScheduleOccurrence(automation.id, slotKey);
}

/** The execute job id of a slot run; v0.133.0's for a job without a trigger key. */
export function configPolicySlotRunJobId(
  automationId: string,
  triggerKey: string | undefined,
  policyId: string,
  slotKey: string,
): string {
  return triggerKey
    ? `cp-automation-run-${automationId}-${triggerKey}-${policyId}-${slotKey}`
    : `cp-automation-run-${automationId}-${policyId}-${slotKey}`;
}

/** The occurrence key of an event run: the legacy key for the item's legacy event trigger. */
export function configPolicyEventOccurrenceFor(
  automation: Pick<LegacyTriggerColumns, 'id' | 'itemKey' | 'triggerType' | 'eventType'>,
  triggerKey: string,
  eventType: string,
  deviceId: string,
  eventId: string,
): string {
  return isLegacyEventTrigger(automation, eventType)
    ? legacyConfigPolicyEventOccurrence(automation.id, deviceId, eventId)
    : configPolicyEventOccurrence(automation.itemKey, triggerKey, deviceId, eventId);
}

/** The execute job id of an event run; v0.133.0's for the item's legacy event trigger. */
export function configPolicyEventRunJobId(
  automation: Pick<LegacyTriggerColumns, 'id' | 'triggerType' | 'eventType'>,
  triggerKey: string,
  eventType: string,
  policyId: string,
  deviceId: string,
  eventId: string,
): string {
  return isLegacyEventTrigger(automation, eventType)
    ? `cp-automation-event-${automation.id}-${policyId}-${deviceId}-${eventId}`
    : `cp-automation-event-${automation.id}-${triggerKey}-${policyId}-${deviceId}-${eventId}`;
}

/** The four occurrence keys above. The last part is the slot, or the event's device and id. */
const OCCURRENCE_RE = /^([^:]+)(?::([^:]+))?:(schedule|event):(.+)$/;

/**
 * The execute job id the trigger stage gave the run of this occurrence, as the
 * two functions above build it. `automationId` is the item's row: a legacy key
 * names it itself. Null for a key of another shape.
 */
export function configPolicyRunJobIdOf(run: { occurrenceKey: string; automationId: string | null; policyId: string }): string | null {
  const match = OCCURRENCE_RE.exec(run.occurrenceKey);
  if (!match) return null;
  const [, owner, triggerKey, kind, rest] = match;
  const automationId = triggerKey ? run.automationId : owner!;
  if (!automationId) return null;
  return [kind === 'schedule' ? 'cp-automation-run' : 'cp-automation-event', automationId, ...(triggerKey ? [triggerKey] : []),
    run.policyId, ...rest!.split(':')].join('-');
}

export interface DueConfigPolicyScheduleDispatch {
  configPolicyAutomationId: string;
  configPolicyAutomationName: string;
  /** #13838 — the schedule trigger of the item this dispatch is for. */
  triggerKey: string;
  /**
   * Compatibility (remove with B3, #13842): this is the item's legacy trigger,
   * queued in the v0.133.0 shape (no trigger key, v0.133.0 job id).
   */
  legacyShape: boolean;
  assignmentTargets: ConfigPolicyAssignmentTarget[];
  policyId: string;
  policyName: string;
}

export function collectDueConfigPolicyScheduleDispatches(
  candidates: ScheduledAutomationWithTarget[],
  scanDate: Date,
): DueConfigPolicyScheduleDispatch[] {
  const grouped = new Map<
    string,
    DueConfigPolicyScheduleDispatch & { targetKeys: Set<string> }
  >();
  /** Per (automation, policy), the trigger sent in the legacy shape: at most one, since they would share its job id. */
  const legacyTriggerOf = new Map<string, string>();

  for (const candidate of candidates) {
    const { automation: cpAutomation, trigger } = candidate;

    if (!trigger.cron) {
      continue;
    }

    const timezone = trigger.timezone || 'UTC';
    if (!scheduleIsEvaluable({ kind: 'config_policy_automation', id: cpAutomation.id }, trigger.cron, timezone)) {
      continue;
    }

    if (!isCronDue(trigger.cron, timezone, scanDate)) {
      continue;
    }

    // Keyed on (automation, ASSIGNED policy), not the automation alone (#5080).
    // An inherited automation surfaces once per policy that effectively has it,
    // and each of those runs under its own policy's ownership — collapsing them
    // would run every child's devices under one arbitrary policy's org clamp.
    // And per schedule trigger of the item (#13838): each due trigger is its
    // own slot job.
    const groupKey = `${cpAutomation.id}:${trigger.key}:${candidate.policyId}`;
    let entry = grouped.get(groupKey);
    if (!entry) {
      const ownerKey = `${cpAutomation.id}:${candidate.policyId}`;
      let legacyShape = false;
      if (isLegacyScheduleTrigger(cpAutomation, trigger) && !legacyTriggerOf.has(ownerKey)) {
        legacyTriggerOf.set(ownerKey, trigger.key);
        legacyShape = true;
      }
      entry = {
        configPolicyAutomationId: cpAutomation.id,
        configPolicyAutomationName: cpAutomation.name,
        triggerKey: trigger.key,
        legacyShape,
        assignmentTargets: [],
        policyId: candidate.policyId,
        policyName: candidate.policyName,
        targetKeys: new Set<string>(),
      };
      grouped.set(groupKey, entry);
    }

    const targetKey = `${candidate.assignmentLevel}:${candidate.assignmentTargetId}`;
    if (!entry.targetKeys.has(targetKey)) {
      entry.targetKeys.add(targetKey);
      entry.assignmentTargets.push({
        level: candidate.assignmentLevel,
        targetId: candidate.assignmentTargetId,
      });
    }
  }

  return Array.from(grouped.values()).map(({ targetKeys: _targetKeys, ...dispatch }) => dispatch);
}

/**
 * The slot job the scan queues for a dispatch, and its BullMQ job id. The
 * assigned policy is part of the identity: without it the two children of one
 * inherited automation would share a job id and BullMQ would drop the second
 * dispatch of every tick (#5080). So is the trigger (#13838), except for the
 * legacy trigger's job, which keeps the v0.133.0 shape and id (see the header).
 */
export function configPolicyScheduleSlotJob(
  dispatch: DueConfigPolicyScheduleDispatch,
  slotKey: string,
  scanAt: string,
): { data: TriggerConfigPolicyScheduleJobData; jobId: string } {
  const data: TriggerConfigPolicyScheduleJobData = {
    type: 'trigger-config-policy-schedule',
    configPolicyAutomationId: dispatch.configPolicyAutomationId,
    configPolicyAutomationName: dispatch.configPolicyAutomationName,
    assignmentTargets: dispatch.assignmentTargets,
    policyId: dispatch.policyId,
    policyName: dispatch.policyName,
    configPolicyId: dispatch.policyId,
    ...(dispatch.legacyShape ? {} : { triggerKey: dispatch.triggerKey }),
    slotKey,
    scanAt,
  };
  const jobId = dispatch.legacyShape
    ? `cp-automation-schedule-${dispatch.configPolicyAutomationId}-${dispatch.policyId}-${slotKey}`
    : `cp-automation-schedule-${dispatch.configPolicyAutomationId}-${dispatch.triggerKey}-${dispatch.policyId}-${slotKey}`;
  return { data, jobId };
}
