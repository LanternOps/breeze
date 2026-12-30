import { createHash } from 'node:crypto';
import { and, eq, inArray, isNotNull, sql } from 'drizzle-orm';
import { db, assertInTransaction } from '../../db';
import { publishEvent } from '../eventBus';
import { alertNotifications, alerts, notificationChannels, userNotifications } from '../../db/schema';
import { inSeconds, isTooLateFor, SEND_GRACE_SECONDS } from '../alertNotices/marks';
import type { EscalationStep } from './escalationSteps';
import { partnerIdForOrg, type DbExecutor } from './railOwnership';
import { DeliveryWriteError, type RoutingOwner } from './routingRuleWrites';

export interface UserEscalationJob {
  type: 'escalation-user'; alertId: string; userId: string; escalationStep: number;
  /** When the step was due. Absent on jobs of earlier versions; the worker then takes it from the job. */
  dueAt?: string;
}
/**
 * One job per escalation OCCURRENCE (#10565), enqueued beside that occurrence's
 * channel `send` and `escalation-user` jobs with the same delay. It is the only
 * producer of `alert.escalated`, so a step that pages several channels and
 * users still publishes one event.
 */
export interface EscalationEventJob {
  type: 'escalation-event'; alertId: string; escalationStep: number; escalationPolicyId: string;
  /** As `UserEscalationJob.dueAt`. */
  dueAt?: string;
  /** When the step after this one is due; null for the last one. Absent on jobs of earlier versions. */
  nextDueAt?: string | null;
  /** Who this step tells. Absent on jobs of earlier versions. */
  channelIds?: string[];
  userIds?: string[];
}
export function escalationOccurrences(steps: EscalationStep[], originalIndexes?: number[], alertId?: string) {
  const occurrences: Array<Pick<EscalationStep, 'channelIds' | 'userIds'> & { escalationStep: number; delayMs: number }> = [];
  for (const [index, step] of steps.entries()) {
    for (let repeat = 0; repeat <= (step.renotify?.maxTimes ?? 0); repeat++) {
      if (occurrences.length === 50) {
        console.warn(`[NotificationDispatcher] Clamping escalation for alert ${alertId ?? 'unknown'} to 50 occurrences`);
        return occurrences;
      }
      occurrences.push({
        channelIds: step.channelIds, userIds: step.userIds,
        escalationStep: repeat * 10 + (originalIndexes?.[index] ?? index) + 1,
        delayMs: (step.delayMinutes + repeat * (step.renotify?.everyMinutes ?? 0)) * 60000,
      });
    }
  }
  return occurrences;
}
export interface EscalationUserOptions { includePartnerUsers?: boolean }

