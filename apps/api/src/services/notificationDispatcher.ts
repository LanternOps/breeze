/**
 * Notification Dispatcher
 *
 * Orchestrates sending notifications through various channels when alerts trigger.
 * Handles channel routing, escalation policies, and delivery tracking.
 */

import { Queue, Worker, Job, UnrecoverableError } from 'bullmq';
import * as dbModule from '../db';
import {
  alerts,
  alertRules,
  notificationChannels,
  notificationChannelConfigs,
  alertNotifications,
  escalationPolicies,
  devices,
  organizations,
  partners
} from '../db/schema';
import { getNotificationChannelWithConfig, type NotificationChannelWithConfig } from './notificationChannelConfig';
import { eq, and, ne, inArray, isNull, isNotNull, or, gt, sql, type SQL } from 'drizzle-orm';
import { getRedis, getBullMQConnection, isRedisAvailable } from './redis';
import { rateLimiter } from './rate-limit';
import { checkNotificationThrottle } from './notificationThrottle';
import { createAuditLogAsync } from './auditService';
import { interpolateTemplate } from './alertConditions';
import {
  sendEmailNotification,
  getEmailRecipients,
  sendWebhookNotification,
  sendInAppNotification,
  sendPagerDutyNotification,
  sendPushoverNotification,
  webhookTotalAttempts,
  type WebhookConfig,
  type PagerDutyConfig,
  type PushoverConfig,
  type AlertSeverity
} from './notificationSenders';
import { sendSmsNotification, type SendResult, type SmsChannelConfig } from './notificationSenders/smsSender';
import type { BreezeEvent } from './eventBus';
import { decryptNotificationChannelConfig } from './notificationChannelSecrets';
import { applyPartnerPushoverDefaults, readPartnerPushoverDefaults } from './partnerPushoverDefaults';
import { attachWorkerObservability } from '../jobs/workerObservability';
import { escalationStepSchema, type EscalationStep } from './delivery/escalationSteps';
import {
  escalationOccurrences, listEscalationUsers, processUserEscalation, runEscalationEvent,
  type EscalationEventJob, type UserEscalationJob,
} from './delivery/escalationExecution';
import { resolveDelivery } from './delivery/resolveDelivery';
import { alertOwnerKey } from './alertOwner';
import { enrichAlertSubjects } from './alertSubject';
import type { AlertSubject } from '@breeze/shared';
import { alertOwningSiteId } from './alertOwnership';
import { partnerIdForOrg, railOwnershipCondition } from './delivery/railOwnership';
import { inSeconds, isClosedByPass, isOlderThan, isSnoozedForATime, isTooLateFor, NOT_SENT_IN_TIME, notClosedByPass, notSentBecause, NOTICE_GRACE_SECONDS, NOTICE_MAX_AGE_MS, SEND_GRACE_SECONDS } from './alertNotices/marks';
import { inSuppressingMaintenance } from './alertNotices/maintenance';

const { db } = dbModule;

const DEFAULT_NOTIFICATION_RETRIES = 2;

/** Configured retry count excludes the initial attempt; BullMQ uses totals. */
export function notificationJobAttempts(type: string, config: unknown): number {
  if (type !== 'webhook') return DEFAULT_NOTIFICATION_RETRIES + 1;
  return webhookTotalAttempts(config);
}
const runWithSystemDbAccess = async <T>(fn: () => Promise<T>): Promise<T> => {
  const withSystem = dbModule.withSystemDbAccessContext;
  return typeof withSystem === 'function' ? withSystem(fn) : fn();
};

// Queue name
const NOTIFICATION_QUEUE = 'alert-notifications';

// Singleton queue instance
let notificationQueue: Queue | null = null;

/**
 * Get or create the notification queue
 */
export function getNotificationQueue(): Queue {
  if (!notificationQueue) {
    notificationQueue = new Queue(NOTIFICATION_QUEUE, {
      connection: getBullMQConnection()
    });
  }
  return notificationQueue;
}

// Job data types
export interface SendNotificationJobData {
  type: 'send';
  alertId: string;
  channelId: string;
  escalationStep?: number;
  /** SMS numbers an earlier attempt of this job already texted; retries skip them. */
  deliveredPhoneNumbers?: string[];
  /** When the escalation step was due. Absent on jobs of earlier versions; the worker then takes it from the job. */
  dueAt?: string;
}

export interface ProcessAlertJobData {
  /**
   * `recover-alert` is queued by the regular pass (services/alertNotices/recovery.ts),
   * not by the alert's event: only what has not gone out yet, and only while the
   * alert is still `active`. It is a type of its own so that a worker of an earlier
   * version refuses it instead of sending everything.
   */
  type: 'process-alert' | 'recover-alert';
  alertId: string;
}

/** Which try of a job this is, so that the last one settles its row. */
export interface SendAttempt {
  attemptsMade: number;
  attempts: number;
}

type NotificationJobData = SendNotificationJobData | ProcessAlertJobData | UserEscalationJob | EscalationEventJob;

/** When the escalation step of this job was due. */
function stepDueAt(job: Job<NotificationJobData>): string | undefined {
  const dueAt = 'dueAt' in job.data ? job.data.dueAt : undefined;
  if (dueAt !== undefined || job.timestamp === undefined) return dueAt;
  return new Date(job.timestamp + (job.opts?.delay ?? 0)).toISOString();
}

/**
 * Create the notification worker
 */
export function createNotificationWorker(): Worker<NotificationJobData> {
  return new Worker<NotificationJobData>(
    NOTIFICATION_QUEUE,
    async (job: Job<NotificationJobData>) => {
      switch (job.data.type) {
        case 'send':
          // processSendNotification manages its own short DB contexts and
          // performs the actual outbound send (email/webhook/Slack/Teams/
          // PagerDuty/Pushover/SMS) OUTSIDE any of them (#1105). Do NOT wrap
          // this call in runWithSystemDbAccess — that would re-introduce a
          // pooled connection held idle-in-transaction for the full send
          // duration, on every alert notification fleet-wide.
          return await processSendNotification(job.data.escalationStep ? { ...job.data, dueAt: stepDueAt(job) } : job.data, {
            attemptsMade: job.attemptsMade ?? 0, attempts: job.opts?.attempts ?? 1,
          }, (data) => job.updateData(data));

        case 'escalation-user': {
          // Background entry point establishes the same context as process-alert.
          const userJob = { ...job.data, dueAt: stepDueAt(job) };
          return runWithSystemDbAccess(() => processUserEscalation(userJob));
        }

        case 'escalation-event': {
          // Opens its own short contexts; publishEvent leaves them itself before
          // any Redis work. A publish failure throws and BullMQ retries.
          await runEscalationEvent({ ...job.data, dueAt: stepDueAt(job) }, runWithSystemDbAccess);
          return;
        }

        case 'process-alert':
        case 'recover-alert': {
          // Manages its own context: what is to be sent commits first, then
          // the jobs are queued with no transaction held.
          return await processAlertNotifications(job.data);
        }

        default:
          throw new Error(`Unknown job type: ${(job.data as { type: string }).type}`);
      }
    },
    {
      connection: getBullMQConnection(),
      concurrency: 5
    }
  );
}

/**
 * Failed-job recovery (#4085): `queue.add`/`queue.addBulk` return the
 * EXISTING job for a duplicate id WITHOUT enqueuing a new one — including
 * when that existing job already reached the 'failed' state. A stable jobId
 * (baseline sends, escalation steps, process-alert) is only a double-send
 * guard while its failed-job hash exists in Redis; the moment a send fails,
 * that hash occupies the id for the rest of its `removeOnFail` window
 * (count- or age-bounded), and every later add for that identity — a
 * process-alert retry, a redelivered alert.triggered, a rescheduled
 * escalation — would otherwise silently return the dead job without
 * enqueuing, while the caller's `queued`/success count keeps reporting as if
 * it worked. Explicitly retry a duplicate-id job that is already 'failed' so
 * redelivery actually recovers instead of no-oping.
 *
 * Benign races only warn, never throw: the job can be removed/reaped between
 * `getState()` and `retry()` (e.g. a `removeOnFail` count/age purge), or
 * `getState()` itself can transiently fail — neither should fail the
 * caller's dispatch.
 */
async function retryIfFailedJob(job: Job<NotificationJobData>, context: string): Promise<void> {
  try {
    const state = await job.getState();
    if (state === 'failed') {
      await job.retry();
    }
  } catch (err) {
    console.warn(
      `[NotificationDispatcher] Failed to retry job ${job.id} (${context}) after duplicate-id failed-state check:`,
      err
    );
  }
}

interface NotificationJobSpec {
  name: string;
  data: NotificationJobData;
  opts: { jobId: string } & Record<string, unknown>;
  /** For the log line of a duplicate that had failed. */
  context: string;
  /** A failure to queue it is logged and does not stop the others. */
  optional?: boolean;
}

interface AlertNoticePlan {
  jobs: NotificationJobSpec[];
  queued: number;
  inAppSent: boolean;
}

