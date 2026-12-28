import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Registry, type Counter } from 'prom-client';

// First: it mocks `../../db` and the rest of the heartbeat route's imports.
import { beat, claimPendingCommandsForDeviceMock, setupHeartbeatHarness } from '../../routes/agents/heartbeatTestHarness';
import { metricsRegistry } from '../metricsRegistry';
import {
  METRIC_ROWS_WRITTEN_METRIC,
  METRIC_TABLE_BYTES_METRIC,
  createMetricStorageSampler,
  parseMetricTableSizes,
  recordMetricRowsWritten,
  registerMetricStorageGauge,
  startMetricStorageSampler,
  stopMetricStorageSampler,
} from './storageMetrics';

const rowsWritten = () => metricsRegistry.getSingleMetric(METRIC_ROWS_WRITTEN_METRIC) as Counter<'table'>;

async function rows(table: string): Promise<number> {
  const { values } = await rowsWritten().get();
  return values.find((sample) => sample.labels.table === table)?.value ?? 0;
}

afterEach(() => vi.restoreAllMocks());

describe('breeze_metric_table_bytes (#14216 W01)', () => {
  const lines = async (registry: Registry) =>
    (await registry.metrics()).split('\n').filter((line) => line.startsWith(`${METRIC_TABLE_BYTES_METRIC}{`));

  it('publishes nothing before the first sample, then one sample per table', async () => {
    const querySizes = vi.fn().mockResolvedValue([
      { table: 'metric_rollups', bytes: 300 },
      { table: 'device_metrics', bytes: 20 },
      { table: 'device_process_samples', bytes: 1 },
    ]);
    const sampler = createMetricStorageSampler({ querySizes });
    const registry = new Registry();
    registerMetricStorageGauge(registry, sampler);
    expect(await lines(registry)).toEqual([]);

    await sampler.sample();

    expect(await lines(registry)).toEqual([
      `${METRIC_TABLE_BYTES_METRIC}{table="metric_rollups"} 300`,
      `${METRIC_TABLE_BYTES_METRIC}{table="device_metrics"} 20`,
      `${METRIC_TABLE_BYTES_METRIC}{table="device_process_samples"} 1`,
    ]);
  });

  it('drops the label of a table that is gone', async () => {
    const querySizes = vi
      .fn()
      .mockResolvedValueOnce([{ table: 'metric_rollups', bytes: 3 }, { table: 'device_metrics', bytes: 2 }])
      .mockResolvedValueOnce([{ table: 'device_metrics', bytes: 2 }]);
    const sampler = createMetricStorageSampler({ querySizes });
    const registry = new Registry();
    registerMetricStorageGauge(registry, sampler);
    await sampler.sample();
    expect(await lines(registry)).toHaveLength(2);
    await sampler.sample();
    expect(await lines(registry)).toEqual([`${METRIC_TABLE_BYTES_METRIC}{table="device_metrics"} 2`]);
  });

  it('keeps the last sizes when a sample fails, logs a repeated failure once, and logs the recovery', async () => {
    const good = [{ table: 'metric_rollups', bytes: 3 }];
    const querySizes = vi
      .fn()
      .mockResolvedValueOnce(good)
      .mockRejectedValueOnce(new Error('canceling statement due to lock timeout'))
      .mockRejectedValueOnce(new Error('canceling statement due to lock timeout'))
      .mockResolvedValueOnce(good);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const sampler = createMetricStorageSampler({ querySizes });
    for (let i = 0; i < 3; i += 1) await sampler.sample();
    expect(sampler.lastSizes()).toEqual(good);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]![0])).toContain('lock timeout');
    expect(log).not.toHaveBeenCalled();
    await sampler.sample();
    expect(log).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['no table at all', []],
    ['a size that is not a number', [{ table: 'metric_rollups', bytes: Number.NaN }]],
    ['a negative size', [{ table: 'metric_rollups', bytes: -1 }]],
    ['an empty name', [{ table: '', bytes: 1 }]],
  ])('rejects %s instead of publishing it', async (_name, sizes) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const sampler = createMetricStorageSampler({ querySizes: vi.fn().mockResolvedValue(sizes) });
    await sampler.sample();
    expect(sampler.lastSizes()).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('never runs two samples at once', async () => {
    let release!: (sizes: { table: string; bytes: number }[]) => void;
    const querySizes = vi.fn(
      () => new Promise<{ table: string; bytes: number }[]>((resolve) => { release = resolve; }),
    );
    const sampler = createMetricStorageSampler({ querySizes });
    const first = sampler.sample();
    await sampler.sample();
    expect(querySizes).toHaveBeenCalledTimes(1);
    release([{ table: 'metric_rollups', bytes: 1 }]);
    await first;
  });

  it('starts one timer however often it is started, and can start again after a stop', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const setTimer = vi.spyOn(globalThis, 'setInterval');
    startMetricStorageSampler();
    startMetricStorageSampler();
    expect(setTimer).toHaveBeenCalledTimes(1);
    expect(metricsRegistry.getSingleMetric(METRIC_TABLE_BYTES_METRIC)).toBeDefined();
    stopMetricStorageSampler();
    // Registering the gauge a second time would throw.
    expect(() => startMetricStorageSampler()).not.toThrow();
    expect(setTimer).toHaveBeenCalledTimes(2);
    stopMetricStorageSampler();
  });

  it('reads the bare row array and the { rows } wrapper, sizes as text', () => {
    const row = { table_name: 'metric_rollups', bytes: '123456789012' };
    const parsed = [{ table: 'metric_rollups', bytes: 123456789012 }];
    expect(parseMetricTableSizes([row])).toEqual(parsed);
    expect(parseMetricTableSizes({ rows: [row] })).toEqual(parsed);
    expect(parseMetricTableSizes(null)).toEqual([]);
    expect(parseMetricTableSizes([{ table_name: 'metric_rollups', bytes: null }])[0]!.bytes).toBeNaN();
  });
});

describe('breeze_metric_rows_written_total (#14216 W01)', () => {
  it('goes up by the row count, per table', async () => {
    const before = { rollups: await rows('metric_rollups'), samples: await rows('device_process_samples') };
    recordMetricRowsWritten('metric_rollups', 42);
    recordMetricRowsWritten('metric_rollups', 8);
    recordMetricRowsWritten('device_process_samples', 1);
    expect(await rows('metric_rollups')).toBe(before.rollups + 50);
    expect(await rows('device_process_samples')).toBe(before.samples + 1);
  });

  it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY])('ignores %s and never throws into a writer', async (count) => {
    const before = await rows('metric_rollups');
    expect(() => recordMetricRowsWritten('metric_rollups', count)).not.toThrow();
    expect(await rows('metric_rollups')).toBe(before);
  });
});

describe('the heartbeat counts the sample it stored', () => {
  beforeEach(() => setupHeartbeatHarness());

  it('adds exactly 1 to device_metrics for a heartbeat carrying metrics', async () => {
    const before = await rows('device_metrics');
    expect((await beat()).status).toBe(200);
    expect(await rows('device_metrics')).toBe(before + 1);
  });

  it('adds nothing when the beat fails after the insert: its transaction rolled back', async () => {
    const before = await rows('device_metrics');
    claimPendingCommandsForDeviceMock.mockRejectedValueOnce(new Error('connection lost'));
    expect((await beat()).status).toBe(500);
    expect(await rows('device_metrics')).toBe(before);
  });

  it('adds nothing for a heartbeat without metrics', async () => {
    const before = await rows('device_metrics');
    expect((await beat({ metrics: undefined })).status).toBe(200);
    expect(await rows('device_metrics')).toBe(before);
  });
});
