import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const { mockDb } = vi.hoisted(() => ({
  mockDb: {
    select: vi.fn(),
  },
}));

vi.mock('../../../db', () => ({
  db: mockDb,
}));

vi.mock('../../../db/schema', () => ({
  scriptExecutions: {
    id: 'scriptExecutions.id',
    monitorId: 'scriptExecutions.monitorId',
    deviceId: 'scriptExecutions.deviceId',
    status: 'scriptExecutions.status',
    exitCode: 'scriptExecutions.exitCode',
    stdout: 'scriptExecutions.stdout',
    errorMessage: 'scriptExecutions.errorMessage',
    completedAt: 'scriptExecutions.completedAt',
    createdAt: 'scriptExecutions.createdAt',
  },
}));

// The evaluator's own context read, which is not under test here.
vi.mock('../utils', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../utils')>()),
  getLatestMetric: vi.fn(async () => null),
}));

import { scriptMonitorHandler, type ScriptMonitorCondition } from './scriptMonitor';
import { evaluateConditions } from '..';
import { applyOverrides } from '../../monitors/kinds';
import { scriptKind } from '../../monitors/kinds/script';

const DEVICE_ID = 'device-1';
const MONITOR_ID = 'monitor-1';

// Drives db.select({...}).from(...).where(...).orderBy(...).limit(...) to
// resolve with `rows` — the handler's one query shape.
function setRows(rows: Array<Record<string, unknown>>) {
  mockDb.select.mockReturnValue({
    from: () => ({
      where: () => ({
        orderBy: () => ({
          limit: () => Promise.resolve(rows),
        }),
      }),
    }),
  });
}

/**
 * A device's whole history, newest first, for the duration tests: the newest-run
 * read (limit 1) starts it, and each further read takes the next page. Which rows
 * the SQL itself selects is covered by monitorScriptDuration.integration.test.ts.
 */
function setHistory(rows: Array<Record<string, unknown>>) {
  let position = 0;
  mockDb.select.mockImplementation(() => ({
    from: () => ({
      where: () => ({
        orderBy: () => ({
          limit: (n: number) => {
            const page = rows.slice(position, position + n);
            position += n;
            return Promise.resolve(page);
          },
        }),
      }),
    }),
  }));
}

function makeExecution(overrides: Record<string, unknown> = {}) {
  return {
    status: 'completed',
    exitCode: 0,
    stdout: '',
    errorMessage: null,
    completedAt: new Date('2026-09-13T00:00:00.000Z'),
    createdAt: new Date('2026-09-13T00:00:00.000Z'),
    ...overrides,
  };
}

function condition(overrides: Partial<ScriptMonitorCondition> = {}): ScriptMonitorCondition {
  return {
    type: 'script_monitor',
    monitorId: MONITOR_ID,
    intervalMinutes: 60,
    breachOnNonZeroExit: true,
    ...overrides,
  };
}

