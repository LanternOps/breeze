/**
 * Agent runs that no job will finish (jobs/aiAgentRunRecovery.ts), against real
 * PostgreSQL and Redis: a fresh one is queued again, an old one is closed, and
 * neither blocks its agent or a task that waits for it any longer.
 */
import './setup';

import { randomUUID } from 'node:crypto';
import { Queue } from 'bullmq';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../services/eventBus', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/eventBus')>()),
  publishEvent: vi.fn(async () => 'test-event-id'),
}));

import { aiAgentRuns, aiAgents, aiCostUsage } from '../../db/schema';
import { closeAiAgentQueue } from '../../jobs/aiAgentEnqueuer';
import { recoverAgentRuns } from '../../jobs/aiAgentRunRecovery';
import { reapStalledAgentRuns, transitionRunStatus } from '../../services/aiAgents/runService';
import { getBullMQConnection } from '../../services/redis';
import { createOrganization, createPartner, createUser } from './db-utils';
import { getTestDb } from './setup';

const queue = new Queue('ai-agent', { connection: getBullMQConnection() });
const minutesAgo = (n: number) => new Date(Date.now() - n * 60_000);
const jobOf = (runId: string) => queue.getJob(`ai-agent-run-${runId}`);

beforeEach(async () => {
  vi.stubEnv('BREEZE_AI_AGENTS_ENABLED', 'true');
  await queue.obliterate({ force: true });
});
afterAll(async () => {
  vi.unstubAllEnvs();
  await queue.close();
  await closeAiAgentQueue();
});

async function agent(): Promise<{ orgId: string; agentId: string }> {
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const user = await createUser({ partnerId: partner.id, orgId: org.id, email: `run-recovery-${randomUUID()}@example.com` });
  const [row] = await getTestDb().insert(aiAgents).values({
    orgId: org.id, partnerId: null, kind: 'triage', name: 'Recovery', enabled: true, mode: 'shadow', createdBy: user.id,
  }).returning();
  return { orgId: org.id, agentId: row!.id };
}

async function run(a: { orgId: string; agentId: string }, over: Partial<typeof aiAgentRuns.$inferInsert>): Promise<string> {
  const [row] = await getTestDb().insert(aiAgentRuns).values({
    ...a,
    triggerKind: 'manual',
    dedupeKey: `run-recovery:${randomUUID()}`,
    modeAtStart: 'shadow',
    policySnapshot: { schemaVersion: 1 } as never,
    status: 'queued',
    ...over,
  }).returning({ id: aiAgentRuns.id });
  return row!.id;
}
const read = async (id: string) => (await getTestDb().select().from(aiAgentRuns).where(eq(aiAgentRuns.id, id)))[0]!;

describe('a queued run whose job is gone', () => {
  it('is queued again, once, and starts at most once', async () => {
    const id = await run(await agent(), { queuedAt: minutesAgo(6) });
    await expect(recoverAgentRuns()).resolves.toEqual({ requeued: 1, reaped: 0 });
    expect((await jobOf(id))!.data).toMatchObject({ runId: id });
    await expect(recoverAgentRuns()).resolves.toEqual({ requeued: 0, reaped: 0 });

    // Two deliveries: the first leaves `queued`, the second finds nothing to start.
    const starts = await Promise.all([
      transitionRunStatus(id, 'queued', 'running', { startedAt: new Date() }),
      transitionRunStatus(id, 'queued', 'running', { startedAt: new Date() }),
    ]);
    expect(starts.filter(Boolean)).toHaveLength(1);
    await queue.obliterate({ force: true });
    await expect(recoverAgentRuns()).resolves.toEqual({ requeued: 0, reaped: 0 });
  });

  it('is left alone in its first five minutes, and while agents are switched off', async () => {
    const fresh = await run(await agent(), { queuedAt: minutesAgo(4) });
    await recoverAgentRuns();
    expect(await jobOf(fresh)).toBeUndefined();

    vi.stubEnv('BREEZE_AI_AGENTS_ENABLED', 'false');
    const lost = await run(await agent(), { queuedAt: minutesAgo(10) });
    await expect(recoverAgentRuns()).resolves.toEqual({ requeued: 0, reaped: 0 });
    expect((await read(lost)).status).toBe('queued');
  });

  it('is closed, not started, once it is too old', async () => {
    const id = await run(await agent(), { queuedAt: minutesAgo(46) });
    await expect(recoverAgentRuns()).resolves.toEqual({ requeued: 0, reaped: 1 });
    expect(await read(id)).toMatchObject({ status: 'failed', errorCode: 'stalled' });
    expect(await jobOf(id)).toBeUndefined();
  });

  it('keeps its place behind a long queue', async () => {
    const a = await agent();
    const waiting = await run(a, { queuedAt: minutesAgo(50) });
    await queue.add('execute-agent-run', { type: 'execute-agent-run', runId: waiting }, { jobId: `ai-agent-run-${waiting}` });
    const dead = await run(a, { status: 'running', queuedAt: minutesAgo(60), startedAt: minutesAgo(55) });
    await expect(recoverAgentRuns()).resolves.toEqual({ requeued: 0, reaped: 1 });
    expect((await read(waiting)).status).toBe('queued');
    expect((await read(dead)).status).toBe('failed');
  });
});

