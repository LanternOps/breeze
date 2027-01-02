/**
 * An open alert whose notices did not go out gets them, once for each channel and
 * person (services/alertNotices/recovery.ts).
 *
 * Real Postgres, Redis, BullMQ queue and notification worker. No subscriber is
 * registered on the bus, so a created alert is exactly what is left when its job
 * is gone. Only the outbound HTTP call is synthetic; every call is recorded.
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { and, eq, isNotNull, sql } from 'drizzle-orm';
import type { Worker } from 'bullmq';

const http = vi.hoisted(() => ({ calls: [] as string[], fail: false }));
const broken = vi.hoisted(() => ({ deviceId: '' }));
/** What happens elsewhere, once, while a send asks for the maintenance windows. */
const maintenance = vi.hoisted(() => ({ during: null as null | (() => Promise<unknown>) }));
vi.mock('../../services/alertNotices/maintenance', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/alertNotices/maintenance')>();
  return { inSuppressingMaintenance: async (alert: { deviceId: string | null; orgId: string }) => {
    if (alert.deviceId !== null && alert.deviceId === broken.deviceId) throw new Error('maintenance lookup failed');
    const during = maintenance.during;
    maintenance.during = null;
    await during?.();
    return actual.inSuppressingMaintenance(alert);
  } };
});
vi.mock('../../services/urlSafety', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/urlSafety')>()),
  safeFetch: vi.fn(async (url: string) => {
    http.calls.push(new URL(url).pathname);
    return new Response(http.fail ? 'no' : 'ok', { status: http.fail ? 503 : 200 });
  }),
}));

import { db, withSystemDbAccessContext } from '../../db';
import {
  alertNotifications, alerts, devices, configPolicyAssignments, configPolicyFeatureLinks, configPolicyMaintenanceSettings,
  configurationPolicies, escalationPolicies, notificationChannels, notificationRoutingRules, organizations, userNotifications,
} from '../../db/schema';
import { NOTICE_GRACE_SECONDS, SEND_GRACE_SECONDS } from '../../services/alertNotices/marks';
import { recoverAlertNotices } from '../../services/alertNotices/recovery';
import { createSourcedAlert } from '../../services/alertService';
import { writeNotificationChannelConfig } from '../../services/notificationChannelConfig';
import {
  createNotificationWorker, getNotificationQueue, processAlertNotifications, shutdownNotificationDispatcher,
} from '../../services/notificationDispatcher';
import { reapExpiredSuppressions } from '../../jobs/suppressionExpiryReaper';
import { closeRedis, getRedis } from '../../services/redis';
import { openTopologyPolicyAlert } from '../../services/topology/monitoringAlerts';
import { Hono } from 'hono';
import { alertRoutes } from '../../routes/alerts';
import { createAccessToken } from '../../services/jwt';
import { assignUserToOrganization, createDevice, createOrganization, createPartner, createRole, createSite, createUser, grantRolePermissions } from './db-utils';
import { getTestDb } from './setup';
import { recordPublishedEvents } from './helpers/publishedEvents';

const NONE = { queued: 0, closed: 0, too_late: 0, held: 0 };
const sys = <T>(fn: () => Promise<T>) => withSystemDbAccessContext(fn);
const minutes = (n: number) => new Date(Date.now() + n * 60_000);
const published = recordPublishedEvents();
let worker: Worker | undefined;

interface Fixture { orgId: string; deviceId: string; siteId: string; userId: string; channels: { a: string; b: string; pager: string } }
let f: Fixture;

async function channel(orgId: string, path: string): Promise<string> {
  const [row] = await getTestDb().insert(notificationChannels).values({ orgId, name: path, type: 'webhook' }).returning();
  await sys(() => writeNotificationChannelConfig(row!.id, { url: `https://example.com/${path}` }));
  return row!.id;
}

/** Routes everything to two channels; the escalation pages a third channel and a person after 30 and 60 minutes. */
async function seed(options: { escalation?: boolean } = {}): Promise<Fixture> {
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const site = await createSite({ orgId: org.id });
  const device = await createDevice({ orgId: org.id, siteId: site!.id });
  const user = await createUser({
    partnerId: partner.id, orgId: org.id, withMembership: true, membershipPermissions: [{ resource: 'alerts', action: 'read' }],
    email: `on-call-${randomUUID()}@example.com`,
  });
  const channels = { a: await channel(org.id, 'a'), b: await channel(org.id, 'b'), pager: await channel(org.id, 'pager') };
  let escalationPolicyId: string | null = null;
  if (options.escalation) {
    const [policy] = await getTestDb().insert(escalationPolicies).values({
      orgId: org.id, name: 'On call',
      steps: [30, 60].map((delayMinutes) => ({ delayMinutes, channelIds: [channels.pager], userIds: [user.id] })),
    } as never).returning();
    escalationPolicyId = policy!.id;
  }
  await getTestDb().delete(notificationRoutingRules).where(eq(notificationRoutingRules.orgId, org.id));
  await getTestDb().insert(notificationRoutingRules).values({
    orgId: org.id, name: 'Everything', priority: 1, conditions: {}, channelIds: [channels.a, channels.b], escalationPolicyId, enabled: true,
  } as never);
  return { orgId: org.id, siteId: site!.id, deviceId: device.id, userId: user.id, channels };
}

/** Created, and announced: the dispatch after the commit holds the row for a moment. */
async function createAlert(): Promise<string> {
  const id = await sys(() => createSourcedAlert({
    orgId: f.orgId, deviceId: f.deviceId, severity: 'high', title: 'Server down', message: 'Server down',
    context: { source: 'notice-recovery-test' }, publisher: 'test',
  })) as string;
  await vi.waitFor(async () => expect((await readAlert(id)).context).not.toHaveProperty('_subjectDispatch'));
  return id;
}
const readAlert = async (id: string) => (await sys(() => db.select().from(alerts).where(eq(alerts.id, id))))[0]!;
const patchAlert = (id: string, values: Partial<typeof alerts.$inferInsert>) => getTestDb().update(alerts).set(values).where(eq(alerts.id, id));
const sendsOf = (id: string) => sys(() => db.select().from(alertNotifications).where(eq(alertNotifications.alertId, id)).orderBy(alertNotifications.escalationStep));
const inboxOf = (id: string) => sys(() => db.select().from(userNotifications).where(sql`${userNotifications.metadata}->>'alertId' = ${id}`));
const alertDue = (id: string) => patchAlert(id, { noticesDueAt: minutes(-1) });
const sendsDue = (id: string) => getTestDb().update(alertNotifications).set({ dueAt: minutes(-1) })
  .where(and(eq(alertNotifications.alertId, id), isNotNull(alertNotifications.dueAt)));
