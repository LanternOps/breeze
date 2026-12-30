/**
 * SMS alert retries through the real queue and worker, with a fake Twilio
 * client: a retry texts only the numbers that have not had the alert yet.
 */
import './setup';

import { randomUUID } from 'crypto';
import { Job, type Worker } from 'bullmq';
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { create } = vi.hoisted(() => ({ create: vi.fn() }));
vi.mock('twilio', () => ({ default: () => ({ messages: { create } }) }));

import { alertNotifications, alerts, devices, notificationChannelConfigs, notificationChannels } from '../../db/schema';
import {
  createNotificationWorker, getNotificationQueue, notificationJobAttempts, shutdownNotificationDispatcher,
} from '../../services/notificationDispatcher';
import { createOrganization, createPartner, createSite } from './db-utils';
import { getTestDb } from './setup';

const [A, B, C, D] = ['+15550000001', '+15550000002', '+15550000003', '+15550000004'] as const;
const PERMANENT = 21211;
const TRANSIENT = 20429;

/** Twilio error codes each number answers with, one per call; then it accepts. */
let failures: Record<string, number[]>;
let texted: string[];
let worker: Worker;

beforeEach(() => {
  vi.stubEnv('TWILIO_ACCOUNT_SID', `AC${'0'.repeat(32)}`);
  vi.stubEnv('TWILIO_AUTH_TOKEN', 'test-token');
  vi.stubEnv('TWILIO_PHONE_NUMBER', '+15005550006');
  failures = {};
  texted = [];
  create.mockImplementation(async ({ to }: { to: string }) => {
    texted.push(to);
    const code = failures[to]?.shift();
    if (code) throw Object.assign(new Error(`fake ${code}`), { code });
    return { sid: `SM${randomUUID()}` };
  });
  worker = createNotificationWorker();
});

afterEach(async () => {
  await worker.close();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

afterAll(() => shutdownNotificationDispatcher());

async function seed(phoneNumbers: string[]) {
  const db = getTestDb();
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner!.id });
  const site = await createSite({ orgId: org!.id });
  const [device] = await db.insert(devices).values({
    orgId: org!.id, siteId: site!.id, agentId: randomUUID(), hostname: 'host', osType: 'windows',
    osVersion: '11', architecture: 'x64', agentVersion: '1.0.0',
  }).returning();
  const [channel] = await db.insert(notificationChannels).values({ orgId: org!.id, name: 'On call', type: 'sms' }).returning();
  await db.insert(notificationChannelConfigs).values({ channelId: channel!.id, config: { phoneNumbers } });
  const addAlert = async () => (await db.insert(alerts).values({
    deviceId: device!.id, orgId: org!.id, severity: 'high', title: 'Disk full', message: 'C: is full',
  }).returning())[0]!.id;
  return { channelId: channel!.id, alertId: await addAlert(), addAlert };
}

const setNumbers = (channelId: string, phoneNumbers: string[]) => getTestDb()
  .update(notificationChannelConfigs).set({ config: { phoneNumbers } }).where(eq(notificationChannelConfigs.channelId, channelId));

/** Queues one send with the options the dispatcher uses. */
const enqueue = (alertId: string, channelId: string, escalationStep?: number) => getNotificationQueue().add(
  'send', { type: 'send', alertId, channelId, escalationStep },
  {
    attempts: notificationJobAttempts('sms', {}), backoff: { type: 'exponential', delay: 30_000 },
    removeOnComplete: true, removeOnFail: { count: 100 }, jobId: `alert-send-${alertId}-${channelId}-${escalationStep ?? 0}`,
  },
);

/** Runs the job to its end, skipping backoff waits. A completed job is removed, so its state is `unknown`. */
async function settle(job: Job, beforeRetry?: () => Promise<unknown>): Promise<'sent' | 'failed'> {
  for (;;) {
    const state = await vi.waitFor(async () => {
      const current = await job.getState();
      expect(['delayed', 'failed', 'unknown']).toContain(current);
      return current;
    }, { timeout: 10_000, interval: 25 });
    if (state !== 'delayed') return state === 'failed' ? 'failed' : 'sent';
    await beforeRetry?.();
    await job.promote();
  }
}

const row = async (alertId: string) => (await getTestDb().select({ status: alertNotifications.status, errorMessage: alertNotifications.errorMessage })
  .from(alertNotifications).where(eq(alertNotifications.alertId, alertId)))[0];

