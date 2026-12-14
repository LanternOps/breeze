import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const { upsertJobSchedulerMock, countMock, pruneMock, workerOnMock } = vi.hoisted(() => ({
  upsertJobSchedulerMock: vi.fn(),
  countMock: vi.fn(),
  pruneMock: vi.fn(),
  workerOnMock: vi.fn(),
}));

vi.mock('bullmq', () => ({
  Queue: class {
    upsertJobScheduler = upsertJobSchedulerMock;
    close = vi.fn();
  },
  Worker: class {
    constructor(public name: string, public processor: unknown, public opts: unknown) {}
    on = workerOnMock;
    close = vi.fn();
  },
}));
vi.mock('../services/redis', () => ({ getBullMQConnection: vi.fn(() => ({})) }));
vi.mock('./workerObservability', () => ({ attachWorkerObservability: vi.fn() }));
vi.mock('../services/sentry', () => ({ captureException: vi.fn(), captureMessage: vi.fn() }));
vi.mock('../db', () => ({
  db: { execute: vi.fn() },
  runOutsideDbContext: vi.fn((fn: () => unknown) => fn()),
  withSystemDbAccessContext: vi.fn((fn: () => unknown) => fn()),
}));
// Keep the real env resolvers; replace only the two statements that touch rows.
vi.mock('./retentionBatch', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./retentionBatch')>()),
  countEligibleRows: countMock,
  pruneInCtidBatches: pruneMock,
}));

const flat = (s: string) => s.replace(/\s+/g, ' ').trim();
const renderSql = (q: SQL) => flat(new PgDialect().sqlToQuery(q).sql);

const load = () => import('./networkPrinterReadingsRetention');

