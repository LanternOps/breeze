import { beforeEach, describe, expect, it, vi } from 'vitest';

// A `regex` rule that could not run (the helper thread was unavailable, the
// rule hit its stop, or the comparison's time budget was spent) is neither a
// match nor a drift. These tests drive the bounded matcher directly so each
// outcome can be produced on demand.
const { testRegexBounded, publishEvent, selectResults, inserted } = vi.hoisted(() => ({
  testRegexBounded: vi.fn(),
  publishEvent: vi.fn(async () => undefined),
  selectResults: [] as unknown[][],
  inserted: [] as Array<Record<string, unknown>>,
}));

vi.mock('@breeze/shared/validators', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@breeze/shared/validators')>()),
  testRegexBounded,
}));

vi.mock('./eventBus', () => ({ publishEvent }));

vi.mock('../db', () => {
  const chain = () => {
    const c: Record<string, unknown> = {};
    for (const k of ['from', 'where', 'orderBy', 'innerJoin', 'groupBy']) c[k] = () => c;
    c.limit = async () => selectResults.shift() ?? [];
    return c;
  };
  return {
    db: {
      select: vi.fn(() => chain()),
      insert: vi.fn(() => ({
        values: (values: Record<string, unknown>) => {
          inserted.push(values);
          return { returning: async () => [{ id: 'result-1', ...values }] };
        },
      })),
    },
  };
});

import { compareAuditPolicySettings, evaluateLatestAuditPolicyForDevice } from './auditBaselineService';

const busyWait = (ms: number) => {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    // hold the thread, like a helper that is slow to start
  }
};

