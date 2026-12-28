import { describe, expect, it } from 'vitest';
import {
  DEVICE_LIST_BENCHMARK_TARGETS,
  deviceListFixtureDistribution,
  evaluateDeviceListBenchmark,
  parseDeviceListBenchmarkArgs,
  percentile,
  type DeviceListBenchmarkResults,
} from './device-list-query-benchmark.lib';

const T = DEVICE_LIST_BENCHMARK_TARGETS;

function atThreshold(): DeviceListBenchmarkResults {
  return {
    latencyP95Ms: {
      allOrgsFirstPage: T.latencyP95MsMax.allOrgsFirstPage,
      allOrgsLastPage: T.latencyP95MsMax.allOrgsLastPage,
      vmHostsFirstPage200: T.latencyP95MsMax.vmHostsFirstPage200,
      filterSoftware: T.latencyP95MsMax.filterSoftware,
      filterSiteRestricted: T.latencyP95MsMax.filterSiteRestricted,
      filterCustom: T.latencyP95MsMax.filterCustom,
      countOnly: T.latencyP95MsMax.countOnly,
      search: T.latencyP95MsMax.search,
      concurrentFilter: T.latencyP95MsMax.concurrentFilter,
      softwareProjection: T.latencyP95MsMax.softwareProjection,
      patchProjectionSorted: T.latencyP95MsMax.patchProjectionSorted,
      patchFailedFilterWithCount: T.latencyP95MsMax.patchFailedFilterWithCount,
      patchRingSiteRestricted: T.latencyP95MsMax.patchRingSiteRestricted,
      securityStatusSorted: T.latencyP95MsMax.securityStatusSorted,
      securityPasswordFilterWithCount: T.latencyP95MsMax.securityPasswordFilterWithCount,
    },
    sortP95Ms: { hostname: T.sortP95MsMax, status: T.sortP95MsMax },
    responseBytes: T.responseBytesMax,
    statementsOneOrg: 6,
    statementsAllOrgs: 6,
  };
}

describe('DEVICE_LIST_BENCHMARK_TARGETS', () => {
  it('holds a page of 200 VM hosts to the first-page target (#14585)', () => {
    expect(T.latencyP95MsMax.vmHostsFirstPage200).toBe(T.latencyP95MsMax.allOrgsFirstPage);
    const bad = atThreshold();
    bad.latencyP95Ms.vmHostsFirstPage200 = 301;
    expect(evaluateDeviceListBenchmark(bad).misses.join('\n')).toContain('vmHostsFirstPage200');
  });
  it('pins the software projection case (three-condition filter, version sort) at 600 ms', () => {
    expect(T.latencyP95MsMax.softwareProjection).toBe(600);
  });
  it('pins the three W6a patch projection cases at 600 ms', () => {
    expect(T.latencyP95MsMax.patchProjectionSorted).toBe(600);
    expect(T.latencyP95MsMax.patchFailedFilterWithCount).toBe(600);
    expect(T.latencyP95MsMax.patchRingSiteRestricted).toBe(600);
  });
  it('pins the two W6b securityStatus projection cases at 600 ms', () => {
    expect(T.latencyP95MsMax.securityStatusSorted).toBe(600);
    expect(T.latencyP95MsMax.securityPasswordFilterWithCount).toBe(600);
  });
  it.each(['patchProjectionSorted', 'patchFailedFilterWithCount', 'patchRingSiteRestricted', 'securityStatusSorted', 'securityPasswordFilterWithCount'] as const)(
    'passes %s at 600 ms and fails it at 601 ms, naming the case',
    key => {
      const ok = atThreshold();
      ok.latencyP95Ms[key] = 600;
      expect(evaluateDeviceListBenchmark(ok)).toEqual({ pass: true, misses: [] });
      const bad = atThreshold();
      bad.latencyP95Ms[key] = 601;
      const verdict = evaluateDeviceListBenchmark(bad);
      expect(verdict.pass).toBe(false);
      expect(verdict.misses).toHaveLength(1);
      expect(verdict.misses[0]).toContain(key);
    },
  );
});

