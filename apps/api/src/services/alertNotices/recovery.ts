/**
 * The regular pass over alert notices: an open alert whose notices did not go out
 * gets them, once for each channel and person.
 *
 * It runs on the alert worker's minute tick, after the alert outbox. It finds its
 * work in Postgres (marks.ts), so it does not matter why a job is missing: Redis
 * lost it, it was never queued, or the worker stopped. Two kinds of rows are due:
 *
 *  - **an alert** whose first notices were never prepared, or whose next
 *    escalation step should have fired. A `recover-alert` job prepares what is
 *    missing;
 *  - **one send** (`alert_notifications`) that was prepared and has no outcome. Its
 *    job is queued again under the same id.
 *
 * WHO GETS NOTHING. An alert that somebody has taken, closed or snoozed for good, one
 * whose notices are more than an hour late (`NOTICE_MAX_AGE_MS`), and every alert
 * without a mark: the ones from before the marks existed. While the device is in a
 * maintenance window that suppresses alerts, or the alert is snoozed for a time,
 * the notice waits, and lapses if that lasts longer than the hour. All other rules (routing, rate limit,
 * throttle, templates) are those of the normal way, because it is the normal way
 * that sends.
 *
 * A send whose worker stopped between the provider's answer and the note of it is
 * sent once more, as before; PagerDuty merges the two.
 */
import type Redis from 'ioredis';
import { and, eq, ne, sql, type SQL } from 'drizzle-orm';
import { Counter } from 'prom-client';
import { db, runOutsideDbContext, withSystemDbAccessContext } from '../../db';
import { alertNotifications, alerts } from '../../db/schema';
import { enqueueOrReplaceStale } from '../bullmqUtils';
import { metricsRegistry } from '../metricsRegistry';
import { getNotificationQueue, recoverAlertJobSpec, sendJobSpec } from '../notificationDispatcher';
import { getNotificationChannelWithConfig } from '../notificationChannelConfig';
import { getBullMQConnection } from '../redis';
import { isRedisUnavailable, waitForRedis, withinRedisWait } from '../redisWait';
import { captureException } from '../sentry';
import { inSuppressingMaintenance } from './maintenance';
import { inSeconds, NOT_SENT_IN_TIME, notSentBecause, NOTICE_MAX_AGE_MS, SEND_GRACE_SECONDS } from './marks';

export const ALERT_NOTICE_RECOVERY_METRIC = 'breeze_alert_notice_recovery_total';
/** `queued`: queued again. `closed`: taken or closed. `too_late`: over an hour late, not sent. `held`: snoozed, or in a maintenance window. */
export type AlertNoticeOutcome = 'queued' | 'closed' | 'too_late' | 'held';
const recoveryTotal: Counter<'kind' | 'outcome'> =
  (metricsRegistry.getSingleMetric(ALERT_NOTICE_RECOVERY_METRIC) as Counter<'kind' | 'outcome'> | undefined)
  ?? new Counter({
    name: ALERT_NOTICE_RECOVERY_METRIC,
    help: 'Alert notices the regular pass found overdue, by kind (alert: first notices or an escalation step; send: one channel) and outcome; too_late means that nobody was told',
    labelNames: ['kind', 'outcome'],
    registers: [metricsRegistry],
  });

const BATCH = 200;

export type AlertNoticeRecoveryResult = Record<AlertNoticeOutcome, number>;

type DueAlert = { id: string; orgId: string; deviceId: string | null; status: string };
type DueSend = { id: string; alertId: string; channelId: string | null; escalationStep: number; orgId: string; deviceId: string | null; alertStatus: string };

/** One pass. Never throws: a failure is reported, and the rows are due again on a later tick. */
export async function recoverAlertNotices(): Promise<AlertNoticeRecoveryResult> {
  const result: AlertNoticeRecoveryResult = { queued: 0, closed: 0, too_late: 0, held: 0 };
  const windows = new Map<string, Promise<boolean>>();
  const suppressed: Suppressed = ({ deviceId, orgId }) => {
    if (deviceId === null) return Promise.resolve(false);
    const key = `${orgId}:${deviceId}`;
    let answer = windows.get(key);
    if (!answer) windows.set(key, answer = system(() => inSuppressingMaintenance({ deviceId, orgId }), 'alertNotices.maintenance'));
    return answer;
  };
  for (const [kind, step] of [['alert', recoverAlerts], ['send', recoverSends]] as const) {
    const counted = (outcome: AlertNoticeOutcome): void => {
      result[outcome] += 1;
      recoveryTotal.inc({ kind, outcome });
    };
    try {
      await step(counted, suppressed);
    } catch (error) {
      if (isRedisUnavailable(error)) {
        console.warn(`[AlertNotices] ${error.message}; the notices wait for a later pass`);
        break;
      }
      console.error('[AlertNotices] recovery failed', error);
      captureException(error, undefined, { errorId: 'ALERT_NOTICE_RECOVERY_FAILED', kind });
    }
  }
  if (result.queued + result.too_late > 0) console.warn('[AlertNotices] overdue notices', JSON.stringify(result));
  return result;
}

