/**
 * #11990: the silent trial end to end on real Postgres and Redis. Only the
 * reviewer's model call is replaced.
 */
import './setup';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { hasDbAccessContext } from '../../db';
import { aiActionReviews, aiSessions, aiToolExecutions, approvalRequests } from '../../db/schema';
import { runAiActionReviewShadow } from '../../jobs/aiActionReviewShadow';
import type { ActionReviewInput, ActionReviewOutcome } from '../../services/aiActionReview/types';
import { countModelCallsSince, saveReview } from '../../services/aiActionReview/store';
import { findDecidedCalls } from '../../services/aiActionReview/subject';
import { DAY, MINUTE, ago, say, seedCard, seedSession, seedTenant, type Tenant } from './aiActionReviewFixtures';
import { createOrganization } from './db-utils';
import { getTestDb } from './setup';

const reviewer = vi.hoisted(() => ({ reviewAction: vi.fn() }));
vi.mock('../../services/aiActionReview/review', () => ({ reviewAction: reviewer.reviewAction }));

const VERDICT = {
  kind: 'reviewed', eligible: false, riskFloor: 'medium', modelRisk: 'low', finalRisk: 'medium',
  authorization: 'explicit', wouldClear: false, askRule: 'no_effect_entry', reason: 'The technician named one device.',
  model: 'claude-test', promptVersion: 'v1', latencyMs: 412.6,
} satisfies ActionReviewOutcome;
const TIMEOUT = { kind: 'failed', cause: 'timeout', latencyMs: 8000, model: 'claude-test', promptVersion: 'v1' } satisfies ActionReviewOutcome;
const NAME = 'BREEZE_AI_ACTION_REVIEW_SHADOW_PARTNER_IDS';

async function chatWithCards(t: Tenant, statuses: Array<'approved' | 'denied'>, at = ago(MINUTE)) {
  const sessionId = await seedSession(t);
  await say(sessionId, 'restart the spooler', new Date(+at - MINUTE));
  const ids: string[] = [];
  for (const status of statuses) ids.push(await seedCard(t, sessionId, status, { at }));
  return { sessionId, ids };
}
const reviews = () => getTestDb().select().from(aiActionReviews);
const aDayPasses = () => getTestDb().update(aiActionReviews).set({ lastAttemptAt: sql`last_attempt_at - interval '25 hours'` });

beforeEach(() => { reviewer.reviewAction.mockReset().mockResolvedValue(VERDICT); });
afterEach(() => vi.unstubAllEnvs());

