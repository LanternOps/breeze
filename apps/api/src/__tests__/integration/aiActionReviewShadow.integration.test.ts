/**
 * #11990: the silent trial end to end on real Postgres and Redis. Only the
 * reviewer's model call is replaced.
 */
import './setup';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { hasDbAccessContext } from '../../db';
import { aiActionReviews, aiSessions, aiToolExecutions, approvalRequests } from '../../db/schema';
import { runAiActionReviewShadow } from '../../jobs/aiActionReviewShadow';
import type { ActionReviewInput, ActionReviewOutcome } from '../../services/aiActionReview/types';
import { saveReview } from '../../services/aiActionReview/store';
import { findDecidedCalls } from '../../services/aiActionReview/subject';
import { DAY, MINUTE, ago, say, seedCard, seedSession, seedTenant, type Tenant } from './aiActionReviewFixtures';
import { getTestDb } from './setup';

const reviewer = vi.hoisted(() => ({ reviewAction: vi.fn() }));
vi.mock('../../services/aiActionReview/review', () => ({ reviewAction: reviewer.reviewAction }));

const VERDICT = {
  kind: 'reviewed', eligible: false, riskFloor: 'medium', modelRisk: 'low', finalRisk: 'medium',
  authorization: 'explicit', wouldClear: false, askRule: 'no_effect_entry', reason: 'The technician named one device.',
  model: 'claude-test', promptVersion: 'v1', latencyMs: 412.6,
} satisfies ActionReviewOutcome;
const NAME = 'BREEZE_AI_ACTION_REVIEW_SHADOW_PARTNER_IDS';

async function chatWithCards(t: Tenant, statuses: Array<'approved' | 'denied'>) {
  const sessionId = await seedSession(t);
  await say(sessionId, 'restart the spooler', ago(5 * MINUTE));
  const ids: string[] = [];
  for (const status of statuses) ids.push(await seedCard(t, sessionId, status));
  return { sessionId, ids };
}
const reviews = () => getTestDb().select().from(aiActionReviews);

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
    reviewer.reviewAction.mockResolvedValue({ kind: 'failed', cause: 'timeout', latencyMs: 8000 });
    expect(await runAiActionReviewShadow()).toEqual({ reviewed: 0, failed: 1, skipped: 0 });
    expect(await reviews()).toMatchObject([{ failedCause: 'timeout', wouldClear: null, reason: null, latencyMs: 8000 }]);
  });
});

describe('saveReview', () => {
  const one = async () => {
    const t = await seedTenant();
    const { sessionId } = await chatWithCards(t, ['approved']);
    const [call] = await findDecidedCalls(t.partnerId, { since: ago(DAY), limit: 1 });
    return { t, sessionId, call: call! };
  };
  const INPUT = { toolName: 'manage_services', action: null };

  it('keeps the first of two concurrent answers, without the lease', async () => {
    const { call } = await one();
    const stored = await Promise.all([saveReview(call, INPUT, VERDICT), saveReview(call, INPUT, VERDICT)]);
    expect(stored.sort()).toEqual([false, true]);
    expect(await reviews()).toHaveLength(1);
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
