import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../db', () => ({ db: {} }));

import { resolveRetentionDays } from '../../../jobs/deviceMetricsRetention';
import { closedRange, deviceSampleWindow, lookback, processSampleWindow, reportRange } from './window';

const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date('2026-12-15T12:00:00.000Z');
const daysBefore = (days: number, from = NOW) => new Date(from.getTime() - days * DAY);

afterEach(() => vi.unstubAllEnvs());

describe('metricsStore read windows', () => {
  it('lookback reaches back the given time and ends one day ahead', () => {
    expect(lookback(DAY, NOW)).toEqual({ from: daysBefore(1), to: daysBefore(-1) });
  });

  it.each([undefined, '', '90', '1', '365', '9999', '0', '-5', 'nonsense', '12.9'])(
    'the device-sample window is the prune job\'s retention for DEVICE_METRICS_RETENTION_DAYS=%s',
    (raw) => {
      vi.stubEnv('DEVICE_METRICS_RETENTION_DAYS', raw);
      expect(deviceSampleWindow(NOW).from).toEqual(daysBefore(resolveRetentionDays(raw, 30)));
    },
  );

  it.each([[undefined, 7], ['', 7], ['3', 3], ['14', 14], ['60', 14], ['0', 1], ['nonsense', 7]])(
    'the process-sample window for PROCESS_SAMPLE_RETENTION_DAYS=%s is %d days',
    (raw, days) => {
      vi.stubEnv('PROCESS_SAMPLE_RETENTION_DAYS', raw);
      expect(processSampleWindow(NOW).from).toEqual(daysBefore(days));
    },
  );

  it('a report range defaults to 30 days and includes both of its ends', () => {
    const start = daysBefore(60);
    const end = daysBefore(45);
    const after = (date: Date) => new Date(date.getTime() + 1);
    expect(reportRange(null, null, NOW)).toEqual({ from: daysBefore(30), to: daysBefore(-1) });
    expect(reportRange(start, null, NOW)).toEqual({ from: start, to: daysBefore(-1) });
    expect(reportRange(null, end, NOW)).toEqual({ from: daysBefore(75), to: after(end) });
    expect(reportRange(start, end, NOW)).toEqual({ from: start, to: after(end) });
    expect(closedRange(start, end)).toEqual({ from: start, to: after(end) });
  });
});