const secondsAhead = (at: Date | null) => Math.round((at!.getTime() - Date.now()) / 1000);
const calls = () => [...http.calls].sort();

/** A person of the organization ends the snooze, through the real route. */
async function unmute(alertId: string): Promise<Response> {
  const partnerId = (await getTestDb().select({ partnerId: organizations.partnerId }).from(organizations).where(eq(organizations.id, f.orgId)))[0]!.partnerId;
  const user = await createUser({ partnerId, orgId: f.orgId, email: `unmute-${randomUUID()}@example.com` });
  const role = await createRole({ scope: 'organization', orgId: f.orgId });
  await grantRolePermissions(role.id, [{ resource: 'alerts', action: 'write' }, { resource: 'alerts', action: 'read' }]);
  await assignUserToOrganization(user.id, f.orgId, role.id);
  const token = await createAccessToken({
    sub: user.id, email: user.email, roleId: role.id, orgId: f.orgId, partnerId, scope: 'organization', mfa: false, aep: 1, mep: 1, sid: randomUUID(),
  });
  return new Hono().route('/alerts', alertRoutes).request(`/alerts/${alertId}/unsuppress`, {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ restoreStatus: 'active' }),
  });
}

function startWorker(): void { worker = createNotificationWorker(); }
/** Every job that is not waiting for its time has been worked off. */
async function settled(): Promise<void> {
  await vi.waitFor(async () => {
    const counts = await getNotificationQueue().getJobCounts('waiting', 'active', 'prioritized');
    expect(Object.values(counts).reduce((sum, n) => sum + n, 0)).toBe(0);
  }, { timeout: 15_000, interval: 50 });
}
const loseAllJobs = () => getNotificationQueue().obliterate({ force: true });

beforeEach(async () => {
  http.calls.length = 0;
  http.fail = false;
  broken.deviceId = '';
  maintenance.during = null;
  await loseAllJobs();
  f = await seed();
});
afterEach(async () => {
  await worker?.close();
  worker = undefined;
});
afterAll(async () => {
  await loseAllJobs();
  await shutdownNotificationDispatcher();
  await closeRedis();
});

describe('the job of an alert is gone', () => {
  it('the pass finds the alert and everybody is told once', async () => {
    startWorker();
    const id = await createAlert();
    expect(secondsAhead((await readAlert(id)).noticesDueAt)).toBeGreaterThan(NOTICE_GRACE_SECONDS - 20);
    // The normal way still has its time.
    expect(await recoverAlertNotices()).toEqual(NONE);
    expect(await inboxOf(id)).toHaveLength(0);

    await alertDue(id);
    expect(await recoverAlertNotices()).toEqual({ ...NONE, queued: 1 });
    await settled();
    expect(await inboxOf(id)).toHaveLength(1);
    expect(calls()).toEqual(['/a', '/b']);
    expect((await sendsOf(id)).map((row) => [row.status, row.dueAt])).toEqual([['sent', null], ['sent', null]]);
    expect(await readAlert(id)).toMatchObject({ notifiedAt: expect.any(Date), noticesDueAt: null });

    expect(await recoverAlertNotices()).toEqual(NONE);
    expect(calls()).toEqual(['/a', '/b']);
  });

  it('the job runs twice, and the pass repeats it: still one notice each', async () => {
    startWorker();
    const id = await createAlert();
    await Promise.all([
      processAlertNotifications({ type: 'process-alert', alertId: id }),
      processAlertNotifications({ type: 'process-alert', alertId: id }),
    ]);
    await settled();
    await patchAlert(id, { noticesDueAt: minutes(-1), notifiedAt: null });
    expect(await recoverAlertNotices()).toEqual({ ...NONE, queued: 1 });
    await settled();
    expect(calls()).toEqual(['/a', '/b']);
    expect(await inboxOf(id)).toHaveLength(1);
  });

  it('two workers pass at the same time: one of them takes the alert', async () => {
    const id = await createAlert();
    await alertDue(id);
    const results = await Promise.all([recoverAlertNotices(), recoverAlertNotices()]);
    expect(results[0]!.queued + results[1]!.queued).toBe(1);
  });
});