/**
 * Prepare the notices of an alert and queue them for all configured channels.
 * Exported for the notificationRailsPartnerRls integration suite, which
 * proves the partner-wide rail fan-out (#2130) against real Postgres — every
 * unit test mocks the rail lookups away.
 *
 * What is to be sent is written first, in one transaction: the inbox notices,
 * one `alert_notifications` row for each channel, and when to look again. Then
 * the jobs are queued. A job that is lost after that is found by the regular
 * pass over those rows (services/alertNotices/recovery.ts).
 */
export async function processAlertNotifications(data: ProcessAlertJobData): Promise<{
  queued: number;
  inAppSent: boolean;
  durationMs: number;
}> {
  const startTime = Date.now();
  const plan = await runWithSystemDbAccess(() => planAlertNotices(data));
  if (plan.jobs.length > 0) {
    const queue = getNotificationQueue();
    // Channel sends in one call, as before; escalation steps one by one, so that
    // one that cannot be queued does not take the others with it.
    const sends = plan.jobs.slice(0, plan.queued);
    if (sends.length > 0) {
      const added = await queue.addBulk(sends.map(({ name, data: jobData, opts }) => ({ name, data: jobData, opts })));
      await Promise.all(added.map((job, index) => retryIfFailedJob(job, sends[index]!.context)));
    }
    for (const spec of plan.jobs.slice(plan.queued)) {
      try {
        await retryIfFailedJob(await queue.add(spec.name, spec.data, spec.opts), spec.context);
      } catch (err) {
        if (!spec.optional) throw err;
        console.error(`[NotificationDispatcher] Failed to schedule ${spec.context} — its sends are scheduled; the event will not be published:`, err);
      }
    }
  }
  return { queued: plan.queued, inAppSent: plan.inAppSent, durationMs: Date.now() - startTime };
}

/** Nothing is left to follow up for this alert. */
async function clearNoticesDue(alertId: string): Promise<void> {
  await db.update(alerts).set({ noticesDueAt: null }).where(and(eq(alerts.id, alertId), isNotNull(alerts.noticesDueAt)));
}

async function planAlertNotices(data: ProcessAlertJobData): Promise<AlertNoticePlan> {
  const nothing: AlertNoticePlan = { jobs: [], queued: 0, inAppSent: false };
  const recovery = data.type === 'recover-alert';

  // Get alert details
  const [alert] = await db
    .select()
    .from(alerts)
    .where(eq(alerts.id, data.alertId))
    .limit(1);

  if (!alert) {
    // Nothing is sent, and a return is not a throw, so BullMQ will not retry
    // and `removeOnComplete` deletes the job. Before #10926 every rule, monitor
    // and sourced alert landed here because `alert.triggered` was published
    // inside the inserting transaction. That is fixed (the publish now waits
    // for COMMIT via the alert outbox), but a row that is not visible must
    // never go quiet again: the only legitimate cause left is an alert deleted
    // before this job ran.
    console.warn(
      '[NotificationDispatcher] process-alert found no alert row; nothing was sent',
      JSON.stringify({ errorId: 'PROCESS_ALERT_ROW_NOT_FOUND', alertId: data.alertId }),
    );
    return nothing;
  }

  // Durable status guard (#4085, widened #4123): `cancelAlertEscalations`
  // only removes jobs that are DELAYED at the moment it runs — an
  // optimization, not the correctness mechanism. Under queue delivery,
  // `alert.resolved` can process before a retried `alert.triggered`
  // delivery, which would otherwise re-fan-out the whole baseline
  // notification set for an alert that is already closed. A `process-alert`
  // job landing after a tech suppresses/dismisses an alert has the same
  // exposure — it must not send the full baseline into the snooze window.
  // Acknowledged still gets the baseline — only escalations are cancelled
  // on ack (today's semantics, preserved; decision: issue #4123). First
  // notices that come late, from this job or by the regular pass, are for
  // alerts nobody has taken yet, and not for a device in maintenance.
  const late = recovery || (alert.notifiedAt === null && isOlderThan(alert.createdAt, NOTICE_GRACE_SECONDS * 1000));
  if (alert.status === 'resolved' || alert.status === 'suppressed' || alert.status === 'dismissed'
    || (late && alert.status !== 'active')) {
    // The pass keeps the mark of a snoozed alert until the snooze ends.
    if (alert.status !== 'suppressed') await clearNoticesDue(alert.id);
    return nothing;
  }

  // After an outage the queue can hold jobs that are hours old. A burst of old
  // notices helps nobody; people see the open alert in the console.
  if (alert.notifiedAt === null && isOlderThan(alert.createdAt, NOTICE_MAX_AGE_MS)) {
    console.warn('[NotificationDispatcher] notices not sent: more than an hour late', JSON.stringify({ errorId: 'ALERT_NOTICE_TOO_LATE', alertId: alert.id, orgId: alert.orgId }));
    await clearNoticesDue(alert.id);
    return nothing;
  }

  // The mark stays, so the pass looks again.
  if (late && await inSuppressingMaintenance(alert)) return nothing;

  // The first notices were prepared before; the pass follows their rows up one by
  // one. What is left here is the escalation.
  const escalationOnly = recovery && alert.notifiedAt !== null;

  // Get device info for in-app notification. Only a device in the ALERT's org
  // is attributable: a site-owned topology alert (M3-D6) stays in its site's
  // org after its origin device moves org, and must not disclose that device.
  const [deviceRow] = alert.deviceId === null ? [] : await db
    .select()
    .from(devices)
    .where(eq(devices.id, alert.deviceId))
    .limit(1);
  const device = deviceRow && deviceRow.orgId === alert.orgId ? deviceRow : undefined;
  // The alert's OWNING site: a topology policy alert's topology site (M3-D6),
  // else its device's current site. The inbox notice and the routing use it.
  const owningSiteId = alertOwningSiteId(alert, device?.siteId);

  // Always send in-app notifications first (baseline notification)
  let inAppSent = false;
  if (!escalationOnly) {
    const [subject] = await enrichAlertSubjects([{ ...alert, deviceName: device?.displayName || device?.hostname }]);
    if (!subject) throw new Error('Alert subject missing');
    try {
      const inAppResult = await sendInAppNotification({
        alertId: alert.id,
        alertName: alert.title,
        severity: alert.severity as AlertSeverity,
        message: alert.message || alert.title,
        orgId: alert.orgId,
        deviceId: alert.deviceId,
        deviceName: device?.displayName || device?.hostname,
        subjectName: subject.subjectName,
        ownerKind: subject.ownerKind,
        siteId: owningSiteId,
        link: `/alerts/${alert.id}`
      });
      inAppSent = inAppResult.success;
      if (inAppResult.success) {
        console.log(`[NotificationDispatcher] Sent ${inAppResult.notificationCount} in-app notifications for alert ${data.alertId}`);
      }
    } catch (error) {
      console.error('[NotificationDispatcher] Failed to send in-app notifications:', error);
    }
  }

  // ONE delivery decision (W05b, spec §Delivery resolution). resolveDelivery is
  // shared with GET /alerts/delivery/resolve, so what the monitor editor
  // previews is what fires here. The all-enabled-channels fallback is gone: the
  // "Everything else" routing row is the default a technician can read.
  let monitorId: string | null = alert.monitorId ?? null;
  // A queued alert may only carry the compiled rule identity. Read that
  // monitor pointer alone; legacy channel and escalation settings no longer
  // participate in active delivery, including alerts queued before retirement.
  if (alert.ruleId && !monitorId) {
    const [rule] = await db
      .select({ managedByMonitorId: alertRules.managedByMonitorId })
      .from(alertRules)
      .where(and(
        eq(alertRules.id, alert.ruleId),
        isNotNull(alertRules.managedByMonitorId),
        or(isNull(alertRules.retiredAt), gt(alertRules.retiredAt, alert.createdAt)),
      ))
      .limit(1);
    monitorId = rule?.managedByMonitorId ?? null;
  }

  // Dual-axis rail resolution (#2130): the alert org's partner, for the
  // channel validation and escalation lookups below.
  const orgPartnerId = await partnerIdForOrg(alert.orgId);

  const resolved = await resolveDelivery({
    orgId: alert.orgId,
    severity: alert.severity as AlertSeverity,
    monitorId,
    siteId: owningSiteId
  });

  if (resolved.skippedChannelIds.length > 0) {
    console.warn(`[NotificationDispatcher] Skipped delivery channels for alert ${data.alertId} ${JSON.stringify({
      orgId: alert.orgId, source: resolved.source, routingRuleId: resolved.routingRuleId,
      routingRuleName: resolved.routingRuleName, skippedChannelIds: resolved.skippedChannelIds,
    })}`);
  }

  const sends = escalationOnly ? [] : await planBaselineSends(data, resolved);
  // Escalation resolves independently of channels (spec): "inbox now, page
  // on-call in 30 minutes" is a valid configuration, so schedule it whether or
  // not a baseline send goes out.
  const escalation = resolved.escalationPolicyId
    ? await planEscalation(data.alertId, resolved.escalationPolicyId, alert.orgId, orgPartnerId, alert.notifiedAt ?? new Date())
    : { jobs: [], nextCheckSeconds: null };

  // The inbox notice is the one everybody gets. If it could not be written, the
  // alert is looked at again soon, as if nothing had been prepared.
  const inboxOwed = !escalationOnly && !inAppSent;
  await db.update(alerts).set({
    ...(inboxOwed || alert.notifiedAt ? {} : { notifiedAt: sql`now()` }),
    noticesDueAt: inboxOwed ? inSeconds(NOTICE_GRACE_SECONDS)
      : escalation.nextCheckSeconds === null ? null : inSeconds(escalation.nextCheckSeconds),
  }).where(and(
    eq(alerts.id, alert.id),
    // Alerts from before the marks, and silent ones, are not followed up.
    or(isNotNull(alerts.noticesDueAt), isNotNull(alerts.notifiedAt)),
  ));

  return { jobs: [...sends, ...escalation.jobs], queued: sends.length, inAppSent };
}