describe('scriptMonitorHandler', () => {
  beforeEach(() => {
    mockDb.select.mockReset();
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-09-13T00:00:00.000Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('marker state "breach" passes, with detail as the description', async () => {
    setRows([
      makeExecution({
        stdout: '::breeze:monitor:: {"state":"breach","detail":"disk check failed"}',
      }),
    ]);

    const result = await scriptMonitorHandler.evaluate(condition(), DEVICE_ID);

    expect(result.passed).toBe(true);
    expect(result.description).toBe('disk check failed');
  });

  it('marker state "ok" does not pass', async () => {
    setRows([
      makeExecution({
        stdout: '::breeze:monitor:: {"state":"ok","detail":"all clear"}',
      }),
    ]);

    const result = await scriptMonitorHandler.evaluate(condition(), DEVICE_ID);

    expect(result.passed).toBe(false);
    expect(result.description).toBe('all clear');
  });

  it('uses the LAST marker line when stdout has more than one', async () => {
    setRows([
      makeExecution({
        stdout: [
          '::breeze:monitor:: {"state":"breach","detail":"early, stale line"}',
          'some other diagnostic output',
          '::breeze:monitor:: {"state":"ok","detail":"final verdict"}',
        ].join('\n'),
      }),
    ]);

    const result = await scriptMonitorHandler.evaluate(condition(), DEVICE_ID);

    expect(result.passed).toBe(false);
    expect(result.description).toBe('final verdict');
  });

  it('no marker + breachOnNonZeroExit true: non-zero exit code breaches', async () => {
    setRows([makeExecution({ stdout: 'plain output, no marker', exitCode: 1 })]);

    const result = await scriptMonitorHandler.evaluate(condition({ breachOnNonZeroExit: true }), DEVICE_ID);

    expect(result.passed).toBe(true);
  });

  it('no marker + breachOnNonZeroExit true: zero exit code does not breach', async () => {
    setRows([makeExecution({ stdout: 'plain output, no marker', exitCode: 0 })]);

    const result = await scriptMonitorHandler.evaluate(condition({ breachOnNonZeroExit: true }), DEVICE_ID);

    expect(result.passed).toBe(false);
  });

  it('no marker + breachOnNonZeroExit false: never breaches regardless of exit code', async () => {
    setRows([makeExecution({ stdout: 'plain output, no marker', exitCode: 1 })]);

    const result = await scriptMonitorHandler.evaluate(condition({ breachOnNonZeroExit: false }), DEVICE_ID);

    expect(result.passed).toBe(false);
  });

  it('malformed marker + exitCode 0: falls back to the exit-code rule (no breach), never throws', async () => {
    setRows([
      makeExecution({ stdout: '::breeze:monitor:: {not valid json', exitCode: 0 }),
    ]);

    const result = await scriptMonitorHandler.evaluate(condition({ breachOnNonZeroExit: true }), DEVICE_ID);

    expect(result.passed).toBe(false);
  });

  it('malformed marker + exitCode 1: falls back to the exit-code rule (breach), proving fallback not throw', async () => {
    setRows([
      makeExecution({ stdout: '::breeze:monitor:: {not valid json', exitCode: 1 }),
    ]);

    const result = await scriptMonitorHandler.evaluate(condition({ breachOnNonZeroExit: true }), DEVICE_ID);

    expect(result.passed).toBe(true);
  });

  it('status "timeout" does not breach, per spec', async () => {
    setRows([makeExecution({ status: 'timeout', exitCode: null, stdout: '' })]);

    const result = await scriptMonitorHandler.evaluate(condition(), DEVICE_ID);

    expect(result.passed).toBe(false);
    expect(result.description).toMatch(/did not complete/i);
  });

  it('status "failed" does not breach', async () => {
    setRows([makeExecution({ status: 'failed', exitCode: null, stdout: '' })]);

    const result = await scriptMonitorHandler.evaluate(condition(), DEVICE_ID);

    expect(result.passed).toBe(false);
    expect(result.description).toMatch(/did not complete/i);
  });

  // #12325 — the row production actually writes for a script that ran and
  // exited non-zero: handleScriptResult (commandResultHandlers.ts) stores it
  // as status 'failed' with the real exit code and no error message. The
  // fixtures above use status 'completed' + exitCode 1, a row nothing writes.
  describe('a script that ran and exited non-zero (status "failed", real exit code, no error) (#12325)', () => {
    const ranAndExited = (overrides: Record<string, unknown> = {}) =>
      makeExecution({ status: 'failed', exitCode: 1, errorMessage: null, stdout: 'checkpoint found', ...overrides });

    it('breachOnNonZeroExit true: breaches', async () => {
      setRows([ranAndExited()]);

      const result = await scriptMonitorHandler.evaluate(condition({ breachOnNonZeroExit: true }), DEVICE_ID);

      expect(result.passed).toBe(true);
      expect(result.description).toBe('Script exited with code 1');
      expect(result.dataAvailable).not.toBe(false);
    });

    it('treats an empty-string error message like no error', async () => {
      setRows([ranAndExited({ errorMessage: '' })]);

      const result = await scriptMonitorHandler.evaluate(condition({ breachOnNonZeroExit: true }), DEVICE_ID);

      expect(result.passed).toBe(true);
    });

    it('breachOnNonZeroExit false: observed, not a breach', async () => {
      setRows([ranAndExited()]);

      const result = await scriptMonitorHandler.evaluate(condition({ breachOnNonZeroExit: false }), DEVICE_ID);

      expect(result.passed).toBe(false);
      expect(result.dataAvailable).not.toBe(false);
    });

    it('a breach marker still wins', async () => {
      setRows([ranAndExited({ stdout: '::breeze:monitor:: {"state":"breach","detail":"2 checkpoints"}' })]);

      const result = await scriptMonitorHandler.evaluate(condition({ breachOnNonZeroExit: false }), DEVICE_ID);

      expect(result.passed).toBe(true);
      expect(result.description).toBe('2 checkpoints');
    });

    it('an ok marker still wins over the non-zero exit', async () => {
      setRows([ranAndExited({ stdout: '::breeze:monitor:: {"state":"ok","detail":"nothing to report"}' })]);

      const result = await scriptMonitorHandler.evaluate(condition({ breachOnNonZeroExit: true }), DEVICE_ID);

      expect(result.passed).toBe(false);
      expect(result.description).toBe('nothing to report');
      expect(result.dataAvailable).not.toBe(false);
    });
  });

  describe('runs that produced no verdict read as no data, never as OK (#12325)', () => {
    it.each([
      ['agent refused before any process ran (synthetic exit 1 + error)', { status: 'failed', exitCode: 1, errorMessage: 'script content is empty' }],
      ['executor failure (exit -1 + error)', { status: 'failed', exitCode: -1, errorMessage: 'failed to start' }],
      ['killed by a signal (exit -1, no error)', { status: 'failed', exitCode: -1, errorMessage: null }],
      ['never delivered / reaped (no exit code + error)', { status: 'failed', exitCode: null, errorMessage: 'Command expired before delivery' }],
      ['timed out', { status: 'timeout', exitCode: null, errorMessage: 'execution timed out after 300 seconds' }],
      ['cancelled', { status: 'cancelled', exitCode: -1, errorMessage: 'execution cancelled' }],
    ])('%s', async (_label, overrides) => {
      setRows([makeExecution(overrides)]);

      const result = await scriptMonitorHandler.evaluate(condition({ breachOnNonZeroExit: true }), DEVICE_ID);

      expect(result.passed).toBe(false);
      expect(result.dataAvailable).toBe(false);
      expect(result.description).toMatch(/did not complete/i);
    });

    it('names the cause so a run that can never start is diagnosable', async () => {
      setRows([makeExecution({ status: 'failed', exitCode: 1, errorMessage: 'script content is empty' })]);

      const result = await scriptMonitorHandler.evaluate(condition(), DEVICE_ID);

      expect(result.description).toBe('Script probe did not complete (status: failed): script content is empty');
    });

    it('keeps the cause to its first line, capped', async () => {
      setRows([makeExecution({ status: 'failed', exitCode: -1, errorMessage: `${'x'.repeat(300)}\nsecond line` })]);

      const result = await scriptMonitorHandler.evaluate(condition(), DEVICE_ID);

      expect(result.description).toBe(`Script probe did not complete (status: failed): ${'x'.repeat(200)}…`);
    });

    it('a breach marker in a timed-out run does not breach', async () => {
      setRows([makeExecution({
        status: 'timeout',
        exitCode: -1,
        errorMessage: 'execution timed out after 300 seconds',
        stdout: '::breeze:monitor:: {"state":"breach","detail":"partial"}',
      })]);

      const result = await scriptMonitorHandler.evaluate(condition(), DEVICE_ID);

      expect(result.passed).toBe(false);
      expect(result.dataAvailable).toBe(false);
    });

    it('a run still in flight is no data', async () => {
      setRows([makeExecution({ status: 'running', exitCode: null, completedAt: null })]);

      const result = await scriptMonitorHandler.evaluate(condition(), DEVICE_ID);

      expect(result.passed).toBe(false);
      expect(result.dataAvailable).toBe(false);
    });

    it('no row at all is no data', async () => {
      setRows([]);

      const result = await scriptMonitorHandler.evaluate(condition(), DEVICE_ID);

      expect(result.dataAvailable).toBe(false);
    });

    it('a stale probe is no data', async () => {
      setRows([makeExecution({ exitCode: 0, completedAt: new Date('2026-09-12T20:40:00.000Z') })]);

      const result = await scriptMonitorHandler.evaluate(condition({ intervalMinutes: 60 }), DEVICE_ID);

      expect(result.passed).toBe(false);
      expect(result.dataAvailable).toBe(false);
    });

    it('a clean exit-0 run is observed data', async () => {
      setRows([makeExecution({ exitCode: 0 })]);

      const result = await scriptMonitorHandler.evaluate(condition(), DEVICE_ID);

      expect(result.passed).toBe(false);
      expect(result.dataAvailable).not.toBe(false);
    });
  });

  it('no row at all: no recent probe result, not a breach', async () => {
    setRows([]);

    const result = await scriptMonitorHandler.evaluate(condition(), DEVICE_ID);

    expect(result.passed).toBe(false);
    expect(result.description).toBe('No recent probe result');
  });

  it('stale probe (older than 3x intervalMinutes) never latches a breach', async () => {
    // intervalMinutes: 60 -> stale threshold is 180 minutes. 200 minutes old.
    setRows([
      makeExecution({
        stdout: '::breeze:monitor:: {"state":"breach","detail":"would have breached"}',
        completedAt: new Date('2026-09-12T20:40:00.000Z'), // 200 min before system time
      }),
    ]);

    const result = await scriptMonitorHandler.evaluate(condition({ intervalMinutes: 60 }), DEVICE_ID);

    expect(result.passed).toBe(false);
    expect(result.description).toBe('No recent probe result');
  });

  it('a fresh probe within the staleness window still evaluates normally', async () => {
    // 170 minutes old, under the 180-minute (3x60) threshold.
    setRows([
      makeExecution({
        stdout: '::breeze:monitor:: {"state":"breach","detail":"still fresh enough"}',
        completedAt: new Date('2026-09-12T21:10:00.000Z'),
      }),
    ]);

    const result = await scriptMonitorHandler.evaluate(condition({ intervalMinutes: 60 }), DEVICE_ID);

    expect(result.passed).toBe(true);
    expect(result.description).toBe('still fresh enough');
  });

  describe('durationMinutes (#13083)', () => {
    const NOW = new Date('2026-09-13T00:00:00.000Z').getTime();
    const minutesAgo = (minutes: number) => new Date(NOW - minutes * 60_000);
    const failed = (ago: number, overrides: Record<string, unknown> = {}) => makeExecution({
      id: `run-${ago}`, status: 'failed', exitCode: 1, completedAt: minutesAgo(ago), createdAt: minutesAgo(ago), ...overrides,
    });
    const passed = (ago: number) => failed(ago, { status: 'completed', exitCode: 0 });
    const timedOut = (ago: number) => failed(ago, { status: 'timeout', exitCode: -1, errorMessage: 'execution timed out after 60 seconds' });
    const evaluate = (history: Array<Record<string, unknown>>, overrides: Partial<ScriptMonitorCondition> = {}) => {
      setHistory(history);
      return scriptMonitorHandler.evaluate(condition({ intervalMinutes: 5, durationMinutes: 10, ...overrides }), DEVICE_ID);
    };
    const notLongEnough = (description: string) => ({ passed: false, dataAvailable: false, description });

    it('a streak that has not reached the duration is no data, and says how far it is', async () => {
      expect(await evaluate([failed(0), failed(6), passed(11)]))
        .toEqual(notLongEnough('Failing for 6 of 10 minutes: Script exited with code 1'));
    });

    it('a streak that reaches the duration breaches, described by its newest run', async () => {
      const result = await evaluate([
        failed(1, { stdout: '::breeze:monitor:: {"state":"breach","detail":"newest"}' }), failed(6), failed(11), passed(16),
      ]);
      expect(result).toEqual({ passed: true, description: 'newest' });
    });

    it('never rounds up: one second short is not enough', async () => {
      const result = await evaluate([failed(0), failed(5), failed(10, { completedAt: new Date(minutesAgo(10).getTime() + 1000) })]);
      expect(result).toEqual(notLongEnough('Failing for 9 of 10 minutes: Script exited with code 1'));
    });

    it('a single failure does not breach as the clock runs, with the interval longer than the duration', async () => {
      const hourly = { intervalMinutes: 60, durationMinutes: 30 };
      // Evaluated every minute until the second run: 0, 30 and 59 minutes after the only failure.
      for (const ago of [0, 30, 59]) {
        expect(await evaluate([failed(ago), passed(ago + 60)], hourly))
          .toEqual(notLongEnough('Failing for 0 of 30 minutes: Script exited with code 1'));
      }
      // The second failure in a row is what breaches.
      expect((await evaluate([failed(0), failed(60), passed(120)], hourly)).passed).toBe(true);
    });

    it('a device that goes offline right after one failure does not breach', async () => {
      // No further run is dispatched. 14 minutes is past the duration and still inside the 3-interval limit.
      expect(await evaluate([failed(14), passed(19)]))
        .toEqual(notLongEnough('Failing for 0 of 10 minutes: Script exited with code 1'));
      expect(await evaluate([failed(16), passed(21)])).toEqual(notLongEnough('No recent probe result'));
    });

    it('one passing run resets the streak', async () => {
      const result = await evaluate([failed(0), failed(5), passed(10), failed(15), failed(20)]);
      expect(result).toEqual(notLongEnough('Failing for 5 of 10 minutes: Script exited with code 1'));
    });

    it('an ok marker on a non-zero exit is a passing run', async () => {
      const okMarker = failed(5, { stdout: '::breeze:monitor:: {"state":"ok"}' });
      expect(await evaluate([failed(0), okMarker, failed(10), failed(15)]))
        .toEqual(notLongEnough('Failing for 0 of 10 minutes: Script exited with code 1'));
    });

    it('a passing newest run is OK at once, whatever came before', async () => {
      const result = await evaluate([passed(0), failed(5), failed(10), failed(15)]);
      expect(result).toEqual({ passed: false, description: 'Script exited with code 0' });
      expect(mockDb.select).toHaveBeenCalledTimes(1);
    });

    it('a run with no verdict does not end the streak', async () => {
      expect((await evaluate([failed(0), timedOut(5), failed(10), passed(15)])).passed).toBe(true);
    });

    it('a run with no verdict does not extend the streak', async () => {
      expect(await evaluate([failed(0), failed(5), timedOut(10), passed(15)]))
        .toEqual(notLongEnough('Failing for 5 of 10 minutes: Script exited with code 1'));
    });

    it('a run that could not start is skipped, though its exit code is 1', async () => {
      const couldNotStart = failed(10, { errorMessage: 'script content is empty' });
      expect(await evaluate([failed(0), failed(5), couldNotStart, passed(15)]))
        .toEqual(notLongEnough('Failing for 5 of 10 minutes: Script exited with code 1'));
    });

    it('two failures exactly 3 intervals apart are one streak; further apart they are not', async () => {
      expect((await evaluate([failed(0), failed(15)])).passed).toBe(true);
      expect(await evaluate([failed(0), failed(16), failed(21), failed(26)]))
        .toEqual(notLongEnough('Failing for 0 of 10 minutes: Script exited with code 1'));
    });

    it('runs with no verdict do not bridge a gap', async () => {
      expect(await evaluate([failed(0), timedOut(5), timedOut(10), timedOut(15), failed(20)]))
        .toEqual(notLongEnough('Failing for 0 of 10 minutes: Script exited with code 1'));
    });

    it('a gap that restarts the streak reads as unknown, so an open alert is not resolved', async () => {
      setHistory([failed(0), failed(60), failed(65), failed(70)]);
      const result = await evaluateConditions(condition({ intervalMinutes: 5, durationMinutes: 10 }), DEVICE_ID);
      expect(result.triggered).toBe(false);
      expect(result.dataState).toBe('unknown');
    });

    it('reads page after page and stops once the answer is known', async () => {
      const history = Array.from({ length: 200 }, (_, i) => failed(i * 5));
      expect((await evaluate(history, { durationMinutes: 300 })).passed).toBe(true);
      // The newest run, then 60 of the 199 older ones, 20 at a time.
      expect(mockDb.select).toHaveBeenCalledTimes(4);
    });

    it('without a duration the newest run alone decides, with one read', async () => {
      expect((await evaluate([failed(0), passed(5)], { durationMinutes: undefined })).passed).toBe(true);
      expect(mockDb.select).toHaveBeenCalledTimes(1);
    });
  });

  describe('validate', () => {
    it('rejects a missing monitorId', () => {
      const errors = scriptMonitorHandler.validate({ intervalMinutes: 60 }, 'c');
      expect(errors).toContain('c.monitorId: Must be a non-empty string');
    });

    it('rejects a non-positive intervalMinutes', () => {
      const errors = scriptMonitorHandler.validate({ monitorId: MONITOR_ID, intervalMinutes: 0 }, 'c');
      expect(errors).toContain('c.intervalMinutes: Must be a positive number');
    });

    it('rejects a non-positive durationMinutes and accepts an absent one', () => {
      const base = { monitorId: MONITOR_ID, intervalMinutes: 60 };
      expect(scriptMonitorHandler.validate({ ...base, durationMinutes: 0 }, 'c'))
        .toContain('c.durationMinutes: Must be a positive number');
      expect(scriptMonitorHandler.validate({ ...base, durationMinutes: 10 }, 'c')).toEqual([]);
    });

    it('accepts a valid condition', () => {
      const errors = scriptMonitorHandler.validate({ monitorId: MONITOR_ID, intervalMinutes: 60 }, 'c');
      expect(errors).toEqual([]);
    });
  });
});

describe('scriptKind (monitors/kinds/script.ts)', () => {
  it('does not allow scriptId to be overridden by a config-policy attachment', () => {
    expect(scriptKind.overridableKeys).not.toContain('scriptId');
  });

  it('allows intervalMinutes, timeoutSeconds and durationMinutes to be overridden', () => {
    expect(scriptKind.overridableKeys).toEqual(['intervalMinutes', 'timeoutSeconds', 'durationMinutes']);
  });

  it('compiles an overridden duration, and refuses one out of range (#13083)', () => {
    const authored = {
      scriptId: '00000000-0000-4000-8000-000000000002', intervalMinutes: 5, timeoutSeconds: 60, durationMinutes: 10, breachOnNonZeroExit: true,
    };
    const compile = (overrides: Record<string, unknown> | null) =>
      scriptKind.toAlertCondition(applyOverrides(scriptKind, authored, overrides), { monitorId: MONITOR_ID });
    expect(compile(null)).toMatchObject({ durationMinutes: 10 });
    expect(compile({ durationMinutes: 30 })).toMatchObject({ durationMinutes: 30, intervalMinutes: 5 });
    expect(() => compile({ durationMinutes: 1441 })).toThrow();
  });

  it('is not agent-delivered — the server dispatches the script', () => {
    expect(scriptKind.agentDelivered).toBe(false);
  });

  it('compiles to a script_monitor condition carrying the monitor definition id from ctx', () => {
    const compiled = scriptKind.toAlertCondition(
      {
        scriptId: 'script-1',
        intervalMinutes: 45,
        timeoutSeconds: 120,
        breachOnNonZeroExit: false,
      },
      { monitorId: MONITOR_ID },
    );

    expect(compiled).toEqual({
      type: 'script_monitor',
      monitorId: MONITOR_ID,
      intervalMinutes: 45,
      breachOnNonZeroExit: false,
    });
  });
});