describe('the job of one channel is gone', () => {
  it('that channel is sent once, and the other one is left alone', async () => {
    const id = await createAlert();
    await processAlertNotifications({ type: 'process-alert', alertId: id });
    // Prepared, and then every job is lost.
    await loseAllJobs();
    expect((await sendsOf(id)).map((row) => row.status)).toEqual(['pending', 'pending']);
    await getTestDb().update(alertNotifications).set({ status: 'sent', sentAt: new Date(), dueAt: null })
      .where(and(eq(alertNotifications.alertId, id), eq(alertNotifications.channelId, f.channels.a)));

    startWorker();
    expect(await recoverAlertNotices()).toEqual(NONE);
    await sendsDue(id);
    expect(await recoverAlertNotices()).toEqual({ ...NONE, queued: 1 });
    await settled();
    expect(calls()).toEqual(['/b']);
    expect((await sendsOf(id)).map((row) => row.status)).toEqual(['sent', 'sent']);
    expect(await recoverAlertNotices()).toEqual(NONE);
  });

  it('a send that a worker of the earlier version finished: only that row is settled', async () => {
    const [id, other] = [await createAlert(), await createAlert()];
    for (const alertId of [id, other]) await processAlertNotifications({ type: 'process-alert', alertId });
    await loseAllJobs();
    // It writes the result, and does not know the mark.
    await getTestDb().update(alertNotifications).set({ status: 'sent', sentAt: new Date(), dueAt: minutes(-1) }).where(eq(alertNotifications.alertId, id));
    expect(await recoverAlertNotices()).toEqual(NONE);
    expect((await sendsOf(id)).map((row) => [row.status, row.dueAt])).toEqual([['sent', null], ['sent', null]]);
    for (const row of await sendsOf(other)) expect(secondsAhead(row.dueAt)).toBeGreaterThan(SEND_GRACE_SECONDS - 30);
  });

  it('an alert that cannot be looked at does not hold up the others', async () => {
    startWorker();
    const bad = await createAlert();
    const good = f;
    f = { ...good, deviceId: (await createDevice({ orgId: good.orgId, siteId: good.siteId })).id };
    const id = await createAlert();
    broken.deviceId = good.deviceId;
    for (const alertId of [bad, id]) await alertDue(alertId);
    expect(await recoverAlertNotices()).toEqual({ ...NONE, queued: 1 });
    await settled();
    expect(await inboxOf(id)).toHaveLength(1);
    // It stays due.
    expect(secondsAhead((await readAlert(bad)).noticesDueAt)).toBeGreaterThan(SEND_GRACE_SECONDS - 30);
  });

  it('a send that failed for good is not tried again', async () => {
    http.fail = true;
    const id = await createAlert();
    await processAlertNotifications({ type: 'process-alert', alertId: id });
    await loseAllJobs();
    const { processSendNotification } = await import('../../services/notificationDispatcher');
    const send = { type: 'send' as const, alertId: id, channelId: f.channels.a };
    await expect(processSendNotification(send, { attemptsMade: 0, attempts: 2 })).rejects.toThrow();
    const rowOf = async () => (await sendsOf(id)).find((row) => row.channelId === f.channels.a)!;
    // Another try follows after 30 s; the pass only looks after that.
    expect((await rowOf()).status).toBe('failed');
    expect(secondsAhead((await rowOf()).dueAt)).toBeGreaterThan(SEND_GRACE_SECONDS + 15);
    await expect(processSendNotification(send, { attemptsMade: 1, attempts: 2 })).rejects.toThrow();
    expect(await rowOf()).toMatchObject({ status: 'failed', dueAt: null, errorMessage: expect.stringContaining('503') });
  });
});

describe('the rate limit of the organization is full', () => {
  const key = () => `notify:${f.orgId}:webhook`;
  /** `count` sends went out `ago` seconds ago. */
  const sent = (count: number, ago: number) => getRedis()!.zadd(key(), ...Array.from({ length: count }, (_, i) =>
    [Date.now() - ago * 1000, `earlier-${i}-${randomUUID()}`]).flat());
  const limitEnds = () => getRedis()!.del(key());

  it('the sends get the time at which the limit ends, and go out then, once each', async () => {
    startWorker();
    await sent(60, 100);
    const id = await createAlert();
    await processAlertNotifications({ type: 'process-alert', alertId: id });
    await settled();
    expect(calls()).toEqual([]);
    for (const row of await sendsOf(id)) {
      expect(row).toMatchObject({ status: 'failed', errorMessage: 'Rate limited' });
      expect(Math.abs(secondsAhead(row.dueAt) - 200)).toBeLessThan(15);
    }
    // They do not count themselves, so the limit ends.
    expect(await getRedis()!.zcard(key())).toBe(60);
    expect(await recoverAlertNotices()).toEqual(NONE);
    await limitEnds();
    await sendsDue(id);
    expect(await recoverAlertNotices()).toEqual({ ...NONE, queued: 2 });
    await settled();
    expect(calls()).toEqual(['/a', '/b']);
    expect((await sendsOf(id)).map((row) => [row.status, row.dueAt])).toEqual([['sent', null], ['sent', null]]);
  });

  it('more sends wait than the limit has room for: the rest get a new time', async () => {
    startWorker();
    await sent(60, 100);
    const ids = [await createAlert(), await createAlert()];
    for (const alertId of ids) await processAlertNotifications({ type: 'process-alert', alertId });
    await settled();
    await limitEnds();
    await sent(57, 10);
    for (const id of ids) await sendsDue(id);
    expect(await recoverAlertNotices()).toEqual({ ...NONE, queued: 4 });
    await settled();
    const rows = (await Promise.all(ids.map(sendsOf))).flat();
    expect(rows.map((row) => row.status).sort()).toEqual(['failed', 'sent', 'sent', 'sent']);
    expect(secondsAhead(rows.find((row) => row.status === 'failed')!.dueAt)).toBeGreaterThan(200);
    await limitEnds();
    for (const id of ids) await sendsDue(id);
    expect(await recoverAlertNotices()).toEqual({ ...NONE, queued: 1 });
    await settled();
    expect(http.calls).toHaveLength(4);
  });

  it('a retry that meets the limit is kept too', async () => {
    http.fail = true;
    const id = await createAlert();
    await processAlertNotifications({ type: 'process-alert', alertId: id });
    await loseAllJobs();
    const { processSendNotification } = await import('../../services/notificationDispatcher');
    const send = { type: 'send' as const, alertId: id, channelId: f.channels.a };
    await expect(processSendNotification(send, { attemptsMade: 0, attempts: 2 })).rejects.toThrow();
    await sent(60, 100);
    expect(await processSendNotification(send, { attemptsMade: 1, attempts: 2 })).toMatchObject({ success: false });
    const row = (await sendsOf(id)).find((each) => each.channelId === f.channels.a)!;
    expect(row).toMatchObject({ status: 'failed', errorMessage: 'Rate limited' });
    expect(secondsAhead(row.dueAt)).toBeGreaterThan(180);
  });

  it('somebody takes the alert while its sends wait: nothing is sent', async () => {
    startWorker();
    await sent(60, 100);
    const id = await createAlert();
    await processAlertNotifications({ type: 'process-alert', alertId: id });
    await settled();
    await patchAlert(id, { status: 'acknowledged' });
    await limitEnds();
    await sendsDue(id);
    await recoverAlertNotices();
    await settled();
    expect(calls()).toEqual([]);
    for (const row of await sendsOf(id)) expect(row).toMatchObject({ status: 'failed', dueAt: null, errorMessage: expect.stringMatching(/^Not sent: the alert was.*Rate limited/) });
  });
});