/** One job, and one `alert_notifications` row, for each channel the alert is routed to. */
async function planBaselineSends(
  data: ProcessAlertJobData,
  resolved: Awaited<ReturnType<typeof resolveDelivery>>,
): Promise<NotificationJobSpec[]> {
  const inboxOnly = () => {
    console.log(`[NotificationDispatcher] Delivery for alert ${data.alertId} resolved to inbox only (source=${resolved.source})`);
    return [];
  };
  const channelIds = resolved.channelIds;
  if (channelIds.length === 0) return inboxOnly();

  // Config lives in notification_channel_configs (#6379); this runs under
  // system scope, so inherited partner-wide channels get theirs too.
  const channelOptions = await db.select({ id: notificationChannels.id, type: notificationChannels.type, config: notificationChannelConfigs.config })
    .from(notificationChannels)
    .leftJoin(notificationChannelConfigs, eq(notificationChannelConfigs.channelId, notificationChannels.id))
    .where(inArray(notificationChannels.id, channelIds));
  const optionsById = new Map(channelOptions.map(channel => [channel.id, channel]));
  const missingChannelIds = channelIds.filter(id => !optionsById.has(id));
  if (missingChannelIds.length > 0) {
    console.warn(`[NotificationDispatcher] Missing transport options for alert ${data.alertId} — dropped channel ids=${JSON.stringify(missingChannelIds)}`);
  }
  let validChannels = channelIds.flatMap(id => {
    const channel = optionsById.get(id);
    return channel ? [channel] : [];
  });
  if (validChannels.length === 0) return inboxOnly();

  // The row is what the send job later claims; written here, it also says that
  // the send is owed if the job is lost.
  const planned = await db.insert(alertNotifications)
    .values(validChannels.map(channel => ({
      alertId: data.alertId, channelId: channel.id, escalationStep: 0, status: 'pending', dueAt: inSeconds(SEND_GRACE_SECONDS),
    })))
    .onConflictDoNothing({
      target: [alertNotifications.alertId, alertNotifications.channelId, alertNotifications.escalationStep]
    })
    .returning({ channelId: alertNotifications.channelId });
  if (data.type === 'recover-alert') {
    // A row that existed belongs to a send that was tried; it is followed up, or settled, on its own.
    const isNew = new Set(planned.map(row => row.channelId));
    validChannels = validChannels.filter(channel => isNew.has(channel.id));
  }

  // Queue notification jobs for each channel with retry + exponential backoff (Phase 4a)
  return validChannels.map(channel => ({
    context: `alert ${data.alertId} baseline send`,
    ...sendJobSpec({ type: 'send', alertId: data.alertId, channelId: channel.id }, channel),
  }));
}

/** Backoff of a channel send: 30 s, 60 s, ... */
const SEND_BACKOFF_MS = 30_000;

/**
 * The BullMQ job of one channel send.
 *
 * Stable per-(alert, channel, step) id (#4085): without it, a retried
 * `process-alert` job (attempts:3 on the process-alert job itself) re-runs the
 * whole fan-out — every channel gets a second email/SMS/Slack/webhook/
 * PagerDuty/Pushover send. BullMQ returns the existing job for a duplicate id
 * instead of enqueuing a second one, so the retry collapses onto the same job.
 *
 * This jobId collapse is only a FAST PATH, and only while the job hash still
 * exists — see `retryIfFailedJob` for what happens once it reaches 'failed'. The
 * durable (alertId, channelId, escalationStep) row identity in
 * `alert_notifications` (unique index; see `buildAlertNotificationClaimCas`) is
 * the actual double-send backstop.
 */
export function sendJobSpec(
  data: SendNotificationJobData,
  channel: { type: string; config: unknown },
): { name: 'send'; data: SendNotificationJobData; opts: { jobId: string } & Record<string, unknown> } {
  const step = data.escalationStep ?? 0;
  return {
    name: 'send',
    data,
    opts: {
      attempts: notificationJobAttempts(channel.type, channel.config),
      backoff: { type: 'exponential', delay: SEND_BACKOFF_MS },
      removeOnComplete: true,
      removeOnFail: step === 0 ? { count: 100 } : { age: 3600 },
      jobId: step === 0
        ? `alert-send-${data.alertId}-${data.channelId}-0`
        : `escalation-${data.alertId}-step${step}-${data.channelId}`,
    },
  };
}

/**
 * Result shape returned by the short "prepare" DB context below: either an
 * early-exit result (nothing left to send) or everything needed to perform
 * the outbound send once the context has closed.
 */
type PrepareSendResult =
  | {
      send: false;
      result: { success: boolean; channelType: string; error?: string };
    }
  | {
      send: true;
      alert: typeof alerts.$inferSelect;
      channel: NotificationChannelWithConfig;
      notificationRecord: typeof alertNotifications.$inferSelect;
      device: typeof devices.$inferSelect | undefined;
      org: typeof organizations.$inferSelect | undefined;
      subject: AlertSubject;
    };

/**
 * The claim / success CAS for a send-identity row (wave 3.5c, #4085): this
 * row, unless it has already reached 'sent'. Used both to reclaim an
 * orphaned 'pending' row for a retry (a prior attempt crashed between the
 * insert and the final update; see `buildAlertNotificationReclaimCas`) and to
 * CAS the eventual send outcome to 'sent' — either way, a row that already
 * recorded a successful send must never be clobbered back to 'pending' by a
 * stale/racing attempt.
 *
 * Exported so tests can assert the COMPILED SQL rather than substring-match
 * column names against a mocked drizzle-orm (vacuous-Drizzle-assertion
 * rule) — swapping `ne` for `eq` here silently turns the dedupe backstop
 * into a no-op (every row becomes reclaimable, including already-sent ones).
 */
export function buildAlertNotificationClaimCas(id: string): SQL {
  return and(eq(alertNotifications.id, id), ne(alertNotifications.status, 'sent'))!;
}

/** The claim of a row that is there already: not one that the regular pass has closed either. */
export function buildAlertNotificationReclaimCas(id: string): SQL {
  return and(buildAlertNotificationClaimCas(id), notClosedByPass(alertNotifications))!;
}

/**
 * A send that will not take place: nothing follows it up any more. With a
 * reason, a row that still waits for its first try says so.
 */
async function settleSend(data: SendNotificationJobData, reason: string | null): Promise<void> {
  await db.update(alertNotifications)
    .set({
      dueAt: null,
      ...(reason === null ? {} : { status: 'failed', sentAt: null, errorMessage: reason }),
    })
    .where(and(
      eq(alertNotifications.alertId, data.alertId), eq(alertNotifications.channelId, data.channelId),
      eq(alertNotifications.escalationStep, data.escalationStep ?? 0), ne(alertNotifications.status, 'sent'),
      isNotNull(alertNotifications.dueAt),
    ));
}

/**
 * Send a notification through a specific channel.
 *
 * Split into three phases to avoid holding a pooled DB connection across the
 * outbound send (#1105):
 *   1. `runWithSystemDbAccess` — resolve alert/channel, create the pending
 *      notification record, and run the rate-limit/throttle guards. Any
 *      early exit (channel missing, rate limited, throttled, ...) is decided
 *      and persisted INSIDE this short context, before the send is attempted
 *      ("mark-attempted before send").
 *   2. Outside any DB context — perform the actual outbound send (email/
 *      webhook/Slack/Teams/PagerDuty/Pushover/SMS).
 *   3. `runWithSystemDbAccess` — persist the final sent/failed result AFTER
 *      the send completes ("record-result after send").
 *
 * Trade-off: previously steps 1-3 were one transaction, so a crash between
 * the pending insert and the final update would roll back the whole thing —
 * a BullMQ retry would insert a fresh pending row and try again cleanly. Now
 * step 1 commits before the send runs, so the same crash instead leaves an
 * orphaned 'pending' row. Wave 3.5c (#4085) closed the double-send/orphan gap
 * this used to leave open: sends are keyed by a durable
 * (alertId, channelId, escalationStep) identity (unique index; see
 * `buildAlertNotificationClaimCas`), so a retry after a mid-send crash
 * RECLAIMS that same row instead of inserting a fresh one, and a retry after
 * a row already reached 'sent' is a dedupe skip with no egress call at all.
 */
