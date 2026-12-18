import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type postgres from 'postgres';
import { metricsRegistry } from '../services/metricsRegistry';
import {
  CONNECTION_BUDGET_RATIO_METRIC,
  CONNECTION_BUDGET_READ_FAILURES_METRIC,
  CONNECTION_BUDGET_REFRESH_MS,
  CONNECTION_BUDGET_WARN_RATIO,
  __resetConnectionBudgetForTests,
  computeConnectionBudgetRatio,
  maybeRefreshConnectionBudget,
  readConnectionBudget,
  refreshConnectionBudget,
  type SideClientRunner,
} from './connectionBudget';

/** A runner whose fake `sql` answers the two statements the read issues. */
function runnerFor(maxConnections: number, backends: number): SideClientRunner {
  return async (fn) => {
    const sql = (async (strings: TemplateStringsArray) => {
      const text = strings.join('?');
      if (/max_connections/i.test(text)) return [{ max_connections: String(maxConnections) }];
      if (/pg_stat_activity/i.test(text)) return [{ count: backends }];
      throw new Error(`unexpected statement: ${text}`);
    }) as unknown as postgres.Sql;
    return fn(sql);
  };
}

function spied(r: SideClientRunner) {
  return vi.fn(r) as unknown as SideClientRunner & ReturnType<typeof vi.fn>;
}

const failingRunner: SideClientRunner = async () => {
  throw new Error('side client unavailable');
};

async function gaugeValues() {
  const metric = metricsRegistry.getSingleMetric(CONNECTION_BUDGET_RATIO_METRIC) as
    | { get(): Promise<{ values: Array<{ value: number }> }> }
    | undefined;
  return (await metric!.get()).values;
}
async function failureCount() {
  const metric = metricsRegistry.getSingleMetric(CONNECTION_BUDGET_READ_FAILURES_METRIC) as
    { get(): Promise<{ values: Array<{ value: number }> }> };
  return (await metric.get()).values[0]?.value ?? 0;
}

