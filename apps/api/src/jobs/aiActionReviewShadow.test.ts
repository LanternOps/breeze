/**
 * #11990: the job's switch, its schedule and its limits. BullMQ, Redis, the
 * database services and the reviewer are mocked; the real path is
 * aiActionReviewShadow.integration.test.ts.
 */
import { inspect } from 'node:util';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ActionReviewInput, ActionReviewOutcome } from '../services/aiActionReview/types';

const h = vi.hoisted(() => ({
  partners: [] as string[],
  held: false,
  redisCalls: [] as string[],
  findDecidedCalls: vi.fn(),
  buildActionReviewInput: vi.fn(),
  countModelCallsSince: vi.fn(),
  orgsWithOpenHold: vi.fn(),
  saveReview: vi.fn(),
  reviewAction: vi.fn(),
  captureException: vi.fn(),
  add: vi.fn(),
  order: [] as string[],
  repeatables: [] as Array<{ key: string }>,
  workerCtor: vi.fn(),
  attach: vi.fn(),
  processor: { current: null as null | ((job: unknown) => Promise<unknown>) },
}));

vi.mock('bullmq', () => ({
  Queue: class {
    add = async (...args: unknown[]) => { h.order.push('add'); h.add(...args); };
    getRepeatableJobs = async () => h.repeatables;
    removeRepeatableByKey = async (key: string) => { h.order.push(`remove:${key}`); };
    close = async () => undefined;
  },
  Worker: class {
    constructor(name: string, processor: (job: unknown) => Promise<unknown>, opts: unknown) {
      h.workerCtor(name, opts);
      h.processor.current = processor;
    }
    on = vi.fn();
    close = async () => undefined;
  },
}));
vi.mock('../config/env', () => ({ aiActionReviewShadowPartnerIds: () => new Set(h.partners) }));
vi.mock('../services/redis', () => ({
  getBullMQConnection: () => ({}),
  getRedisConnection: () => ({
    set: async (...args: unknown[]) => { h.redisCalls.push(`set ${args.slice(2).join(' ')}`); return h.held ? null : 'OK'; },
    eval: async () => { h.redisCalls.push('release'); return 1; },
  }),
}));
vi.mock('../services/sentry', () => ({ captureException: h.captureException }));
vi.mock('./workerObservability', () => ({ attachWorkerObservability: h.attach }));
vi.mock('../services/aiActionReview/subject', () => ({
  findDecidedCalls: h.findDecidedCalls, buildActionReviewInput: h.buildActionReviewInput,
}));
vi.mock('../services/aiActionReview/store', () => ({
  countModelCallsSince: h.countModelCallsSince, orgsWithOpenHold: h.orgsWithOpenHold, saveReview: h.saveReview,
}));
vi.mock('../services/aiActionReview/review', () => ({ reviewAction: h.reviewAction }));

import {
  AI_ACTION_REVIEW_BATCH, AI_ACTION_REVIEW_DAILY_CAP, AI_ACTION_REVIEW_MAX_FETCHES, AI_ACTION_REVIEW_QUEUE, AI_ACTION_REVIEW_TICK_BUDGET_MS,
  initializeAiActionReviewShadow, runAiActionReviewShadow, shutdownAiActionReviewShadow,
} from './aiActionReviewShadow';

const NOW = new Date('2026-12-21T15:30:00Z');
const INPUT = { toolName: 'manage_services' } as ActionReviewInput;
const VERDICT = { kind: 'reviewed', latencyMs: 5 } as ActionReviewOutcome;
const failure = (cause: string) => ({ kind: 'failed', cause, latencyMs: 5 }) as ActionReviewOutcome;
const calls = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => ({ executionId: `${prefix}${i}`, orgId: `org-${prefix}`, attempt: 1 }));
const saved = () => h.saveReview.mock.calls.map(([call]) => (call as { executionId: string }).executionId);

beforeEach(() => {
  vi.resetAllMocks();
  h.partners = ['p1'];
  h.held = false;
  h.redisCalls = [];
  h.order = [];
  h.repeatables = [];
  h.countModelCallsSince.mockResolvedValue(0);
  h.orgsWithOpenHold.mockResolvedValue([]);
  h.findDecidedCalls.mockImplementation(async (partner: string, o: { limit: number }) => calls(partner, o.limit));
  h.buildActionReviewInput.mockResolvedValue(INPUT);
  h.reviewAction.mockResolvedValue(VERDICT);
  h.saveReview.mockResolvedValue(true);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
});

describe('off by default', () => {
  it('an empty list reads nothing, takes no lease and calls no model', async () => {
    h.partners = [];
    expect(await runAiActionReviewShadow(NOW)).toEqual({ reviewed: 0, failed: 0, skipped: 0 });
    for (const f of [h.countModelCallsSince, h.orgsWithOpenHold, h.findDecidedCalls, h.buildActionReviewInput, h.reviewAction, h.saveReview]) {
      expect(f).not.toHaveBeenCalled();
    }
    expect(h.redisCalls).toEqual([]);
  });
});