export async function processSendNotification(
  data: SendNotificationJobData,
  /** Unknown (called without a job): treated as the only try. */
  attempt: SendAttempt = { attemptsMade: 0, attempts: 1 },
  saveJobData?: (data: SendNotificationJobData) => Promise<void>,
): Promise<{
  success: boolean;
  channelType: string;
  error?: string;
  durationMs: number;
}> {
  const startTime = Date.now();

  const prepared: PrepareSendResult = await runWithSystemDbAccess(async () => {
    // Get alert details
    const [alert] = await db
      .select()
      .from(alerts)
      .where(eq(alerts.id, data.alertId))
      .limit(1);

    if (!alert) {
      return {
        send: false,
        result: { success: false, channelType: 'unknown', error: 'Alert not found' }
      } satisfies PrepareSendResult;
    }

    // Durable status guard for escalation sends (#4085): `cancelAlertEscalations`
    // only removes jobs that are DELAYED at the moment it runs — an
    // optimization, not the correctness mechanism. An escalation step is a
    // delayed job scheduled minutes/hours ahead; by the time it fires, the
    // alert may have been acknowledged (that is what cancel-on-ack is meant
    // to express) or resolved. Re-load the alert fresh right here (the
    // select above IS that reload — no second query needed) and skip egress
    // for anything but 'active'. This runs BEFORE the send-identity
    // insert/claim below, so a skipped escalation never touches or creates
    // an alert_notifications row. `success: true` resolves the BullMQ job
    // cleanly — this is an intentional skip, not a failure to retry.
    const escalationStep = data.escalationStep ?? 0;
    if (escalationStep >= 1 && alert.status !== 'active') {
      console.log(
        `[NotificationDispatcher] Skipping escalation step ${escalationStep} for alert ${data.alertId} `
        + `— status is '${alert.status}', not 'active'`
      );
      // Snoozed for a time: a row that is there stays due, and the pass sends it afterwards.
      if (!isSnoozedForATime(alert)) await settleSend(data, null);
      return {
        send: false,
        result: { success: true, channelType: 'unknown' }
      } satisfies PrepareSendResult;
    }

    if (escalationStep >= 1 && attempt.attemptsMade === 0 && isTooLateFor(data.dueAt)) {
      // The job waited for a worker for too long. Staff see it on the alert.
      await db.insert(alertNotifications)
        .values({ alertId: data.alertId, channelId: data.channelId, escalationStep, status: 'failed', errorMessage: NOT_SENT_IN_TIME })
        .onConflictDoNothing({ target: [alertNotifications.alertId, alertNotifications.channelId, alertNotifications.escalationStep] });
      await settleSend(data, NOT_SENT_IN_TIME);
      return {
        send: false,
        result: { success: true, channelType: 'unknown' }
      } satisfies PrepareSendResult;
    }

    // Get channel — the alert org's own, or a partner-wide channel owned by
    // that org's partner (#2130).
    const sendOrgPartnerId = await partnerIdForOrg(alert.orgId);
    // Joined with its config row (#6379) — read under system scope, so an
    // inherited partner-wide channel's config is present.
    const channel = await getNotificationChannelWithConfig(data.channelId, {
      where: and(
        railOwnershipCondition(notificationChannels.orgId, notificationChannels.partnerId, alert.orgId, sendOrgPartnerId),
        eq(notificationChannels.enabled, true)
      ),
    });

    if (!channel) {
      // A resolved {success:false} completes the BullMQ job (no 'failed' event)
      // and no alert_notifications row exists yet on this path — without a log
      // this send (possibly a DELAYED escalation step whose channel/partner
      // state drifted since scheduling) vanishes without a trace (#2130 review).
      console.warn(
        `[NotificationDispatcher] Channel ${data.channelId} not found (or disabled) for alert ${data.alertId}`
        + `${data.escalationStep ? ` escalation step ${data.escalationStep}` : ''} — send dropped`
      );
      await settleSend(data, 'The channel was removed or switched off');
      return {
        send: false,
        result: { success: false, channelType: 'unknown', error: 'Channel not found for alert organization or its partner' }
      } satisfies PrepareSendResult;
    }

    // System scope reads every config row, so a null here means the channel
    // was written without its notification_channel_configs row (#6379) — a
    // data bug. Refuse loudly rather than send to an empty destination.
    if (channel.config === null || channel.config === undefined) {
      console.error(
        `[NotificationDispatcher] Channel ${channel.id} has no config row (notification_channel_configs) — send for alert ${data.alertId} dropped`
      );
      await settleSend(data, 'Notification channel has no stored configuration');
      return {
        send: false,
        result: { success: false, channelType: channel.type, error: 'Notification channel has no stored configuration' }
      } satisfies PrepareSendResult;
    }

    // Send identity: (alertId, channelId, escalationStep). `?? 0` is
    // load-bearing — an explicit `escalationStep: null` must still collapse
    // onto step 0; a schema column default alone would not stop it, because
    // Drizzle sends the literal `null` rather than omitting the key (#4085).
    // (`escalationStep` itself is computed above, ahead of the status guard.)
    const [insertedRecord] = await db
      .insert(alertNotifications)
      .values({
        alertId: data.alertId,
        channelId: data.channelId,
        escalationStep,
        status: 'pending',
        // While this try runs, the regular pass leaves the row alone.
        dueAt: inSeconds(SEND_GRACE_SECONDS)
      })
      .onConflictDoNothing({
        target: [alertNotifications.alertId, alertNotifications.channelId, alertNotifications.escalationStep]
      })
      .returning();

    let notificationRecord = insertedRecord;

    if (insertedRecord && escalationStep >= 1 && isTooLateFor(data.dueAt)) {
      // An earlier try ended before it wrote the row, and this one waited too long.
      await settleSend(data, NOT_SENT_IN_TIME);
      return { send: false, result: { success: true, channelType: channel.type } } satisfies PrepareSendResult;
    }

    if (!notificationRecord) {
      // Conflict: a row for this exact (alert, channel, step) identity
      // already exists — either a durable dedupe win (already sent) or an
      // orphaned 'pending'/'failed' row from a prior crashed/failed attempt.
      const [existing] = await db
        .select()
        .from(alertNotifications)
        .where(
          and(
            eq(alertNotifications.alertId, data.alertId),
            eq(alertNotifications.channelId, data.channelId),
            eq(alertNotifications.escalationStep, escalationStep)
          )
        )
        .limit(1);

      if (existing?.status === 'sent') {
        // Durable per-channel backstop: this exact send already succeeded.
        // Resolve success with NO egress call — the job completes cleanly.
        return {
          send: false,
          result: { success: true, channelType: channel.type }
        } satisfies PrepareSendResult;
      }

      // A later try has its own time (`due_at`), because a channel can wait long
      // between its tries. One that comes an hour after that waited for a worker.
      const retryTooLate = existing !== undefined && attempt.attemptsMade > 0
        && (isClosedByPass(existing) || (existing.dueAt !== null && isOlderThan(existing.dueAt, NOTICE_MAX_AGE_MS)));
      if (retryTooLate) {
        await settleSend(data, NOT_SENT_IN_TIME);
        console.warn('[NotificationDispatcher] late notice not sent', JSON.stringify({ alertId: alert.id, channelId: channel.id, escalationStep, reason: NOT_SENT_IN_TIME }));
        return { send: false, result: { success: true, channelType: channel.type } } satisfies PrepareSendResult;
      }

      if (existing && attempt.attemptsMade === 0 && isOlderThan(existing.createdAt, SEND_GRACE_SECONDS * 1000)) {
        // The first try comes late, after an outage of the worker for example:
        // the rules of the regular pass (services/alertNotices/recovery.ts) hold
        // for this job too. While the device is in maintenance, or the alert is
        // snoozed for a time, the row stays open.
        const reason = isOlderThan(existing.createdAt, NOTICE_MAX_AGE_MS) ? NOT_SENT_IN_TIME
          : alert.status !== 'active' && !isSnoozedForATime(alert) ? notSentBecause(alert.status) : null;
        if (reason !== null || isSnoozedForATime(alert) || await inSuppressingMaintenance(alert)) {
          if (reason !== null) await settleSend(data, reason);
          console.warn('[NotificationDispatcher] late notice not sent', JSON.stringify({ alertId: alert.id, channelId: channel.id, escalationStep, reason: reason ?? 'snoozed, or in a maintenance window' }));
          return { send: false, result: { success: true, channelType: channel.type } } satisfies PrepareSendResult;
        }
      }

      if (existing) {
        // CLAIM: reuse the existing row for this attempt. Guarded by the
        // same CAS used for the eventual success write, so a concurrent
        // attempt that already reached 'sent' between the select above and
        // this update can never be clobbered back to 'pending'. The same
        // holds for a row that the regular pass closed in that time.
        const [claimed] = await db
          .update(alertNotifications)
          .set({ status: 'pending', errorMessage: null, dueAt: inSeconds(SEND_GRACE_SECONDS) })
          .where(buildAlertNotificationReclaimCas(existing.id))
          .returning();
        notificationRecord = claimed;

        if (!claimed) {
          // Lost the race: the row reached 'sent', or was closed, between the
          // select and the claim update. Same outcome as the sent-skip above.
          return {
            send: false,
            result: { success: true, channelType: channel.type }
          } satisfies PrepareSendResult;
        }
      }
    }

    if (!notificationRecord) {
      return {
        send: false,
        result: { success: false, channelType: channel.type, error: 'Failed to create notification record' }
      } satisfies PrepareSendResult;
    }

    // Get device info for context — only a device in the ALERT's org (a
    // site-owned topology alert outlives its origin device's org move, M3-D6).
    const [deviceRow] = alert.deviceId === null ? [] : await db
      .select()
      .from(devices)
      .where(eq(devices.id, alert.deviceId))
      .limit(1);
    const device = deviceRow && deviceRow.orgId === alert.orgId ? deviceRow : undefined;

    // Get org info
    const [org] = await db
      .select()
      .from(organizations)
      .where(eq(organizations.id, alert.orgId))
      .limit(1);

    // Phase 4b: Notification rate limiting
    const redis = isRedisAvailable() ? getRedis() : null;
    if (!redis) {
      console.warn(`[NotificationDispatcher] Redis unavailable — notification rate limiting DISABLED for org ${alert.orgId}`);
    }
    if (redis) {
      const rateKey = `notify:${alert.orgId}:${channel.type}`;
      const rateLimitResult = await rateLimiter(redis, rateKey, 60, 300, 1, { refundOnReject: true }); // 60 per 5 min; a send that waits does not count
      if (!rateLimitResult.allowed) {
        console.warn(`[NotificationDispatcher] Rate limited for ${channel.type} channel in org ${alert.orgId}. Remaining: ${rateLimitResult.remaining}`);
        // The regular pass (services/alertNotices/recovery.ts) queues it again
        // when the limit has room, under its own rules: not once the alert is
        // taken, closed or more than an hour old (#16032).
        // Update pending record to reflect rate limiting — guarded by the
        // same claim CAS as every other terminal write on this row (#4085):
        // two concurrent attempts can share one row id after the
        // conflict-claim path above, so an unconditional `WHERE id = ?` here
        // could stomp a 'sent' row written by the OTHER attempt back to
        // 'failed', and a subsequent retry would then see a non-'sent' row
        // and re-send.
        if (notificationRecord?.id) {
          const [written] = await db.update(alertNotifications)
            .set({ status: 'failed', sentAt: null, errorMessage: 'Rate limited', dueAt: rateLimitResult.resetAt })
            .where(buildAlertNotificationClaimCas(notificationRecord.id))
            .returning();
          if (!written) {
            // Zero rows: the only status the CAS excludes is 'sent', so this
            // can only mean another attempt already delivered this exact
            // send identity between our read and this write. That attempt's
            // outcome stands — resolve success/skip rather than reporting a
            // rate-limit failure that no longer reflects reality.
            return {
              send: false,
              result: { success: true, channelType: channel.type }
            } satisfies PrepareSendResult;
          }
        }
        return {
          send: false,
          result: { success: false, channelType: channel.type, error: `Rate limited (resets at ${rateLimitResult.resetAt.toISOString()})` }
        } satisfies PrepareSendResult;
      }
    }

    // Feature #4: per-channel sliding-window throttle (defense-in-depth vs alert storms).
    // Keyed by channel and owner so one flooding subject cannot starve another.
    if (channel.throttleMaxPerWindow && channel.throttleMaxPerWindow > 0) {
      const windowSeconds = channel.throttleWindowSeconds ?? 3600;
      const ownerKey = alertOwnerKey(alert);
      const throttle = await checkNotificationThrottle(
        channel.id,
        ownerKey,
        channel.throttleMaxPerWindow,
        windowSeconds
      );
      if (!throttle.allowed) {
        const windowExpiresIso = new Date(throttle.windowExpiresAt).toISOString();
        const throttleMessage = `Throttled: ${throttle.currentCount} delivered in last ${windowSeconds}s (cap=${channel.throttleMaxPerWindow})`;
        console.warn(
          `[NotificationThrottle] Suppressed: channel=${channel.id} owner=${ownerKey} ` +
          `count=${throttle.currentCount}/${channel.throttleMaxPerWindow} resetsAt=${windowExpiresIso}`
        );
        // Use 'failed' status + descriptive errorMessage so UI / queries that
        // filter by status see throttled rows alongside other delivery failures.
        // The alert_notifications.status column carries pending/sent/failed only;
        // 'suppressed' belongs to the separate alertStatusEnum and would render
        // as a phantom value here. (See #796 review.)
        //
        // Guarded by the same claim CAS as every other terminal write on this
        // row (#4085) — see the rate-limit write above for why an
        // unconditional `WHERE id = ?` is unsafe here.
        const [written] = await db.update(alertNotifications)
          .set({
            status: 'failed',
            sentAt: null,
            errorMessage: throttleMessage,
            dueAt: null
          })
          .where(buildAlertNotificationClaimCas(notificationRecord.id))
          .returning();

        if (!written) {
          // Zero rows: another attempt already delivered this exact send
          // identity. Nothing was actually suppressed by this throttle
          // check anymore — skip the audit log and resolve success/skip.
          return {
            send: false,
            result: { success: true, channelType: channel.type }
          } satisfies PrepareSendResult;
        }

        // Operator-visible audit event so a misconfigured cap silently eating
        // alerts is investigable instead of buried in stdout. (See #796 review.)
        createAuditLogAsync({
          orgId: alert.orgId,
          actorType: 'system',
          actorId: '00000000-0000-0000-0000-000000000000',
          action: 'alert.notification.throttled',
          resourceType: 'alert_notification',
          resourceId: notificationRecord.id,
          result: 'denied',
          errorMessage: throttleMessage,
          details: {
            channelId: channel.id,
            channelType: channel.type,
            deviceId: alert.deviceId,
            currentCount: throttle.currentCount,
            maxPerWindow: channel.throttleMaxPerWindow,
            windowSeconds,
            windowExpiresAt: windowExpiresIso,
          },
        });
        return {
          send: false,
          result: { success: false, channelType: channel.type, error: `Throttled (resets at ${windowExpiresIso})` }
        } satisfies PrepareSendResult;
      }
    }

    const [subject] = await enrichAlertSubjects([{ ...alert, deviceName: device?.displayName || device?.hostname, orgName: org?.name }]);
    if (!subject) throw new Error('Alert subject missing');
    return { send: true, alert, channel, notificationRecord, device, org, subject } satisfies PrepareSendResult;
  });

  if (!prepared.send) {
    return { ...prepared.result, durationMs: Date.now() - startTime };
  }

  const { alert, channel, notificationRecord, device, org, subject } = prepared;

  // Phase 4c: Per-channel notification templates (pure computation — no DB/Redis needed)
  const channelTemplates = channel.templates as Record<string, string> | null;
  let messageBody = alert.message || alert.title;
  if (channelTemplates?.alert_triggered) {
    messageBody = interpolateTemplate(channelTemplates.alert_triggered, {
      alertName: alert.title,
      severity: alert.severity,
      message: alert.message || '',
      deviceId: alert.deviceId,
      device: device?.displayName || device?.hostname || subject.subjectName,
      deviceName: device?.displayName || device?.hostname || subject.subjectName,
      ownerKind: subject.ownerKind,
      ownerLabel: subject.ownerLabel,
      subjectName: subject.subjectName,
      hostname: device?.hostname || '',
      orgName: org?.name || '',
      triggeredAt: alert.triggeredAt.toISOString(),
    });
  }

  // Use the per-channel template message body if available
  const alertForSend = messageBody !== (alert.message || alert.title)
    ? { ...alert, ...subject, message: messageBody }
    : { ...alert, ...subject };

  // Send notification based on channel type — OUTSIDE any DB context (#1105).
  let success = false;
  let error: string | undefined;
  let retryable: boolean | undefined;

  try {
    const channelConfig = decryptNotificationChannelConfig(channel.type, channel.config);
    switch (channel.type) {
      case 'email':
        const emailResult = await sendEmailChannelNotification(
          channelConfig as Record<string, unknown>,
          alertForSend,
          device,
          org
        );
        success = emailResult.success;
        error = emailResult.error;
        break;

      case 'webhook':
        const webhookResult = await sendWebhookChannelNotification(
          channelConfig as WebhookConfig,
          alertForSend,
          device,
          org
        );
        success = webhookResult.success;
        error = webhookResult.error;
        retryable = webhookResult.retryable;
        break;

      case 'sms':
        const smsResult = await sendSmsChannelNotification(
          channelConfig as SmsChannelConfig,
          alertForSend,
          device,
          org,
          data.deliveredPhoneNumbers
        );
        success = smsResult.success;
        error = smsResult.error;
        retryable = smsResult.retryable;
        if (!success && smsResult.delivered?.length) {
          // A failed save only means the next attempt texts these numbers again.
          await saveJobData?.({
            ...data,
            deliveredPhoneNumbers: [...(data.deliveredPhoneNumbers ?? []), ...smsResult.delivered]
          }).catch((err) => console.error(
            `[NotificationDispatcher] Could not save delivered SMS numbers for alert ${data.alertId} channel ${channel.id}:`, err
          ));
        }
        break;

      case 'slack':
        const slackResult = await sendChatWebhookChannelNotification(
          'slack',
          channelConfig as Record<string, unknown>,
          alertForSend,
          device,
          org
        );
        success = slackResult.success;
        error = slackResult.error;
        retryable = slackResult.retryable;
        break;

      case 'teams':
        const teamsResult = await sendChatWebhookChannelNotification(
          'teams',
          channelConfig as Record<string, unknown>,
          alertForSend,
          device,
          org
        );
        success = teamsResult.success;
        error = teamsResult.error;
        retryable = teamsResult.retryable;
        break;

      case 'pagerduty':
        const pagerDutyResult = await sendPagerDutyChannelNotification(
          channelConfig as PagerDutyConfig,
          alertForSend,
          device,
          org
        );
        success = pagerDutyResult.success;
        error = pagerDutyResult.error;
        break;

      case 'pushover':
        const pushoverResult = await sendPushoverChannelNotification(
          channelConfig as PushoverConfig,
          alertForSend,
          device,
          org
        );
        success = pushoverResult.success;
        error = pushoverResult.error;
        break;

      // In-app notifications are handled automatically in processAlertNotifications
      // This case is here for completeness if in_app is added as a channel type
      case 'in_app' as typeof channel.type:
        // Already sent in processAlertNotifications, mark as success
        success = true;
        break;

      default:
        error = `Unknown channel type: ${channel.type}`;
    }
  } catch (err) {
    error = err instanceof Error ? err.message : 'Unknown error';
  }

  // Persist the final result — short DB context, AFTER the send completes
  // ("record-result after send"), so the transaction never spans the send.
  if (success) {
    // CAS to 'sent' rather than an unconditional update: a racing/stale
    // attempt on the same send identity (see buildAlertNotificationClaimCas)
    // must never re-open a row that another attempt already finished.
    await runWithSystemDbAccess(() =>
      db
        .update(alertNotifications)
        .set({ status: 'sent', sentAt: new Date(), errorMessage: null, dueAt: null })
        .where(buildAlertNotificationClaimCas(notificationRecord.id))
    );

    console.log(`[NotificationDispatcher] Sent ${channel.type} notification for alert ${data.alertId}`);

    return {
      success: true,
      channelType: channel.type,
      error: undefined,
      durationMs: Date.now() - startTime
    };
  }

  // Guarded by the same claim CAS as the success write above: two
  // concurrent attempts can share one row id after the conflict-claim path,
  // so an unconditional `WHERE id = ?` here could stomp a 'sent' row written
  // by the OTHER (winning) attempt back to 'failed' — and a subsequent
  // retry would then see a non-'sent' row, re-claim it, and RE-SEND (#4085).
  const [failedRow] = await runWithSystemDbAccess(() =>
    db
      .update(alertNotifications)
      .set({
        status: 'failed', sentAt: null, errorMessage: error || null,
        // BullMQ tries again after its backoff; if that job is lost, the pass does.
        // After the last try the send is settled: this channel stays failed.
        dueAt: retryable === false || attempt.attemptsMade + 1 >= attempt.attempts
          ? null
          : inSeconds((SEND_BACKOFF_MS * 2 ** attempt.attemptsMade) / 1000 + SEND_GRACE_SECONDS),
      })
      .where(buildAlertNotificationClaimCas(notificationRecord.id))
      .returning()
  );

  console.error(`[NotificationDispatcher] Failed to send ${channel.type} notification: ${error}`);

  if (!failedRow) {
    // Zero rows: the CAS excludes only 'sent', so this can only mean another
    // attempt already delivered this exact send identity between our claim
    // and this write. That attempt's outcome stands — a spurious 'failed'
    // job here would only trigger a pointless BullMQ retry, so resolve
    // success instead of throwing.
    return {
      success: true,
      channelType: channel.type,
      error: undefined,
      durationMs: Date.now() - startTime
    };
  }

  // Throw so BullMQ's attempts+backoff actually retries a transport failure.
  // This path used to return a resolved {success:false}, which BullMQ treats
  // as a completed job and never retries (#4085 — codex-flagged defect: with
  // attempts:3, transport failures were never actually retried). The row is
  // reclaimed on the next attempt via the send-identity claim path above.
  const failureMessage = error || `Unknown error sending ${channel.type} notification`;
  if (retryable === false) throw new UnrecoverableError(failureMessage);
  throw new Error(failureMessage);
}