export async function listEscalationUsers(
  owner: RoutingOwner, executor: DbExecutor = db, { includePartnerUsers = true }: EscalationUserOptions = {},
): Promise<Array<{ id: string; name: string }>> {
  const partner = owner.orgId ? await partnerIdForOrg(owner.orgId, executor) : owner.partnerId;
  const rows = await executor.execute<{ id: string; name: string }>(sql`
    SELECT DISTINCT u.id, u.name FROM users u WHERE u.status = 'active' AND (
      (${owner.orgId}::uuid IS NOT NULL AND EXISTS (
        SELECT 1 FROM organization_users ou WHERE ou.user_id = u.id AND ou.org_id = ${owner.orgId}::uuid
          AND ou.site_ids IS NULL AND ou.device_group_ids IS NULL
      )) ${includePartnerUsers ? sql`OR EXISTS (
        SELECT 1 FROM partner_users pu WHERE pu.user_id = u.id AND pu.partner_id = ${partner}::uuid
          ${owner.orgId ? sql`AND (pu.org_access = 'all'
            OR (pu.org_access = 'selected' AND ${owner.orgId}::uuid = ANY(pu.org_ids)))` : sql``}
      )` : sql``}) ORDER BY u.name, u.id
  `);
  return Array.from(rows);
}
export async function validateEscalationUsers(
  steps: EscalationStep[], owner: RoutingOwner, executor: DbExecutor = db, options: EscalationUserOptions = {},
) {
  const requested = [...new Set(steps.flatMap(step => step.userIds))];
  if (!requested.length) return;
  const available = new Set((await listEscalationUsers(owner, executor, options)).map(user => user.id));
  if (requested.some(id => !available.has(id))) throw new DeliveryWriteError(400, 'Escalation users are not available to this owner');
}
export async function processUserEscalation(data: UserEscalationJob, executor: DbExecutor = db): Promise<void> {
  assertInTransaction('processUserEscalation');
  const [alert] = await executor.select().from(alerts).where(eq(alerts.id, data.alertId)).limit(1).for('update');
  if (!alert || alert.status !== 'active') {
    console.log(
      `[NotificationDispatcher] Skipping escalation step ${data.escalationStep} for alert ${data.alertId} `
      + `user ${data.userId} — ${alert ? `status is '${alert.status}', not 'active'` : 'alert not found'}`
    );
    return;
  }
  if (isTooLateFor(data.dueAt)) {
    console.log(`[NotificationDispatcher] Skipping escalation step ${data.escalationStep} for alert ${data.alertId} user ${data.userId} — more than an hour late`);
    return;
  }
  const eligible = await listEscalationUsers({ orgId: alert.orgId, partnerId: null }, executor);
  if (!eligible.some(user => user.id === data.userId)) {
    console.log(
      `[NotificationDispatcher] Skipping escalation step ${data.escalationStep} for alert ${data.alertId} `
      + `user ${data.userId} — user is not eligible`
    );
    return;
  }
  await executor.insert(userNotifications).values({
    userId: data.userId, orgId: alert.orgId, type: 'alert', priority: 'urgent',
    title: alert.title, message: alert.message, link: `/alerts/${alert.id}`,
    metadata: { alertId: alert.id, escalationStep: data.escalationStep }, read: false,
    dedupeKey: `escalation:${alert.id}:${data.escalationStep}:${data.userId}`,
  }).onConflictDoNothing();
}

/**
 * Stable event id for one (alert, escalation occurrence), shaped as a v5-style
 * UUID so the event bus accepts it. A BullMQ retry after a partial publish
 * reuses it, and webhook delivery dedupes on (webhook_id, event_id).
 */
