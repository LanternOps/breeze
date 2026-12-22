/**
 * #11990: the trial spends a customer's AI budget, so it must never be the
 * reason that customer's own chat is refused. Real reservations on real
 * Postgres; only the model and the provider's answer are replaced.
 */
import './setup';
import { APIUserAbortError } from '@anthropic-ai/sdk';
import { eq, sql } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { aiActionReviews, aiBudgetReservations, aiBudgets } from '../../db/schema';
import { runAiActionReviewShadow } from '../../jobs/aiActionReviewShadow';
import { reserveAiBudget } from '../../services/aiBudgetReservations';
import { makeResolvedModel } from '../../services/aiModels/__fixtures__/resolvedModel';
import { ago, MINUTE, say, seedCard, seedSession, seedTenant, type Tenant } from './aiActionReviewFixtures';
import { getTestDb } from './setup';

const h = vi.hoisted(() => ({ createMessage: vi.fn() }));
vi.mock('../../services/aiModels/resolveModel', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/aiModels/resolveModel')>()),
  resolveModel: vi.fn(async () => makeResolvedModel('anthropic_byok')),
}));
vi.mock('../../services/aiModels/connectionFactory', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/aiModels/connectionFactory')>()),
  anthropicClientFor: vi.fn(() => ({})), createMessage: h.createMessage,
}));

async function tenantWithCalls(dailyBudgetCents: number | null, calls: number): Promise<Tenant> {
  const t = await seedTenant();
  await getTestDb().insert(aiBudgets).values({ orgId: t.orgId, enabled: true, dailyBudgetCents, monthlyBudgetCents: null });
  const s = await seedSession(t);
  await say(s, 'restart the spooler', ago(5 * MINUTE));
  for (let i = 0; i < calls; i++) await seedCard(t, s, 'approved');
  vi.stubEnv('BREEZE_AI_ACTION_REVIEW_SHADOW_PARTNER_IDS', t.partnerId);
  return t;
}
const holds = (t: Tenant) => getTestDb().select().from(aiBudgetReservations).where(eq(aiBudgetReservations.orgId, t.orgId));
const chat = (t: Tenant) => reserveAiBudget({ orgId: t.orgId, idempotencyKey: `chat-${Date.now()}`, billingSource: 'partner_key' });

beforeEach(() => { h.createMessage.mockReset().mockRejectedValue(new APIUserAbortError()); });
afterEach(() => vi.unstubAllEnvs());

describe('the trial and the customer\'s budget', () => {
  it('a provider that never answers leaves one small hold a day, and the chat goes on', async () => {
    const t = await tenantWithCalls(200, 14);
    for (let tick = 0; tick < 12; tick++) await runAiActionReviewShadow();
    expect(h.createMessage).toHaveBeenCalledTimes(1);
    const open = await holds(t);
    expect(open.map((r) => r.status)).toEqual(['indeterminate']);
    expect(Number(open[0]!.reservedCostCents)).toBeLessThan(5);
    expect(await chat(t)).toMatchObject({ kind: 'reserved' });
  });

  it('goes on with that customer once the hold has run out', async () => {
    const t = await tenantWithCalls(200, 3);
    await runAiActionReviewShadow();
    await getTestDb().update(aiBudgetReservations).set({ expiresAt: sql`now() - interval '1 second'` }).where(eq(aiBudgetReservations.orgId, t.orgId));
    await runAiActionReviewShadow();
    expect(h.createMessage).toHaveBeenCalledTimes(2);
  });

  it('a customer without a cap has nothing held: the next tick goes on', async () => {
    const t = await tenantWithCalls(null, 3);
    for (let tick = 0; tick < 2; tick++) await runAiActionReviewShadow();
    expect(h.createMessage).toHaveBeenCalledTimes(2);
    expect(await chat(t)).toMatchObject({ kind: 'unlimited' });
  });

  it('does not touch the last cents of a budget', async () => {
    const t = await tenantWithCalls(1, 2);
    expect(await runAiActionReviewShadow()).toEqual({ reviewed: 0, failed: 1, skipped: 0 });
    expect(h.createMessage).not.toHaveBeenCalled();
    expect((await holds(t)).map((r) => r.status)).toEqual(['released']);
    expect(await getTestDb().select({ c: aiActionReviews.failedCause }).from(aiActionReviews)).toEqual([{ c: 'budget' }]);
    expect(await chat(t)).toMatchObject({ kind: 'reserved', reservedCostCents: 1 });
  });
});
