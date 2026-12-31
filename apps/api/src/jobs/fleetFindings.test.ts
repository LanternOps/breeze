import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const {
  addMock,
  addBulkMock,
  closeMock,
  getRepeatableJobsMock,
  removeRepeatableByKeyMock,
  attachWorkerObservabilityMock,
  selectMock,
  fromMock,
  whereMock,
  groupByMock,
  limitMock,
  workerProcessorMock,
  runOutsideDbContextMock,
  withSystemDbAccessContextMock,
  produceMetricAnomalyPatternsMock,
  produceLogCorrelationFindingsMock,
  produceReliabilityOffendersMock,
  reconcileOrgFindingsMock,
} = vi.hoisted(() => ({
  addMock: vi.fn(),
  addBulkMock: vi.fn(),
  closeMock: vi.fn(),
  getRepeatableJobsMock: vi.fn(),
  removeRepeatableByKeyMock: vi.fn(),
  attachWorkerObservabilityMock: vi.fn(),
  selectMock: vi.fn(),
  fromMock: vi.fn(),
  whereMock: vi.fn(),
  groupByMock: vi.fn(),
  limitMock: vi.fn(),
  workerProcessorMock: vi.fn(),
  runOutsideDbContextMock: vi.fn(<T>(fn: () => T) => fn()),
  withSystemDbAccessContextMock: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  produceMetricAnomalyPatternsMock: vi.fn(),
  produceLogCorrelationFindingsMock: vi.fn(),
  produceReliabilityOffendersMock: vi.fn(),
  reconcileOrgFindingsMock: vi.fn(),
}));

vi.mock('bullmq', () => ({
  Queue: class {
    add = addMock;
    addBulk = addBulkMock;
    getRepeatableJobs = getRepeatableJobsMock;
    removeRepeatableByKey = removeRepeatableByKeyMock;
    close = closeMock;
  },
  Worker: class {
    constructor(_name: string, processor: (job: { data: unknown }) => unknown) {
      workerProcessorMock.mockImplementation(processor);
    }

    close = closeMock;
    on = vi.fn();
  },
  Job: class {},
}));

vi.mock('../services/redis', () => ({
  getBullMQConnection: vi.fn(() => ({ host: 'localhost', port: 6379 })),
}));

vi.mock('./fleetRemediationDispatch', () => ({ recoverOpenRemediationRuns: recoverRunsMock }));
vi.mock('../db', () => ({
  db: { select: selectMock },
  runOutsideDbContext: runOutsideDbContextMock,
  withSystemDbAccessContext: withSystemDbAccessContextMock,
}));

// Per-org jobs select only live tenants: the shared predicate is mocked to a
// sentinel so each test can prove the org-selection WHERE carries it.
const recoverRunsMock = vi.hoisted(() => vi.fn(async () => undefined));
const LIVE_TENANT = vi.hoisted(() => ({ marker: 'live-tenant-predicate' }));
// A per-org child rechecks its tenant's liveness itself; tests choose the answer.
const isLiveTenantOrgMock = vi.hoisted(() => vi.fn(async (_executor: unknown, _orgId: string) => true));
vi.mock('../services/partnerFanoutOrgs', () => ({ orgIsLiveTenant: vi.fn(() => LIVE_TENANT), isLiveTenantOrg: isLiveTenantOrgMock }));
function carriesLiveTenant(node: unknown, seen = new Set<unknown>()): boolean {
  if (node === LIVE_TENANT) return true;
  if (!node || typeof node !== 'object' || seen.has(node)) return false;
  seen.add(node);
  return Object.values(node as Record<string, unknown>).some((value) => carriesLiveTenant(value, seen));
}

vi.mock('../db/schema', () => ({
  devices: { orgId: 'devices.orgId', status: 'devices.status', isEphemeral: 'devices.isEphemeral' },
  organizations: { id: 'organizations.id', settings: 'organizations.settings' },
}));

vi.mock('../services/fleetFindings/producers', () => ({
  produceMetricAnomalyPatterns: produceMetricAnomalyPatternsMock,
  produceLogCorrelationFindings: produceLogCorrelationFindingsMock,
  produceReliabilityOffenders: produceReliabilityOffendersMock,
}));

vi.mock('../services/fleetFindings/reconcile', () => ({
  reconcileOrgFindings: reconcileOrgFindingsMock,
}));

vi.mock('./workerObservability', () => ({
  attachWorkerObservability: attachWorkerObservabilityMock,
}));