/**
 * Send notification via email channel
 */
async function sendEmailChannelNotification(
  config: Record<string, unknown>,
  alert: typeof alerts.$inferSelect & Partial<AlertSubject>,
  device: typeof devices.$inferSelect | undefined,
  org: typeof organizations.$inferSelect | undefined
): Promise<{ success: boolean; error?: string }> {
  const recipients = getEmailRecipients(config);

  if (recipients.length === 0) {
    return { success: false, error: 'No email recipients configured' };
  }

  const dashboardUrl = process.env.DASHBOARD_URL
    ? `${process.env.DASHBOARD_URL}/alerts/${alert.id}`
    : undefined;

  return sendEmailNotification({
    to: recipients,
    alertName: alert.title,
    severity: alert.severity as AlertSeverity,
    summary: alert.message || alert.title,
    deviceName: device?.displayName || device?.hostname,
    subjectName: alert.subjectName,
    ownerKind: alert.ownerKind,
    occurredAt: alert.triggeredAt,
    dashboardUrl,
    orgName: org?.name
  });
}

/**
 * Send notification via webhook channel
 */
async function sendWebhookChannelNotification(
  config: WebhookConfig,
  alert: typeof alerts.$inferSelect & Partial<AlertSubject>,
  device: typeof devices.$inferSelect | undefined,
  org: typeof organizations.$inferSelect | undefined
): Promise<{ success: boolean; error?: string; retryable?: boolean }> {
  // Get rule for additional context (ruleId may be null for config policy alerts).
  // This now runs during the outbound-send phase (#1105), with no ambient DB
  // context, so it must open its own short one rather than assume `db` is
  // already inside a transaction.
  const ruleId = alert.ruleId;
  const rule = ruleId
    ? await runWithSystemDbAccess(async () =>
        (await db
          .select()
          .from(alertRules)
          .where(eq(alertRules.id, ruleId))
          .limit(1))[0]
      )
    : undefined;

  return sendWebhookNotification(config, {
    alertId: alert.id,
    alertName: alert.title,
    severity: alert.severity,
    summary: alert.message || alert.title,
    deviceId: alert.deviceId,
    owner: alert.owner,
    ownerKind: alert.ownerKind,
    ownerLabel: alert.ownerLabel,
    subjectName: alert.subjectName,
    deviceName: device?.displayName ?? device?.hostname ?? undefined,
    orgId: alert.orgId,
    orgName: org?.name,
    triggeredAt: alert.triggeredAt.toISOString(),
    ruleId: alert.ruleId ?? undefined,
    ruleName: rule?.name,
    context: alert.context as Record<string, unknown>
  });
}