it('finds the lost runs behind more than a page of waiting ones, and fails none of those', async () => {
  const a = await agent();
  const seed = (n: number, minutes: number) => getTestDb().insert(aiAgentRuns).values(Array.from({ length: n }, () => ({
    ...a, triggerKind: 'manual' as const, dedupeKey: `run-recovery:${randomUUID()}`, modeAtStart: 'shadow' as const,
    policySnapshot: { schemaVersion: 1 } as never, status: 'queued' as const, queuedAt: minutesAgo(minutes),
  }))).returning({ id: aiAgentRuns.id });
  const waiting = [...await seed(210, 51), ...await seed(210, 11)].map((row) => row.id);
  await queue.addBulk(waiting.map((runId) => ({
    name: 'execute-agent-run', data: { type: 'execute-agent-run', runId }, opts: { jobId: `ai-agent-run-${runId}` },
  })));
  const lost = (await seed(3, 10)).map((row) => row.id);
  const dead = (await seed(2, 50)).map((row) => row.id);
  await expect(recoverAgentRuns()).resolves.toEqual({ requeued: 3, reaped: 2 });
  for (const id of lost) expect(await jobOf(id)).toBeDefined();
  for (const id of dead) expect((await read(id)).status).toBe('failed');
  const [failed] = await getTestDb().select({ n: sql<number>`count(*)::int` }).from(aiAgentRuns)
    .where(sql`${aiAgentRuns.agentId} = ${a.agentId} AND ${aiAgentRuns.status} = 'failed'`);
  expect(failed!.n).toBe(2);
});

describe('a running run whose worker is gone', () => {
  it('is closed after 45 minutes and never started again', async () => {
    const a = await agent();
    const alive = await run(a, { status: 'running', queuedAt: minutesAgo(50), startedAt: minutesAgo(44) });
    const dead = await run(a, { status: 'running', queuedAt: minutesAgo(50), startedAt: minutesAgo(46) });
    await expect(recoverAgentRuns()).resolves.toEqual({ requeued: 0, reaped: 1 });
    expect((await read(alive)).status).toBe('running');
    expect(await read(dead)).toMatchObject({ status: 'failed', errorCode: 'stalled' });
    expect(await jobOf(dead)).toBeUndefined();
    await expect(recoverAgentRuns()).resolves.toEqual({ requeued: 0, reaped: 0 });
  });

  it.each([
    { hours: 2, cents: 40, by: 'the tick' },
    { hours: 30, cents: 0, by: 'the tick' },
    { hours: 2, cents: 40, by: 'the admission of another run' },
    { hours: 30, cents: 0, by: 'the admission of another run' },
  ])('$hours hours old, closed by $by: its compute reservation is settled at $cents cents', async ({ hours, cents, by }) => {
    const a = await agent();
    const at = minutesAgo(hours * 60);
    const id = await run(a, {
      status: 'running', queuedAt: at, startedAt: at, computeReservedCents: 40, fundingSource: 'platform',
    });
    if (by === 'the tick') await expect(recoverAgentRuns()).resolves.toEqual({ requeued: 0, reaped: 1 });
    else await expect(reapStalledAgentRuns(a)).resolves.toEqual([id]);
    expect(await read(id)).toMatchObject({ status: 'failed', computeCents: cents, computeReservedCents: null });
    const usage = await getTestDb().select({ total: sql<number>`coalesce(sum(${aiCostUsage.computeCents}), 0)::int` })
      .from(aiCostUsage).where(eq(aiCostUsage.orgId, a.orgId));
    // One daily and one monthly row carry the same cents.
    expect(usage[0]!.total).toBe(cents * 2);
  });
});
