/** Pure acceptance/report helpers; importing these never seeds or connects. */

/**
 * Device list query acceptance (#13124 W1a, plan C6), fixed BEFORE the first
 * run. Ceilings are inclusive. Run on production-class Postgres; a laptop
 * result is not release evidence.
 */
export const DEVICE_LIST_BENCHMARK_TARGETS = Object.freeze({
  latencyP95MsMax: Object.freeze({
    allOrgsFirstPage: 300,
    allOrgsLastPage: 300,
    /** #14585: a page of 200 whose rows are VM hosts, each with its count of guests; the first-page target. */
    vmHostsFirstPage200: 300,
    filterSoftware: 600,
    filterSiteRestricted: 600,
    filterCustom: 600,
    countOnly: 150,
    search: 300,
    concurrentFilter: 600,
    /** W4a: the `software` projection with the three-condition filter, sorted by version. */
    softwareProjection: 600,
    /** W6a: `patch` included, sorted by `patch.attention desc`, all organizations, page 1, size 50. */
    patchProjectionSorted: 600,
    /** W6a: filter `patch.failed greaterThan 0`, with the count. */
    patchFailedFilterWithCount: 600,
    /** W6a: a site-restricted organization user, `ringId` set, filter `patch.compliant equals false`. */
    patchRingSiteRestricted: 600,
    /** W6b: `securityStatus` included, sorted by `securityStatus.status desc`, all organizations, page 1, size 50. */
    securityStatusSorted: 600,
    /** W6b: filter `securityStatus.passwordPolicyCompliant equals false`, with the count. */
    securityPasswordFilterWithCount: 600,
  }),
  sortP95MsMax: 300,
  /** O1b (#13852 W3a1): run with `--classes`; network and manual assets seeded. */
  classesP95MsMax: Object.freeze({
    classAllFirstPage: 300,
    classAllLastPage: 300,
    /** Targets resolution for run-script over 3,000 matching devices. */
    targetsRunScript: 500,
  }),
  /** 250 KB, page of 50, default columns. */
  responseBytesMax: 256_000,
});

export type DeviceListLatencyCase = keyof typeof DEVICE_LIST_BENCHMARK_TARGETS.latencyP95MsMax;
export type DeviceListClassCase = keyof typeof DEVICE_LIST_BENCHMARK_TARGETS.classesP95MsMax;

export interface DeviceListBenchmarkResults {
  latencyP95Ms: Record<DeviceListLatencyCase, number | null>;
  /** sort key -> p95 ms, ascending, page 1. */
  sortP95Ms: Record<string, number | null>;
  responseBytes: number | null;
  /** Statements for one request scoped to 1 org vs the same request over 300 orgs. */
  statementsOneOrg: number | null;
  statementsAllOrgs: number | null;
  /** O1b cases; absent on a run without `--classes`, which then judges none of them. */
  classesP95Ms?: Record<DeviceListClassCase, number | null>;
}

function over(value: number | null, ceiling: number): boolean {
  return value === null || !Number.isFinite(value) || value < 0 || value > ceiling;
}
const show = (v: number | null) => (v === null ? 'not measured' : String(v));