describe('one tick', () => {
  it('takes a small batch of the last 60 days per listed partner and reviews each call once', async () => {
    h.partners = ['p1', 'p2'];
    const result = await runAiActionReviewShadow(NOW);
    expect(h.findDecidedCalls.mock.calls).toEqual([
      ['p1', { since: new Date('2026-10-22T15:30:00Z'), retryBefore: new Date('2026-12-20T15:30:00Z'), limit: AI_ACTION_REVIEW_BATCH, excludeOrgIds: [] }],
      ['p2', { since: new Date('2026-10-22T15:30:00Z'), retryBefore: new Date('2026-12-20T15:30:00Z'), limit: AI_ACTION_REVIEW_BATCH, excludeOrgIds: [] }],
    ]);
    expect(result).toEqual({ reviewed: 2 * AI_ACTION_REVIEW_BATCH, failed: 0, skipped: 0 });
    expect(h.reviewAction).toHaveBeenCalledWith(INPUT, { partnerId: 'p1', orgId: 'org-p1', idempotencyKey: 'ai-action-review:p10:1' });
    expect(h.saveReview).toHaveBeenCalledWith({ executionId: 'p10', orgId: 'org-p1', attempt: 1 }, INPUT, VERDICT);
  });

  it('a later attempt has a budget key of its own: the first one is spent', async () => {
    h.findDecidedCalls.mockResolvedValue([{ executionId: 'a1', orgId: 'org-a', attempt: 2 }]);
    await runAiActionReviewShadow(NOW);
    expect(h.reviewAction.mock.calls[0]![1]).toMatchObject({ idempotencyKey: 'ai-action-review:a1:2' });
  });

  it('stops at the daily cap, counted from midnight UTC over all partners', async () => {
    h.partners = ['p1', 'p2'];
    h.countModelCallsSince.mockResolvedValue(AI_ACTION_REVIEW_DAILY_CAP - 3);
    await runAiActionReviewShadow(NOW);
    expect(h.countModelCallsSince).toHaveBeenCalledWith(new Date('2026-12-21T00:00:00Z'));
    expect(h.reviewAction).toHaveBeenCalledTimes(3);
    h.reviewAction.mockClear();
    h.countModelCallsSince.mockResolvedValue(AI_ACTION_REVIEW_DAILY_CAP);
    await runAiActionReviewShadow(NOW);
    expect(h.reviewAction).not.toHaveBeenCalled();
  });

  it('does nothing while another worker holds the lease, and releases its own even after a failure', async () => {
    h.held = true;
    await runAiActionReviewShadow(NOW);
    expect(h.findDecidedCalls).not.toHaveBeenCalled();
    expect(h.redisCalls).toHaveLength(1);
    h.held = false;
    h.redisCalls = [];
    h.countModelCallsSince.mockRejectedValue(new Error('db down'));
    await expect(runAiActionReviewShadow(NOW)).rejects.toThrow('db down');
    expect(h.redisCalls).toEqual([expect.stringMatching(/^set PX \d+ NX$/), 'release']);
  });

  it('skips a call whose conversation has gone, without a model call', async () => {
    h.buildActionReviewInput.mockResolvedValueOnce(null);
    expect(await runAiActionReviewShadow(NOW)).toEqual({ reviewed: AI_ACTION_REVIEW_BATCH - 1, failed: 0, skipped: 1 });
    expect(h.reviewAction).toHaveBeenCalledTimes(AI_ACTION_REVIEW_BATCH - 1);
  });

  it('records an unreadable answer and goes on', async () => {
    h.reviewAction.mockResolvedValueOnce(failure('unreadable'));
    expect(await runAiActionReviewShadow(NOW)).toEqual({ reviewed: AI_ACTION_REVIEW_BATCH - 1, failed: 1, skipped: 0 });
    expect(h.saveReview).toHaveBeenCalledTimes(AI_ACTION_REVIEW_BATCH);
  });

  it.each(['no_model', 'budget', 'timeout', 'provider'])('%s: records it once and leaves that customer alone for the rest of the tick', async (cause) => {
    h.findDecidedCalls.mockResolvedValueOnce([
      { executionId: 'a1', orgId: 'org-a', attempt: 1 }, { executionId: 'a2', orgId: 'org-a', attempt: 1 },
      { executionId: 'b1', orgId: 'org-b', attempt: 1 }, { executionId: 'a3', orgId: 'org-a', attempt: 1 },
    ]).mockResolvedValue([]);
    h.reviewAction.mockResolvedValueOnce(failure(cause));
    expect(await runAiActionReviewShadow(NOW)).toEqual({ reviewed: 1, failed: 1, skipped: 0 });
    expect(saved()).toEqual(['a1', 'b1']);
  });

  it('a customer still carrying a hold from an unanswered review is not asked for at all', async () => {
    h.orgsWithOpenHold.mockResolvedValue(['org-held']);
    await runAiActionReviewShadow(NOW);
    expect(h.findDecidedCalls.mock.calls[0]![1]).toMatchObject({ excludeOrgIds: ['org-held'] });
  });

  it('a refused customer with the newest calls costs the others nothing: the batch is fetched again without it', async () => {
    h.findDecidedCalls.mockImplementation(async (_p: string, o: { limit: number; excludeOrgIds: string[] }) =>
      [...calls('a', 14), ...calls('b', 14)].filter((c) => !o.excludeOrgIds.includes(c.orgId)).slice(0, o.limit));
    h.reviewAction.mockImplementation(async (_i: unknown, ctx: { orgId: string }) => (ctx.orgId === 'org-a' ? failure('budget') : VERDICT));
    expect(await runAiActionReviewShadow(NOW)).toEqual({ reviewed: AI_ACTION_REVIEW_BATCH, failed: 1, skipped: 0 });
    expect(h.findDecidedCalls).toHaveBeenCalledTimes(2);
  });

  it('gives up on a partner after a few fetches, however many of its customers are refused', async () => {
    let n = 0;
    h.findDecidedCalls.mockImplementation(async () => calls(`r${n++}`, 10));
    h.reviewAction.mockResolvedValue(failure('budget'));
    await runAiActionReviewShadow(NOW);
    expect(h.findDecidedCalls).toHaveBeenCalledTimes(AI_ACTION_REVIEW_MAX_FETCHES);
    expect(h.reviewAction).toHaveBeenCalledTimes(AI_ACTION_REVIEW_MAX_FETCHES);
  });

  it('a refusal costs no model call, so it does not use up the day; a timeout does', async () => {
    const [a, b, c] = [calls('a', 1), calls('b', 1), calls('c', 1)];
    h.countModelCallsSince.mockResolvedValue(AI_ACTION_REVIEW_DAILY_CAP - 1);
    h.findDecidedCalls.mockResolvedValueOnce(a).mockResolvedValueOnce(b).mockResolvedValue(c);
    h.reviewAction.mockResolvedValueOnce(failure('budget')).mockResolvedValueOnce(failure('timeout'));
    await runAiActionReviewShadow(NOW);
    expect(saved()).toEqual(['a0', 'b0']);
  });

  it('starts no review after the tick\'s time budget', async () => {
    let clock = 1_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => clock);
    h.reviewAction.mockImplementation(async () => { clock += AI_ACTION_REVIEW_TICK_BUDGET_MS / 2; return VERDICT; });
    expect(await runAiActionReviewShadow(NOW)).toEqual({ reviewed: 2, failed: 0, skipped: 0 });
    vi.mocked(Date.now).mockRestore();
  });

  it('one call that throws does not stop the others, and is reported once per tick', async () => {
    h.reviewAction.mockRejectedValueOnce(new Error('a')).mockRejectedValueOnce(new Error('b'));
    expect(await runAiActionReviewShadow(NOW)).toEqual({ reviewed: AI_ACTION_REVIEW_BATCH - 2, failed: 0, skipped: 2 });
    expect(h.captureException).toHaveBeenCalledTimes(1);
  });

  it('a failed save logs neither the statement nor its values: one of them is the reviewer\'s sentence', async () => {
    const cause = Object.assign(new Error('new row violates check constraint "x"'), { code: '23514', constraint_name: 'x' });
    const params = ['org-p1', 'The technician asked about Jo Doe.'];
    h.saveReview.mockRejectedValueOnce(Object.assign(new Error(`Failed query: insert into t\nparams: ${params.join(',')}`, { cause }), { params }));
    await runAiActionReviewShadow(NOW);
    const logged = inspect([vi.mocked(console.error).mock.calls, vi.mocked(console.warn).mock.calls], { depth: 9, showHidden: true });
    expect(logged).toContain('23514');
    expect(logged).toContain('p10');
    expect(logged).not.toContain('Jo Doe');
  });
});

describe('worker', () => {
  it('registers one repeatable under its registry slot and runs the tick', async () => {
    h.repeatables = [{ key: 'old' }];
    await initializeAiActionReviewShadow();
    expect(h.workerCtor).toHaveBeenCalledWith(AI_ACTION_REVIEW_QUEUE, expect.objectContaining({ concurrency: 1 }));
    expect(h.attach).toHaveBeenCalledWith(expect.anything(), 'aiActionReviewShadow');
    expect(h.order).toEqual(['remove:old', 'add']);
    expect(h.add.mock.calls[0]![2]).toMatchObject({ repeat: { pattern: '9,24,39,54 * * * *' } });
    h.partners = [];
    expect(await h.processor.current!({})).toEqual({ reviewed: 0, failed: 0, skipped: 0 });
    await shutdownAiActionReviewShadow();
  });
});
