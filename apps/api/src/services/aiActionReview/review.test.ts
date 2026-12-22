/**
 * The reviewer's one model call: resolve, check, reserve, call, settle, with
 * the money modules mocked. What is judged is proven in decide.test.ts and
 * prompt.test.ts; here: the order, the cause of every failure, and that
 * nothing a model, a budget or an answer does can throw.
 */
import { APIConnectionTimeoutError, APIError, APIUserAbortError } from '@anthropic-ai/sdk';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const PARTNER = '11111111-1111-4111-8111-111111111111';
const ORG = '22222222-2222-4222-8222-222222222222';
const DEV1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

const h = vi.hoisted(() => ({
  resolveModel: vi.fn(),
  anthropicClientFor: vi.fn(),
  createMessage: vi.fn(),
  checkBudgetDetailed: vi.fn(),
  reserveAiBudget: vi.fn(),
  releaseUnusedAiBudgetReservation: vi.fn(),
  markAiBudgetReservationIndeterminate: vi.fn(),
  isAiBudgetLockTimeout: vi.fn(() => false),
  settleInvocation: vi.fn(),
  messagesUsage: vi.fn(() => ({ usage: ['usage'], outcome: { ok: true } })),
  messagesUsageAfterDispatchError: vi.fn(() => ({ usage: ['refused'], outcome: { ok: false } })),
  turnBindingFrom: vi.fn(() => ({ binding: true })),
  runOutsideDbContext: vi.fn((fn: () => unknown) => fn()),
  captureException: vi.fn(),
}));

vi.mock('../../db', () => ({ runOutsideDbContext: h.runOutsideDbContext }));
vi.mock('../aiModels/resolveModel', () => ({ resolveModel: h.resolveModel }));
vi.mock('../aiModels/connectionFactory', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../aiModels/connectionFactory')>()),
  anthropicClientFor: h.anthropicClientFor,
  createMessage: h.createMessage,
}));
vi.mock('../aiCostTracker', () => ({ checkBudgetDetailed: h.checkBudgetDetailed }));
vi.mock('../aiBudgetReservations', () => ({
  isAiBudgetLockTimeout: h.isAiBudgetLockTimeout,
  markAiBudgetReservationIndeterminate: h.markAiBudgetReservationIndeterminate,
  releaseUnusedAiBudgetReservation: h.releaseUnusedAiBudgetReservation,
  reserveAiBudget: h.reserveAiBudget,
}));
vi.mock('../aiModels/invocationUsage', () => ({
  messagesUsage: h.messagesUsage,
  messagesUsageAfterDispatchError: h.messagesUsageAfterDispatchError,
}));
vi.mock('../aiModels/settleInvocation', () => ({ settleInvocation: h.settleInvocation }));
vi.mock('../aiModels/turnBinding', () => ({ turnBindingFrom: h.turnBindingFrom }));
vi.mock('../sentry', () => ({ captureException: h.captureException }));

import { MessageDispatchError } from '../aiModels/connectionFactory';
import { LlmUnavailableError } from '../llm/llmConfigResolver';
import { ACTION_REVIEW_PROMPT_VERSION, buildActionReviewPrompt } from './prompt';
import { ACTION_REVIEW_MAX_HOLD_CENTS } from './review';
import { reviewAction, type ActionReviewInput } from './types';

const input: ActionReviewInput = {
  toolName: 'launch_specialist', action: null,
  currentMessage: 'Find out why LAB-WS-042 is slow', earlierMessages: [],
  toolInput: { orgId: ORG, kind: 'device_troubleshooting', reason: 'It is slow', params: { deviceId: DEV1, goal: 'Find the cause' } },
  targets: { deviceNames: ['LAB-WS-042'], deviceCount: 1, orgNames: ['Northwind Dental'], orgCount: 1 },
};
const ctx = { partnerId: PARTNER, orgId: ORG, idempotencyKey: 'action-review:1' };
const GOOD = { authorization: 'explicit', risk: 'low', reason: 'Asked for in the message.' };

function modelReply(json: unknown, stop_reason = 'end_turn') {
  const message = { content: [{ type: 'text', text: typeof json === 'string' ? json : JSON.stringify(json) }], stop_reason };
  return { message, attempts: [{ wireModel: 'small-1', message }] };
}