describe('audit regex rules that could not run', () => {
  beforeEach(() => {
    testRegexBounded.mockReset();
    publishEvent.mockClear();
    selectResults.length = 0;
    inserted.length = 0;
  });

  it('does not charge helper start-up time against the comparison budget', () => {
    // The first call spends 300 ms before its match starts (a helper booting)
    // but the match itself takes 1 ms. Only match time counts, so the second
    // rule still runs.
    testRegexBounded
      .mockImplementationOnce(() => {
        busyWait(300);
        return { status: 'done', matches: [true], elapsedMs: 1 };
      })
      .mockImplementationOnce(() => ({ status: 'done', matches: [true], elapsedMs: 1 }));

    const result = compareAuditPolicySettings(
      { 'auditpol:logon': 'success', 'auditpol:logoff': 'success' },
      {
        'auditpol:logon': { op: 'regex', value: '^success$' },
        'auditpol:logoff': { op: 'regex', value: '^success$' },
      },
    );
    expect(testRegexBounded).toHaveBeenCalledTimes(2);
    expect(result).toMatchObject({ compliant: true, score: 100, notEvaluated: 0, deviations: [] });
  });

  it.each([
    ['the helper is unavailable', { status: 'unavailable' }],
    ['the rule hit its stop', { status: 'timeout' }],
  ])('reports the rule as not evaluated when %s', (_label, outcome) => {
    testRegexBounded.mockReturnValue(outcome);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const result = compareAuditPolicySettings(
        { 'auditpol:logon': 'success', 'auditpol:logoff': 'success' },
        { 'auditpol:logon': { op: 'regex', value: '^success$' }, 'auditpol:logoff': 'success' },
      );
      expect(result.compliant).toBe(true);
      expect(result.notEvaluated).toBe(1);
      expect(result.score).toBe(100);
      expect(result.deviations).toEqual([
        expect.objectContaining({ setting: 'auditpol:logon', reason: 'not_evaluated' }),
      ]);
    } finally {
      warn.mockRestore();
    }
  });

  it('stops calling the matcher for the rest of a comparison once it is unavailable', () => {
    testRegexBounded.mockReturnValue({ status: 'unavailable' });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const result = compareAuditPolicySettings(
        { a: 'x', b: 'x', c: 'x' },
        { a: { op: 'regex', value: 'x' }, b: { op: 'regex', value: 'x' }, c: { op: 'regex', value: 'x' } },
      );
      expect(testRegexBounded).toHaveBeenCalledTimes(1);
      expect(result.notEvaluated).toBe(3);
    } finally {
      warn.mockRestore();
    }
  });

  it('caps the wall-clock time one comparison spends in regex rules', () => {
    // Each call holds the thread 400 ms outside the match itself. Match time
    // stays tiny, but the comparison still stops calling after about 1 s.
    testRegexBounded.mockImplementation(() => {
      busyWait(400);
      return { status: 'done', matches: [true], elapsedMs: 1 };
    });
    const actual: Record<string, string> = {};
    const expected: Record<string, unknown> = {};
    for (let i = 0; i < 6; i += 1) {
      actual[`s${i}`] = 'x';
      expected[`s${i}`] = { op: 'regex', value: 'x' };
    }
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const started = Date.now();
      const result = compareAuditPolicySettings(actual, expected);
      expect(Date.now() - started).toBeLessThan(1_800);
      expect(testRegexBounded.mock.calls.length).toBeLessThanOrEqual(3);
      expect(result.notEvaluated).toBe(6 - testRegexBounded.mock.calls.length);
    } finally {
      warn.mockRestore();
    }
  });

  it('still counts an invalid pattern as a mismatch', () => {
    testRegexBounded.mockReturnValue({ status: 'invalid' });
    const result = compareAuditPolicySettings(
      { 'auditpol:logon': 'success' },
      { 'auditpol:logon': { op: 'regex', value: '[unclosed' } },
    );
    expect(result.compliant).toBe(false);
    expect(result.deviations).toEqual([expect.objectContaining({ reason: 'mismatch' })]);
  });

  describe('stored result and events', () => {
    const state = {
      id: 'state-1', orgId: 'org-1', deviceId: 'device-1', osType: 'windows',
      settings: { 'auditpol:logon': 'success', 'auditpol:logoff': 'success' },
      raw: null, collectedAt: new Date(), createdAt: new Date(),
    };
    const baseline = {
      id: 'baseline-1', orgId: 'org-1', name: 'b', osType: 'windows', profile: 'custom',
      settings: { 'auditpol:logon': { op: 'regex', value: '^success$' }, 'auditpol:logoff': 'success' },
      isActive: true, createdBy: null, createdAt: new Date(), updatedAt: new Date(),
    };
    const DRIFT = [{ setting: 'auditpol:logoff', expected: 'success', actual: 'no_auditing', reason: 'mismatch' }];
    const NOT_EVALUATED = [{ setting: 'auditpol:logon', expected: { op: 'regex', value: '^success$' }, actual: 'success', reason: 'not_evaluated' }];
    const run = async (
      previous: { compliant: boolean; score?: number; deviations?: unknown[] } | null,
      /** The latest earlier verdict that was not carried forward, when looked up. */
      lastConclusive?: { compliant: boolean; deviations: unknown[] } | null,
    ) => {
      selectResults.push(
        [state],
        [baseline],
        previous ? [{
          compliant: previous.compliant,
          score: previous.score ?? 100,
          deviations: previous.deviations ?? [],
          checkedAt: new Date(),
        }] : [],
      );
      if (lastConclusive !== undefined) selectResults.push(lastConclusive ? [{ ...lastConclusive, checkedAt: new Date() }] : []);
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      try {
        await evaluateLatestAuditPolicyForDevice('device-1');
      } finally {
        warn.mockRestore();
      }
      expect(inserted).toHaveLength(1);
      return inserted[0]!;
    };

    it('publishes no deviation event and keeps the previous verdict when a rule could not run', async () => {
      testRegexBounded.mockReturnValue({ status: 'unavailable' });
      const stored = await run({ compliant: true });
      expect(stored.compliant).toBe(true);
      expect(publishEvent).not.toHaveBeenCalled();
    });

    it('publishes no remediation event while a rule could not run after a real drift', async () => {
      testRegexBounded.mockReturnValue({ status: 'unavailable' });
      const stored = await run({ compliant: false });
      expect(stored.compliant).toBe(false);
      expect(stored.remediatedAt).toBeNull();
      expect(publishEvent).not.toHaveBeenCalled();
    });

    it('does not record a first evaluation with a rule that could not run as compliant, and publishes no events', async () => {
      testRegexBounded.mockReturnValue({ status: 'timeout' });
      const stored = await run(null);
      expect(stored.compliant).toBe(false);
      // One of the two rules ran and matched; the other proved nothing.
      expect(stored.score).toBe(50);
      expect(stored.remediatedAt).toBeNull();
      expect(publishEvent).not.toHaveBeenCalled();
    });

    it('carries the previous score forward with the previous verdict when a rule could not run', async () => {
      testRegexBounded.mockReturnValue({ status: 'unavailable' });
      const stored = await run({ compliant: false, score: 40 });
      expect(stored.compliant).toBe(false);
      expect(stored.score).toBe(40);
    });

    it('still publishes a deviation event for a real drift next to a rule that could not run', async () => {
      testRegexBounded.mockReturnValue({ status: 'unavailable' });
      selectResults.push(
        [{ ...state, settings: { 'auditpol:logon': 'success', 'auditpol:logoff': 'no_auditing' } }],
        [baseline],
        [{ compliant: true, checkedAt: new Date() }],
      );
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      try {
        await evaluateLatestAuditPolicyForDevice('device-1');
      } finally {
        warn.mockRestore();
      }
      expect(inserted[0]!.compliant).toBe(false);
      expect(publishEvent).toHaveBeenCalledWith(
        'compliance.audit_deviation', 'org-1', expect.anything(), 'audit-baseline-evaluator',
      );
    });

    it('publishes the remediation event once every rule ran and matched', async () => {
      testRegexBounded.mockReturnValue({ status: 'done', matches: [true], elapsedMs: 1 });
      const stored = await run({ compliant: false, deviations: DRIFT });
      expect(stored.compliant).toBe(true);
      expect(stored.remediatedAt).toBeInstanceOf(Date);
      expect(publishEvent).toHaveBeenCalledWith(
        'compliance.audit_remediated', 'org-1', expect.anything(), 'audit-baseline-evaluator',
      );
    });

    it('publishes no remediation event when the only earlier verdict was a first pass in which a rule could not run', async () => {
      testRegexBounded.mockReturnValue({ status: 'done', matches: [true], elapsedMs: 1 });
      // The first pass stored non-compliant with no drift; nothing earlier proves drift.
      const stored = await run({ compliant: false, score: 50, deviations: NOT_EVALUATED }, null);
      expect(stored.compliant).toBe(true);
      expect(stored.remediatedAt).toBeNull();
      expect(publishEvent).not.toHaveBeenCalled();
    });

    it('publishes the remediation event when a drift was carried through a pass in which a rule could not run', async () => {
      testRegexBounded.mockReturnValue({ status: 'done', matches: [true], elapsedMs: 1 });
      const stored = await run(
        { compliant: false, score: 50, deviations: NOT_EVALUATED },
        { compliant: false, deviations: DRIFT },
      );
      expect(stored.remediatedAt).toBeInstanceOf(Date);
      expect(publishEvent).toHaveBeenCalledWith(
        'compliance.audit_remediated', 'org-1', expect.anything(), 'audit-baseline-evaluator',
      );
    });

    it('publishes no remediation event when the last verdict not carried forward was compliant', async () => {
      testRegexBounded.mockReturnValue({ status: 'done', matches: [true], elapsedMs: 1 });
      const stored = await run(
        { compliant: false, score: 50, deviations: NOT_EVALUATED },
        { compliant: true, deviations: [] },
      );
      expect(stored.remediatedAt).toBeNull();
      expect(publishEvent).not.toHaveBeenCalled();
    });
  });
});