import {
  buildFleetFindingsOrgJobId,
  fleetFindingsScanSlot,
  isFleetFindingsEnabled,
  scheduleFleetFindingsJobs,
  shutdownFleetFindingsJobs,
} from './fleetFindings';
import { JOB_SCHEDULES } from './scheduleRegistry';

describe('fleet findings queue helpers', () => {
  beforeEach(async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-08-07T12:00:00.000Z'));
    addMock.mockReset();
    addBulkMock.mockReset();
    closeMock.mockReset();
    getRepeatableJobsMock.mockReset();
    removeRepeatableByKeyMock.mockReset();
    attachWorkerObservabilityMock.mockReset();
    selectMock.mockReset();
    fromMock.mockReset();
    whereMock.mockReset();
    groupByMock.mockReset();
    limitMock.mockReset();
    workerProcessorMock.mockReset();
    runOutsideDbContextMock.mockClear();
    withSystemDbAccessContextMock.mockClear();
    runOutsideDbContextMock.mockImplementation(<T>(fn: () => T) => fn());
    withSystemDbAccessContextMock.mockImplementation(async (fn: () => Promise<unknown>) => fn());
    produceMetricAnomalyPatternsMock.mockReset().mockResolvedValue([]);
    produceLogCorrelationFindingsMock.mockReset().mockResolvedValue([]);
    produceReliabilityOffendersMock.mockReset().mockResolvedValue([]);
    reconcileOrgFindingsMock.mockReset().mockResolvedValue({ opened: 0, updated: 0, resolved: 0 });
    addMock.mockResolvedValue({ id: 'queued-fleet-findings-job' });
    addBulkMock.mockResolvedValue([]);
    getRepeatableJobsMock.mockResolvedValue([]);
    // Default select chain: groupBy() path (scan-orgs org discovery).
    selectMock.mockReturnValue({ from: fromMock });
    fromMock.mockReturnValue({ where: whereMock });
    whereMock.mockReturnValue({ groupBy: groupByMock, limit: limitMock });
    groupByMock.mockResolvedValue([{ orgId: 'org-1' }]);
    limitMock.mockResolvedValue([{ settings: {} }]);
    await shutdownFleetFindingsJobs();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('builds per-org job ids windowed by scan slot, with no colons', () => {
    const slot = new Date('2026-08-07T12:00:00.000Z');
    expect(buildFleetFindingsOrgJobId('org-1', slot)).toBe('fleet-findings-org-org-1-20260807T120000000Z');
    expect(buildFleetFindingsOrgJobId('org-1', slot)).not.toContain(':');
  });

  it('produces the SAME jobId for two adds within the same 10-minute scan slot (in-cycle dedupe preserved)', () => {
    const first = fleetFindingsScanSlot(new Date('2026-08-07T12:00:00.000Z'));
    const second = fleetFindingsScanSlot(new Date('2026-08-07T12:09:59.000Z'));
    expect(buildFleetFindingsOrgJobId('org-1', first)).toBe(buildFleetFindingsOrgJobId('org-1', second));
  });

  it('produces a DIFFERENT jobId for two different 10-minute scan slots (cross-cycle dedupe key changes)', () => {
    const cycle1 = fleetFindingsScanSlot(new Date('2026-08-07T12:00:00.000Z'));
    const cycle2 = fleetFindingsScanSlot(new Date('2026-08-07T12:10:00.000Z'));
    expect(buildFleetFindingsOrgJobId('org-1', cycle1)).not.toBe(buildFleetFindingsOrgJobId('org-1', cycle2));
  });

  describe('isFleetFindingsEnabled', () => {
    it('defaults to enabled when settings is absent', () => {
      expect(isFleetFindingsEnabled(null)).toBe(true);
      expect(isFleetFindingsEnabled(undefined)).toBe(true);
      expect(isFleetFindingsEnabled({})).toBe(true);
    });

    it('defaults to enabled when the fleet.findings.enabled path is absent', () => {
      expect(isFleetFindingsEnabled({ fleet: {} })).toBe(true);
      expect(isFleetFindingsEnabled({ fleet: { findings: {} } })).toBe(true);
    });

    it('is disabled only when explicitly false', () => {
      expect(isFleetFindingsEnabled({ fleet: { findings: { enabled: false } } })).toBe(false);
      expect(isFleetFindingsEnabled({ fleet: { findings: { enabled: true } } })).toBe(true);
    });
  });

  it('schedules a repeatable scan-orgs job with the fixed job id (no colons)', async () => {
    await scheduleFleetFindingsJobs();

    expect(attachWorkerObservabilityMock).toHaveBeenCalledWith(expect.anything(), 'fleetFindingsWorker');
    expect(addMock).toHaveBeenCalledWith(
      'scan-orgs',
      expect.objectContaining({ type: 'scan-orgs' }),
      expect.objectContaining({
        jobId: 'fleet-findings-scan',
        repeat: { pattern: JOB_SCHEDULES['fleet-findings-scan'] },
      }),
    );
    expect('fleet-findings-scan').not.toContain(':');
  });

  it('selects only orgs that are live under a live partner', async () => {
    await scheduleFleetFindingsJobs();
    await workerProcessorMock({ data: { type: 'scan-orgs' } });
    expect(whereMock).toHaveBeenCalled();
    expect(whereMock.mock.calls.every(([where]) => carriesLiveTenant(where))).toBe(true);
  });

  it('looks for open remediation runs although the scan failed', async () => {
    groupByMock.mockRejectedValueOnce(new Error('the database was away'));
    await scheduleFleetFindingsJobs();
    recoverRunsMock.mockClear();
    await expect(workerProcessorMock({ data: { type: 'scan-orgs' } })).rejects.toThrow('the database was away');
    expect(recoverRunsMock).toHaveBeenCalledTimes(1);
  });

  it('looks for open remediation runs after the scan, whose result stands although that failed', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    groupByMock.mockResolvedValue([{ orgId: 'org-1' }]);
    await scheduleFleetFindingsJobs();
    recoverRunsMock.mockClear();
    addBulkMock.mockClear();
    recoverRunsMock.mockRejectedValueOnce(new Error('the database was away'));
    await expect(workerProcessorMock({ data: { type: 'scan-orgs' } })).resolves.toEqual({ queued: 1 });
    expect(recoverRunsMock).toHaveBeenCalledTimes(1);
    expect(addBulkMock.mock.invocationCallOrder[0]).toBeLessThan(recoverRunsMock.mock.invocationCallOrder[0]!);
  });

  it('fans out the scan into per-org jobs with jobId fleet-findings-org-<orgId>-<scanSlot>', async () => {
    groupByMock.mockResolvedValue([{ orgId: 'org-1' }, { orgId: 'org-2' }]);

    await scheduleFleetFindingsJobs();
    addBulkMock.mockClear();

    await workerProcessorMock({ data: { type: 'scan-orgs' } });

    // Fake system time is 2026-08-07T12:00:00.000Z, itself a 10-minute
    // boundary, so the scan slot equals that timestamp exactly.
    expect(addBulkMock).toHaveBeenCalledWith([
      expect.objectContaining({
        name: 'process-org',
        data: expect.objectContaining({ type: 'process-org', orgId: 'org-1' }),
        opts: expect.objectContaining({ jobId: 'fleet-findings-org-org-1-20260807T120000000Z' }),
      }),
      expect.objectContaining({
        name: 'process-org',
        data: expect.objectContaining({ type: 'process-org', orgId: 'org-2' }),
        opts: expect.objectContaining({ jobId: 'fleet-findings-org-org-2-20260807T120000000Z' }),
      }),
    ]);
  });

  it('regression: two scan cycles 10 minutes apart produce different jobIds for the same org (no cross-cycle dedupe swallow)', async () => {
    groupByMock.mockResolvedValue([{ orgId: 'org-1' }]);
    await scheduleFleetFindingsJobs();
    addBulkMock.mockClear();

    await workerProcessorMock({ data: { type: 'scan-orgs' } });
    const firstJobId = (addBulkMock.mock.calls[0]![0] as Array<{ opts: { jobId: string } }>)[0]!.opts.jobId;

    vi.setSystemTime(new Date('2026-08-07T12:10:00.000Z'));
    addBulkMock.mockClear();
    await workerProcessorMock({ data: { type: 'scan-orgs' } });
    const secondJobId = (addBulkMock.mock.calls[0]![0] as Array<{ opts: { jobId: string } }>)[0]!.opts.jobId;

    expect(firstJobId).not.toBe(secondJobId);
  });

  it('scans orgs and fans out inside a system DB context established outside the request context', async () => {
    await scheduleFleetFindingsJobs();
    addBulkMock.mockClear();

    await workerProcessorMock({ data: { type: 'scan-orgs' } });

    expect(runOutsideDbContextMock).toHaveBeenCalled();
    expect(withSystemDbAccessContextMock).toHaveBeenCalled();
  });

  it('runs the three producers + reconcile inside a system DB context when the org flag is on (default)', async () => {
    limitMock.mockResolvedValue([{ settings: {} }]);
    produceMetricAnomalyPatternsMock.mockResolvedValue([{ kind: 'metric_anomaly_pattern' }]);
    produceLogCorrelationFindingsMock.mockResolvedValue([{ kind: 'log_correlation' }]);
    produceReliabilityOffendersMock.mockResolvedValue([{ kind: 'reliability_offenders' }]);
    reconcileOrgFindingsMock.mockResolvedValue({ opened: 1, updated: 2, resolved: 0 });

    await scheduleFleetFindingsJobs();

    const result = await workerProcessorMock({
      data: { type: 'process-org', orgId: 'org-1', queuedAt: '2026-08-07T12:00:00.000Z' },
    });

    expect(runOutsideDbContextMock).toHaveBeenCalled();
    expect(withSystemDbAccessContextMock).toHaveBeenCalled();
    expect(produceMetricAnomalyPatternsMock).toHaveBeenCalledWith('org-1');
    expect(produceLogCorrelationFindingsMock).toHaveBeenCalledWith('org-1');
    expect(produceReliabilityOffendersMock).toHaveBeenCalledWith('org-1');
    expect(reconcileOrgFindingsMock).toHaveBeenCalledWith('org-1', [
      { kind: 'metric_anomaly_pattern' },
      { kind: 'log_correlation' },
      { kind: 'reliability_offenders' },
    ]);
    expect(result).toEqual({ skipped: false, opened: 1, updated: 2, resolved: 0 });
  });

  it('runs producers when the org settings flag is absent (default-on)', async () => {
    limitMock.mockResolvedValue([{ settings: {} }]);

    await scheduleFleetFindingsJobs();
    await workerProcessorMock({
      data: { type: 'process-org', orgId: 'org-1', queuedAt: '2026-08-07T12:00:00.000Z' },
    });

    expect(produceMetricAnomalyPatternsMock).toHaveBeenCalledWith('org-1');
    expect(reconcileOrgFindingsMock).toHaveBeenCalled();
  });

  it('skips producers and reconcile when the org has fleet.findings.enabled = false', async () => {
    limitMock.mockResolvedValue([{ settings: { fleet: { findings: { enabled: false } } } }]);

    await scheduleFleetFindingsJobs();

    const result = await workerProcessorMock({
      data: { type: 'process-org', orgId: 'org-1', queuedAt: '2026-08-07T12:00:00.000Z' },
    });

    expect(produceMetricAnomalyPatternsMock).not.toHaveBeenCalled();
    expect(produceLogCorrelationFindingsMock).not.toHaveBeenCalled();
    expect(produceReliabilityOffendersMock).not.toHaveBeenCalled();
    expect(reconcileOrgFindingsMock).not.toHaveBeenCalled();
    expect(result).toEqual({ skipped: true });
  });

  it('skips (and warns) when the org row is gone, instead of reading a missing row as default-enabled', async () => {
    // `isFleetFindingsEnabled(undefined)` is `true` — the right default for a
    // live org with no settings, exactly wrong for one deleted between the
    // scan-orgs fan-out and this job running.
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    limitMock.mockResolvedValue([]);

    await scheduleFleetFindingsJobs();

    const result = await workerProcessorMock({
      data: { type: 'process-org', orgId: 'org-gone', queuedAt: '2026-08-07T12:00:00.000Z' },
    });

    expect(result).toEqual({ skipped: true });
    expect(produceMetricAnomalyPatternsMock).not.toHaveBeenCalled();
    expect(reconcileOrgFindingsMock).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('org-gone'));
    warn.mockRestore();
  });

  it('skips a tenant that is no longer live when its job runs, checked inside the job\'s system context', async () => {
    let inContext = false;
    withSystemDbAccessContextMock.mockImplementation(async (fn: () => Promise<unknown>) => {
      inContext = true;
      try { return await fn(); } finally { inContext = false; }
    });
    let checkedInContext = false;
    isLiveTenantOrgMock.mockImplementationOnce(async () => { checkedInContext = inContext; return false; });

    await scheduleFleetFindingsJobs();
    const result = await workerProcessorMock({
      data: { type: 'process-org', orgId: 'org-1', queuedAt: '2026-08-07T12:00:00.000Z' },
    });

    expect(isLiveTenantOrgMock).toHaveBeenCalledWith(expect.anything(), 'org-1');
    expect(checkedInContext).toBe(true);
    expect(result).toEqual({ skipped: true, reason: 'tenant_inactive' });
    expect(produceMetricAnomalyPatternsMock).not.toHaveBeenCalled();
    expect(produceLogCorrelationFindingsMock).not.toHaveBeenCalled();
    expect(produceReliabilityOffendersMock).not.toHaveBeenCalled();
    expect(reconcileOrgFindingsMock).not.toHaveBeenCalled();
  });
});
