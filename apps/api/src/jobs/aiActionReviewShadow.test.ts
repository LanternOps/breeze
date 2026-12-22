/**
 * #11990: the job's switch, its schedule and its limits. BullMQ, Redis, the
 * database services and the reviewer are mocked; the real path is
 * aiActionReviewShadow.integration.test.ts.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ActionReviewInput, ActionReviewOutcome } from '../services/aiActionReview/types';

const h = vi.hoisted(() => ({
  partners: [] as string[],
  held: false,
  redisCalls: [] as string[],
  findDecidedCalls: vi.fn(),
  buildActionReviewInput: vi.fn(),
  countReviewsSince: vi.fn(),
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
vi.mock('../services/aiActionReview/store', () => ({ countReviewsSince: h.countReviewsSince, saveReview: h.saveReview }));
vi.mock('../services/aiActionReview/review', () => ({ reviewAction: h.reviewAction }));

import {
  AI_ACTION_REVIEW_BATCH, AI_ACTION_REVIEW_DAILY_CAP, AI_ACTION_REVIEW_QUEUE, AI_ACTION_REVIEW_TICK_BUDGET_MS,
  initializeAiActionReviewShadow, runAiActionReviewShadow, shutdownAiActionReviewShadow,
} from './aiActionReviewShadow';

const NOW = new Date('2026-12-21T15:30:00Z');
const INPUT = { toolName: 'manage_services' } as ActionReviewInput;
const VERDICT = { kind: 'reviewed', latencyMs: 5 } as ActionReviewOutcome;
const failure = (cause: string) => ({ kind: 'failed', cause, latencyMs: 5 }) as ActionReviewOutcome;
const calls = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => ({ executionId: `${prefix}${i}`, orgId: `org-${prefix}` }));

beforeEach(() => {
  vi.resetAllMocks();
  h.partners = ['p1'];
  h.held = false;
  h.redisCalls = [];
  h.order = [];
  h.repeatables = [];
  h.countReviewsSince.mockResolvedValue(0);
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
    for (const f of [h.countReviewsSince, h.findDecidedCalls, h.buildActionReviewInput, h.reviewAction, h.saveReview]) {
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
      ['p1', { since: new Date('2026-10-22T15:30:00Z'), limit: AI_ACTION_REVIEW_BATCH }],
      ['p2', { since: new Date('2026-10-22T15:30:00Z'), limit: AI_ACTION_REVIEW_BATCH }],
    ]);
    expect(result).toEqual({ reviewed: 2 * AI_ACTION_REVIEW_BATCH, failed: 0, skipped: 0 });
    expect(h.reviewAction).toHaveBeenCalledWith(INPUT, { partnerId: 'p1', orgId: 'org-p1', idempotencyKey: 'ai-action-review:p10' });
    expect(h.saveReview).toHaveBeenCalledWith({ executionId: 'p10', orgId: 'org-p1' }, INPUT, VERDICT);
  });

  it('stops at the daily cap, counted from midnight UTC over all partners', async () => {
    h.partners = ['p1', 'p2'];
    h.countReviewsSince.mockResolvedValue(AI_ACTION_REVIEW_DAILY_CAP - 3);
    await runAiActionReviewShadow(NOW);
    expect(h.countReviewsSince).toHaveBeenCalledWith(new Date('2026-12-21T00:00:00Z'));
    expect(h.reviewAction).toHaveBeenCalledTimes(3);
    h.reviewAction.mockClear();
    h.countReviewsSince.mockResolvedValue(AI_ACTION_REVIEW_DAILY_CAP);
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
    h.countReviewsSince.mockRejectedValue(new Error('db down'));
    await expect(runAiActionReviewShadow(NOW)).rejects.toThrow('db down');
    expect(h.redisCalls).toEqual([expect.stringMatching(/^set PX \d+ NX$/), 'release']);
  });

  it('skips a call whose conversation has gone, without a model call', async () => {
    h.buildActionReviewInput.mockResolvedValueOnce(null);
    expect(await runAiActionReviewShadow(NOW)).toEqual({ reviewed: AI_ACTION_REVIEW_BATCH - 1, failed: 0, skipped: 1 });
    expect(h.reviewAction).toHaveBeenCalledTimes(AI_ACTION_REVIEW_BATCH - 1);
  });

  it('records a failed review and goes on', async () => {
    h.reviewAction.mockResolvedValueOnce(failure('timeout'));
    expect(await runAiActionReviewShadow(NOW)).toEqual({ reviewed: AI_ACTION_REVIEW_BATCH - 1, failed: 1, skipped: 0 });
    expect(h.saveReview).toHaveBeenCalledTimes(AI_ACTION_REVIEW_BATCH);
  });

  it('no model: records nothing, so no call is used up, and leaves that partner for the next tick', async () => {
    h.partners = ['p1', 'p2'];
    h.reviewAction.mockResolvedValueOnce(failure('no_model'));
    expect(await runAiActionReviewShadow(NOW)).toEqual({ reviewed: AI_ACTION_REVIEW_BATCH, failed: 0, skipped: 0 });
    expect(h.reviewAction).toHaveBeenCalledTimes(1 + AI_ACTION_REVIEW_BATCH);
  });

  it('no budget: records the one refusal and leaves that partner for the next tick', async () => {
    h.reviewAction.mockResolvedValueOnce(failure('budget'));
    expect(await runAiActionReviewShadow(NOW)).toEqual({ reviewed: 0, failed: 1, skipped: 0 });
    expect(h.reviewAction).toHaveBeenCalledTimes(1);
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
