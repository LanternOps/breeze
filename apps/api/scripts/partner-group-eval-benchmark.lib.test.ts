import { describe, expect, it } from 'vitest';
import {
  PARTNER_GROUP_BENCHMARK_PASS_CRITERIA,
  evaluateBenchmarkResult,
  formatReport,
  parseBenchmarkArgs,
  percentile,
  type PartnerGroupBenchmarkResult,
} from './partner-group-eval-benchmark.lib';

const boundary: PartnerGroupBenchmarkResult = {
  coldEvalSeconds: 60, coldFailedOrgs: 0, steadyStateSeconds: 30,
  steadyStateMembershipWrites: 0, perOrgFilterP95Ms: 250, largeOrgFilterMs: 400,
  churnDrainSeconds: 900, churnJobP95Ms: 200, churnFailedJobs: 0,
  churnDeadlocks: 0, sweepSeconds: 600, probeP95Ms: 50,
  orgGroupChurnJobP95MsK10: 200, orgGroupChurnJobP95MsK50: 200, orgGroupChurnJobP95MsK200: 200,
  orgGroupChurnDrainSeconds: 900, orgGroupChurnFailedJobs: 0, orgGroupChurnDeadlocks: 0,
  orgGroupSteadyStateMembershipWrites: 0, orgGroupWidenedSweepSeconds: 600,
  orgGroupQueueLagP95Ms: 1500, orgGroupDevicesListP95Ms: 300,
};
const orgGroupCriteria: Array<[keyof PartnerGroupBenchmarkResult, number]> = [
  ['orgGroupChurnJobP95MsK10', 200], ['orgGroupChurnJobP95MsK50', 200], ['orgGroupChurnJobP95MsK200', 200],
  ['orgGroupChurnDrainSeconds', 900], ['orgGroupChurnFailedJobs', 0], ['orgGroupChurnDeadlocks', 0],
  ['orgGroupSteadyStateMembershipWrites', 0], ['orgGroupWidenedSweepSeconds', 600],
  ['orgGroupDevicesListP95Ms', 300],
];
const criteria: Array<[keyof PartnerGroupBenchmarkResult, number]> = [
  ['coldEvalSeconds', 60], ['coldFailedOrgs', 0], ['steadyStateSeconds', 30],
  ['steadyStateMembershipWrites', 0], ['perOrgFilterP95Ms', 250], ['largeOrgFilterMs', 400],
  ['churnDrainSeconds', 900], ['churnJobP95Ms', 200], ['churnFailedJobs', 0],
  ['churnDeadlocks', 0], ['sweepSeconds', 600], ['probeP95Ms', 50],
];