describe('who gets nothing', () => {
  it('alerts that were open before the upgrade: nothing is touched and nothing is sent', async () => {
    startWorker();
    const id = await createAlert();
    // What the earlier version leaves: no marks, and sends in every state.
    await patchAlert(id, { noticesDueAt: null, notifiedAt: null });
    await getTestDb().insert(alertNotifications).values([
      { alertId: id, channelId: f.channels.a, status: 'pending' },
      { alertId: id, channelId: f.channels.b, status: 'failed', errorMessage: 'Rate limited' },
      { alertId: id, channelId: f.channels.pager, status: 'sent', sentAt: new Date() },
    ]);
    const before = [await readAlert(id), await sendsOf(id)];
    for (let i = 0; i < 3; i++) expect(await recoverAlertNotices()).toEqual(NONE);
    await settled();
    expect([await readAlert(id), await sendsOf(id)]).toEqual(before);
    expect(calls()).toEqual([]);
    expect(await inboxOf(id)).toHaveLength(0);
  });

  it.each(['acknowledged', 'resolved', 'suppressed', 'dismissed'] as const)('an alert that is %s', async (status) => {
    startWorker();
    const [unprepared, prepared] = [await createAlert(), await createAlert()];
    await processAlertNotifications({ type: 'process-alert', alertId: prepared });
    await worker!.close();
    worker = undefined;
    await loseAllJobs();
    http.calls.length = 0;
    await getTestDb().update(alertNotifications).set({ status: 'pending', dueAt: minutes(-1) }).where(eq(alertNotifications.alertId, prepared));
    for (const id of [unprepared, prepared]) await patchAlert(id, { status, noticesDueAt: minutes(-1) });

    expect(await recoverAlertNotices()).toEqual({ ...NONE, closed: 4 });
    startWorker();
    await settled();
    expect(calls()).toEqual([]);
    expect((await readAlert(unprepared)).noticesDueAt).toBeNull();
    for (const row of await sendsOf(prepared)) expect(row).toMatchObject({ status: 'failed', dueAt: null, errorMessage: expect.stringMatching(/^Not sent: the alert was/) });
  });

  it('an alert that somebody takes between the pass and its job', async () => {
    const id = await createAlert();
    await alertDue(id);
    expect(await recoverAlertNotices()).toEqual({ ...NONE, queued: 1 });
    await patchAlert(id, { status: 'acknowledged' });
    startWorker();
    await settled();
    expect(calls()).toEqual([]);
    expect(await inboxOf(id)).toHaveLength(0);
    expect((await readAlert(id)).noticesDueAt).toBeNull();
  });

  it('alerts whose notices are more than an hour late, however many there are', async () => {
    startWorker();
    const id = await createAlert();
    await getTestDb().execute(sql`
      INSERT INTO alerts (org_id, device_id, owner_kind, severity, title, status, created_at, notices_due_at)
      SELECT ${f.orgId}, ${f.deviceId}, 'device', 'high', 'Old', 'active', now() - interval '61 minutes', now() - interval '59 minutes'
        FROM generate_series(1, 300)`);
    await patchAlert(id, { createdAt: minutes(-61), noticesDueAt: minutes(-59) });
    // However many are late, one that is not late is served in the same pass.
    const fresh = await createAlert();
    await alertDue(fresh);
    expect(await recoverAlertNotices()).toEqual({ ...NONE, too_late: 301, queued: 1 });
    expect(await recoverAlertNotices()).toEqual(NONE);
    await settled();
    expect(calls()).toEqual(['/a', '/b']);
    expect((await readAlert(id)).noticesDueAt).toBeNull();
  });

  it('nobody, when the worker was away for hours and Redis kept the jobs', async () => {
    const { dispatchAlertNotifications } = await import('../../services/notificationDispatcher');
    const [unprepared, prepared] = [await createAlert(), await createAlert()];
    await dispatchAlertNotifications(unprepared);
    await processAlertNotifications({ type: 'process-alert', alertId: prepared });
    await getTestDb().update(alertNotifications).set({ createdAt: minutes(-180), dueAt: minutes(-175) }).where(eq(alertNotifications.alertId, prepared));
    for (const id of [unprepared, prepared]) await patchAlert(id, { createdAt: minutes(-180), noticesDueAt: minutes(-178) });
    await patchAlert(prepared, { noticesDueAt: null });
    expect(await getNotificationQueue().getJobCountByTypes('waiting', 'prioritized')).toBe(3);

    startWorker();
    await settled();
    expect(calls()).toEqual([]);
    expect(await inboxOf(unprepared)).toHaveLength(0);
    for (const row of await sendsOf(prepared)) expect(row).toMatchObject({ status: 'failed', dueAt: null, errorMessage: 'Not sent within an hour' });
    expect(await recoverAlertNotices()).toEqual(NONE);
  });

  it('a send whose job comes ten minutes late, when somebody has taken the alert meanwhile', async () => {
    const id = await createAlert();
    await processAlertNotifications({ type: 'process-alert', alertId: id });
    await getTestDb().update(alertNotifications).set({ createdAt: minutes(-10), dueAt: minutes(-5) }).where(eq(alertNotifications.alertId, id));
    await patchAlert(id, { status: 'acknowledged' });
    startWorker();
    await settled();
    expect(calls()).toEqual([]);
    for (const row of await sendsOf(id)) expect(row).toMatchObject({ status: 'failed', dueAt: null, errorMessage: 'Not sent: the alert was already acknowledged' });
  });

  it('a topology alert that is opened silently; one that is announced is followed up', async () => {
    const open = (notify: boolean) => sys(() => openTopologyPolicyAlert({
      scope: { orgId: f.orgId, siteId: f.siteId },
      policy: { id: randomUUID(), key: 'gateway', definition: { recipeId: 'gateway_reachability' } as never },
      contextKey: 'wan', family: 'ipv4', occurrenceKey: randomUUID(), originDeviceId: f.deviceId, runId: null,
      consecutiveFailures: 3, notify, now: new Date(),
    }));
    expect((await readAlert((await open(false)).alertId)).noticesDueAt).toBeNull();
    expect((await readAlert((await open(true)).alertId)).noticesDueAt).not.toBeNull();
  });

  it('late sends do not hold up the others', async () => {
    const [late, fresh] = [await createAlert(), await createAlert()];
    for (const id of [late, fresh]) await processAlertNotifications({ type: 'process-alert', alertId: id });
    await loseAllJobs();
    await getTestDb().execute(sql`
      INSERT INTO notification_channels (org_id, name, type) SELECT ${f.orgId}, 'extra ' || n, 'webhook' FROM generate_series(1, 250) AS n`);
    await getTestDb().execute(sql`
      INSERT INTO alert_notifications (alert_id, channel_id, status, created_at, due_at)
      SELECT ${late}, id, 'pending', now() - interval '61 minutes', now() - interval '56 minutes' FROM notification_channels
       WHERE org_id = ${f.orgId} AND name LIKE 'extra %'`);
    await getTestDb().update(alertNotifications).set({ createdAt: minutes(-61) }).where(eq(alertNotifications.alertId, late));
    for (const id of [late, fresh]) await sendsDue(id);
    expect(await recoverAlertNotices()).toEqual({ ...NONE, too_late: 252, queued: 2 });
  });

  it.each(['acknowledged', 'suppressed'] as const)('first notices whose job comes ten minutes late, when the alert is %s by then', async (status) => {
    const { dispatchAlertNotifications } = await import('../../services/notificationDispatcher');
    const [late, prompt] = [await createAlert(), await createAlert()];
    for (const id of [late, prompt]) await dispatchAlertNotifications(id);
    await patchAlert(late, { status, createdAt: minutes(-10) });
    if (status === 'acknowledged') await patchAlert(prompt, { status });
    startWorker();
    await settled();
    expect(await inboxOf(late)).toHaveLength(0);
    // Taken within the first two minutes: everybody is still told.
    expect(await inboxOf(prompt)).toHaveLength(1);
    expect(calls()).toEqual(['/a', '/b']);
  });

  it('an alert that is snoozed for a time, until the snooze is over', async () => {
    startWorker();
    const id = await createAlert();
    await patchAlert(id, { status: 'suppressed', suppressedUntil: minutes(20), noticesDueAt: minutes(-1) });
    expect(await recoverAlertNotices()).toEqual({ ...NONE, held: 1 });
    expect(secondsAhead((await readAlert(id)).noticesDueAt)).toBeGreaterThan(20 * 60);
    await patchAlert(id, { suppressedUntil: minutes(-1) });
    expect(await sys(reapExpiredSuppressions)).toBe(1);
    expect(await recoverAlertNotices()).toEqual({ ...NONE, queued: 1 });
    await settled();
    expect(calls()).toEqual(['/a', '/b']);
  });

  it('the sends of an alert that is snoozed for a time, until the snooze is over', async () => {
    const id = await createAlert();
    await processAlertNotifications({ type: 'process-alert', alertId: id });
    // One job is lost; the other comes ten minutes late, in the snooze.
    await (await getNotificationQueue().getJob(`alert-send-${id}-${f.channels.a}-0`))!.remove();
    await getTestDb().update(alertNotifications).set({ createdAt: minutes(-10) }).where(eq(alertNotifications.alertId, id));
    await patchAlert(id, { status: 'suppressed', suppressedUntil: minutes(20) });
    startWorker();
    await settled();
    await sendsDue(id);
    expect(await recoverAlertNotices()).toEqual({ ...NONE, held: 2 });
    for (const row of await sendsOf(id)) {
      expect(row.status).toBe('pending');
      expect(secondsAhead(row.dueAt)).toBeGreaterThan(20 * 60);
    }
    expect(calls()).toEqual([]);

    await patchAlert(id, { suppressedUntil: minutes(-1) });
    expect(await sys(reapExpiredSuppressions)).toBe(1);
    await sendsDue(id);
    // The two sends, and the alert for its escalation.
    expect(await recoverAlertNotices()).toEqual({ ...NONE, queued: 3 });
    await settled();
    expect(calls()).toEqual(['/a', '/b']);
  });

  it('the sends of an alert whose snooze a person ends early: they go out then', async () => {
    const id = await createAlert();
    await processAlertNotifications({ type: 'process-alert', alertId: id });
    await loseAllJobs();
    await patchAlert(id, { status: 'suppressed', suppressedUntil: minutes(120) });
    await sendsDue(id);
    expect(await recoverAlertNotices()).toEqual({ ...NONE, held: 2 });

    // One of them is being tried at this moment: it keeps its time.
    const trying = minutes(4);
    await getTestDb().update(alertNotifications).set({ dueAt: trying })
      .where(and(eq(alertNotifications.alertId, id), eq(alertNotifications.channelId, f.channels.a)));
    expect((await unmute(id)).status).toBe(200);
    expect((await sendsOf(id)).find((row) => row.channelId === f.channels.a)!.dueAt).toEqual(trying);
    startWorker();
    // The send, and the alert for its escalation.
    expect(await recoverAlertNotices()).toEqual({ ...NONE, queued: 2 });
    await settled();
    expect(calls()).toEqual(['/b']);
  });

  it('a snooze that ends while the pass puts the sends off: the pass leaves them to the next one', async () => {
    const id = await createAlert();
    await processAlertNotifications({ type: 'process-alert', alertId: id });
    await loseAllJobs();
    await patchAlert(id, { status: 'suppressed', suppressedUntil: minutes(120), noticesDueAt: null });
    await sendsDue(id);
    await getTestDb().transaction(async (tx) => {
      await tx.update(alerts).set({ status: 'active', suppressedUntil: null }).where(eq(alerts.id, id));
      expect(await recoverAlertNotices()).toEqual(NONE);
    });
    startWorker();
    expect(await recoverAlertNotices()).toEqual({ ...NONE, queued: 2 });
    await settled();
    expect(calls()).toEqual(['/a', '/b']);
  });

  it('the sends of an alert whose snooze lasts longer than the hour', async () => {
    const id = await createAlert();
    await processAlertNotifications({ type: 'process-alert', alertId: id });
    await loseAllJobs();
    await patchAlert(id, { status: 'suppressed', suppressedUntil: minutes(20) });
    await getTestDb().update(alertNotifications).set({ createdAt: minutes(-61) }).where(eq(alertNotifications.alertId, id));
    await sendsDue(id);
    expect(await recoverAlertNotices()).toEqual({ ...NONE, closed: 2 });
    for (const row of await sendsOf(id)) expect(row).toMatchObject({ status: 'failed', dueAt: null, errorMessage: 'Not sent: the alert was snoozed' });
  });

  it('another try of a send that the pass has closed; the row still says what the provider answered', async () => {
    const { processSendNotification } = await import('../../services/notificationDispatcher');
    const id = await createAlert();
    await processAlertNotifications({ type: 'process-alert', alertId: id });
    await loseAllJobs();
    const send = { type: 'send' as const, alertId: id, channelId: f.channels.a };
    http.fail = true;
    await expect(processSendNotification(send, { attemptsMade: 0, attempts: 3 })).rejects.toThrow();
    http.fail = false;
    http.calls.length = 0;
    await patchAlert(id, { status: 'resolved' });
    await sendsDue(id);
    expect(await recoverAlertNotices()).toEqual({ ...NONE, closed: 2 });
    await processSendNotification(send, { attemptsMade: 1, attempts: 3 });
    expect(calls()).toEqual([]);
    expect((await sendsOf(id)).find((row) => row.channelId === f.channels.a)).toMatchObject({
      status: 'failed', dueAt: null, errorMessage: expect.stringMatching(/^Not sent: the alert was already resolved.*503/),
    });
  });

  it('a try that has read the row when the pass closes it', async () => {
    const { processSendNotification } = await import('../../services/notificationDispatcher');
    const id = await createAlert();
    await processAlertNotifications({ type: 'process-alert', alertId: id });
    await loseAllJobs();
    await getTestDb().update(alertNotifications).set({ createdAt: minutes(-10), dueAt: minutes(-1) }).where(eq(alertNotifications.alertId, id));
    // Between its look at the row and its claim.
    maintenance.during = async () => {
      await patchAlert(id, { status: 'resolved' });
      expect(await recoverAlertNotices()).toEqual({ ...NONE, closed: 2 });
    };
    expect(await processSendNotification({ type: 'send', alertId: id, channelId: f.channels.a })).toMatchObject({ success: true });
    expect(maintenance.during).toBeNull();
    expect(calls()).toEqual([]);
    for (const row of await sendsOf(id)) expect(row).toMatchObject({ status: 'failed', dueAt: null, errorMessage: 'Not sent: the alert was already resolved' });
  });

  it('a send that waited for more than an hour says so', async () => {
    const id = await createAlert();
    await processAlertNotifications({ type: 'process-alert', alertId: id });
    await loseAllJobs();
    await getTestDb().update(alertNotifications).set({ createdAt: minutes(-61), dueAt: minutes(-1) }).where(eq(alertNotifications.alertId, id));
    expect(await recoverAlertNotices()).toEqual({ ...NONE, too_late: 2 });
    for (const row of await sendsOf(id)) expect(row).toMatchObject({ status: 'failed', dueAt: null, errorMessage: 'Not sent within an hour' });
  });

  it('a device in a maintenance window, until the window ends', async () => {
    startWorker();
    const [policy] = await getTestDb().insert(configurationPolicies).values({ orgId: f.orgId, name: 'Maintenance', status: 'active' }).returning();
    const [link] = await getTestDb().insert(configPolicyFeatureLinks).values({ configPolicyId: policy!.id, featureType: 'maintenance' }).returning();
    await getTestDb().insert(configPolicyMaintenanceSettings).values({
      featureLinkId: link!.id, recurrence: 'daily', durationHours: 24, timezone: 'UTC', suppressAlerts: true, windowStart: '00:00',
    } as never);
    const [assignment] = await getTestDb().insert(configPolicyAssignments).values({
      configPolicyId: policy!.id, level: 'organization', targetId: f.orgId, priority: 0,
    }).returning();
    const id = await createAlert();
    await alertDue(id);
    expect(await recoverAlertNotices()).toEqual({ ...NONE, held: 1 });
    expect(secondsAhead((await readAlert(id)).noticesDueAt)).toBeGreaterThan(SEND_GRACE_SECONDS - 20);
    // The alert's own job, when it comes late, waits for the end of the window too.
    await patchAlert(id, { createdAt: minutes(-10) });
    await processAlertNotifications({ type: 'process-alert', alertId: id });
    expect(await inboxOf(id)).toHaveLength(0);
    expect((await readAlert(id)).noticesDueAt).not.toBeNull();
    await getTestDb().delete(configPolicyAssignments).where(eq(configPolicyAssignments.id, assignment!.id));
    await alertDue(id);
    expect(await recoverAlertNotices()).toEqual({ ...NONE, queued: 1 });
    await settled();
    expect(calls()).toEqual(['/a', '/b']);
  });
});

