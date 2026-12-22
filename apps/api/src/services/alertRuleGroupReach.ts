/**
 * Whether an automation started by an alert may act on the alert's device,
 * judged by how the alert's rule reached the device (#13824 A3d).
 *
 * Detection reads a group's stored members (`alertService.getApplicableRules`,
 * a detection path): a rule that targets a group evaluates every stored
 * member, and a monitor attached through a configuration policy assigned to a
 * group evaluates every stored member of it. Acting on the device is decided
 * by the group's execution members instead: an ordinary group's stored
 * members, a reviewed group's admitted devices, no device of a refused group.
 *
 *  - Rule target `group`: the device acts only when it executes in that group.
 *  - Rule target `monitor`: when the monitor applies to the device only
 *    through a group it does not execute in (it applies with every group
 *    assignment counted, and not with a `device_group` assignment counted only
 *    where the device executes in the group, the rule acting monitors
 *    follow), the device does not act.
 *  - Any other rule target (organization, site, device, all), an alert with
 *    no rule, or an event that names no alert of this device: unchanged.
 *
 * Entry points that consume alert events (each calls this once per event and
 * device): a standalone automation's event admission
 * (`jobs/automationWorker.ts` `admitTriggerEvent`, including automations an
 * AI agent or a monitor manages), a configuration policy's event automations
 * (`queueEventTriggers`), and event flows (`services/flows/eventTrigger.ts`).
 * The other consumers of alert events run nothing on the device through the
 * rule: notifications, outbound webhooks and PSA tickets report the alert;
 * AI alert verdicts and fix-memory research run read-only tool sets, and fix
 * memory attaches suggestions; Wisp acts within its grant's organization,
 * whatever rule raised the alert.
 * Runs in the caller's DB context; the callers run in system context.
 */
import { and, eq } from 'drizzle-orm';
import { db } from '../db';
import { alertRules, alerts } from '../db/schema';
import { executionGroupsForDevice } from './executionGroupMembers';
import { resolveMonitorsForDevice } from './monitors/monitorResolver';

/** The skip reason an automation records when the device is not one the alert's rule acts on. */
export const ALERT_RULE_GROUP_SKIP_REASON = 'event_device_outside_alert_rule_group';

export type AlertRuleGroupReach =
  | { acts: true }
  | {
      acts: false;
      ruleId: string;
      /** The rule's group, or null for a monitor reached through a group. */
      groupId: string | null;
      /**
       * `not_admitted`: a reviewed group the device waits to be admitted to;
       * `refused`: a group that executes on no device; `not_member`: the device
       * is not one of the group's execution members otherwise, or (a monitor)
       * the monitor does not apply to it through the groups it executes in.
       */
      why: 'not_admitted' | 'refused' | 'not_member';
    };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * How the rule of alert `alertId` (an alert of `deviceId`) reached the device,
 * and whether an automation that alert started may act on the device.
 */
export async function alertRuleGroupReach(alertId: unknown, deviceId: string): Promise<AlertRuleGroupReach> {
  // An event that names no alert of this device, or an alert with no rule
  // (the rule was deleted since: `alerts.rule_id` is set to null), gives no
  // rule to judge: the automation is admitted as before.
  if (typeof alertId !== 'string' || !UUID.test(alertId)) return { acts: true };
  const [rule] = await db
    .select({ id: alertRules.id, targetType: alertRules.targetType, targetId: alertRules.targetId })
    .from(alerts)
    .innerJoin(alertRules, eq(alertRules.id, alerts.ruleId))
    .where(and(eq(alerts.id, alertId), eq(alerts.deviceId, deviceId)))
    .limit(1);
  if (!rule) return { acts: true };

  if (rule.targetType === 'group') {
    const groups = await executionGroupsForDevice(deviceId, { scope: 'device', candidateGroupIds: [rule.targetId] });
    const isGroup = (id: string) => id.toLowerCase() === rule.targetId.toLowerCase();
    if (groups.executionGroupIds.some(isGroup)) return { acts: true };
    const why = groups.notAdmittedGroupIds.some(isGroup) ? 'not_admitted'
      : groups.refusedGroups.some((group) => isGroup(group.id)) ? 'refused'
        : 'not_member';
    return { acts: false, ruleId: rule.id, groupId: rule.targetId, why };
  }

  if (rule.targetType === 'monitor') {
    const appliesWhen = async (everyMonitorActs: boolean) => {
      const resolution = await resolveMonitorsForDevice(deviceId, db, undefined, { everyMonitorActs });
      return resolution.kind === 'resolved'
        && resolution.monitors.some((m) => m.monitorId.toLowerCase() === rule.targetId.toLowerCase() && m.enabled);
    };
    // Through the groups the device executes in (and every other level): acts.
    if (await appliesWhen(true)) return { acts: true };
    // Reaches the device only through a group it does not execute in: skipped.
    // A monitor that no longer applies to the device at all (detached or
    // disabled since the alert) is left as before.
    if (await appliesWhen(false)) return { acts: false, ruleId: rule.id, groupId: null, why: 'not_member' };
  }

  return { acts: true };
}