describe('the trial job', () => {
  it('reviews the listed partner only, once, outside any database context, and changes no approval', async () => {
    const t = await seedTenant();
    const other = await seedTenant();
    const { sessionId, ids } = await chatWithCards(t, ['approved', 'denied']);
    await chatWithCards(other, ['approved']);
    vi.stubEnv(NAME, t.partnerId);
    const seen: Array<{ context: boolean; input: ActionReviewInput }> = [];
    reviewer.reviewAction.mockImplementation(async (input: ActionReviewInput) => {
      seen.push({ context: hasDbAccessContext(), input });
      return VERDICT;
    });
    const before = [await getTestDb().select().from(approvalRequests).orderBy(approvalRequests.id),
      await getTestDb().select().from(aiToolExecutions).orderBy(aiToolExecutions.id)];

    expect(await runAiActionReviewShadow()).toEqual({ reviewed: 2, failed: 0, skipped: 0 });

    expect(seen.map((s) => s.context)).toEqual([false, false]);
    expect(seen[0]!.input).toMatchObject({ currentMessage: 'restart the spooler', toolName: 'manage_services', action: 'restart' });
    const rows = await reviews();
    expect(Object.fromEntries(rows.map((r) => [r.executionId, r.humanDecision]))).toEqual({ [ids[0]!]: 'approved', [ids[1]!]: 'rejected' });
    expect(rows[0]).toMatchObject({
      orgId: t.orgId, sessionId, toolName: 'manage_services', action: 'restart', eligible: false, riskFloor: 'medium',
      modelRisk: 'low', finalRisk: 'medium', authorizationLevel: 'explicit', wouldClear: false, askRule: 'no_effect_entry',
      reason: 'The technician named one device.', failedCause: null, model: 'claude-test', promptVersion: 'v1', latencyMs: 413,
    });
    expect([await getTestDb().select().from(approvalRequests).orderBy(approvalRequests.id),
      await getTestDb().select().from(aiToolExecutions).orderBy(aiToolExecutions.id)]).toEqual(before);

    expect(await runAiActionReviewShadow()).toEqual({ reviewed: 0, failed: 0, skipped: 0 });
    expect(reviewer.reviewAction).toHaveBeenCalledTimes(2);
  });

  it('with an empty list, nothing happens', async () => {
    const t = await seedTenant();
    await chatWithCards(t, ['approved']);
    vi.stubEnv(NAME, '');
    expect(await runAiActionReviewShadow()).toEqual({ reviewed: 0, failed: 0, skipped: 0 });
    expect(reviewer.reviewAction).not.toHaveBeenCalled();
    expect(await reviews()).toEqual([]);
  });

  it('two workers at once: one review and one model call per call', async () => {
    const t = await seedTenant();
    const { ids } = await chatWithCards(t, ['approved', 'approved', 'denied']);
    vi.stubEnv(NAME, t.partnerId);
    reviewer.reviewAction.mockImplementation(async () => { await new Promise((r) => setTimeout(r, 50)); return VERDICT; });
    const results = await Promise.all([runAiActionReviewShadow(), runAiActionReviewShadow()]);
    expect(results.map((r) => r.reviewed).sort()).toEqual([0, 3]);
    expect(reviewer.reviewAction).toHaveBeenCalledTimes(3);
    expect((await reviews()).map((r) => r.executionId).sort()).toEqual([...ids].sort());
  });

  it('stores a failure without a verdict', async () => {
    const t = await seedTenant();
    await chatWithCards(t, ['approved']);
    vi.stubEnv(NAME, t.partnerId);
    reviewer.reviewAction.mockResolvedValue(TIMEOUT);
    expect(await runAiActionReviewShadow()).toEqual({ reviewed: 0, failed: 1, skipped: 0 });
    expect(await reviews()).toMatchObject([{
      failedCause: 'timeout', wouldClear: null, reason: null, latencyMs: 8000, model: 'claude-test', promptVersion: 'v1', attempts: 1,
    }]);
  });

  it('asks again a day later under a new budget key, and the answer replaces the failure in the same row', async () => {
    const t = await seedTenant();
    const { ids } = await chatWithCards(t, ['approved']);
    vi.stubEnv(NAME, t.partnerId);
    reviewer.reviewAction.mockResolvedValueOnce(TIMEOUT);
    await runAiActionReviewShadow();
    expect(await runAiActionReviewShadow()).toEqual({ reviewed: 0, failed: 0, skipped: 0 });
    await aDayPasses();
    expect(await runAiActionReviewShadow()).toEqual({ reviewed: 1, failed: 0, skipped: 0 });
    expect(reviewer.reviewAction.mock.calls.map(([, ctx]) => (ctx as { idempotencyKey: string }).idempotencyKey))
      .toEqual([`ai-action-review:${ids[0]}:1`, `ai-action-review:${ids[0]}:2`]);
    expect(await reviews()).toMatchObject([{
      executionId: ids[0], attempts: 2, failedCause: null, wouldClear: false, latencyMs: 413, earlierLatenciesMs: [8000],
    }]);
  });

  it('an outage of days ends in one failed row per call, not in a call lost on the first evening', async () => {
    const t = await seedTenant();
    await chatWithCards(t, ['approved', 'approved']);
    vi.stubEnv(NAME, t.partnerId);
    reviewer.reviewAction.mockResolvedValue({ kind: 'failed', cause: 'provider', latencyMs: 30, model: 'claude-test', promptVersion: 'v1' });
    for (let tick = 0; tick < 4; tick++) await runAiActionReviewShadow();
    expect((await reviews()).map((r) => r.attempts)).toEqual([1, 1]);
    for (let day = 0; day < 4; day++) {
      await aDayPasses();
      for (let tick = 0; tick < 3; tick++) await runAiActionReviewShadow();
    }
    expect((await reviews()).map((r) => [r.attempts, r.failedCause])).toEqual([[3, 'provider'], [3, 'provider']]);
    expect(reviewer.reviewAction).toHaveBeenCalledTimes(6);
  });

  it('a refused customer with the newest calls does not delay another customer', async () => {
    const t = await seedTenant();
    const second = { ...t, orgId: (await createOrganization({ partnerId: t.partnerId })).id };
    const older = await chatWithCards(second, ['approved'], ago(DAY));
    await chatWithCards(t, Array.from({ length: 14 }, () => 'approved' as const));
    vi.stubEnv(NAME, t.partnerId);
    reviewer.reviewAction.mockImplementation(async (_i: unknown, ctx: { orgId: string }) =>
      (ctx.orgId === t.orgId ? { kind: 'failed', cause: 'budget', latencyMs: 0 } : VERDICT));
    expect(await runAiActionReviewShadow()).toEqual({ reviewed: 1, failed: 1, skipped: 0 });
    expect((await reviews()).filter((r) => r.failedCause === null).map((r) => r.executionId)).toEqual(older.ids);
  });
});