describe('deviceListFixtureDistribution', () => {
  const counts = deviceListFixtureDistribution();
  it('sums to 10,000 devices over 300 organizations', () => {
    expect(counts).toHaveLength(300);
    expect(counts.reduce((a, b) => a + b, 0)).toBe(10_000);
  });
  it('has exactly one org of 3,000 and nine of 400', () => {
    expect(counts.filter(c => c === 3000)).toHaveLength(1);
    expect(counts.filter(c => c === 400)).toHaveLength(9);
  });
  it('keeps each of the 290 small orgs at or below 20 and above zero', () => {
    const small = counts.filter(c => c !== 3000 && c !== 400);
    expect(small).toHaveLength(290);
    expect(Math.max(...small)).toBeLessThanOrEqual(20);
    expect(Math.min(...small)).toBeGreaterThan(0);
  });
});

describe('evaluateDeviceListBenchmark', () => {
  it('passes when every metric is exactly at its threshold', () => {
    expect(evaluateDeviceListBenchmark(atThreshold())).toEqual({ pass: true, misses: [] });
  });

  it.each(Object.keys(T.latencyP95MsMax))('fails %s one millisecond over its ceiling', key => {
    const r = atThreshold();
    const k = key as keyof typeof r.latencyP95Ms;
    r.latencyP95Ms[k] = T.latencyP95MsMax[k] + 1;
    const verdict = evaluateDeviceListBenchmark(r);
    expect(verdict.pass).toBe(false);
    expect(verdict.misses).toHaveLength(1);
    expect(verdict.misses[0]).toContain(key);
  });

  it('fails a sort key one millisecond over the sort ceiling, naming the key', () => {
    const r = atThreshold();
    r.sortP95Ms.status = T.sortP95MsMax + 1;
    const verdict = evaluateDeviceListBenchmark(r);
    expect(verdict.misses).toHaveLength(1);
    expect(verdict.misses[0]).toContain('sort:status');
  });

  it('fails response size one byte over 250 KB', () => {
    const r = atThreshold();
    r.responseBytes = T.responseBytesMax + 1;
    expect(T.responseBytesMax).toBe(256_000);
    expect(evaluateDeviceListBenchmark(r).misses[0]).toContain('responseBytes');
  });

  it('fails when the statement count differs between 1 org and 300 orgs', () => {
    const r = atThreshold();
    r.statementsAllOrgs = (r.statementsOneOrg ?? 0) + 1;
    expect(evaluateDeviceListBenchmark(r).misses[0]).toContain('statementCount');
  });

  it('treats an unmeasured metric as a miss, never a pass', () => {
    const r = atThreshold();
    r.statementsOneOrg = null;
    r.latencyP95Ms.search = null;
    r.sortP95Ms = {};
    expect(evaluateDeviceListBenchmark(r).misses).toHaveLength(3);
  });
});

describe('percentile and args', () => {
  it('uses nearest rank', () => {
    expect(percentile([5, 1, 3, 2, 4], 50)).toBe(3);
    expect(percentile(Array.from({ length: 50 }, (_, i) => i + 1), 95)).toBe(48);
  });
  it('refuses an empty sample', () => {
    expect(() => percentile([], 95)).toThrow();
  });
  it('parses --classes and --keep-data and rejects unknown flags', () => {
    expect(parseDeviceListBenchmarkArgs(['--classes', '--keep-data'])).toEqual({ classes: true, keepData: true, cleanup: false });
    expect(() => parseDeviceListBenchmarkArgs(['--nope'])).toThrow();
  });
});

describe('evaluateDeviceListBenchmark: O1b class cases', () => {
  const classes = () => ({ ...T.classesP95MsMax }) as Record<keyof typeof T.classesP95MsMax, number | null>;

  it('passes at every class threshold and ignores the cases on a run without classes', () => {
    expect(evaluateDeviceListBenchmark({ ...atThreshold(), classesP95Ms: classes() })).toEqual({ pass: true, misses: [] });
    expect(evaluateDeviceListBenchmark(atThreshold()).pass).toBe(true);
  });

  it.each(Object.keys(T.classesP95MsMax))('fails %s one millisecond over, or not measured', key => {
    const k = key as keyof typeof T.classesP95MsMax;
    const over = classes();
    over[k] = T.classesP95MsMax[k] + 1;
    expect(evaluateDeviceListBenchmark({ ...atThreshold(), classesP95Ms: over }).misses).toEqual([expect.stringContaining(key)]);
    const missing = classes();
    missing[k] = null;
    expect(evaluateDeviceListBenchmark({ ...atThreshold(), classesP95Ms: missing }).misses).toEqual([expect.stringContaining('not measured')]);
  });
});
