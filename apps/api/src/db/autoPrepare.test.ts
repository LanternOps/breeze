import { describe, expect, it, vi } from 'vitest';
import {
  AUTO_PREPARE_CANDIDATE_CAP,
  createAutoPrepareAdmission,
  formatAutoPrepareLogLine,
  neverAutoPrepare,
  resolveAutoPrepareConfig,
  withoutAutoPrepareCounting,
  type AutoPrepareAdmission,
} from './autoPrepare';

const P = [1];

function started(minHits: number, maxStatements: number): AutoPrepareAdmission {
  const admission = createAutoPrepareAdmission({ mode: 'on', minHits, maxStatements });
  admission.startCounting();
  return admission;
}

function run(admission: AutoPrepareAdmission, text: string, times: number, params: unknown[] = P): boolean[] {
  const out: boolean[] = [];
  for (let i = 0; i < times; i += 1) out.push(admission.admit(text, params));
  return out;
}

describe('resolveAutoPrepareConfig', () => {
  it('defaults to off, 20 hits, 120 statements', () => {
    expect(resolveAutoPrepareConfig({})).toEqual({ mode: 'off', minHits: 20, maxStatements: 120 });
  });

  it('reads on and the two limits', () => {
    expect(
      resolveAutoPrepareConfig({
        DB_AUTO_PREPARE: ' ON ',
        DB_AUTO_PREPARE_MIN_HITS: '5',
        DB_AUTO_PREPARE_MAX_STATEMENTS: '40',
      }),
    ).toEqual({ mode: 'on', minHits: 5, maxStatements: 40 });
  });

  it('treats an unknown mode as off and warns', () => {
    const warn = vi.fn();
    expect(resolveAutoPrepareConfig({ DB_AUTO_PREPARE: 'auto' }, warn).mode).toBe('off');
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('DB_AUTO_PREPARE'));
  });

  it.each(['0', '-3', '1.5', 'abc', ''])('falls back to the default for limit %j and warns', (raw) => {
    const warn = vi.fn();
    const config = resolveAutoPrepareConfig(
      { DB_AUTO_PREPARE: 'on', DB_AUTO_PREPARE_MIN_HITS: raw, DB_AUTO_PREPARE_MAX_STATEMENTS: raw },
      warn,
    );
    expect(config).toEqual({ mode: 'on', minHits: 20, maxStatements: 120 });
    if (raw !== '') expect(warn).toHaveBeenCalledTimes(2);
  });
});

