/**
 * An approved action is queued again while it is still approved and inside its
 * release lease (jobs/intentOutboxPublisher.ts `requeueApprovedIntents`). The
 * pass reads `action_intents`, so it does not matter what became of the outbox
 * row or the first job. Real PostgreSQL and Redis.
 */
import './setup';

import { randomUUID } from 'node:crypto';
import { Queue, Worker } from 'bullmq';
import { eq } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { actionIntents, intentOutbox } from '../../db/schema/actionIntents';
import { publishOutboxRows, requeueApprovedIntents, runPublisherTick, shutdownIntentOutboxPublisher } from '../../jobs/intentOutboxPublisher';
import { processIntentReleaseJob } from '../../jobs/intentReleaseWorker';
import { reapExpiredIntents } from '../../jobs/intentExpiryReaper';
import { withSystemDbAccessContext } from '../../db';
import { getBullMQConnection } from '../../services/redis';
import { clearStatementFaults, failStatementsOn } from './caughtQueryFaults';
import { createOrganization, createPartner, createUser } from './db-utils';
import { getTestDb } from './setup';

const SECOND = 1000;
const queue = new Queue('action-intents', { connection: getBullMQConnection() });
afterAll(async () => {
  await queue.close();
  await shutdownIntentOutboxPublisher();
});
beforeEach(async () => {
  await queue.obliterate({ force: true });
});

async function intent(options: {
  status?: 'approved' | 'executing' | 'pending_approval';
  decidedSecondsAgo?: number;
  leaseSeconds?: number | null;
} = {}): Promise<string> {
  const now = Date.now();
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const user = await createUser({ partnerId: partner.id, orgId: org.id, email: `requeue-${randomUUID()}@example.com` });
  const status = options.status ?? 'approved';
  const lease = options.leaseSeconds === undefined ? 480 : options.leaseSeconds;
  const [row] = await getTestDb().insert(actionIntents).values({
    orgId: org.id,
    requestedByUserId: user.id,
    source: 'chat',
    actionName: 'requeue_fixture_action',
    argumentDigest: 'a'.repeat(64),
    targetSummary: 'Requeue fixture',
    impactSummary: 'Requeue fixture',
    riskTier: 1,
    idempotencyKey: `requeue-${randomUUID()}`,
    correlationId: randomUUID(),
    expiresAt: new Date(now + 3_600_000),
    status,
    ...(status === 'pending_approval' ? {} : {
      decidedAt: new Date(now - (options.decidedSecondsAgo ?? 120) * SECOND),
      releaseBy: lease === null ? null : new Date(now + lease * SECOND),
    }),
    ...(status === 'executing' ? { executionStartedAt: new Date(now) } : {}),
  }).returning({ id: actionIntents.id });
  return row!.id;
}

const jobFor = (id: string) => queue.getJob(`intent-intent_approved-${id}`);

describe('requeueApprovedIntents', () => {
  it('queues an approved intent whose published job is gone', async () => {
    const id = await intent();
    await getTestDb().insert(intentOutbox).values({ intentId: id, eventType: 'intent_approved', payload: {} });
    await publishOutboxRows();
    expect(await jobFor(id)).toBeDefined();
    await queue.obliterate({ force: true });
    // The outbox has let go of it: a second pass publishes nothing.
    await publishOutboxRows();
    expect(await jobFor(id)).toBeUndefined();

    await expect(requeueApprovedIntents()).resolves.toBe(1);
    expect((await jobFor(id))!.data).toEqual({ intentId: id, eventType: 'intent_approved' });
    // Still waiting: the next pass keeps the one job.
    await expect(requeueApprovedIntents()).resolves.toBe(0);
    expect(await queue.getWaitingCount()).toBe(1);
  });

  it('runs in the tick that publishes the outbox', async () => {
    const id = await intent();
    await runPublisherTick();
    expect(await jobFor(id)).toBeDefined();
  });

  it('runs in that tick although the outbox could not be read', async () => {
    const id = await intent();
    // It takes one tick a minute.
    const at = Date.now() + 61 * SECOND;
    vi.spyOn(Date, 'now').mockReturnValue(at);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await failStatementsOn('intent_outbox');
    try {
      await expect(runPublisherTick()).rejects.toThrow();
    } finally {
      await clearStatementFaults();
      vi.restoreAllMocks();
    }
    expect(await jobFor(id)).toBeDefined();
  });

  it('finds one without a job behind more than a page of waiting ones', async () => {
    const id = await intent();
    const [row] = await getTestDb().select().from(actionIntents).where(eq(actionIntents.id, id));
    const waiting = await getTestDb().insert(actionIntents).values(Array.from({ length: 210 }, () => ({
      // Read before the other one: the pass goes by age.
      ...row!, id: randomUUID(), decidedAt: new Date(row!.decidedAt!.getTime() - SECOND), idempotencyKey: `requeue-${randomUUID()}`, correlationId: randomUUID(),
    }))).returning({ id: actionIntents.id });
    await queue.addBulk(waiting.map((other) => ({
      name: 'intent_approved', data: { intentId: other.id, eventType: 'intent_approved' }, opts: { jobId: `intent-intent_approved-${other.id}` },
    })));
    await expect(requeueApprovedIntents()).resolves.toBe(1);
    expect(await jobFor(id)).toBeDefined();
  });

  it('replaces a kept failed job', async () => {
    const id = await intent();
    await queue.add('intent_approved', { intentId: id, eventType: 'intent_approved' }, { jobId: `intent-intent_approved-${id}` });
    const puller = new Worker('action-intents', null, { connection: getBullMQConnection() });
    const token = randomUUID();
    const job = await puller.getNextJob(token);
    await job!.moveToFailed(new Error('database went away'), token, false);
    await puller.close();
    await requeueApprovedIntents();
    expect(await (await jobFor(id))!.getState()).toBe('waiting');
  });

  it('leaves alone what is not approved, too fresh, or out of time', async () => {
    const ids = [
      await intent({ status: 'pending_approval' }),
      await intent({ status: 'executing' }),
      await intent({ decidedSecondsAgo: 20 }),
      await intent({ leaseSeconds: -1 }),
      // Approved by a version that wrote no lease: `expires_at` can be a day away.
      await intent({ leaseSeconds: null }),
    ];
    await expect(requeueApprovedIntents()).resolves.toBe(0);
    for (const id of ids) expect(await jobFor(id)).toBeUndefined();
  });

  it('a second delivery after the claim runs nothing', async () => {
    // The worker claimed it and died before it could store an outcome.
    const id = await intent({ status: 'executing' });
    await processIntentReleaseJob({ intentId: id, eventType: 'intent_approved' });
    const [row] = await getTestDb().select().from(actionIntents).where(eq(actionIntents.id, id));
    expect(row).toMatchObject({ status: 'executing', executedAt: null, result: null });
  });

  it('an approval that ran out keeps its decision, so its notice can say what happened', async () => {
    const id = await intent({ leaseSeconds: -1 });
    await withSystemDbAccessContext(reapExpiredIntents);
    const [row] = await getTestDb().select().from(actionIntents).where(eq(actionIntents.id, id));
    expect(row!.status).toBe('expired');
    expect(row!.decidedAt).not.toBeNull();
  });
});