/**
 * Send notification via Slack/Teams webhook channel
 */
async function sendChatWebhookChannelNotification(
  channelType: 'slack' | 'teams',
  config: Record<string, unknown>,
  alert: typeof alerts.$inferSelect & Partial<AlertSubject>,
  device: typeof devices.$inferSelect | undefined,
  org: typeof organizations.$inferSelect | undefined
): Promise<{ success: boolean; error?: string; retryable?: boolean }> {
  const webhookUrl = typeof config.webhookUrl === 'string' ? config.webhookUrl.trim() : '';
  if (!webhookUrl) {
    return { success: false, error: `${channelType} channel missing webhookUrl`, retryable: false };
  }

  const dashboardUrl = process.env.DASHBOARD_URL
    ? `${process.env.DASHBOARD_URL}/alerts/${alert.id}`
    : undefined;

  const payloadTemplate = '{"text":"[{{severity}}] {{alertName}}{{subjectPart}}: {{summary}}{{dashboardUrl}}"}';

  return sendWebhookNotification(
    {
      url: webhookUrl,
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      payloadTemplate
    },
    {
      alertId: alert.id,
      alertName: alert.title,
      severity: alert.severity,
      summary: alert.message || alert.title,
      deviceId: alert.deviceId,
      deviceName: device?.displayName ?? device?.hostname ?? undefined,
      subjectName: alert.subjectName,
      ownerKind: alert.ownerKind,
      orgId: alert.orgId,
      orgName: org?.name,
      triggeredAt: alert.triggeredAt.toISOString(),
      ruleId: alert.ruleId ?? undefined,
      context: {
        subjectPart: alert.ownerKind && alert.ownerKind !== 'device' && alert.subjectName ? ` · ${alert.subjectName}` : '',
        dashboardUrl: dashboardUrl ? ` ${dashboardUrl}` : ''
      }
    }
  );
}

/**
 * Send notification via SMS channel
 */
