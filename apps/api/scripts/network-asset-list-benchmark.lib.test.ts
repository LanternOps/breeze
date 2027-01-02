import { spawnSync } from 'node:child_process';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { DEVICE_LIST_BENCHMARK_TARGETS } from './device-list-query-benchmark.lib';
import {
  ASSET_BENCHMARK_CALLERS,
  ASSET_BENCHMARK_LIMITS_MS,
  assetFixtureDistribution,
  evaluateAssetBenchmark,
  exitCodeOf,
  formatAssetReport,
  formatAssetVerdicts,
  parseAssetBenchmarkArgs,
  scansOf,
  type AssetBenchmarkCase,
  type AssetBenchmarkResult,
} from './network-asset-list-benchmark.lib';

const CASES = Object.keys(ASSET_BENCHMARK_LIMITS_MS) as AssetBenchmarkCase[];
const atLimit = (): AssetBenchmarkResult[] => ASSET_BENCHMARK_CALLERS.flatMap((caller) => CASES.map((name) => ({
  name, caller, p50: 1, p95: ASSET_BENCHMARK_LIMITS_MS[name], max: 1, scans: ['some_idx'],
})));

describe('limits', () => {
  it('are those of the device list for the same kind of read', () => {
    const list = DEVICE_LIST_BENCHMARK_TARGETS.latencyP95MsMax;
    expect(ASSET_BENCHMARK_LIMITS_MS).toMatchObject({
      firstPage: list.allOrgsFirstPage, lastPage: list.allOrgsLastPage, total: list.countOnly,
      searchMuch: list.search, searchLittle: list.search, searchNothing: list.search,
      monitored: list.filterSiteRestricted, outside: list.filterSiteRestricted,
      byName: DEVICE_LIST_BENCHMARK_TARGETS.sortP95MsMax, byCollection: DEVICE_LIST_BENCHMARK_TARGETS.sortP95MsMax,
    });
  });
});

describe('evaluateAssetBenchmark', () => {
  it('passes at every limit and the exit code is 0', () => {
    const verdict = evaluateAssetBenchmark(atLimit());
    expect(verdict).toEqual({ pass: true, misses: [] });
    expect(exitCodeOf(verdict)).toBe(0);
  });

  it.each(CASES)('fails %s one millisecond over its limit, for each caller, and names both', (name) => {
    for (const caller of ASSET_BENCHMARK_CALLERS) {
      const results = atLimit();
      results.find((r) => r.name === name && r.caller === caller)!.p95! += 1;
      const verdict = evaluateAssetBenchmark(results);
      expect(verdict.pass).toBe(false);
      expect(verdict.misses).toEqual([expect.stringContaining(`${name}, ${caller}`)]);
      expect(exitCodeOf(verdict)).toBe(1);
    }
  });

  it('fails a case that is missing, one that ran too long and one that is no number', () => {
    const missing = atLimit().slice(1);
    expect(evaluateAssetBenchmark(missing).misses).toEqual([expect.stringContaining('not measured')]);
    expect(evaluateAssetBenchmark([]).misses).toHaveLength(CASES.length * ASSET_BENCHMARK_CALLERS.length);
    for (const p95 of [null, Number.NaN, -1]) {
      const results = atLimit();
      results[0]!.p95 = p95;
      expect(exitCodeOf(evaluateAssetBenchmark(results))).toBe(1);
    }
  });
});

describe('the reports', () => {
  it('gives times in one and none in the other', () => {
    const results = atLimit();
    results[0]!.p95 = 98765;
    results[1]!.p95 = null;
    expect(formatAssetReport(results)).toContain('98765.0');
    const verdicts = formatAssetVerdicts(results);
    expect(verdicts.split('\n')[2]).toBe(`| ${results[0]!.name} | ${results[0]!.caller} | missed | some_idx |`);
    expect(verdicts.split('\n')[3]).toContain('| missed |');
    expect(verdicts).not.toMatch(/98765|\bms\b/);
  });
});

describe('scansOf', () => {
  it('names each index once, and each table that was read without one', () => {
    expect(scansOf({
      'Node Type': 'Nested Loop',
      Plans: [
        { 'Node Type': 'Seq Scan', 'Relation Name': 'discovered_assets' },
        { 'Node Type': 'Bitmap Heap Scan', 'Relation Name': 'snmp_devices', Plans: [{ 'Node Type': 'Bitmap Index Scan', 'Index Name': 'snmp_idx' }] },
        { 'Node Type': 'Index Only Scan', 'Relation Name': 'sites', 'Index Name': 'snmp_idx' },
      ],
    })).toEqual(['discovered_assets (whole table)', 'snmp_idx']);
  });
});

describe('the fixture and the arguments', () => {
  it('has 100,000 assets in 300 organizations', () => {
    const counts = assetFixtureDistribution();
    expect(counts).toHaveLength(300);
    expect(counts.reduce((a, b) => a + b, 0)).toBe(100_000);
    expect(Math.max(...counts)).toBe(30_000);
  });

  it('reads --keep-data and --cleanup, not both, and nothing else', () => {
    expect(parseAssetBenchmarkArgs(['--', '--keep-data'])).toEqual({ keepData: true, cleanup: false });
    expect(parseAssetBenchmarkArgs(['--cleanup'])).toEqual({ keepData: false, cleanup: true });
    expect(() => parseAssetBenchmarkArgs(['--cleanup', '--keep-data'])).toThrow();
    expect(() => parseAssetBenchmarkArgs(['--nope'])).toThrow(/--nope/);
  });
});

describe('the script', () => {
  it.each([['--keep-data'], ['--cleanup']])('refuses to run without its confirmation (%s)', (option) => {
    // Nothing listens at this address, so a script that does not refuse fails for another reason and writes nothing.
    const nowhere = 'postgresql://nobody:nothing@127.0.0.1:1/nowhere';
    const run = spawnSync(process.execPath, ['--import', 'tsx', 'network-asset-list-benchmark.ts', option], {
      cwd: dirname(fileURLToPath(import.meta.url)), encoding: 'utf8', timeout: 50_000,
      env: { ...process.env, NETWORK_ASSET_BENCHMARK_CONFIRM: '', DATABASE_URL: nowhere, DATABASE_URL_APP: nowhere },
    });
    expect(run.stderr).toContain('NETWORK_ASSET_BENCHMARK_CONFIRM=1 is required');
    expect(run.status).toBe(1);
  }, 60_000);
});
