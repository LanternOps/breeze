import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';

// Disk space over time (#13096, spec §7.3): get_device_details carries each
// volume's stored forecast, as the nightly job left it on device_volumes.

const m = vi.hoisted(() => ({ access: vi.fn(), select: vi.fn() }));
vi.mock('../db', () => ({
  db: { select: m.select, insert: vi.fn(), update: vi.fn(), delete: vi.fn(), execute: vi.fn() },
  runOutsideDbContext: (fn: any) => fn(),
  withSystemDbAccessContext: (fn: any) => fn(),
  withDbAccessContext: (_ctx: any, fn: any) => fn(),
}));
vi.mock('./brainDeviceContext', () => ({
  getActiveDeviceContext: vi.fn(), getAllDeviceContext: vi.fn(), createDeviceContext: vi.fn(), resolveDeviceContext: vi.fn(),
}));
vi.mock('./aiTools', () => ({ verifyDeviceAccess: m.access }));
vi.mock('./hardwareHealth/view', () => ({ getDeviceHardwareHealthView: vi.fn() }));

import { registerDeviceTools } from './aiToolsDevice';
import type { AiTool } from './aiTools';

const DEVICE = {
  id: '22222222-2222-4222-8222-222222222222', orgId: 'org-1', siteId: 'site-1', hostname: 'srv-01',
  osType: 'windows', status: 'online',
};

const dialect = new PgDialect();

/** Answers each read by table name, and records the WHERE / LIMIT / ORDER BY it was built with. */
function rigTables(byTable: Record<string, unknown[]>) {
  const seen: Record<string, { where?: unknown; limit?: number; orderBy?: unknown[] }> = {};
  m.select.mockImplementation(() => {
    let name = '';
    const builder: any = {
      where: vi.fn((w: unknown) => { seen[name]!.where = w; return builder; }),
      orderBy: vi.fn((...o: unknown[]) => { seen[name]!.orderBy = o; return builder; }),
      limit: vi.fn((n: number) => { seen[name]!.limit = n; return builder; }),
    };
    builder.from = vi.fn((table: any) => {
      name = table[Symbol.for('drizzle:Name')] as string;
      seen[name] = {};
      const promise = Promise.resolve(byTable[name] ?? []);
      builder.then = promise.then.bind(promise);
      return builder;
    });
    return builder;
  });
  return seen;
}

function tool(): AiTool {
  const tools = new Map<string, AiTool>();
  registerDeviceTools(tools);
  return tools.get('get_device_details')!;
}

const STORED = [
  {
    mountPoint: 'C:', state: 'growing', paceBytesPerDay: 536870912, projectedFullOn: '2027-01-14',
    earliestFullOn: '2027-01-02', basisDays: 83, usesEstimatedHistory: true, computedFor: '2026-12-03',
    totalBytes: 255550554112, freeBytes: 9019431322,
  },
  {
    mountPoint: 'D:', state: 'insufficient_history', paceBytesPerDay: null, projectedFullOn: null,
    earliestFullOn: null, basisDays: 9, usesEstimatedHistory: false, computedFor: '2026-12-03',
    totalBytes: 1000204886016, freeBytes: 500102443008,
  },
];

describe('get_device_details volume forecasts (#13096)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    m.access.mockResolvedValue({ device: DEVICE });
  });

  it('get_device_details includes each volume\'s stored forecast', async () => {
    const seen = rigTables({ device_volumes: STORED });

    const out = JSON.parse(await tool().handler({ deviceId: DEVICE.id }, {} as any));

    expect(out.volumeForecasts).toEqual(STORED);
    expect(out.volumeForecastCount).toBe(2);
    const read = seen.device_volumes!;
    const where = dialect.sqlToQuery(read.where as any);
    expect(where.sql).toContain('"device_volumes"."device_id" = $');
    expect(where.sql).toContain('"device_volumes"."org_id" = $');
    expect(where.sql).toContain('"device_volumes"."forecast_state" is not null');
    expect(where.params).toEqual(expect.arrayContaining([DEVICE.id, DEVICE.orgId]));
    // Soonest to fill first, then by mount point; bounded by the catalog cap.
    expect(read.limit).toBe(64);
    expect(dialect.sqlToQuery(read.orderBy![0] as any).sql).toBe('"device_volumes"."projected_full_on" asc nulls last');
    expect(dialect.sqlToQuery(read.orderBy![1] as any).sql).toContain('"device_volumes"."mount_point"');
  });

  it('a device with no stored forecasts returns volumeForecasts []', async () => {
    rigTables({});
    const out = JSON.parse(await tool().handler({ deviceId: DEVICE.id }, {} as any));
    expect(out.volumeForecasts).toEqual([]);
    expect(out.volumeForecastCount).toBe(0);
  });

  it('caps the list at 16 and reports the real count', async () => {
    const many = Array.from({ length: 20 }, (_, i) => ({ ...STORED[0], mountPoint: `/mnt/v${String(i).padStart(2, '0')}` }));
    rigTables({ device_volumes: many });
    const out = JSON.parse(await tool().handler({ deviceId: DEVICE.id }, {} as any));
    expect(out.volumeForecasts).toEqual(many.slice(0, 16));
    expect(out.volumeForecastCount).toBe(20);
  });

  it('a device the caller cannot reach reads nothing', async () => {
    m.access.mockResolvedValue({ error: 'Device not found or access denied' });
    rigTables({ device_volumes: STORED });
    const out = JSON.parse(await tool().handler({ deviceId: DEVICE.id }, {} as any));
    expect(out).toEqual({ error: 'Device not found or access denied' });
    expect(m.select).not.toHaveBeenCalled();
  });
});