export async function sendSmsChannelNotification(
  config: SmsChannelConfig,
  alert: typeof alerts.$inferSelect & Partial<AlertSubject>,
  device: typeof devices.$inferSelect | undefined,
  org: typeof organizations.$inferSelect | undefined,
  alreadyDelivered?: string[]
): Promise<Pick<SendResult, 'success' | 'error' | 'delivered' | 'retryable'>> {
  const dashboardUrl = process.env.DASHBOARD_URL
    ? `${process.env.DASHBOARD_URL}/alerts/${alert.id}`
    : undefined;

  const smsResult = await sendSmsNotification(config, {
    alertName: alert.title,
    severity: alert.severity as AlertSeverity,
    summary: alert.message || alert.title,
    deviceName: device?.displayName || device?.hostname,
    subjectName: alert.subjectName,
    ownerKind: alert.ownerKind,
    occurredAt: alert.triggeredAt,
    dashboardUrl,
    orgName: org?.name
  }, alreadyDelivered);

  return {
    success: smsResult.success,
    error: smsResult.error,
    delivered: smsResult.delivered,
    retryable: smsResult.retryable
  };
}

/**
 * Send notification via PagerDuty channel
 */
async function sendPagerDutyChannelNotification(
  config: PagerDutyConfig,
  alert: typeof alerts.$inferSelect & Partial<AlertSubject>,
  device: typeof devices.$inferSelect | undefined,
  org: typeof organizations.$inferSelect | undefined
): Promise<{ success: boolean; error?: string }> {
  const dashboardUrl = process.env.DASHBOARD_URL
    ? `${process.env.DASHBOARD_URL}/alerts/${alert.id}`
    : undefined;

  const result = await sendPagerDutyNotification(config, {
    alertId: alert.id,
    alertName: alert.title,
    severity: alert.severity as AlertSeverity,
    summary: alert.message || alert.title,
    deviceId: alert.deviceId,
    deviceName: device?.displayName ?? device?.hostname ?? undefined,
    subjectName: alert.subjectName,
    ownerKind: alert.ownerKind,
    orgId: alert.orgId,
    orgName: org?.name,
    triggeredAt: alert.triggeredAt.toISOString(),
    ruleId: alert.ruleId ?? undefined,
    dashboardUrl
  });

  return {
    success: result.success,
    error: result.error
  };
}

/**
 * Send notification via Pushover channel.
 *
 * Per-org channels may leave any field blank; in that case we fall back to
 * the partner-level Pushover defaults in `partners.settings.notifications`
 * (partnerPushoverDefaults.ts, which opens the sealed token and user key).
 */
export async function sendPushoverChannelNotification(
  config: PushoverConfig,
  alert: typeof alerts.$inferSelect & Partial<AlertSubject>,
  device: typeof devices.$inferSelect | undefined,
  org: typeof organizations.$inferSelect | undefined
): Promise<{ success: boolean; error?: string }> {
  let merged: PushoverConfig = { ...config };

  const tokenBlank = !merged.token || merged.token.trim().length === 0;
  const userBlank = !merged.user || merged.user.trim().length === 0;
  const needsInherit = tokenBlank || userBlank || merged.sound === undefined || merged.priority === undefined;

  if (needsInherit && org?.partnerId) {
    const partnerSettings = await runWithSystemDbAccess(async () => {
      const [partner] = await db
        .select({ settings: partners.settings })
        .from(partners)
        .where(eq(partners.id, org.partnerId))
        .limit(1);
      return partner?.settings;
    });
    merged = applyPartnerPushoverDefaults(merged, readPartnerPushoverDefaults(partnerSettings));
  }

  const dashboardUrl = process.env.DASHBOARD_URL
    ? `${process.env.DASHBOARD_URL}/alerts/${alert.id}`
    : undefined;

  const result = await sendPushoverNotification(merged, {
    alertId: alert.id,
    alertName: alert.title,
    severity: alert.severity as AlertSeverity,
    summary: alert.message || alert.title,
    deviceId: alert.deviceId,
    deviceName: device?.displayName ?? device?.hostname ?? undefined,
    subjectName: alert.subjectName,
    ownerKind: alert.ownerKind,
    orgId: alert.orgId,
    orgName: org?.name,
    triggeredAt: alert.triggeredAt.toISOString(),
    ruleId: alert.ruleId ?? undefined,
    dashboardUrl
  });

  return {
    success: result.success,
    error: result.error
  };
}

interface EscalationPlan {
  jobs: NotificationJobSpec[];
  /** When to check that the next step has fired; null when no step is left. */
  nextCheckSeconds: number | null;
}

/**
 * The jobs of the escalation steps of an alert, from the policy.
 *
 * Steps count from `startedAt`, when the first notices were prepared. A repeat by
 * the regular pass therefore keeps the times: steps that are still to come are
 * queued for their own time (a job that is still there is kept), a step that
 * should have fired within the last hour fires now, and an older one is left out.
 */
async function planEscalation(
  alertId: string, policyId: string, orgId: string, orgPartnerId: string | null, startedAt: Date,
): Promise<EscalationPlan> {
  const none: EscalationPlan = { jobs: [], nextCheckSeconds: null };
  const [policy] = await db
    .select()
    .from(escalationPolicies)
    .where(
      and(
        eq(escalationPolicies.id, policyId),
        railOwnershipCondition(escalationPolicies.orgId, escalationPolicies.partnerId, orgId, orgPartnerId)
      )
    )
    .limit(1);

  if (!policy) {
    // The rule still references this policy but the dual-axis lookup missed —
    // deleted policy, or the org's partner changed since the rule was bound.
    // Silently dropping would erase the whole escalation chain (#2130 review).
    console.warn(
      `[NotificationDispatcher] Escalation policy ${policyId} not found for alert ${alertId} `
      + `(org ${orgId}, partner ${orgPartnerId ?? 'none'}) — escalation skipped`
    );
    return none;
  }

  const parsed = escalationStepSchema.array().min(1).max(10).safeParse(policy.steps);
  const steps: EscalationStep[] = [];
  const originalIndexes: number[] = [];
  const droppedIndexes: number[] = [];
  if (Array.isArray(policy.steps)) {
    policy.steps.forEach((step, index) => {
      const result = escalationStepSchema.safeParse(step);
      // The occurrence id reserves ten positions per repetition.
      if (index < 10 && result.success) {
        steps.push(result.data);
        originalIndexes.push(index);
      } else {
        droppedIndexes.push(index);
      }
    });
  }
  if (!parsed.success) {
    console.warn(`[NotificationDispatcher] Invalid escalation policy ${policyId} for alert ${alertId} `
      + `— dropped indexes=${JSON.stringify(droppedIndexes)}, first issue=${JSON.stringify(parsed.error.issues[0])}`);
  }
  if (steps.length === 0) return none;

  const requestedChannelIds = [...new Set(
    steps.flatMap((step) => Array.isArray(step.channelIds) ? step.channelIds : []).filter(Boolean)
  )];
  const validChannels = requestedChannelIds.length > 0
    ? await db
      .select({ id: notificationChannels.id, type: notificationChannels.type, config: notificationChannelConfigs.config })
      .from(notificationChannels)
      .leftJoin(notificationChannelConfigs, eq(notificationChannelConfigs.channelId, notificationChannels.id))
      .where(
        and(
          railOwnershipCondition(notificationChannels.orgId, notificationChannels.partnerId, orgId, orgPartnerId),
          eq(notificationChannels.enabled, true),
          inArray(notificationChannels.id, requestedChannelIds)
        )
      )
    : [];
  const validChannelIdSet = new Set(validChannels.map((channel) => channel.id));
  const validChannelById = new Map(validChannels.map((channel) => [channel.id, channel]));

  const requestedUsers = steps.some(step => step.userIds.length > 0);
  const eligibleUsers = new Set(requestedUsers
    ? (await listEscalationUsers({ orgId, partnerId: null })).map(user => user.id) : []);
  const now = Date.now();
  const all = escalationOccurrences(steps, originalIndexes, alertId)
    .map((step) => ({
      ...step,
      channelIds: [...new Set(step.channelIds)].filter(id => validChannelIdSet.has(id)),
      userIds: [...new Set(step.userIds)].filter(id => eligibleUsers.has(id)),
      dueAt: startedAt.getTime() + step.delayMs,
    }))
    // An occurrence with no surviving target pages nobody and is no escalation.
    .filter((step) => step.channelIds.length > 0 || step.userIds.length > 0)
    .sort((a, b) => a.dueAt - b.dueAt);
  const occurrences = all.filter((step) => now - step.dueAt <= NOTICE_MAX_AGE_MS);
  if (occurrences.length < all.length) {
    console.warn(`[NotificationDispatcher] Alert ${alertId}: ${all.length - occurrences.length} escalation step(s) not repeated, more than an hour late`);
  }
  // Sends of a step that has fired have their own row and are followed up there.
  const tried = new Set(occurrences.some((step) => step.dueAt <= now)
    ? (await db.select({ channelId: alertNotifications.channelId, step: alertNotifications.escalationStep })
      .from(alertNotifications).where(and(eq(alertNotifications.alertId, alertId), gt(alertNotifications.escalationStep, 0))))
      .map((row) => `${row.step}:${row.channelId}`)
    : []);

  const jobs: NotificationJobSpec[] = [];
  let nextCheckSeconds: number | null = null;
  for (const [index, step] of occurrences.entries()) {
    const delay = Math.max(0, step.dueAt - now);
    const { escalationStep } = step;
    const dueAt = new Date(step.dueAt).toISOString();
    nextCheckSeconds ??= Math.ceil(delay / 1000) + SEND_GRACE_SECONDS;
    for (const channelId of step.channelIds) {
      if (tried.has(`${escalationStep}:${channelId}`)) continue;
      const spec = sendJobSpec({ type: 'send', alertId, channelId, escalationStep, dueAt }, validChannelById.get(channelId)!);
      jobs.push({ context: `alert ${alertId} escalation step ${escalationStep}`, ...spec, opts: { ...spec.opts, delay } });
    }
    for (const userId of step.userIds) {
      jobs.push({
        name: 'escalation-user', context: `alert ${alertId} user escalation ${escalationStep}`,
        data: { type: 'escalation-user', alertId, userId, escalationStep, dueAt },
        opts: {
          delay, jobId: `escalation-${alertId}-step${escalationStep}-user-${userId}`,
          attempts: 3, backoff: { type: 'exponential', delay: 30000 }, removeOnComplete: true, removeOnFail: { age: 3600 },
        },
      });
    }
    // #10565: the occurrence's single alert.escalated publisher. The event is
    // secondary to paging: a failed enqueue is logged and must not stop later
    // occurrences from scheduling. It also says that this step has fired: it
    // moves the alert's next check on to the step after it.
    const next = occurrences[index + 1];
    jobs.push({
      name: 'escalation-event', optional: true,
      context: `alert.escalated for alert ${alertId} step ${escalationStep} (policy ${policyId})`,
      data: {
        type: 'escalation-event', alertId, escalationStep, escalationPolicyId: policyId, dueAt,
        nextDueAt: next ? new Date(next.dueAt).toISOString() : null, channelIds: step.channelIds, userIds: step.userIds,
      },
      opts: {
        delay, jobId: `escalation-${alertId}-step${escalationStep}-event`,
        attempts: 3, backoff: { type: 'exponential', delay: 30000 }, removeOnComplete: true, removeOnFail: { age: 3600 },
      },
    });
  }

  console.log(`[NotificationDispatcher] Scheduled ${steps.length} escalation steps for alert ${alertId}`);
  return { jobs, nextCheckSeconds };
}