describe('SMS alert retries', () => {
  it('stops after one attempt when every failure is permanent', async () => {
    const { alertId, channelId } = await seed([A, B, C]);
    failures[B] = [PERMANENT, PERMANENT, PERMANENT];

    expect(await settle(await enqueue(alertId, channelId))).toBe('failed');

    expect(texted).toEqual([A, B, C]);
    expect(await row(alertId)).toEqual({ status: 'failed', errorMessage: `${B}: fake ${PERMANENT}` });
  });

  it('retries only the number that failed for a passing reason', async () => {
    const { alertId, channelId } = await seed([A, B, C]);
    failures[B] = [TRANSIENT];

    expect(await settle(await enqueue(alertId, channelId))).toBe('sent');

    expect(texted).toEqual([A, B, C, B]);
    expect(await row(alertId)).toEqual({ status: 'sent', errorMessage: null });
  });

  it('keeps retrying the transient failure next to a permanent one', async () => {
    const { alertId, channelId } = await seed([A, B, C]);
    failures[B] = [PERMANENT, PERMANENT, PERMANENT];
    failures[C] = [TRANSIENT];

    expect(await settle(await enqueue(alertId, channelId))).toBe('failed');

    expect(texted).toEqual([A, B, C, B, C]);
    expect(await row(alertId)).toEqual({ status: 'failed', errorMessage: `${B}: fake ${PERMANENT}` });
  });

  it('accumulates delivered numbers over attempts', async () => {
    const { alertId, channelId } = await seed([A, B, C]);
    failures[B] = [TRANSIENT];
    failures[C] = [TRANSIENT, TRANSIENT];

    expect(await settle(await enqueue(alertId, channelId))).toBe('sent');

    expect(texted).toEqual([A, B, C, B, C, C]);
  });

  it('texts a number listed twice once', async () => {
    const { alertId, channelId } = await seed([A, ` ${A}`, B]);

    expect(await settle(await enqueue(alertId, channelId))).toBe('sent');

    expect(texted).toEqual([A, B]);
  });

  it('texts a number added between attempts', async () => {
    const { alertId, channelId } = await seed([A, B, C]);
    failures[B] = [TRANSIENT];

    await settle(await enqueue(alertId, channelId), () => setNumbers(channelId, [A, B, C, D]));

    expect(texted).toEqual([A, B, C, B, D]);
  });

  it('ends as sent when the failing number is removed from the channel', async () => {
    const { alertId, channelId } = await seed([A, B, C]);
    failures[B] = [TRANSIENT];

    expect(await settle(await enqueue(alertId, channelId), () => setNumbers(channelId, [A, C]))).toBe('sent');

    expect(texted).toEqual([A, B, C]);
    expect(await row(alertId)).toEqual({ status: 'sent', errorMessage: null });
  });

  it('texts everyone again when the delivered numbers could not be saved', async () => {
    const { alertId, channelId } = await seed([A, B, C]);
    failures[B] = [TRANSIENT];
    vi.spyOn(Job.prototype, 'updateData').mockRejectedValueOnce(new Error('redis unavailable'));

    expect(await settle(await enqueue(alertId, channelId))).toBe('sent');

    expect(texted).toEqual([A, B, C, A, B, C]);
  });

  it('keeps the delivered numbers when a failed job is retried', async () => {
    const { alertId, channelId } = await seed([A, B, C]);
    failures[B] = [PERMANENT];
    const job = await enqueue(alertId, channelId);
    expect(await settle(job)).toBe('failed');

    await job.retry();

    expect(await settle(job)).toBe('sent');
    expect(texted).toEqual([A, B, C, B]);
  });

  it('does not carry delivered numbers over to a later step or another alert', async () => {
    const { alertId, channelId, addAlert } = await seed([A, B, C]);
    failures[B] = [PERMANENT];
    expect(await settle(await enqueue(alertId, channelId))).toBe('failed');

    texted = [];
    expect(await settle(await enqueue(alertId, channelId, 1))).toBe('sent');
    expect(texted).toEqual([A, B, C]);

    texted = [];
    expect(await settle(await enqueue(await addAlert(), channelId))).toBe('sent');
    expect(texted).toEqual([A, B, C]);
  });
});