export function escalationEventId(alertId: string, escalationStep: number): string {
  const h = createHash('sha1').update(`alert-escalated:${alertId}:${escalationStep}`).digest();
  h[6] = ((h[6] ?? 0) & 0x0f) | 0x50;
  h[8] = ((h[8] ?? 0) & 0x3f) | 0x80;
  const x = h.subarray(0, 16).toString('hex');
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20, 32)}`;
}

/**
 * Publish `alert.escalated` when an escalation occurrence fires. Same status
 * guard as the occurrence's sends (`processSendNotification`,
 * `processUserEscalation`): only an alert that is still `active` escalates.
 * Nothing is written, so there is no commit to wait for; a publish failure
 * throws so BullMQ retries the job under the same event id.
 *
 * `escalationStep` is the occurrence id: policy step position (1-10) plus 10
 * per renotify repeat. `policyStep` and `repeat` spell it out for consumers.
 *
 * Returns whether the step fired; `runEscalationEvent` then settles it.
 */
export async function processEscalationEvent(data: EscalationEventJob, executor: DbExecutor = db): Promise<boolean> {
  const [alert] = await executor
    .select({ id: alerts.id, orgId: alerts.orgId, ruleId: alerts.ruleId, deviceId: alerts.deviceId, status: alerts.status })
    .from(alerts).where(eq(alerts.id, data.alertId)).limit(1);
  if (!alert || alert.status !== 'active') {
    console.log(
      `[NotificationDispatcher] Skipping alert.escalated for alert ${data.alertId} step ${data.escalationStep} — `
      + `${alert ? `status is '${alert.status}', not 'active'` : 'alert not found'}`
    );
    // Snoozed: later steps can still fire. Anything else has ended.
    if (alert) await moveNoticeCheck(alert.id, alert.status === 'suppressed' ? data : { nextDueAt: null }, executor);
    return false;
  }
  if (isTooLateFor(data.dueAt)) {
    console.log(`[NotificationDispatcher] Skipping alert.escalated for alert ${data.alertId} step ${data.escalationStep} — more than an hour late`);
    await moveNoticeCheck(alert.id, data, executor);
    return false;
  }
  await publishEvent(
    'alert.escalated',
    alert.orgId,
    {
      alertId: alert.id,
      ruleId: alert.ruleId,
      deviceId: alert.deviceId,
      escalationPolicyId: data.escalationPolicyId,
      escalationStep: data.escalationStep,
      policyStep: ((data.escalationStep - 1) % 10) + 1,
      // Quoted on purpose: this is the webhook payload's renotify round, not a BullMQ
      // `repeat` option; the scheduleRegistry contract scans identifier-named `repeat` keys.
      'repeat': Math.floor((data.escalationStep - 1) / 10),
    },
    'notification-dispatcher',
    { eventId: escalationEventId(alert.id, data.escalationStep) }
  );
  return true;
}

type InContext = <T>(fn: () => Promise<T>) => Promise<T>;

/**
 * The `escalation-event` job: publish the event, then write down what the step
 * owes, for the regular pass (services/alertNotices): one open
 * `alert_notifications` row for each channel, so that a send job that is lost is
 * found; the inbox notices of its users; and the alert's next check, at the step
 * after this one. Until then the pass takes the step for not fired and repeats it.
 *
 * Call it without a DB context. Each part has its own transaction: the step's send
 * jobs run at the same time and lock the same rows in another order.
 */
export async function runEscalationEvent(data: EscalationEventJob, inContext: InContext): Promise<boolean> {
  if (!(await inContext(() => processEscalationEvent(data)))) return false;
  const { alertId, escalationStep, channelIds = [], userIds = [] } = data;
  if (channelIds.length > 0) {
    await inContext(async () => {
      // A channel can have been removed since the step was planned.
      const channels = await db.select({ channelId: notificationChannels.id }).from(notificationChannels)
        .where(inArray(notificationChannels.id, channelIds));
      if (channels.length === 0) return;
      await db.insert(alertNotifications).values(channels.map(({ channelId }) => ({
        alertId, channelId, escalationStep, status: 'pending', dueAt: inSeconds(SEND_GRACE_SECONDS),
      }))).onConflictDoNothing({ target: [alertNotifications.alertId, alertNotifications.channelId, alertNotifications.escalationStep] });
    });
  }
  for (const userId of userIds) {
    await inContext(() => processUserEscalation({ type: 'escalation-user', alertId, userId, escalationStep, dueAt: data.dueAt }));
  }
  await inContext(() => moveNoticeCheck(alertId, data, db));
  return true;
}

/** A check that was planned for a step is that much off at most: it is rounded, and counts from another clock. */
const CHECK_TOLERANCE_SECONDS = 30;

/**
 * Only forward, because the jobs of two steps can end in either order. Only when the
 * first notices were prepared: before that the mark is about them. And not when the
 * check is earlier than the one of this step (`dueAt`): then it is about a step before
 * it that has not fired, and the pass has to find that one first.
 */
async function moveNoticeCheck(
  alertId: string, { dueAt, nextDueAt }: Pick<EscalationEventJob, 'dueAt' | 'nextDueAt'>, executor: DbExecutor,
): Promise<void> {
  if (nextDueAt === undefined) return;
  await executor.update(alerts).set({
    noticesDueAt: nextDueAt === null ? null
      : sql`greatest(${alerts.noticesDueAt}, ${nextDueAt}::timestamptz + ${SEND_GRACE_SECONDS}::int * interval '1 second')`,
  }).where(and(
    eq(alerts.id, alertId), isNotNull(alerts.noticesDueAt), isNotNull(alerts.notifiedAt),
    dueAt === undefined ? undefined
      : sql`${alerts.noticesDueAt} >= ${dueAt}::timestamptz + ${SEND_GRACE_SECONDS - CHECK_TOLERANCE_SECONDS}::int * interval '1 second'`,
  ));
}