describe('a topology alert whose origin device has moved to another organization', () => {
  it('does not wait for the maintenance window of that organization', async () => {
    startWorker();
    const { alertId } = await sys(() => openTopologyPolicyAlert({
      scope: { orgId: f.orgId, siteId: f.siteId },
      policy: { id: randomUUID(), key: 'gateway', definition: { recipeId: 'gateway_reachability' } as never },
      contextKey: 'wan', family: 'ipv4', occurrenceKey: randomUUID(), originDeviceId: f.deviceId, runId: null,
      consecutiveFailures: 3, notify: true, now: new Date(),
    }));
    const elsewhere = await seed();
    await getTestDb().update(devices).set({ orgId: elsewhere.orgId, siteId: elsewhere.siteId }).where(eq(devices.id, f.deviceId));
    const [policy] = await getTestDb().insert(configurationPolicies).values({ orgId: elsewhere.orgId, name: 'Maintenance', status: 'active' }).returning();
    const [link] = await getTestDb().insert(configPolicyFeatureLinks).values({ configPolicyId: policy!.id, featureType: 'maintenance' }).returning();
    await getTestDb().insert(configPolicyMaintenanceSettings).values({
      featureLinkId: link!.id, recurrence: 'daily', durationHours: 24, timezone: 'UTC', suppressAlerts: true, windowStart: '00:00',
    } as never);
    await getTestDb().insert(configPolicyAssignments).values({ configPolicyId: policy!.id, level: 'organization', targetId: elsewhere.orgId, priority: 0 });
    await alertDue(alertId);
    expect(await recoverAlertNotices()).toEqual({ ...NONE, queued: 1 });
    await settled();
    expect(calls()).toEqual(['/a', '/b']);
  });
});

