import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  partnerSchedule: vi.fn(),
  partnerAfterCommit: vi.fn(),
  orgRequest: vi.fn(),
}));

vi.mock('../jobs/partnerGroupEvaluationJobs', () => ({
  schedulePartnerGroupEvaluation: mocks.partnerSchedule,
  requestPartnerGroupEvaluationAfterCommit: mocks.partnerAfterCommit,
}));
vi.mock('../jobs/orgGroupEvaluationJobs', () => ({ requestOrgGroupEvaluation: mocks.orgRequest }));

import {
  GROUP_REFRESH_ENQUEUE_TIMEOUT_MS, groupRefreshKey, queueGroupRefresh, requestGroupEvaluation,
} from './groupEvaluationRequests';

const ORG_GROUP = { id: '11111111-1111-4111-8111-111111111111', orgId: '22222222-2222-4222-8222-222222222222' };
const PARTNER_GROUP = { id: '33333333-3333-4333-8333-333333333333', orgId: null };

function fakeRedis() {
  return {
    set: vi.fn().mockResolvedValue('OK'),
    ttl: vi.fn().mockResolvedValue(42),
    del: vi.fn().mockResolvedValue(1),
  };
}

let errorSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  vi.clearAllMocks();
  mocks.partnerSchedule.mockResolvedValue('partner-job');
  mocks.orgRequest.mockResolvedValue(undefined);
  errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.useRealTimers();
  errorSpy.mockRestore();
});

describe('requestGroupEvaluation', () => {
  it('a partner group is queued before it returns, so the caller sees a failed enqueue', async () => {
    const failure = new Error('queue unavailable');
    mocks.partnerSchedule.mockRejectedValueOnce(failure);
    await expect(requestGroupEvaluation(PARTNER_GROUP, 'refresh')).rejects.toBe(failure);
    expect(mocks.partnerSchedule).toHaveBeenCalledWith(PARTNER_GROUP.id, 'refresh');
    expect(mocks.partnerAfterCommit).not.toHaveBeenCalled();
  });

  it('an org group goes to the org-group evaluation queue', async () => {
    await requestGroupEvaluation(ORG_GROUP, 'refresh');
    expect(mocks.orgRequest).toHaveBeenCalledWith(ORG_GROUP.id, 'refresh');
    expect(mocks.partnerSchedule).not.toHaveBeenCalled();
  });
});

describe('queueGroupRefresh (C4)', () => {
  it('claims the window, queues the evaluation and answers queued', async () => {
    const redis = fakeRedis();
    const enqueue = vi.fn().mockResolvedValue(undefined);
    expect(await queueGroupRefresh(ORG_GROUP, { redis, enqueue })).toEqual({ kind: 'queued' });
    expect(redis.set).toHaveBeenCalledWith(groupRefreshKey(ORG_GROUP.id), '1', 'EX', 60, 'NX');
    expect(enqueue).toHaveBeenCalledWith(ORG_GROUP, 'refresh');
    expect(redis.del).not.toHaveBeenCalled();
  });

  it('a second request inside the window is rate limited with the seconds left', async () => {
    const redis = fakeRedis();
    redis.set.mockResolvedValueOnce(null);
    const enqueue = vi.fn();
    expect(await queueGroupRefresh(ORG_GROUP, { redis, enqueue })).toEqual({ kind: 'rate_limited', retryAfterSeconds: 42 });
    expect(enqueue).not.toHaveBeenCalled();
  });

  it('no Redis is unavailable', async () => {
    expect(await queueGroupRefresh(ORG_GROUP, { redis: null, enqueue: vi.fn() })).toEqual({ kind: 'unavailable' });
  });

  it('a Redis failure while claiming the window is unavailable, and nothing is queued', async () => {
    const redis = fakeRedis();
    redis.set.mockRejectedValueOnce(new Error('connection reset'));
    const enqueue = vi.fn();
    expect(await queueGroupRefresh(ORG_GROUP, { redis, enqueue })).toEqual({ kind: 'unavailable' });
    expect(enqueue).not.toHaveBeenCalled();
  });

  it('a failed enqueue releases the window and is unavailable', async () => {
    const redis = fakeRedis();
    const enqueue = vi.fn().mockRejectedValueOnce(new Error('queue unavailable'));
    expect(await queueGroupRefresh(PARTNER_GROUP, { redis, enqueue })).toEqual({ kind: 'unavailable' });
    expect(redis.del).toHaveBeenCalledWith(groupRefreshKey(PARTNER_GROUP.id));
  });

  it('a window that cannot be released is logged with the group id, and the answer stays unavailable', async () => {
    const redis = fakeRedis();
    const releaseFailure = new Error('connection reset');
    redis.del.mockRejectedValueOnce(releaseFailure);
    const enqueue = vi.fn().mockRejectedValueOnce(new Error('queue unavailable'));
    expect(await queueGroupRefresh(ORG_GROUP, { redis, enqueue })).toEqual({ kind: 'unavailable' });
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining('could not release the refresh window'),
      expect.objectContaining({ groupId: ORG_GROUP.id, error: releaseFailure }),
    );
  });

  it('an enqueue that does not settle is abandoned after the bound: unavailable, and the window is released', async () => {
    vi.useFakeTimers();
    const redis = fakeRedis();
    const enqueue = vi.fn(() => new Promise<void>(() => undefined));
    const outcome = queueGroupRefresh(ORG_GROUP, { redis, enqueue });
    await vi.advanceTimersByTimeAsync(GROUP_REFRESH_ENQUEUE_TIMEOUT_MS);
    expect(await outcome).toEqual({ kind: 'unavailable' });
    expect(GROUP_REFRESH_ENQUEUE_TIMEOUT_MS).toBe(5000);
    expect(redis.del).toHaveBeenCalledWith(groupRefreshKey(ORG_GROUP.id));
  });
});