describe('network printer readings retention (#13018 W01b)', () => {
  // Each test re-imports after vi.resetModules(); transform the graph once.
  beforeAll(async () => { await load(); }, 60_000);

  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    vi.unstubAllEnvs();
    countMock.mockResolvedValue({ eligible: 0, capped: false });
    pruneMock.mockResolvedValue({ deleted: 0, batches: 0, hasMore: false });
  });
  afterEach(() => vi.unstubAllEnvs());

  it('defaults to 800 days and is not clamped to a year', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { __testOnly } = await load();
    expect(__testOnly.resolveDays(undefined)).toBe(800);
    expect(__testOnly.resolveDays('1000')).toBe(1000);
    expect(__testOnly.resolveDays('5000')).toBe(1825);
    expect(__testOnly.resolveDays('1')).toBe(30);
    // Garbage and "no retention" fall back to the default, never to the floor.
    expect(__testOnly.resolveDays('0')).toBe(800);
    expect(__testOnly.resolveDays('nonsense')).toBe(800);
    warn.mockRestore();
  });

  it('reads the window from PRINTER_READINGS_RETENTION_DAYS', async () => {
    vi.stubEnv('PRINTER_READINGS_RETENTION_DAYS', '900');
    const { __testOnly } = await load();
    expect(__testOnly.RETENTION_DAYS).toBe(900);
  });

  it('targets both daily tables by reading_date and neither current table', async () => {
    const { __testOnly } = await load();
    expect(__testOnly.targets.map((t) => t.table)).toEqual(
      ['network_printer_daily_readings', 'network_printer_supply_daily_readings']);
    expect(new Set(__testOnly.targets.map((t) => t.metricName)).size).toBe(2);
    for (const target of __testOnly.targets) {
      expect(target.action).toEqual({ kind: 'delete' });
      const rendered = renderSql(target.where('2024-09-25T00:00:00.000Z', '2026-12-03T00:00:00.000Z'));
      expect(rendered).toContain('reading_date <');
      expect(rendered).toBe(`${target.table}.reading_date < $1::date`);
      expect(rendered).not.toMatch(/network_printers\b|network_printer_supplies\b/);
    }
  });

  it('is report-only unless PRINTER_READINGS_RETENTION_ENFORCE is set', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { runNetworkPrinterReadingsRetention } = await load();
    const results = await runNetworkPrinterReadingsRetention();
    expect(pruneMock).not.toHaveBeenCalled();
    expect(countMock).toHaveBeenCalledTimes(2);
    expect(countMock.mock.calls.map(([a]) => a.table)).toEqual(
      ['network_printer_daily_readings', 'network_printer_supply_daily_readings']);
    expect(results.map((r) => r.mode)).toEqual(['report', 'report']);
    expect(log.mock.calls.flat().join('\n')).toContain('set PRINTER_READINGS_RETENTION_ENFORCE=true to delete');
    log.mockRestore();
  });

  it('a malformed enforce value stays report-only', async () => {
    vi.stubEnv('PRINTER_READINGS_RETENTION_ENFORCE', 'yes');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { runNetworkPrinterReadingsRetention } = await load();
    await runNetworkPrinterReadingsRetention();
    expect(pruneMock).not.toHaveBeenCalled();
    warn.mockRestore();
    log.mockRestore();
  });

  it('deletes in ctid batches when enforcing, and forceReport turns it back off', async () => {
    vi.stubEnv('PRINTER_READINGS_RETENTION_ENFORCE', 'true');
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { runNetworkPrinterReadingsRetention } = await load();
    await runNetworkPrinterReadingsRetention();
    expect(pruneMock.mock.calls.map(([a]) => a.table)).toEqual(
      ['network_printer_daily_readings', 'network_printer_supply_daily_readings']);
    expect(countMock).not.toHaveBeenCalled();

    pruneMock.mockClear();
    await runNetworkPrinterReadingsRetention({ forceReport: true });
    expect(pruneMock).not.toHaveBeenCalled();
    expect(countMock).toHaveBeenCalledTimes(2);
    log.mockRestore();
  });

  it('a payload can reshape batches but never set a window or turn enforcement on', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { runNetworkPrinterReadingsRetention } = await load();
    await runNetworkPrinterReadingsRetention({ batchSize: 7, maxBatches: 3, retentionDays: 1, enforce: true } as never);
    expect(pruneMock).not.toHaveBeenCalled();
    expect(countMock.mock.calls.map(([a]) => a.cap)).toEqual([21, 21]);
    // 800 days before now, not 1 day.
    const results = await runNetworkPrinterReadingsRetention();
    expect(results.map((r) => r.retentionDays)).toEqual([800, 800]);
    log.mockRestore();
  });

  it('runs the second table when the first fails, then fails the job naming the failed table', async () => {
    countMock.mockRejectedValueOnce(new Error('statement timeout'));
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { runNetworkPrinterReadingsRetention, NetworkPrinterReadingsRetentionTargetsFailedError } = await load();
    const thrown = await runNetworkPrinterReadingsRetention().catch((e: unknown) => e);
    expect(thrown).toBeInstanceOf(NetworkPrinterReadingsRetentionTargetsFailedError);
    expect((thrown as Error).message).toContain('network_printer_daily_readings');
    expect(countMock).toHaveBeenCalledTimes(2);
    err.mockRestore();
    log.mockRestore();
  });

  it('schedules once a day on its registry slot under its worker name', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { initializeNetworkPrinterReadingsRetention, shutdownNetworkPrinterReadingsRetention, __testOnly } = await load();
    const { jobSchedule } = await import('./scheduleRegistry');
    const { attachWorkerObservability } = await import('./workerObservability');
    expect(__testOnly.QUEUE_NAME).toBe('network-printer-readings-retention');
    expect(jobSchedule('network-printer-readings-retention')).toBe('53 11 * * *');
    await initializeNetworkPrinterReadingsRetention();
    expect(attachWorkerObservability).toHaveBeenCalledWith(expect.anything(), 'networkPrinterReadingsRetention');
    expect(upsertJobSchedulerMock).toHaveBeenCalledWith(
      'network-printer-readings-retention',
      { pattern: '53 11 * * *' },
      expect.objectContaining({ data: {} }),
    );
    await shutdownNetworkPrinterReadingsRetention();
    log.mockRestore();
  });
});