type Count = (outcome: AlertNoticeOutcome) => void;
type Suppressed = (alert: { deviceId: string | null; orgId: string }) => Promise<boolean>;

const system = <T>(fn: () => Promise<T>, label: string): Promise<T> =>
  runOutsideDbContext(() => withSystemDbAccessContext(fn, label));

function logTooLate(kind: 'alert' | 'send', ids: string[]): void {
  console.warn('[AlertNotices] notices not sent: more than an hour late', JSON.stringify({
    errorId: 'ALERT_NOTICE_TOO_LATE', kind, count: ids.length, ids: ids.slice(0, 20),
  }));
}

const queueConnection = (): Redis => getBullMQConnection() as unknown as Redis;

async function enqueue(spec: { name: string; data: object; opts: { jobId: string } & Record<string, unknown> }): Promise<void> {
  const { jobId, ...options } = spec.opts;
  await withinRedisWait(queueConnection(), 'queueing an alert notice',
    enqueueOrReplaceStale(getNotificationQueue(), spec.name, jobId, spec.data, options, '[AlertNotices]'));
}

/** Handle the claimed rows. One that fails is reported and is due again in a few minutes; it does not stop the others. */
async function each<T extends { id: string }>(kind: 'alert' | 'send', rows: readonly T[], handle: (row: T) => Promise<void>): Promise<void> {
  let reported = false;
  for (const row of rows) {
    try {
      await handle(row);
    } catch (error) {
      // Nothing can be queued now; this is the same for every row.
      if (isRedisUnavailable(error)) throw error;
      console.error('[AlertNotices] a notice could not be followed up', JSON.stringify({ kind, id: row.id }), error);
      if (!reported) captureException(error, undefined, { errorId: 'ALERT_NOTICE_RECOVERY_FAILED', kind, id: row.id });
      reported = true;
    }
  }
}

/** Rows that need no job, in one statement, so that they do not use up the places of the others. */
const CLOSE_BATCH = 10_000;
const maxAgeSeconds = NOTICE_MAX_AGE_MS / 1000;
const asCreatedAt = (column: SQL): SQL => sql`${column} < now()::timestamp - ${maxAgeSeconds}::int * interval '1 second'`;

/** An alert that is taken or closed, or whose first notices are too late. */
async function closeAlerts(count: Count): Promise<void> {
  const closed = await system(() => db.execute<{ id: string; status: string }>(sql`
    WITH done AS (
      SELECT id FROM ${alerts}
       WHERE notices_due_at <= now() AND (
         status IN ('acknowledged', 'resolved', 'dismissed') OR (status = 'suppressed' AND suppressed_until IS NULL)
         OR (status = 'active' AND notified_at IS NULL AND ${asCreatedAt(sql`created_at`)}))
       ORDER BY notices_due_at LIMIT ${CLOSE_BATCH} FOR UPDATE SKIP LOCKED
    )
    UPDATE ${alerts} AS a SET notices_due_at = NULL FROM done WHERE a.id = done.id RETURNING a.id, a.status
  `), 'alertNotices.closeAlerts');
  const late = closed.filter((alert) => alert.status === 'active');
  if (late.length > 0) logTooLate('alert', late.map((alert) => alert.id));
  for (const alert of closed) count(alert.status === 'active' ? 'too_late' : 'closed');
}

/** Of alert `a`, when its snooze is over. */
const afterSnooze = sql`greatest(${inSeconds(SEND_GRACE_SECONDS)}, a.suppressed_until AT TIME ZONE 'UTC' + interval '1 minute')`;

async function recoverAlerts(count: Count, suppressed: Suppressed): Promise<void> {
  await closeAlerts(count);
  // Move the mark before anything is queued: another worker does not take the
  // alert meanwhile, and if this one stops, it is due again in a few minutes. A
  // snoozed alert is looked at when its snooze is over.
  const due = await system(() => db.execute<DueAlert>(sql`
    WITH due AS (
      SELECT id FROM ${alerts}
       WHERE notices_due_at <= now()
       ORDER BY notices_due_at LIMIT ${BATCH} FOR UPDATE SKIP LOCKED
    )
    UPDATE ${alerts} AS a
       SET notices_due_at = CASE a.status
         WHEN 'active' THEN ${inSeconds(SEND_GRACE_SECONDS)}
         WHEN 'suppressed' THEN ${afterSnooze}
       END
      FROM due WHERE a.id = due.id
    RETURNING a.id, a.org_id AS "orgId", a.device_id AS "deviceId", a.status
  `), 'alertNotices.claimAlerts');
  if (due.length === 0) return;
  await waitForRedis(queueConnection(), 'queueing alert notices');
  await each('alert', due, async (alert) => {
    if (alert.status === 'suppressed') { count('held'); return; }
    if (alert.status !== 'active') { count('closed'); return; }
    // The mark stays a few minutes ahead, so the alert is looked at again.
    if (await suppressed(alert)) { count('held'); return; }
    await enqueue(recoverAlertJobSpec(alert.id));
    count('queued');
  });
}

