import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Pattern detection (ad-hoc and the scheduled correlation rules) runs its
 * queries, including PostgreSQL `~*` regex matches, inside a savepoint under a
 * transaction-local statement timeout. A slow pattern is cancelled instead of
 * holding the connection and the single-concurrency correlation queue; the
 * timeout is put back afterwards so the rest of the caller's transaction is
 * not bound by it.
 */
const h = vi.hoisted(() => ({
  held: true,
  trace: [] as string[],
  selectFailures: [] as unknown[],
  summary: { firstSeen: null as unknown, lastSeen: null as unknown, occurrences: 0 },
  rules: [] as unknown[],
  updates: [] as Array<{ values: Record<string, unknown> }>,
  capture: vi.fn(),
}));

vi.mock('../db', async (importOriginal) => {
  const dialect = new PgDialect();
  const builder = (projection: Record<string, unknown> | undefined) => {
    const rows = () => {
      if (!projection) return h.rules;
      if ('occurrences' in projection) return [h.summary];
      if ('count' in projection) return [];
      return [];
    };
    const settle = () => {
      h.trace.push('select');
      const failure = h.selectFailures.shift();
      return failure ? Promise.reject(failure) : Promise.resolve(rows());
    };
    const chain: Record<string, unknown> = {};
    for (const method of ['from', 'leftJoin', 'where', 'groupBy', 'orderBy']) chain[method] = () => chain;
    chain.limit = () => settle();
    chain.then = (onFulfilled: (v: unknown) => unknown, onRejected?: (e: unknown) => unknown) =>
      settle().then(onFulfilled, onRejected);
    return chain;
  };
  return {
    ...(await importOriginal<typeof import('../db')>()),
    db: {
      select: (projection?: Record<string, unknown>) => builder(projection),
      update: () => ({
        set: (values: Record<string, unknown>) => ({
          where: () => {
            h.updates.push({ values });
            h.trace.push('update');
            const done = Promise.resolve([]);
            return Object.assign(done, {
              returning: () => {
                const increment = values.consecutiveTimeouts;
                // The increment is SQL; answer as the database would for the rule under test.
                const next = typeof increment === 'number' ? increment : ((h.rules[0] as { consecutiveTimeouts?: number })?.consecutiveTimeouts ?? 0) + 1;
                return Promise.resolve([{ consecutiveTimeouts: next }]);
              },
            });
          },
        }),
      }),
      execute: async (query: SQL) => {
        const text = dialect.sqlToQuery(query).sql;
        h.trace.push(`execute:${text.includes('statement_timeout') ? 'statement_timeout' : text}`);
        return text.includes('pg_settings') ? [{ prior_ms: 0 }] : [];
      },
    },
    hasDbAccessContext: () => h.held,
    withDbTransactionIfHeld: async <T>(fn: () => Promise<T>) => {
      if (!h.held) return fn();
      h.trace.push('savepoint:start');
      try {
        const result = await fn();
        h.trace.push('savepoint:release');
        return result;
      } catch (error) {
        h.trace.push('savepoint:rollback');
        throw error;
      }
    },
  };
});

vi.mock('./alertService', () => ({ createSourcedAlert: vi.fn() }));
vi.mock('./sentry', () => ({ captureException: h.capture }));

import {
  correlationRuleTimeoutBackoffMs,
  detectPatternCorrelation,
  runCorrelationRules,
  shouldReportCorrelationRuleTimeout,
} from './logSearch';

const ORG = '11111111-1111-4111-8111-111111111111';

function statementTimeout() {
  return Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' });
}

beforeEach(() => {
  h.held = true;
  h.trace.length = 0;
  h.selectFailures.length = 0;
  h.summary = { firstSeen: null, lastSeen: null, occurrences: 0 };
  h.rules = [];
  h.updates.length = 0;
  h.capture.mockReset();
});

describe('pattern detection statement timeout', () => {
  it('runs the regex queries in a savepoint under a statement timeout, then puts the timeout back', async () => {
    await expect(detectPatternCorrelation({ orgId: ORG, pattern: 'disk (fail|error)', isRegex: true })).resolves.toBeNull();

    expect(h.trace).toEqual([
      'savepoint:start',
      'execute:statement_timeout',
      'select', 'select', 'select',
      'execute:statement_timeout',
      'savepoint:release',
    ]);
  });

  it('reports a cancelled pattern as a time-limit error and does not retry it', async () => {
    h.selectFailures.push(statementTimeout());

    await expect(detectPatternCorrelation({ orgId: ORG, pattern: 'a+b+c+', isRegex: true }))
      .rejects.toMatchObject({ name: 'CorrelationPatternTimeoutError' });
    expect(h.trace.filter((step) => step === 'savepoint:start')).toHaveLength(1);
    expect(h.trace).toContain('savepoint:rollback');
  });

  it('a regex the database refuses falls back to a plain match in a fresh savepoint', async () => {
    h.selectFailures.push(new Error('invalid regular expression: parentheses () not balanced'));

    await expect(detectPatternCorrelation({ orgId: ORG, pattern: 'disk', isRegex: true })).resolves.toBeNull();
    expect(h.trace.filter((step) => step === 'savepoint:start')).toHaveLength(2);
    expect(h.trace.filter((step) => step === 'savepoint:rollback')).toHaveLength(1);
  });

  it('one rule whose pattern times out does not stop the other rules', async () => {
    h.rules = [
      { id: 'rule-slow', orgId: ORG, name: 'slow', pattern: 'a+b+c+', isRegex: true, minDevices: 2, minOccurrences: 3, timeWindow: 300 },
      { id: 'rule-ok', orgId: ORG, name: 'ok', pattern: 'disk', isRegex: false, minDevices: 2, minOccurrences: 3, timeWindow: 300 },
    ];
    // First select is the rule list; the next fails the slow rule's first query.
    h.selectFailures.push(undefined, statementTimeout());
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    await expect(runCorrelationRules({ orgId: ORG })).resolves.toEqual([]);
    expect(h.trace.filter((step) => step === 'savepoint:start')).toHaveLength(2);
    expect(h.trace.filter((step) => step === 'savepoint:release')).toHaveLength(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('rule-slow'));
    warn.mockRestore();
  });

  it('without a held context the queries run as before (no savepoint, nothing to set)', async () => {
    h.held = false;
    await expect(detectPatternCorrelation({ orgId: ORG, pattern: 'disk', isRegex: false })).resolves.toBeNull();
    expect(h.trace).toEqual(['select', 'select', 'select']);
  });
});

