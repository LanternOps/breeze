/** Limits and report of the network asset list benchmark; importing this never seeds or connects. */
import { DEVICE_LIST_BENCHMARK_TARGETS, deviceListFixtureDistribution } from './device-list-query-benchmark.lib';

const LIST = DEVICE_LIST_BENCHMARK_TARGETS.latencyP95MsMax;
const SORT = DEVICE_LIST_BENCHMARK_TARGETS.sortP95MsMax;

/**
 * The p95 a case may take at most, fixed BEFORE the first run (#15701, spec §8.4): the limits of the device list for
 * the same kind of read. The summary has no read of its kind there; it is held to that of a filtered page with its total.
 */
export const ASSET_BENCHMARK_LIMITS_MS = Object.freeze({
  /** By last seen, newest first, with the total. */
  firstPage: LIST.allOrgsFirstPage,
  lastPage: LIST.allOrgsLastPage,
  byName: SORT,
  byAddress: SORT,
  byMonitoring: SORT,
  byCollection: SORT,
  monitored: LIST.filterSiteRestricted,
  monitoredActive: LIST.filterSiteRestricted,
  monitoredPaused: LIST.filterSiteRestricted,
  monitoredAttention: LIST.filterSiteRestricted,
  searchMuch: LIST.search,
  searchLittle: LIST.search,
  searchNothing: LIST.search,
  /** The count statement of the first page alone. */
  total: LIST.countOnly,
  outside: LIST.filterSiteRestricted,
  outsideWithProfile: LIST.filterSiteRestricted,
  summary: LIST.filterSiteRestricted,
});
export type AssetBenchmarkCase = keyof typeof ASSET_BENCHMARK_LIMITS_MS;

export const ASSET_BENCHMARK_CALLERS = ['all organizations', 'one organization', 'some sites'] as const;
export type AssetBenchmarkCaller = (typeof ASSET_BENCHMARK_CALLERS)[number];

export interface AssetBenchmarkResult {
  name: AssetBenchmarkCase;
  caller: AssetBenchmarkCaller;
  p50: number | null;
  /** Null when a read ran past the time limit of the list. */
  p95: number | null;
  max: number | null;
  /** Of every statement of the case: `scansOf` of its plan. */
  scans: readonly string[];
}

const isMet = ({ name, p95 }: AssetBenchmarkResult): boolean =>
  p95 !== null && Number.isFinite(p95) && p95 >= 0 && p95 <= ASSET_BENCHMARK_LIMITS_MS[name];

/** Every case for every caller, or it is a miss. */
export function evaluateAssetBenchmark(results: readonly AssetBenchmarkResult[]): { pass: boolean; misses: string[] } {
  const misses: string[] = [];
  for (const name of Object.keys(ASSET_BENCHMARK_LIMITS_MS) as AssetBenchmarkCase[]) {
    for (const caller of ASSET_BENCHMARK_CALLERS) {
      const result = results.find((r) => r.name === name && r.caller === caller);
      if (result && isMet(result)) continue;
      const shown = !result ? 'not measured' : result.p95 === null ? 'ran too long' : `${result.p95} ms`;
      misses.push(`${name}, ${caller}: p95 ${shown} (at most ${ASSET_BENCHMARK_LIMITS_MS[name]} ms)`);
    }
  }
  return { pass: misses.length === 0, misses };
}

export const exitCodeOf = ({ pass }: { pass: boolean }): 0 | 1 => (pass ? 0 : 1);

const table = (head: readonly string[], rows: ReadonlyArray<readonly string[]>): string =>
  [head, head.map(() => '---'), ...rows].map((cells) => `| ${cells.join(' | ')} |`).join('\n');

/** With times: for the person who runs it. */
export function formatAssetReport(results: readonly AssetBenchmarkResult[]): string {
  const ms = (value: number | null) => (value === null ? 'ran too long' : value.toFixed(1));
  return table(['case', 'caller', 'p50 ms', 'p95 ms', 'max ms', 'limit ms'], results.map((r) =>
    [r.name, r.caller, ms(r.p50), ms(r.p95), ms(r.max), String(ASSET_BENCHMARK_LIMITS_MS[r.name])]));
}

/** Without times: for a pull request. */
export function formatAssetVerdicts(results: readonly AssetBenchmarkResult[]): string {
  return table(['case', 'caller', 'limit', 'read by'], results.map((r) =>
    [r.name, r.caller, isMet(r) ? 'met' : 'missed', r.scans.join(', ')]));
}

export interface PlanNode {
  'Node Type': string;
  'Relation Name'?: string;
  'Index Name'?: string;
  Plans?: PlanNode[];
}
/** The indexes a plan reads, and the tables it reads without one; each once, sorted. */
export function scansOf(node: PlanNode): string[] {
  const found = new Set<string>();
  const visit = (current: PlanNode): void => {
    if (current['Index Name']) found.add(current['Index Name']);
    else if (current['Node Type'].endsWith('Seq Scan')) found.add(`${current['Relation Name']} (whole table)`);
    current.Plans?.forEach(visit);
  };
  visit(node);
  return [...found].sort();
}

/** Assets for each organization, ten for each device of the device list's fixture: one of 30,000, nine of 4,000, 290 small. */
export const assetFixtureDistribution = (): number[] => deviceListFixtureDistribution().map((count) => count * 10);

export function parseAssetBenchmarkArgs(argv: readonly string[]): { keepData: boolean; cleanup: boolean } {
  const options = { keepData: false, cleanup: false };
  for (const arg of argv) {
    if (arg === '--') continue;
    if (arg === '--keep-data') options.keepData = true;
    else if (arg === '--cleanup') options.cleanup = true;
    else throw new Error(`unknown argument: ${arg}`);
  }
  if (options.keepData && options.cleanup) throw new Error('--cleanup cannot be combined with --keep-data');
  return options;
}