describe('saveReview', () => {
  const one = async () => {
    const t = await seedTenant();
    const { sessionId } = await chatWithCards(t, ['approved']);
    const [call] = await findDecidedCalls(t.partnerId, { since: ago(DAY), retryBefore: ago(DAY), limit: 1, excludeOrgIds: [] });
    return { t, sessionId, call: call! };
  };
  const INPUT = { toolName: 'manage_services', action: null };

  it('keeps the first of two concurrent answers, without the lease', async () => {
    const { call } = await one();
    const stored = await Promise.all([saveReview(call, INPUT, VERDICT), saveReview(call, INPUT, VERDICT)]);
    expect(stored.sort()).toEqual([false, true]);
    expect(await reviews()).toHaveLength(1);
  });

  it('a later attempt replaces only the failure it follows, once', async () => {
    const { call } = await one();
    await saveReview(call, INPUT, TIMEOUT);
    const again = { ...call, attempt: 2 };
    expect((await Promise.all([saveReview(again, INPUT, VERDICT), saveReview(again, INPUT, VERDICT)])).sort()).toEqual([false, true]);
    expect(await saveReview({ ...call, attempt: 3 }, INPUT, TIMEOUT)).toBe(false); // there is an answer now
    expect(await reviews()).toMatchObject([{ attempts: 2, failedCause: null, reason: VERDICT.reason, earlierLatenciesMs: [8000] }]);
  });

  it('the same attempt twice, or an older one that comes late, counts once', async () => {
    const { call } = await one();
    await saveReview(call, INPUT, TIMEOUT);
    const again = { ...call, attempt: 2 };
    expect((await Promise.all([saveReview(again, INPUT, TIMEOUT), saveReview(again, INPUT, TIMEOUT)])).sort()).toEqual([false, true]);
    expect(await saveReview(call, INPUT, VERDICT)).toBe(false);
    expect(await reviews()).toMatchObject([{ attempts: 2, failedCause: 'timeout', earlierLatenciesMs: [8000] }]);
  });

  it('a refusal took no model time: it leaves no latency behind, and is not a call of the day', async () => {
    const { call } = await one();
    const midnight = ago(DAY / 2);
    await saveReview(call, INPUT, { kind: 'failed', cause: 'budget', latencyMs: 0 });
    expect(await countModelCallsSince(midnight)).toBe(0);
    await saveReview({ ...call, attempt: 2 }, INPUT, TIMEOUT);
    expect(await reviews()).toMatchObject([{ attempts: 2, earlierLatenciesMs: [], failedCause: 'timeout' }]);
    expect(await countModelCallsSince(midnight)).toBe(1);
    await aDayPasses();
    expect(await countModelCallsSince(midnight)).toBe(0);
  });

  it('keeps the action only when it is a reviewed one: anything else may be the customer\'s words', async () => {
    const stored = async (toolName: string, action: string | null) => {
      const { call } = await one();
      await saveReview(call, { toolName, action }, VERDICT);
      return (await getTestDb().select().from(aiActionReviews).where(eq(aiActionReviews.executionId, call.executionId)))[0]!.action;
    };
    expect(await stored('manage_services', 'restart')).toBe('restart');
    expect(await stored('manage_services', 'call Jo Doe about the invoice')).toBeNull();
    expect(await stored('acme_crm_update', 'tell Jo Doe we are late')).toBeNull();
    expect(await stored('acme_crm_update', 'restart')).toBeNull();
    expect(await stored('resolve_device_context', null)).toBeNull();
  });

  it('writes nothing when retention emptied the session during the model call', async () => {
    const { call, sessionId } = await one();
    await getTestDb().update(aiSessions).set({ transcriptPurgedAt: new Date() }).where(eq(aiSessions.id, sessionId));
    expect(await saveReview(call, INPUT, VERDICT)).toBe(false);
    expect(await reviews()).toEqual([]);
  });

  it('cuts a long reason to 300 characters without breaking a character, and drops NUL', async () => {
    const { call } = await one();
    expect(await saveReview(call, INPUT, { ...VERDICT, reason: `\u0000${'\u{1F600}'.repeat(400)}` })).toBe(true);
    expect((await reviews())[0]!.reason).toBe('\u{1F600}'.repeat(300));
  });
});