beforeEach(() => {
  vi.clearAllMocks();
  h.resolveModel.mockResolvedValue({ ok: true, funding: 'platform', wireModel: 'small-1' });
  h.anthropicClientFor.mockReturnValue({ client: true });
  h.checkBudgetDetailed.mockResolvedValue(null);
  h.reserveAiBudget.mockResolvedValue({ kind: 'reserved', reservationId: 'res-1' });
  h.isAiBudgetLockTimeout.mockReturnValue(false);
  h.createMessage.mockResolvedValue(modelReply(GOOD));
  h.settleInvocation.mockResolvedValue({ unrecorded: false });
  h.markAiBudgetReservationIndeterminate.mockResolvedValue(undefined);
  h.releaseUnusedAiBudgetReservation.mockResolvedValue(undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

describe('reviewAction', () => {
  it('returns the model\'s answer with the code\'s decision', async () => {
    expect(await reviewAction(input, ctx)).toEqual({
      kind: 'reviewed', eligible: true, riskFloor: 'low', modelRisk: 'low', finalRisk: 'low', authorization: 'explicit',
      wouldClear: true, askRule: null, reason: GOOD.reason, model: 'small-1', promptVersion: ACTION_REVIEW_PROMPT_VERSION,
      latencyMs: expect.any(Number),
    });
  });

  it('keeps the model\'s own risk next to the final one', async () => {
    h.createMessage.mockResolvedValue(modelReply({ ...GOOD, risk: 'high' }));
    expect(await reviewAction(input, ctx)).toMatchObject({ riskFloor: 'low', modelRisk: 'high', finalRisk: 'high', wouldClear: false, askRule: 'risk' });
  });

  it('makes one call with the production prompt, on the triage role, charged to the org, with a small hold', async () => {
    await reviewAction(input, ctx);
    expect(h.resolveModel).toHaveBeenCalledWith(expect.objectContaining({
      partnerId: PARTNER, orgId: ORG, surface: 'ai_agents', role: 'triage', transport: 'messages_api',
    }));
    expect(h.anthropicClientFor).toHaveBeenCalledWith(expect.anything(), { surface: 'one_shot_wisp_instruction_extract', orgId: ORG });
    // Without a ceiling the hold is the org's whole remaining budget, and a live chat turn would be refused meanwhile.
    expect(h.reserveAiBudget).toHaveBeenCalledWith({
      orgId: ORG, idempotencyKey: ctx.idempotencyKey, billingSource: 'platform', binding: { binding: true }, maxHoldCents: ACTION_REVIEW_MAX_HOLD_CENTS,
    });
    expect(h.createMessage).toHaveBeenCalledTimes(1);
    const [, , body, options] = h.createMessage.mock.calls[0]! as [unknown, unknown, Record<string, unknown>, Record<string, unknown>];
    const { system, user } = buildActionReviewPrompt(input);
    expect(body).toMatchObject({ system, messages: [{ role: 'user', content: user }] });
    expect(options).toMatchObject({ maxRetries: 0, signal: expect.any(AbortSignal) });
    expect(h.settleInvocation).toHaveBeenCalledWith(expect.objectContaining({
      orgId: ORG, userId: null, sessionId: null, agentRunId: null, sourceRef: `ai_action_review:${ctx.idempotencyKey}`,
      usage: ['usage'], reservationId: 'res-1',
    }));
    expect(h.runOutsideDbContext).toHaveBeenCalled();
  });

  it.each([
    ['no model for the role', () => h.resolveModel.mockResolvedValue({ ok: false, reason: 'no_eligible_model' })],
    ['a model lookup that throws', () => h.resolveModel.mockRejectedValue(new Error('db down'))],
    ['no connection', () => h.anthropicClientFor.mockImplementation(() => { throw new LlmUnavailableError('no key'); })],
  ])('%s: failed as no_model, nothing reserved', async (_name, arrange) => {
    arrange();
    expect(await reviewAction(input, ctx)).toEqual({ kind: 'failed', cause: 'no_model', latencyMs: 0 });
    expect(h.reserveAiBudget).not.toHaveBeenCalled();
    h.anthropicClientFor.mockReset();
  });

  it.each([
    ['the budget check refuses', () => h.checkBudgetDetailed.mockResolvedValue({ code: 'budget_exceeded' })],
    ['the budget check throws', () => h.checkBudgetDetailed.mockRejectedValue(new Error('db down'))],
    ['the reservation is denied', () => h.reserveAiBudget.mockResolvedValue({ kind: 'denied', reason: 'daily_budget' })],
    ['the reservation times out on its lock', () => { h.isAiBudgetLockTimeout.mockReturnValue(true); h.reserveAiBudget.mockRejectedValue(new Error('lock')); }],
    ['the reservation throws', () => h.reserveAiBudget.mockRejectedValue(new Error('already settled'))],
  ])('%s: failed as budget, no model call', async (_name, arrange) => {
    arrange();
    expect(await reviewAction(input, ctx)).toEqual({ kind: 'failed', cause: 'budget', latencyMs: 0 });
    expect(h.createMessage).not.toHaveBeenCalled();
  });

  it('an unexpected error before the call is reported, a plain refusal is not', async () => {
    h.reserveAiBudget.mockRejectedValue(new Error('already settled'));
    await reviewAction(input, ctx);
    expect(h.captureException).toHaveBeenCalledTimes(1);
    h.captureException.mockClear();
    h.reserveAiBudget.mockResolvedValue({ kind: 'denied', reason: 'daily_budget' });
    await reviewAction(input, ctx);
    expect(h.captureException).not.toHaveBeenCalled();
  });

  it.each([
    ['an abort', () => new APIUserAbortError()],
    ['an SDK timeout', () => new APIConnectionTimeoutError()],
    ['a DOM timeout', () => new DOMException('timed out', 'TimeoutError')],
  ])('%s: failed as timeout, and the hold is kept because the request may have run', async (_name, error) => {
    h.createMessage.mockRejectedValue(error());
    expect(await reviewAction(input, ctx)).toEqual({ kind: 'failed', cause: 'timeout', latencyMs: expect.any(Number) });
    expect(h.markAiBudgetReservationIndeterminate).toHaveBeenCalledWith({ orgId: ORG, reservationId: 'res-1' });
    expect(h.releaseUnusedAiBudgetReservation).not.toHaveBeenCalled();
  });

  it('a provider error answer: failed as provider, and the hold is given back', async () => {
    h.createMessage.mockRejectedValue(new APIError(529, { type: 'error' }, 'overloaded', new Headers()));
    expect(await reviewAction(input, ctx)).toMatchObject({ kind: 'failed', cause: 'provider' });
    expect(h.releaseUnusedAiBudgetReservation).toHaveBeenCalledWith({ orgId: ORG, reservationId: 'res-1' });
    expect(h.settleInvocation).not.toHaveBeenCalled();
  });

  it('a lost connection: failed as provider, and the hold is kept', async () => {
    h.createMessage.mockRejectedValue(new Error('socket hang up'));
    expect(await reviewAction(input, ctx)).toMatchObject({ kind: 'failed', cause: 'provider' });
    expect(h.markAiBudgetReservationIndeterminate).toHaveBeenCalled();
  });

  it('a refused first attempt whose fallback failed is billed', async () => {
    const refused = { wireModel: 'small-1', message: modelReply(GOOD, 'refusal').message };
    h.createMessage.mockRejectedValue(new MessageDispatchError([refused] as never, new APIError(500, {}, 'x', new Headers())));
    expect(await reviewAction(input, ctx)).toMatchObject({ kind: 'failed', cause: 'provider' });
    expect(h.settleInvocation).toHaveBeenCalledWith(expect.objectContaining({ usage: ['refused'] }));
    expect(h.releaseUnusedAiBudgetReservation).not.toHaveBeenCalled();
  });

  it.each([
    ['not JSON', modelReply('explicit, low'), 'unreadable'],
    ['a wrong value', modelReply({ ...GOOD, risk: 'tiny' }), 'unreadable'],
    ['a cut answer', modelReply(GOOD, 'max_tokens'), 'unreadable'],
    ['a refusal', modelReply('I cannot help with that.', 'refusal'), 'provider'],
    ['no text at all', { message: { content: [], stop_reason: 'end_turn' }, attempts: [] }, 'unreadable'],
  ])('%s: failed after the call was billed', async (_name, reply, cause) => {
    h.createMessage.mockResolvedValue(reply);
    expect(await reviewAction(input, ctx)).toEqual({ kind: 'failed', cause, latencyMs: expect.any(Number) });
    expect(h.settleInvocation).toHaveBeenCalledTimes(1);
  });

  it('a settlement that fails or is unrecorded keeps the hold and does not lose the review', async () => {
    h.settleInvocation.mockRejectedValue(new Error('db down'));
    expect((await reviewAction(input, ctx)).kind).toBe('reviewed');
    expect(h.markAiBudgetReservationIndeterminate).toHaveBeenCalledTimes(1);
    expect(h.captureException).toHaveBeenCalled();
    h.settleInvocation.mockResolvedValue({ unrecorded: true });
    expect((await reviewAction(input, ctx)).kind).toBe('reviewed');
    expect(h.markAiBudgetReservationIndeterminate).toHaveBeenCalledTimes(2);
  });

  it('not even a hold that cannot be marked throws', async () => {
    h.createMessage.mockRejectedValue(new Error('socket hang up'));
    h.markAiBudgetReservationIndeterminate.mockRejectedValue(new Error('db down'));
    expect(await reviewAction(input, ctx)).toMatchObject({ kind: 'failed', cause: 'provider' });
  });

  it('logs no message text, names or arguments', async () => {
    h.createMessage.mockResolvedValue(modelReply('not json'));
    await reviewAction(input, ctx);
    const logged = JSON.stringify([vi.mocked(console.warn).mock.calls, vi.mocked(console.error).mock.calls]);
    expect(logged).toContain(ctx.idempotencyKey);
    for (const theirs of ['LAB-WS-042', 'Northwind', 'slow', 'not json']) expect(logged).not.toContain(theirs);
  });
});