describe('a correlation rule whose pattern keeps hitting the time limit', () => {
  const MINUTE = 60_000;

  function rule(overrides: Record<string, unknown> = {}) {
    return {
      id: 'rule-slow', orgId: ORG, name: 'slow', pattern: 'a+b+c+', isRegex: true,
      minDevices: 2, minOccurrences: 3, timeWindow: 300,
      consecutiveTimeouts: 0, lastTimeoutAt: null,
      ...overrides,
    };
  }

  function quietWarnings() {
    return vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  }

  it('backs off 10 minutes after the first timeout, doubling to a 6 hour cap', () => {
    expect([1, 2, 3, 4, 5, 6, 7, 8, 20].map(correlationRuleTimeoutBackoffMs)).toEqual([
      10 * MINUTE, 20 * MINUTE, 40 * MINUTE, 80 * MINUTE, 160 * MINUTE, 320 * MINUTE,
      360 * MINUTE, 360 * MINUTE, 360 * MINUTE,
    ]);
    expect(correlationRuleTimeoutBackoffMs(0)).toBe(0);
  });

  it('reports the first timeout of a streak, then every fourth attempt at the cap (about once a day)', () => {
    const reported = Array.from({ length: 20 }, (_, i) => i + 1).filter(shouldReportCorrelationRuleTimeout);
    expect(reported).toEqual([1, 7, 11, 15, 19]);
  });

  it('records the timeout on the rule and reports it once, naming the rule', async () => {
    h.rules = [rule()];
    h.selectFailures.push(undefined, statementTimeout());
    const warn = quietWarnings();

    await expect(runCorrelationRules({ orgId: ORG })).resolves.toEqual([]);

    expect(h.updates).toHaveLength(1);
    expect(h.updates[0]!.values).toMatchObject({ lastTimeoutAt: expect.any(Date) });
    expect(h.capture).toHaveBeenCalledTimes(1);
    expect(h.capture).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'CorrelationPatternTimeoutError' }),
      undefined,
      expect.objectContaining({ correlationRuleId: 'rule-slow', orgId: ORG, consecutiveTimeouts: '1' }),
      { fingerprint: ['log-correlation-rule-timeout'] },
    );
    warn.mockRestore();
  });

  it('a later timeout inside the streak is recorded but not reported again', async () => {
    h.rules = [rule({ consecutiveTimeouts: 2, lastTimeoutAt: new Date(Date.now() - 30 * MINUTE) })];
    h.selectFailures.push(undefined, statementTimeout());
    const warn = quietWarnings();

    await runCorrelationRules({ orgId: ORG });

    expect(h.updates).toHaveLength(1);
    expect(h.capture).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it('a rule still inside its back-off is not run by a rule sweep', async () => {
    h.rules = [rule({ consecutiveTimeouts: 2, lastTimeoutAt: new Date(Date.now() - 5 * MINUTE) })];

    await expect(runCorrelationRules()).resolves.toEqual([]);

    expect(h.trace).toEqual(['select']);
    expect(h.updates).toEqual([]);
    expect(h.capture).not.toHaveBeenCalled();
  });

  it('a rule named explicitly runs even inside its back-off', async () => {
    h.rules = [rule({ consecutiveTimeouts: 2, lastTimeoutAt: new Date(Date.now() - 5 * MINUTE) })];

    await runCorrelationRules({ orgId: ORG, ruleIds: ['rule-slow'] });

    expect(h.trace).toContain('savepoint:start');
  });

  it('a rule that completes after earlier timeouts clears its timeout state', async () => {
    h.rules = [rule({ consecutiveTimeouts: 3, lastTimeoutAt: new Date(Date.now() - 2 * 60 * MINUTE) })];

    await expect(runCorrelationRules()).resolves.toEqual([]);

    expect(h.trace).toContain('savepoint:release');
    expect(h.updates.map((update) => update.values)).toEqual([{ consecutiveTimeouts: 0, lastTimeoutAt: null }]);
  });

  it('a rule with no timeout history that completes writes nothing extra', async () => {
    h.rules = [rule()];

    await runCorrelationRules();

    expect(h.updates).toEqual([]);
  });
});