/**
 * Cancel pending escalations for an alert (when acknowledged/resolved)
 */
export async function cancelAlertEscalations(alertId: string): Promise<number> {
  const queue = getNotificationQueue();
  const delayed = await queue.getDelayed();

  let cancelled = 0;
  for (const job of delayed) {
    if ((job.data.type === 'send' || job.data.type === 'escalation-user' || job.data.type === 'escalation-event') &&
        job.data.alertId === alertId &&
        job.data.escalationStep) {
      await job.remove();
      cancelled++;
    }
  }

  if (cancelled > 0) {
    console.log(`[NotificationDispatcher] Cancelled ${cancelled} escalations for alert ${alertId}`);
  }

  return cancelled;
}

/** The `process-alert` job of an alert. */
export function processAlertJobSpec(
  alertId: string,
  dedupeToken: string,
): { name: 'process-alert'; data: ProcessAlertJobData; opts: { jobId: string } & Record<string, unknown> } {
  return {
    name: 'process-alert',
    data: { type: 'process-alert', alertId },
    opts: {
      // A redelivered alert.triggered must not fan out a second notification
      // set — email, SMS, Slack, Teams, PagerDuty and Pushover all hang off
      // this one job. BullMQ does NOT reject a duplicate jobId: it returns the
      // existing job and resolves normally (addStandardJob -> handleDuplicatedJob),
      // which is the behaviour relied on here. The token must therefore be
      // STABLE for one (alert, event) pair: never randomised, never timestamped.
      // The subscriber below supplies `event.id`.
      //
      // Retention-bounded on the SUCCESS path only: `removeOnComplete: true`
      // deletes the job key and frees the id. A FAILED job is the dangerous
      // case — its hash is retained, so the id stays occupied and any later
      // add for that (alert, event) is silently swallowed, meaning the
      // redelivery that exists to recover the failure never notifies anyone.
      // Hence `attempts` (so a transient blip doesn't burn the id at all) and
      // an AGE-bounded removeOnFail (so a permanent failure self-clears rather
      // than suppressing that alert forever).
      //
      // The durable dedupe is in Postgres: one `alert_notifications` row per
      // channel and step, and the in-app row's dedupe key.
      jobId: `process-alert-${alertId}-${dedupeToken}`,
      attempts: 3,
      backoff: { type: 'exponential', delay: 5_000 },
      removeOnComplete: true,
      removeOnFail: { age: 3600 }
    },
  };
}

/** The same work, asked for by the regular pass. One job per alert. */
export function recoverAlertJobSpec(alertId: string): { name: 'recover-alert'; data: ProcessAlertJobData; opts: { jobId: string } & Record<string, unknown> } {
  const { opts } = processAlertJobSpec(alertId, 'recovery');
  return { name: 'recover-alert', data: { type: 'recover-alert', alertId }, opts: { ...opts, jobId: `recover-alert-${alertId}` } };
}

/**
 * Dispatch notifications for a new alert
 * Call this when an alert is created
 */
export async function dispatchAlertNotifications(
  alertId: string,
  dedupeToken: string = alertId
): Promise<void> {
  const { name, data, opts } = processAlertJobSpec(alertId, dedupeToken);
  const job = await getNotificationQueue().add(name, data, opts);

  // Failed-job recovery (#4085): see `retryIfFailedJob` above. A redelivered
  // alert.triggered landing on a previously-FAILED process-alert hash (still
  // retained for up to an hour by the age-bounded removeOnFail above) was a
  // silent permanent drop before this — the redelivery that exists
  // specifically to recover the failure never notified anyone.
  await retryIfFailedJob(job, `alert ${alertId} process-alert`);
}

/**
 * Handle one alert lifecycle event (`alert.triggered` / `alert.acknowledged` /
 * `alert.resolved`).
 *
 * Registered under subscriber id `notification-dispatcher` (services/eventSubscribers.ts).
 * MUST throw on failure — queue-mode dispatch (#4085) retries on a thrown
 * rejection; local delivery's wrapper (eventBus.ts's invokeLocalHandlers)
 * provides the swallow-and-log semantics the old subscribers' try/catch used
 * to provide themselves.
 */
export async function handleAlertLifecycleEvent(event: BreezeEvent): Promise<void> {
  const payload = event.payload as { alertId?: string };
  if (!payload.alertId) {
    // Kept as a guard, not a silent no-op (#4085): these events should always
    // carry an alertId, so a missing one is worth a trace even though there is
    // nothing actionable to do about it here.
    console.warn(
      `[NotificationDispatcher] ${event.type} event missing alertId; skipping`,
      JSON.stringify({ eventId: event.id, orgId: event.orgId })
    );
    return;
  }

  switch (event.type) {
    case 'alert.triggered':
      // Pass the event id so a redelivered alert.triggered collapses onto the
      // same job rather than notifying every on-call tech twice.
      await dispatchAlertNotifications(payload.alertId, event.id);
      return;
    case 'alert.acknowledged':
    case 'alert.resolved':
      await cancelAlertEscalations(payload.alertId);
      return;
    default:
      return;
  }
}

// Worker instance
let notificationWorker: Worker<NotificationJobData> | null = null;

/**
 * Initialize notification dispatcher
 * Call this during app startup
 */
export async function initializeNotificationDispatcher(): Promise<void> {
  try {
    // Create worker
    notificationWorker = createNotificationWorker();
  attachWorkerObservability(notificationWorker, 'notificationDispatcher');

    // Set up error handlers
    notificationWorker.on('error', (error) => {
      console.error('[NotificationDispatcher] Worker error:', error);
    });

    notificationWorker.on('failed', (job, error) => {
      console.error(`[NotificationDispatcher] Job ${job?.id} failed:`, error);
    });

    console.log('[NotificationDispatcher] Notification dispatcher initialized');
  } catch (error) {
    console.error('[NotificationDispatcher] Failed to initialize:', error);
    throw error;
  }
}

/**
 * Shutdown notification dispatcher gracefully
 */
export async function shutdownNotificationDispatcher(): Promise<void> {
  if (notificationWorker) {
    await notificationWorker.close();
    notificationWorker = null;
  }

  if (notificationQueue) {
    await notificationQueue.close();
    notificationQueue = null;
  }

  console.log('[NotificationDispatcher] Notification dispatcher shut down');
}

/**
 * Get queue status for monitoring
 */
export async function getNotificationQueueStatus(): Promise<{
  waiting: number;
  active: number;
  completed: number;
  failed: number;
  delayed: number;
}> {
  const queue = getNotificationQueue();

  const [waiting, active, completed, failed, delayed] = await Promise.all([
    queue.getWaitingCount(),
    queue.getActiveCount(),
    queue.getCompletedCount(),
    queue.getFailedCount(),
    queue.getDelayedCount()
  ]);

  return { waiting, active, completed, failed, delayed };
}