describe('partner group benchmark acceptance, fixed before the first run', () => {
  it('pins every criterion independently of the measured result', () => {
    expect(PARTNER_GROUP_BENCHMARK_PASS_CRITERIA).toEqual({
      coldEvalSecondsMax: 60, coldFailedOrgsMax: 0, steadyStateSecondsMax: 30,
      steadyStateMembershipWritesMax: 0, perOrgFilterP95MsMax: 250, largeOrgFilterMsMax: 400,
      churnDrainSecondsMax: 900, churnJobP95MsMax: 200, churnFailedJobsMax: 0,
      churnDeadlocksMax: 0, sweepSecondsMax: 600, probeP95MsMax: 50,
      orgGroupChurnJobP95MsMax: 200, orgGroupChurnDrainSecondsMax: 900,
      orgGroupChurnFailedJobsMax: 0, orgGroupChurnDeadlocksMax: 0,
      orgGroupSteadyStateMembershipWritesMax: 0, orgGroupWidenedSweepSecondsMax: 600,
      orgGroupDevicesListP95MsMax: 300,
    });
  });
  it.each(orgGroupCriteria)('%s passes at %s and fails one unit above it', (measure, max) => {
    expect(evaluateBenchmarkResult({ ...boundary, [measure]: max })).toEqual({ pass: true, failures: [] });
    expect(evaluateBenchmarkResult({ ...boundary, [measure]: max + 1 })).toEqual({
      pass: false, failures: [`${measure}: ${max + 1} (required ≤ ${max})`],
    });
  });
  it.each([1_000_000, null])('reports queue lag (%s) without gating on it', value => {
    const result = { ...boundary, orgGroupQueueLagP95Ms: value };
    expect(evaluateBenchmarkResult(result)).toEqual({ pass: true, failures: [] });
    expect(formatReport(result)).toContain(`| orgGroupQueueLagP95Ms | — | ${value ?? 'not measured'} | — |`);
  });
  it('fails the gate when the widened sweep is skipped', () => {
    expect(evaluateBenchmarkResult({ ...boundary, orgGroupWidenedSweepSeconds: null })).toEqual({
      pass: false, failures: ['orgGroupWidenedSweepSeconds: not measured (required ≤ 600)'],
    });
  });
  it.each(criteria)('%s passes at %s and fails immediately above it', (measure, max) => {
    expect(evaluateBenchmarkResult({ ...boundary, [measure]: max })).toEqual({ pass: true, failures: [] });
    const verdict = evaluateBenchmarkResult({ ...boundary, [measure]: max + 0.01 });
    expect(verdict.pass).toBe(false);
    expect(verdict.failures).toHaveLength(1);
    expect(verdict.failures[0]).toContain(measure);
  });
  it.each([NaN, Infinity, -1, null])('fails closed for invalid or unmeasured values (%s)', value => {
    expect(evaluateBenchmarkResult({ ...boundary, churnDrainSeconds: value }).pass).toBe(false);
  });
  it('reports all failures, not just the first', () => {
    expect(evaluateBenchmarkResult({ ...boundary, coldFailedOrgs: 1, churnDeadlocks: 1 }).failures).toHaveLength(2);
  });
});

describe('percentile', () => {
  it('uses nearest rank without mutating samples', () => {
    const samples = [5, 1, 2, 4, 3];
    expect(percentile(samples, 50)).toBe(3);
    expect(percentile(samples, 95)).toBe(5);
    expect(samples).toEqual([5, 1, 2, 4, 3]);
  });
  it('refuses empty/invalid samples so missing observations cannot pass as zero', () => {
    expect(() => percentile([], 95)).toThrow();
    expect(() => percentile([NaN], 95)).toThrow();
    expect(() => percentile([1], 101)).toThrow();
  });
});

describe('arguments and reporting', () => {
  it('uses the default org group counts and accepts a pnpm separator', () => {
    expect(parseBenchmarkArgs([])).toEqual({ keepData: false, cleanup: false, skipChurn: false, orgGroups: [10, 50, 200] });
    expect(parseBenchmarkArgs(['--', '--keep-data', '--skip-churn'])).toEqual({ keepData: true, cleanup: false, skipChurn: true, orgGroups: [10, 50, 200] });
    expect(parseBenchmarkArgs(['--cleanup']).cleanup).toBe(true);
    expect(() => parseBenchmarkArgs(['--unknown'])).toThrow('unknown argument');
    expect(() => parseBenchmarkArgs(['--cleanup', '--keep-data'])).toThrow();
  });
  it('accepts a comma-separated list of org group counts', () => {
    expect(parseBenchmarkArgs(['--org-groups=50,7,10']).orgGroups).toEqual([50, 7, 10]);
  });
  it.each(['', '10,', '0', '-1', '1.5', '10,abc'])('rejects invalid org group counts (%s)', counts => {
    expect(() => parseBenchmarkArgs([`--org-groups=${counts}`])).toThrow('positive integers');
  });
  it('formats each acceptance and result in a markdown table', () => {
    const report = formatReport(boundary);
    expect(report).toContain('| measure | acceptance | measured | pass |');
    expect(report).toContain('| coldEvalSeconds | ≤ 60 | 60 | PASS |');
    expect(report.match(/\| PASS \|/g)).toHaveLength(21);
    expect(formatReport({ ...boundary, churnDrainSeconds: null })).toContain('| churnDrainSeconds | ≤ 900 | not measured | FAIL |');
  });
});
