import { beforeEach, describe, expect, it } from 'vitest';

import { metricsRegistry } from './metricsRegistry';
import './metricsRuntime';
import { __resetDbContextCountsForTests, countDbContext } from '../db/dbContextCounts';

// #13611: the scrape series the nightly perf report reads.
describe('breeze_db_contexts_total (#13611)', () => {
  beforeEach(() => __resetDbContextCountsForTests());

  it('publishes counts by label and scope, without double-counting across scrapes', async () => {
    countDbContext('job.a', 'system');
    countDbContext('job.a', 'system');
    countDbContext(undefined, 'organization');
    const a = /^breeze_db_contexts_total\{label="job\.a",scope="system"\} 2$/m;
    const u = /^breeze_db_contexts_total\{label="unlabelled",scope="organization"\} 1$/m;
    const first = await metricsRegistry.metrics();
    expect(first).toMatch(a);
    expect(first).toMatch(u);
    const second = await metricsRegistry.metrics();
    expect(second).toMatch(a);
    countDbContext('job.a', 'system');
    expect(await metricsRegistry.metrics()).toMatch(/\{label="job\.a",scope="system"\} 3$/m);
  });
});
