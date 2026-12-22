/**
 * #14137: the feed sync job does nothing, and makes no request, unless the feed is enabled and
 * configured. The DB, the network client and BullMQ are mocked; the apply path runs against real
 * PostgreSQL in patchAdvisoryFeedSync.integration.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fetchSignedFeed = vi.hoisted(() => vi.fn());
const dbExecute = vi.hoisted(() => vi.fn());
const queueAdd = vi.hoisted(() => vi.fn());
const getRepeatableJobs = vi.hoisted(() => vi.fn(async () => [] as Array<{ name: string; key: string }>));
const removeRepeatableByKey = vi.hoisted(() => vi.fn());

vi.mock('../services/signedFeed/client', () => ({ fetchSignedFeed }));
vi.mock('../db', () => ({
  db: { execute: dbExecute },
  runOutsideDbContext: (fn: () => unknown) => fn(),
  withSystemDbAccessContext: (fn: () => unknown) => fn(),
}));
vi.mock('../services/redis', () => ({ getBullMQConnection: vi.fn(() => ({})) }));
vi.mock('./workerObservability', () => ({ attachWorkerObservability: vi.fn() }));
vi.mock('bullmq', () => ({
  Queue: vi.fn(function Queue() {
    return { add: queueAdd, getRepeatableJobs, removeRepeatableByKey, close: vi.fn() };
  }),
  Worker: vi.fn(function Worker() {
    return { close: vi.fn() };
  }),
}));

import {
  enqueuePatchAdvisoryFeedSyncNow,
  initializePatchAdvisoryFeedSyncWorker,
  runPatchAdvisoryFeedSyncJob,
  shutdownPatchAdvisoryFeedSyncWorker,
} from './patchAdvisoryFeedSync';
import { jobSchedule } from './scheduleRegistry';

const CONFIGURED = {
  PATCH_ADVISORY_FEED_URL: 'https://feed.example.com/patch-advisories',
  PATCH_ADVISORY_FEED_PUBLIC_KEYS: 'AAAA',
};

function setEnv(values: Record<string, string>) {
  for (const [k, v] of Object.entries(values)) vi.stubEnv(k, v);
}

describe('patchAdvisoryFeedSync job (#14137)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv('PATCH_ADVISORY_FEED_URL', '');
    vi.stubEnv('PATCH_ADVISORY_FEED_PUBLIC_KEYS', '');
    vi.stubEnv('PATCH_ADVISORY_FEED_ENABLED', '');
  });

  afterEach(async () => {
    await shutdownPatchAdvisoryFeedSyncWorker();
    vi.unstubAllEnvs();
  });

  it('returns not_configured with no URL and no key, and makes no request and no query', async () => {
    expect(await runPatchAdvisoryFeedSyncJob()).toEqual({ status: 'not_configured' });
    expect(fetchSignedFeed).toHaveBeenCalledTimes(0);
    expect(dbExecute).toHaveBeenCalledTimes(0);
  });

  it('returns not_configured with a URL but only release-signing keys set', async () => {
    setEnv({
      PATCH_ADVISORY_FEED_URL: CONFIGURED.PATCH_ADVISORY_FEED_URL,
      RELEASE_ARTIFACT_MANIFEST_PUBLIC_KEYS: 'AAAA',
    });
    expect(await runPatchAdvisoryFeedSyncJob()).toEqual({ status: 'not_configured' });
    expect(fetchSignedFeed).toHaveBeenCalledTimes(0);
  });

  it('returns disabled when switched off, even when configured, and makes no request', async () => {
    setEnv({ ...CONFIGURED, PATCH_ADVISORY_FEED_ENABLED: 'false' });
    expect(await runPatchAdvisoryFeedSyncJob()).toEqual({ status: 'disabled' });
    expect(fetchSignedFeed).toHaveBeenCalledTimes(0);
    expect(dbExecute).toHaveBeenCalledTimes(0);
  });

  it('fetches with the feed config when configured', async () => {
    setEnv(CONFIGURED);
    dbExecute.mockResolvedValue([{ last_seq: 0, last_manifest_hash: null, last_error: null }]);
    fetchSignedFeed.mockResolvedValueOnce({ status: 'up_to_date' });
    expect(await runPatchAdvisoryFeedSyncJob()).toEqual({ status: 'up_to_date' });
    expect(fetchSignedFeed).toHaveBeenCalledTimes(1);
    expect(fetchSignedFeed.mock.calls[0]![0]).toMatchObject({
      namespace: 'patch-advisories',
      baseUrl: CONFIGURED.PATCH_ADVISORY_FEED_URL,
      publicKeys: ['AAAA'],
    });
    expect(fetchSignedFeed.mock.calls[0]![1]).toEqual({ lastSeq: 0, lastManifestHash: null });
    // Fetched outside any query: the cursor read finished before the fetch started.
    expect(dbExecute.mock.invocationCallOrder[0]!).toBeLessThan(fetchSignedFeed.mock.invocationCallOrder[0]!);
  });

  it('schedules nothing when not configured, and removes an old schedule first', async () => {
    getRepeatableJobs.mockResolvedValueOnce([{ name: 'patch-advisory-feed-sync', key: 'old' }]);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    await initializePatchAdvisoryFeedSyncWorker();
    expect(removeRepeatableByKey).toHaveBeenCalledWith('old');
    expect(queueAdd).not.toHaveBeenCalled();
  });

  it('schedules nothing when disabled', async () => {
    setEnv({ ...CONFIGURED, PATCH_ADVISORY_FEED_ENABLED: 'off' });
    vi.spyOn(console, 'log').mockImplementation(() => {});
    await initializePatchAdvisoryFeedSyncWorker();
    expect(queueAdd).not.toHaveBeenCalled();
  });

  it('schedules the hourly slot from the registry when enabled and configured', async () => {
    setEnv(CONFIGURED);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    await initializePatchAdvisoryFeedSyncWorker();
    expect(queueAdd).toHaveBeenCalledTimes(1);
    expect(queueAdd.mock.calls[0]![2]).toMatchObject({ repeat: { pattern: jobSchedule('patch-advisory-feed-sync') } });
  });

  it('queues a forced run only when enabled and configured', async () => {
    expect(await enqueuePatchAdvisoryFeedSyncNow()).toBe(false);
    expect(queueAdd).not.toHaveBeenCalled();
    setEnv(CONFIGURED);
    expect(await enqueuePatchAdvisoryFeedSyncNow()).toBe(true);
    expect(queueAdd).toHaveBeenCalledTimes(1);
    expect(queueAdd.mock.calls[0]![2]).toMatchObject({ jobId: 'patch-advisory-feed-sync-now' });
  });
});