export function evaluateDeviceListBenchmark(results: DeviceListBenchmarkResults): { pass: boolean; misses: string[] } {
  const misses: string[] = [];
  for (const [name, ceiling] of Object.entries(DEVICE_LIST_BENCHMARK_TARGETS.latencyP95MsMax)) {
    const value = results.latencyP95Ms[name as DeviceListLatencyCase] ?? null;
    if (over(value, ceiling)) misses.push(`${name} p95: ${show(value)} ms (required <= ${ceiling} ms)`);
  }
  const sortKeys = Object.keys(results.sortP95Ms);
  if (sortKeys.length === 0) misses.push('sort: no sort key measured');
  for (const key of sortKeys) {
    const value = results.sortP95Ms[key] ?? null;
    if (over(value, DEVICE_LIST_BENCHMARK_TARGETS.sortP95MsMax)) {
      misses.push(`sort:${key} p95: ${show(value)} ms (required <= ${DEVICE_LIST_BENCHMARK_TARGETS.sortP95MsMax} ms)`);
    }
  }
  if (over(results.responseBytes, DEVICE_LIST_BENCHMARK_TARGETS.responseBytesMax)) {
    misses.push(`responseBytes: ${show(results.responseBytes)} (required <= ${DEVICE_LIST_BENCHMARK_TARGETS.responseBytesMax})`);
  }
  if (results.classesP95Ms) {
    for (const [name, ceiling] of Object.entries(DEVICE_LIST_BENCHMARK_TARGETS.classesP95MsMax)) {
      const value = results.classesP95Ms[name as DeviceListClassCase] ?? null;
      if (over(value, ceiling)) misses.push(`${name} p95: ${show(value)} ms (required <= ${ceiling} ms)`);
    }
  }
  const { statementsOneOrg: one, statementsAllOrgs: all } = results;
  if (one === null || all === null || one !== all) {
    misses.push(`statementCount: 1 org = ${show(one)}, 300 orgs = ${show(all)} (required equal)`);
  }
  return { pass: misses.length === 0, misses };
}

/**
 * Devices per organization: one org of 3,000, nine of 400, and 290 sharing the
 * remaining 3,400 (210 x 12 + 80 x 11), none above 20. Sums to 10,000.
 */
export function deviceListFixtureDistribution(): number[] {
  return [
    3000,
    ...Array.from({ length: 9 }, () => 400),
    ...Array.from({ length: 210 }, () => 12),
    ...Array.from({ length: 80 }, () => 11),
  ];
}

/** Nearest-rank percentile; an empty sample cannot masquerade as a fast query. */
export function percentile(values: readonly number[], p: number): number {
  if (values.length === 0 || values.some(v => !Number.isFinite(v)) || !Number.isFinite(p) || p < 0 || p > 100) {
    throw new Error('percentile requires finite samples and a percentile between 0 and 100');
  }
  const sorted = [...values].sort((a, b) => a - b);
  const value = sorted[Math.max(1, Math.ceil((p / 100) * sorted.length)) - 1];
  if (value === undefined) throw new Error('percentile sample missing');
  return value;
}

export interface DeviceListBenchmarkOptions {
  /** Seed network and manual assets and run the O1b cases. */
  classes: boolean;
  keepData: boolean;
  cleanup: boolean;
}
export function parseDeviceListBenchmarkArgs(argv: readonly string[]): DeviceListBenchmarkOptions {
  const options = { classes: false, keepData: false, cleanup: false };
  for (const arg of argv) {
    switch (arg) {
      case '--': break;
      case '--classes': options.classes = true; break;
      case '--keep-data': options.keepData = true; break;
      case '--cleanup': options.cleanup = true; break;
      default: throw new Error(`unknown argument: ${arg}`);
    }
  }
  if (options.cleanup && (options.keepData || options.classes)) {
    throw new Error('--cleanup cannot be combined with run options');
  }
  return options;
}

export interface DeviceListCaseRow {
  name: string;
  p50: number;
  p95: number;
  max: number;
  statements: number | null;
  bytes: number;
  target: string;
}
/** Markdown table; numbers only. */
export function formatDeviceListReport(rows: readonly DeviceListCaseRow[]): string {
  const f = (n: number) => n.toFixed(1);
  return [
    '| case | p50 ms | p95 ms | max ms | statements | bytes | target |',
    '| --- | --- | --- | --- | --- | --- | --- |',
    ...rows.map(r => `| ${r.name} | ${f(r.p50)} | ${f(r.p95)} | ${f(r.max)} | ${r.statements ?? 'n/a'} | ${r.bytes} | ${r.target} |`),
  ].join('\n');
}