describe('connectionBudget (#14247)', () => {
  let warn: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    __resetConnectionBudgetForTests();
    warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => {
    __resetConnectionBudgetForTests();
    vi.restoreAllMocks();
  });

  it('constants', () => {
    expect(CONNECTION_BUDGET_RATIO_METRIC).toBe('breeze_db_connection_budget_ratio');
    expect(CONNECTION_BUDGET_WARN_RATIO).toBe(0.8);
    expect(CONNECTION_BUDGET_REFRESH_MS).toBe(300_000);
  });

  describe('computeConnectionBudgetRatio', () => {
    it('divides backends by max_connections', () => {
      expect(computeConnectionBudgetRatio(45, 100)).toBe(0.45);
    });
    it('is null when the denominator is unusable', () => {
      expect(computeConnectionBudgetRatio(5, 0)).toBeNull();
      expect(computeConnectionBudgetRatio(5, -1)).toBeNull();
      expect(computeConnectionBudgetRatio(5, Number.NaN)).toBeNull();
      expect(computeConnectionBudgetRatio(5, Number.POSITIVE_INFINITY)).toBeNull();
    });
  });

  it('readConnectionBudget returns both numbers from one side-client session', async () => {
    const run = spied(runnerFor(200, 50));
    await expect(readConnectionBudget(run)).resolves.toEqual({ maxConnections: 200, backends: 50, ratio: 0.25 });
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('ratio = backends / max_connections, exported as a gauge', async () => {
    await refreshConnectionBudget(runnerFor(100, 45));
    const values = await gaugeValues();
    expect(values).toHaveLength(1);
    expect(values[0]!.value).toBe(0.45);
  });

  it('a failed SHOW leaves the metric unset and logs once', async () => {
    await refreshConnectionBudget(failingRunner);
    await refreshConnectionBudget(failingRunner);
    expect(await failureCount()).toBe(2);
    expect(await gaugeValues()).toHaveLength(0);
    expect(warn).toHaveBeenCalledTimes(1);

    // A success sets the gauge and re-arms the log.
    await refreshConnectionBudget(runnerFor(100, 10));
    expect((await gaugeValues())[0]!.value).toBe(0.1);
    warn.mockClear();
    await refreshConnectionBudget(failingRunner);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('exports nothing before the first read', async () => {
    expect(await gaugeValues()).toHaveLength(0);
  });

  it('a failure after a success removes the stale value', async () => {
    await refreshConnectionBudget(runnerFor(100, 10));
    await refreshConnectionBudget(failingRunner);
    expect(await gaugeValues()).toHaveLength(0);
  });

  it('never throws', async () => {
    await expect(refreshConnectionBudget(failingRunner)).resolves.toBeUndefined();
  });

  it('warns above 0.8 only on the transition', async () => {
    await refreshConnectionBudget(runnerFor(100, 85));
    expect(warn).toHaveBeenCalledTimes(1);
    await refreshConnectionBudget(runnerFor(100, 90));
    expect(warn).toHaveBeenCalledTimes(1);
    await refreshConnectionBudget(runnerFor(100, 80)); // exactly 0.8 is not above
    expect(warn).toHaveBeenCalledTimes(1);
    await refreshConnectionBudget(runnerFor(100, 81));
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it('does not warn at or below 0.8', async () => {
    await refreshConnectionBudget(runnerFor(100, 80));
    expect(warn).not.toHaveBeenCalled();
  });

  it('the read uses the side client, not the request pool', async () => {
    const source = readFileSync(new URL('./connectionBudget.ts', import.meta.url), 'utf8');
    expect(source).not.toMatch(/from\s+['"]\.\/index['"]/);
    expect(source).not.toMatch(/from\s+['"]\.\.\/db['"]/);
    expect(source).not.toMatch(/from\s+['"]\.\/?['"]/);
    // Only a type-only import of postgres is allowed.
    expect(source).not.toMatch(/import\s+postgres/);
    expect(source).not.toMatch(/import\s+\{[^}]*\}\s+from\s+['"]postgres['"]/);

    // Behavioural half: the injected runner is the one used.
    const injected = spied(runnerFor(100, 1));
    const other = spied(runnerFor(100, 2));
    await refreshConnectionBudget(injected);
    expect(injected).toHaveBeenCalledTimes(1);
    expect(other).not.toHaveBeenCalled();
  });

  describe('maybeRefreshConnectionBudget', () => {
    it('runs the first call, then respects the refresh spacing', async () => {
      const run = spied(runnerFor(100, 10));
      await maybeRefreshConnectionBudget(run, 1_000);
      expect(run).toHaveBeenCalledTimes(1);
      await maybeRefreshConnectionBudget(run, 1_000 + CONNECTION_BUDGET_REFRESH_MS - 1);
      expect(run).toHaveBeenCalledTimes(1);
      await maybeRefreshConnectionBudget(run, 1_000 + CONNECTION_BUDGET_REFRESH_MS);
      expect(run).toHaveBeenCalledTimes(2);
    });

    it('is single-flight', async () => {
      let release!: () => void;
      const gate = new Promise<void>((r) => { release = r; });
      const slow: SideClientRunner = async (fn) => {
        await gate;
        return runnerFor(100, 10)(fn);
      };
      const run = spied(slow);
      const first = maybeRefreshConnectionBudget(run, 0);
      const second = maybeRefreshConnectionBudget(run, 10 * CONNECTION_BUDGET_REFRESH_MS);
      release();
      await Promise.all([first, second]);
      expect(run).toHaveBeenCalledTimes(1);
    });

    it('a failed attempt still counts toward the spacing', async () => {
      const run = spied(failingRunner);
      await maybeRefreshConnectionBudget(run, 0);
      await maybeRefreshConnectionBudget(run, 1_000);
      expect(run).toHaveBeenCalledTimes(1);
    });
  });
});