describe('createAutoPrepareAdmission', () => {
  it('flag off: no callback is installed at all', () => {
    const admission = createAutoPrepareAdmission({ mode: 'off', minHits: 1, maxStatements: 1 });
    expect(admission.callback).toBeUndefined();
  });

  it('flag on: the callback is the admit function', () => {
    const admission = createAutoPrepareAdmission({ mode: 'on', minHits: 2, maxStatements: 2 });
    expect(typeof admission.callback).toBe('function');
    admission.startCounting();
    expect([admission.callback!('q', P), admission.callback!('q', P)]).toEqual([false, true]);
  });

  it('admits a text on its Nth execution and every one after', () => {
    const admission = started(3, 10);
    expect(run(admission, 'select $1', 5)).toEqual([false, false, true, true, true]);
    expect(admission.snapshot().admitted).toBe(1);
  });

  it('counts nothing before the start signal', () => {
    const admission = createAutoPrepareAdmission({ mode: 'on', minHits: 2, maxStatements: 10 });
    expect(run(admission, 'select $1', 10)).toEqual(Array(10).fill(false));
    expect(admission.snapshot()).toMatchObject({ admitted: 0, candidates: 0, counting: false });
    admission.startCounting();
    expect(run(admission, 'select $1', 2)).toEqual([false, true]);
  });

  it('never admits a zero-parameter statement, and does not count it', () => {
    const admission = started(1, 10);
    expect(run(admission, 'select 1', 5, [])).toEqual(Array(5).fill(false));
    expect(admission.snapshot().candidates).toBe(0);
  });

  it('admits at most maxStatements texts, first come, and never un-admits', () => {
    const admission = started(1, 2);
    expect(admission.admit('a $1', P)).toBe(true);
    expect(admission.admit('b $1', P)).toBe(true);
    expect(run(admission, 'c $1', 50)).toEqual(Array(50).fill(false));
    expect(admission.admit('a $1', P)).toBe(true);
    expect(admission.admit('b $1', P)).toBe(true);
    expect(admission.snapshot()).toMatchObject({ admitted: 2, statementCapReached: true });
  });

  it('stops counting once the statement cap is reached and frees the counting map', () => {
    const admission = started(3, 1);
    run(admission, 'x $1', 2);
    run(admission, 'y $1', 3);
    expect(admission.snapshot()).toMatchObject({ admitted: 1, candidates: 0, statementCapReached: true });
  });

  it('stops adding counting keys at the candidate cap; existing keys still count', () => {
    const admission = started(2, 10_000);
    for (let i = 0; i < AUTO_PREPARE_CANDIDATE_CAP; i += 1) admission.admit(`k${i} $1`, P);
    expect(admission.snapshot()).toMatchObject({ candidates: AUTO_PREPARE_CANDIDATE_CAP, candidateCapReached: true });
    expect(run(admission, 'late $1', 10)).toEqual(Array(10).fill(false));
    expect(admission.snapshot().candidates).toBe(AUTO_PREPARE_CANDIDATE_CAP);
    // An already-tracked key still reaches the threshold.
    expect(admission.admit('k7 $1', P)).toBe(true);
    expect(admission.snapshot().candidates).toBe(AUTO_PREPARE_CANDIDATE_CAP - 1);
  });

  it('an opted-out execution is never admitted and denies its text everywhere', async () => {
    const admission = started(2, 10);
    const results = await neverAutoPrepare(() => Promise.resolve(run(admission, 'hot $1', 5)));
    expect(results).toEqual(Array(5).fill(false));
    // Outside the opt-out the text stays denied.
    expect(run(admission, 'hot $1', 5)).toEqual(Array(5).fill(false));
    expect(admission.snapshot()).toMatchObject({ admitted: 0, denied: 1 });
  });

  it('an opt-out wins over an earlier admission (the slot stays used)', async () => {
    const admission = started(1, 10);
    expect(admission.admit('q $1', P)).toBe(true);
    expect(await neverAutoPrepare(async () => admission.admit('q $1', P))).toBe(false);
    expect(admission.admit('q $1', P)).toBe(false);
    expect(admission.snapshot()).toMatchObject({ admitted: 1, denied: 1 });
  });

  it('neverAutoPrepare accepts a thenable (a drizzle builder) and runs it inside the scope', async () => {
    const admission = started(1, 10);
    const thenable: PromiseLike<boolean> = {
      then(resolve) {
        resolve?.(admission.admit('built $1', P));
        return undefined as never;
      },
    };
    expect(await neverAutoPrepare(thenable)).toBe(false);
    expect(admission.admit('built $1', P)).toBe(false);
  });

  it('an uncounted scope never counts or admits, but still uses admitted texts', async () => {
    const admission = started(2, 10);
    run(admission, 'hot $1', 2); // admitted outside
    const inside = await withoutAutoPrepareCounting(async () => ({
      hot: run(admission, 'hot $1', 2),
      boot: run(admission, 'boot $1', 50),
    }));
    expect(inside).toEqual({ hot: [true, true], boot: Array(50).fill(false) });
    expect(admission.snapshot()).toMatchObject({ admitted: 1, candidates: 0, denied: 0 });
    // The boot text was not counted: outside, it starts from zero.
    expect(run(admission, 'boot $1', 2)).toEqual([false, true]);
  });

  it('neverAutoPrepare wins over an enclosing uncounted scope', async () => {
    const admission = started(1, 10);
    admission.admit('q $1', P);
    const result = await withoutAutoPrepareCounting(() => neverAutoPrepare(async () => admission.admit('q $1', P)));
    expect(result).toBe(false);
    expect(admission.snapshot().denied).toBe(1);
  });

  it('neverAutoPrepare passes a plain value or Promise through (mocked builders)', async () => {
    expect(await neverAutoPrepare(Promise.resolve([1]))).toEqual([1]);
    expect(await neverAutoPrepare(() => [2] as unknown as PromiseLike<number[]>)).toEqual([2]);
  });

  it('a callback fault degrades to unprepared instead of failing the query', () => {
    const admission = createAutoPrepareAdmission({ mode: 'on', minHits: 1, maxStatements: 10 });
    admission.startCounting();
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(admission.callback!('q $1', null as unknown as unknown[])).toBe(false);
    expect(admission.callback!('q $1', null as unknown as unknown[])).toBe(false);
    expect(error).toHaveBeenCalledTimes(1);
    error.mockRestore();
  });

  it('counts executions and prepared executions, and resets them per log window', () => {
    const admission = started(2, 10);
    run(admission, 'a $1', 3);
    admission.admit('select 1', []);
    const window = admission.takeWindow();
    expect(window).toMatchObject({ executions: 4, preparedExecutions: 2 });
    expect(admission.takeWindow()).toMatchObject({ executions: 0, preparedExecutions: 0 });
    expect(admission.snapshot()).toMatchObject({ executionsTotal: 4, preparedExecutionsTotal: 2 });
  });
});

describe('formatAutoPrepareLogLine', () => {
  it('is one structured line with the caps and the prepared share', () => {
    const line = formatAutoPrepareLogLine(
      {
        counting: true,
        admitted: 120,
        candidates: 37,
        denied: 2,
        maxStatements: 120,
        statementCapReached: true,
        candidateCapReached: false,
        executionsTotal: 10,
        preparedExecutionsTotal: 9,
      },
      { executions: 200, preparedExecutions: 150 },
    );
    expect(line.startsWith('[db-auto-prepare] ')).toBe(true);
    expect(JSON.parse(line.slice('[db-auto-prepare] '.length))).toEqual({
      admitted: 120,
      maxStatements: 120,
      candidates: 37,
      denied: 2,
      statementCapReached: true,
      candidateCapReached: false,
      executions: 200,
      preparedExecutions: 150,
      preparedShare: 0.75,
    });
  });
});