/**
 * A send that is out, whose alert is taken, closed or snoozed for good, or that is
 * too late. The reason comes first, so that a later try of the job knows that the
 * row is closed; the error of the last try stays readable after it.
 */
async function closeSends(count: Count): Promise<void> {
  const reasons = sql.join(['acknowledged', 'suppressed', 'resolved', 'dismissed'].map((status) =>
    sql`WHEN a.status = ${status} THEN ${notSentBecause(status)}`), sql` `);
  const closed = await system(() => db.execute<{ id: string; status: string; alertStatus: string }>(sql`
    WITH done AS (
      SELECT n.id FROM ${alertNotifications} AS n JOIN ${alerts} AS a ON a.id = n.alert_id
       WHERE n.due_at <= now() AND (n.status = 'sent' OR ${asCreatedAt(sql`n.created_at`)}
         OR (a.status <> 'active' AND NOT (a.status = 'suppressed' AND a.suppressed_until IS NOT NULL)))
       ORDER BY n.due_at LIMIT ${CLOSE_BATCH} FOR UPDATE OF n SKIP LOCKED
    )
    UPDATE ${alertNotifications} AS n
       SET due_at = NULL,
           status = CASE WHEN n.status = 'sent' THEN 'sent' ELSE 'failed' END,
           error_message = CASE WHEN n.status = 'sent' THEN n.error_message ELSE
             (CASE ${reasons} ELSE ${NOT_SENT_IN_TIME} END) || coalesce(' (last try: ' || n.error_message || ')', '') END
      FROM done, ${alerts} AS a WHERE n.id = done.id AND a.id = n.alert_id
    RETURNING n.id, n.status, a.status AS "alertStatus"
  `), 'alertNotices.closeSends');
  // Sent by a worker of an earlier version, which does not know the mark: nothing to tell.
  const open = closed.filter((send) => send.status !== 'sent');
  const late = open.filter((send) => send.alertStatus === 'active');
  if (late.length > 0) logTooLate('send', late.map((send) => send.id));
  for (const send of open) count(send.alertStatus === 'active' ? 'too_late' : 'closed');
}

async function recoverSends(count: Count, suppressed: Suppressed): Promise<void> {
  await closeSends(count);
  // With the alert locked too: a person who ends its snooze at this moment
  // (routes/alerts/alerts.ts) comes before this pass, or finds the sends put off.
  const due = await system(() => db.execute<DueSend>(sql`
    WITH a AS (
      SELECT n.id AS send_id, a.org_id, a.device_id, a.status, a.suppressed_until
        FROM ${alertNotifications} AS n JOIN ${alerts} AS a ON a.id = n.alert_id
       WHERE n.due_at <= now()
       ORDER BY n.due_at LIMIT ${BATCH} FOR UPDATE OF n SKIP LOCKED FOR SHARE OF a SKIP LOCKED
    )
    UPDATE ${alertNotifications} AS n
       SET due_at = CASE a.status WHEN 'suppressed' THEN ${afterSnooze} ELSE ${inSeconds(SEND_GRACE_SECONDS)} END
      FROM a WHERE n.id = a.send_id
    RETURNING n.id, n.alert_id AS "alertId", n.channel_id AS "channelId", n.escalation_step AS "escalationStep",
      a.org_id AS "orgId", a.device_id AS "deviceId", a.status AS "alertStatus"
  `), 'alertNotices.claimSends');
  if (due.length === 0) return;
  await waitForRedis(queueConnection(), 'queueing alert notices');
  await each('send', due, async (send) => {
    if (send.alertStatus === 'suppressed' || await suppressed(send)) { count('held'); return; }
    const channelId = send.channelId;
    const channel = channelId === null ? null
      : await system(() => getNotificationChannelWithConfig(channelId, {}), 'alertNotices.channel');
    if (channelId === null || !channel) { await closeWithoutChannel(send.id); count('closed'); return; }
    // The job asks for the status of the alert again.
    await enqueue(sendJobSpec({
      type: 'send', alertId: send.alertId, channelId,
      ...(send.escalationStep > 0 ? { escalationStep: send.escalationStep } : {}),
    }, channel));
    count('queued');
  });
}

async function closeWithoutChannel(id: string): Promise<void> {
  await system(() => db.update(alertNotifications).set({
    dueAt: null, status: 'failed', errorMessage: 'The channel was removed or switched off',
  }).where(and(eq(alertNotifications.id, id), ne(alertNotifications.status, 'sent'))), 'alertNotices.closeWithoutChannel');
}
