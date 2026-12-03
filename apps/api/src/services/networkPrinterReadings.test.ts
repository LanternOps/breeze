import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import { PRINTER_OIDS } from '@breeze/shared';

const { executeMock, isolatedContextMock } = vi.hoisted(() => ({
  executeMock: vi.fn(),
  isolatedContextMock: vi.fn(async (fn: () => Promise<unknown>) => fn()),
}));

vi.mock('../db', () => ({
  db: { execute: executeMock },
  withSystemDbAccessContextIsolated: isolatedContextMock,
}));

import { extractPrinterPoll, recordPrinterPoll, type PollMetricRow } from './networkPrinterReadings';

const ID = '11111111-1111-4111-8111-111111111111';
const ORG_ID = '22222222-2222-4222-8222-222222222222';
const NOW = new Date('2026-12-03T10:00:00.000Z');

const row = (baseOid: string, instance: string, value: string | null, error: string | null = null): PollMetricRow => ({
  oid: `${baseOid}.${instance}`, baseOid, instance, value, error,
});

const SWITCH_ROWS: PollMetricRow[] = [
  row('1.3.6.1.2.1.2.2.1.10', '1', '4096'),
  row('1.3.6.1.2.1.2.2.1.16', '1', '8192'),
];

const PRINTER_ROWS: PollMetricRow[] = [
  row(PRINTER_OIDS.suppliesLevel, '1.1', '400'),
  row(PRINTER_OIDS.suppliesMaxCapacity, '1.1', '1000'),
  row(PRINTER_OIDS.suppliesDescription, '1.1', 'Black Toner'),
  row(PRINTER_OIDS.lifeCount, '1.1', '187434'),
  row(PRINTER_OIDS.serialNumber, '1', 'VNB3K12345'),
];

const dialect = new PgDialect();

beforeEach(() => {
  executeMock.mockReset();
  executeMock.mockResolvedValue([]);
  isolatedContextMock.mockClear();
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('networkPrinterReadings', () => {
  it('extractPrinterPoll drops error rows and returns null for a switch poll', () => {
    expect(extractPrinterPoll([{ oid: '1.3.6.1.2.1.2.2.1.10.1', baseOid: '1.3.6.1.2.1.2.2.1.10', instance: '1', value: '9', error: null }])).toBeNull();
    expect(extractPrinterPoll([{ oid: `${PRINTER_OIDS.suppliesLevel}.1.1`, baseOid: PRINTER_OIDS.suppliesLevel, instance: '1.1', value: null, error: 'timeout' }])).toBeNull();
  });

  it('recordPrinterPoll opens no context and runs no query for a non-printer poll', async () => {
    await expect(recordPrinterPoll({ snmpDeviceId: ID, observedAt: NOW, rows: SWITCH_ROWS })).resolves.toBe('skipped');
    expect(isolatedContextMock).not.toHaveBeenCalled();
    expect(executeMock).not.toHaveBeenCalled();
  });

  it('recordPrinterPoll returns failed and does not throw when a statement rejects', async () => {
    executeMock.mockRejectedValueOnce(new Error('boom'));
    await expect(
      recordPrinterPoll({ snmpDeviceId: ID, orgId: ORG_ID, observedAt: NOW, rows: PRINTER_ROWS }),
    ).resolves.toBe('failed');
    // Spec 5.4: the failure log names the org as well as the enrollment.
    expect(console.error).toHaveBeenCalledWith(
      '[PrinterReadings] write failed',
      expect.objectContaining({ snmpDeviceId: ID, orgId: ORG_ID }),
    );
  });

  it('writes one statement per table for a printer poll', async () => {
    await expect(recordPrinterPoll({ snmpDeviceId: ID, observedAt: NOW, rows: PRINTER_ROWS })).resolves.toBe('written');
    expect(isolatedContextMock).toHaveBeenCalledTimes(1);
    expect(executeMock).toHaveBeenCalledTimes(4);

    const statements = executeMock.mock.calls.map(([q]) => dialect.sqlToQuery(q as SQL));
    const tables = statements.map((s) => /INSERT INTO (\w+)/.exec(s.sql)?.[1]);
    expect(tables).toEqual([
      'network_printers',
      'network_printer_supplies',
      'network_printer_daily_readings',
      'network_printer_supply_daily_readings',
    ]);
    for (const s of statements) {
      // org_id always comes from the enrollment row, never from the caller.
      expect(s.sql).toContain('FROM snmp_devices sd');
      expect(s.sql).toContain('sd.org_id');
      const placeholder = /WHERE sd\.id = \$(\d+)::uuid/.exec(s.sql);
      expect(placeholder).not.toBeNull();
      expect(s.params[Number(placeholder![1]) - 1]).toBe(ID);
    }
    // The reading date is the receipt time's UTC day.
    expect(statements[2]!.params).toContain('2026-12-03');
    expect(statements[2]!.sql).toContain('GREATEST(');
  });
});