describe('escalation steps', () => {
  const pageCalls = () => http.calls.filter((path) => path === '/pager').length;
  const pages = async (id: string) => (await inboxOf(id)).filter((row) => row.dedupeKey?.startsWith('escalation:')).length;

  beforeEach(async () => { f = await seed({ escalation: true }); });

  it('are checked five minutes after they are due, and keep their times when the jobs are lost', async () => {
    startWorker();
    const id = await createAlert();
    await processAlertNotifications({ type: 'process-alert', alertId: id });
    await settled();
    expect(secondsAhead((await readAlert(id)).noticesDueAt)).toBeGreaterThan(35 * 60 - 20);
    expect(await getNotificationQueue().getDelayedCount()).toBe(6);

    // The first notices went out 31 minutes ago, and then Redis lost the steps.
    await loseAllJobs();
    await patchAlert(id, { notifiedAt: minutes(-31), noticesDueAt: minutes(-1) });
    expect(await recoverAlertNotices()).toEqual({ ...NONE, queued: 1 });
    await settled();
    // The step that was due fired now; the next one waits for its own time.
    await vi.waitFor(() => expect(pageCalls()).toBe(1));
    expect(await pages(id)).toBe(1);
    const delayed = await getNotificationQueue().getDelayed();
    expect(delayed.map((job) => Math.round(job.opts.delay! / 60_000))).toEqual([29, 29, 29]);
    // The event of the step moved the check to five minutes after the next step.
    await vi.waitFor(async () => expect(secondsAhead((await readAlert(id)).noticesDueAt)).toBeGreaterThan(33 * 60));
    // The first notices are not repeated.
    expect(calls().filter((path) => path !== '/pager')).toEqual(['/a', '/b']);
  });

  it('fire once when the pass repeats a step, and the last step ends the follow-up', async () => {
    startWorker();
    const id = await createAlert();
    await processAlertNotifications({ type: 'process-alert', alertId: id });
    await settled();
    await loseAllJobs();
    for (let i = 0; i < 2; i++) {
      await patchAlert(id, { notifiedAt: minutes(-61), noticesDueAt: minutes(-1) });
      await recoverAlertNotices();
      await settled();
      await vi.waitFor(async () => expect((await readAlert(id)).noticesDueAt).toBeNull());
    }
    // Both steps were less than an hour late: each one once.
    expect(pageCalls()).toBe(2);
    expect(await pages(id)).toBe(2);
    const steps = published.of(f.orgId).filter((event) => event.type === 'alert.escalated');
    expect(new Set(steps.map((event) => event.id)).size).toBe(2);
  });

  it('a step whose event ran, but whose jobs are gone, still pages everybody', async () => {
    const { runEscalationEvent } = await import('../../services/delivery/escalationExecution');
    startWorker();
    const id = await createAlert();
    await processAlertNotifications({ type: 'process-alert', alertId: id });
    await settled();
    const event = (await getNotificationQueue().getDelayed()).map((job) => job.data)
      .find((data) => data.type === 'escalation-event' && data.escalationStep === 1);
    await loseAllJobs();
    await runEscalationEvent(event as Parameters<typeof runEscalationEvent>[0], sys);
    expect(await pages(id)).toBe(1);
    expect(pageCalls()).toBe(0);
    await sendsDue(id);
    expect(await recoverAlertNotices()).toEqual({ ...NONE, queued: 1 });
    await settled();
    expect(pageCalls()).toBe(1);
  });

  it('the send jobs of a step and its event run at the same time without getting in each other\'s way', async () => {
    startWorker();
    const ids = await Promise.all(Array.from({ length: 12 }, () => createAlert()));
    for (const id of ids) {
      await processAlertNotifications({ type: 'process-alert', alertId: id });
      await patchAlert(id, { notifiedAt: minutes(-61), noticesDueAt: minutes(-1) });
    }
    await settled();
    await loseAllJobs();
    expect(await recoverAlertNotices()).toEqual({ ...NONE, queued: 12 });
    await settled();
    await vi.waitFor(async () => { for (const id of ids) expect((await readAlert(id)).noticesDueAt).toBeNull(); });
    expect(pageCalls()).toBe(24);
    // A job that lost a deadlock would wait here for its next try.
    expect(await getNotificationQueue().getDelayedCount()).toBe(0);
  });

  it('nobody is paged when the worker was away for three hours and Redis kept the jobs', async () => {
    const id = await createAlert();
    await processAlertNotifications({ type: 'process-alert', alertId: id });
    // As they were queued three hours ago, by this version and by an earlier one.
    const queue = getNotificationQueue();
    const waiting = await queue.getDelayed();
    expect(waiting).toHaveLength(6);
    for (const [index, job] of waiting.entries()) {
      const { dueAt, ...data } = job.data as { dueAt: string };
      await job.remove();
      await queue.add(job.name, index % 2 ? data : { ...data, dueAt: new Date(Date.parse(dueAt) - 3 * 3_600_000).toISOString() }, {
        ...job.opts, timestamp: Date.now() - 3 * 3_600_000 - 60_000,
      });
    }
    await patchAlert(id, { createdAt: minutes(-181), notifiedAt: minutes(-181), noticesDueAt: minutes(-145) });
    await getTestDb().update(alertNotifications).set({ createdAt: minutes(-181), dueAt: minutes(-176) }).where(eq(alertNotifications.alertId, id));

    startWorker();
    await settled();
    await vi.waitFor(async () => expect((await readAlert(id)).noticesDueAt).toBeNull());
    expect(await recoverAlertNotices()).toEqual(NONE);
    expect(calls()).toEqual([]);
    expect(await pages(id)).toBe(0);
    expect(published.of(f.orgId).filter((event) => event.type === 'alert.escalated')).toEqual([]);
    const sends = await sendsOf(id);
    expect(sends.map((row) => row.escalationStep)).toEqual([0, 0, 1, 2]);
    for (const row of sends) expect(row).toMatchObject({ status: 'failed', dueAt: null, errorMessage: 'Not sent within an hour' });
  });

  it('taken, then snoozed, then open again: the steps go on', async () => {
    const { cancelAlertEscalations } = await import('../../services/notificationDispatcher');
    startWorker();
    const id = await createAlert();
    await processAlertNotifications({ type: 'process-alert', alertId: id });
    await settled();
    await patchAlert(id, { status: 'acknowledged' });
    expect(await cancelAlertEscalations(id)).toBe(6);
    // Its check comes while it is taken, and ends the follow-up.
    await patchAlert(id, { notifiedAt: minutes(-40), noticesDueAt: minutes(-5) });
    expect(await recoverAlertNotices()).toEqual({ ...NONE, closed: 1 });
    expect((await readAlert(id)).noticesDueAt).toBeNull();

    await patchAlert(id, { status: 'suppressed', suppressedUntil: minutes(-1) });
    expect(await sys(reapExpiredSuppressions)).toBe(1);
    expect(await recoverAlertNotices()).toEqual({ ...NONE, queued: 1 });
    await settled();
    // The step of ten minutes ago fires; the one in twenty minutes waits.
    await vi.waitFor(() => expect(pageCalls()).toBe(1));
    expect((await getNotificationQueue().getDelayed()).map((job) => (job.data as { escalationStep: number }).escalationStep)).toEqual([2, 2, 2]);
  });

  it('a step that is lost is found, also when the step a minute after it fires', async () => {
    const { runEscalationEvent } = await import('../../services/delivery/escalationExecution');
    startWorker();
    const id = await createAlert();
    await processAlertNotifications({ type: 'process-alert', alertId: id });
    await settled();
    await loseAllJobs();
    await getTestDb().update(escalationPolicies).set({
      steps: [59, 60].map((delayMinutes) => ({ delayMinutes, channelIds: [f.channels.pager], userIds: [f.userId] })),
    } as never).where(eq(escalationPolicies.orgId, f.orgId));
    await patchAlert(id, { notifiedAt: minutes(-60), noticesDueAt: minutes(4) });
    // Step 1 was due a minute ago and is gone; step 2, the last one, fires.
    await runEscalationEvent({
      type: 'escalation-event', alertId: id, escalationStep: 2, escalationPolicyId: randomUUID(), dueAt: minutes(0).toISOString(),
      nextDueAt: null, channelIds: [f.channels.pager], userIds: [f.userId],
    }, sys);
    expect(secondsAhead((await readAlert(id)).noticesDueAt)).toBeGreaterThan(3 * 60);

    await alertDue(id);
    expect(await recoverAlertNotices()).toMatchObject({ queued: 1 });
    await settled();
    await vi.waitFor(async () => expect((await readAlert(id)).noticesDueAt).toBeNull());
    expect((await inboxOf(id)).filter((row) => row.dedupeKey?.startsWith('escalation:')).length).toBe(2);
    expect((await sendsOf(id)).filter((row) => row.escalationStep > 0).map((row) => [row.escalationStep, row.status])).toEqual([[1, 'sent'], [2, 'pending']]);
  });

  it('the check only moves forward, and not before the first notices are out', async () => {
    const { runEscalationEvent } = await import('../../services/delivery/escalationExecution');
    const id = await createAlert();
    const fire = (escalationStep: number, nextDueAt: string | null) => runEscalationEvent({
      type: 'escalation-event', alertId: id, escalationStep, escalationPolicyId: randomUUID(), nextDueAt,
    }, sys);
    // The inbox notice is still owed: a step that fires must not end its follow-up.
    const owed = (await readAlert(id)).noticesDueAt;
    await fire(1, null);
    expect((await readAlert(id)).noticesDueAt).toEqual(owed);

    await patchAlert(id, { notifiedAt: new Date() });
    await fire(2, minutes(60).toISOString());
    await fire(1, minutes(30).toISOString());
    expect(secondsAhead((await readAlert(id)).noticesDueAt)).toBeGreaterThan(64 * 60);
    await fire(3, null);
    await fire(2, minutes(60).toISOString());
    expect((await readAlert(id)).noticesDueAt).toBeNull();
  });

  it('are left out when they are more than an hour late', async () => {
    startWorker();
    const id = await createAlert();
    await processAlertNotifications({ type: 'process-alert', alertId: id });
    await settled();
    await loseAllJobs();
    await patchAlert(id, { createdAt: minutes(-95), notifiedAt: minutes(-95), noticesDueAt: minutes(-1) });
    await recoverAlertNotices();
    await settled();
    await vi.waitFor(async () => expect((await readAlert(id)).noticesDueAt).toBeNull());
    // Step 1 was due 65 minutes ago, step 2 35 minutes ago.
    expect(pageCalls()).toBe(1);
    expect((await sendsOf(id)).filter((row) => row.escalationStep > 0).map((row) => row.escalationStep)).toEqual([2]);
  });
});
