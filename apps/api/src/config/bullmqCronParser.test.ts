import { createRequire } from 'node:module';
import { defaultRepeatStrategy, getNextMillis, type RepeatOptions } from 'bullmq';
import { gte } from 'semver';
import { describe, expect, it } from 'vitest';

/**
 * BullMQ 5 depends on cron-parser 4, which has no release with the fix for
 * CVE-2026-137058. patches/bullmq@5.81.2.patch moves its two call sites to the
 * cron-parser 5 API, the same change BullMQ 6 made, and a pnpm override supplies
 * the version. Delete the patch, the override and this file with the BullMQ 6
 * upgrade (#10016).
 *
 * The patch also carries a fix for connections that are closed while they start:
 * see bullmqCloseWhileStarting.test.ts. It also lowers the default number of old
 * events a queue keeps: see bullmqEventCap.integration.test.ts.
 */
const FIRST_FIXED = '5.10.1';

describe('BullMQ runs recurring jobs on a fixed cron-parser', () => {
  it('resolves cron-parser at or above the fixed version', () => {
    const fromBullmq = createRequire(createRequire(import.meta.url).resolve('bullmq'));
    const { version } = fromBullmq('cron-parser/package.json') as { version: string };
    expect(gte(version, FIRST_FIXED), `bullmq resolves cron-parser ${version}`).toBe(true);
  });

  // Without the patch the call throws, because cron-parser 5 has no
  // `parseExpression`, and no recurring job would ever be scheduled.
  it.each([
    ['15 3 * * *', undefined, '2026-12-28T03:15:00.000Z'],
    ['*/5 * * * *', 'UTC', '2026-12-27T21:20:00.000Z'],
    ['0 2 * * *', 'America/Denver', '2026-12-28T09:00:00.000Z'],
    ['30 4 1 * *', 'UTC', '2027-01-01T04:30:00.000Z'],
  ])('computes the next run of %s (tz %s)', (pattern, tz, expected) => {
    const from = Date.parse('2026-12-27T21:17:33.123Z');
    // The two patched call sites: job schedulers use the first, and
    // `queue.add(..., { repeat })` uses the second.
    for (const nextRun of [defaultRepeatStrategy, getNextMillis]) {
      const next = nextRun(from, { pattern, tz: tz ?? 'UTC' });
      expect(new Date(next as number).toISOString()).toBe(expected);
    }
  });

  it('still rejects an invalid pattern', () => {
    for (const nextRun of [defaultRepeatStrategy, getNextMillis]) {
      expect(() => nextRun(Date.now(), { pattern: '61 * * * *' })).toThrow();
    }
  });

  it('keeps the types of the repeat options', () => {
    // cron-parser 5 renamed the type that RepeatOptions extends. With the old
    // import every option became `any`, so a misspelled `every` compiled and
    // the job ran every minute. The type check of the tests enforces this.
    // @ts-expect-error -- misspelled option
    const misspelled: RepeatOptions = { evry: 1000 };
    // @ts-expect-error -- wrong type
    const wrongType: RepeatOptions = { pattern: '0 3 * * *', tz: 42 };
    expect([misspelled, wrongType]).toHaveLength(2);
  });
});
