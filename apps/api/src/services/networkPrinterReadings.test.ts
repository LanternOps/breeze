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
// Statement positions in a printer poll: printers, slot eviction, supplies, daily counter, daily supply levels.
const SUPPLIES = 2;
const SUPPLY_DAILY = 4;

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

  // Five statements since the supply slot cap (#13109 security review): one upsert per table, plus the slot
  // eviction DELETE that runs before the supplies upsert.
  it('writes one statement per table, plus the slot eviction, for a printer poll', async () => {
    await expect(recordPrinterPoll({ snmpDeviceId: ID, observedAt: NOW, rows: PRINTER_ROWS })).resolves.toBe('written');
    expect(isolatedContextMock).toHaveBeenCalledTimes(1);
    expect(executeMock).toHaveBeenCalledTimes(5);

    const statements = executeMock.mock.calls.map(([q]) => dialect.sqlToQuery(q as SQL));
    const tables = statements.map((s) => /(INSERT INTO|DELETE FROM) (\w+)/.exec(s.sql)?.slice(1).join(' '));
    expect(tables).toEqual([
      'INSERT INTO network_printers',
      'DELETE FROM network_printer_supplies',
      'INSERT INTO network_printer_supplies',
      'INSERT INTO network_printer_daily_readings',
      'INSERT INTO network_printer_supply_daily_readings',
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
    expect(statements[3]!.params).toContain('2026-12-03');
    expect(statements[3]!.sql).toContain('GREATEST(');
  });

  // The supplies statement binds [observedAt, observedAt], then six values per supply, then the enrollment id and
  // the slot cap.
  const supplyTuples = (params: unknown[], count: number) => {
    expect(params).toHaveLength(2 + count * 6 + 2);
    return Array.from({ length: count }, (_, i) => params.slice(2 + i * 6, 2 + i * 6 + 6));
  };

  it('stores a value its column cannot hold as NULL instead of aborting every write for the printer', async () => {
    const rows = [
      row(PRINTER_OIDS.suppliesLevel, '1.1', '2147483648'), // int4 max + 1
      row(PRINTER_OIDS.suppliesMaxCapacity, '1.1', '-2147483649'), // int4 min - 1
      row(PRINTER_OIDS.suppliesType, '1.1', '40000'), // smallint max is 32767
    ];
    await expect(recordPrinterPoll({ snmpDeviceId: ID, observedAt: NOW, rows })).resolves.toBe('written');

    const supplies = dialect.sqlToQuery(executeMock.mock.calls[SUPPLIES]![0] as SQL);
    expect(supplies.sql).toContain('INSERT INTO network_printer_supplies');
    // [instance, supplyType, description, colorant, level, maxCapacity]
    expect(supplyTuples(supplies.params, 1)).toEqual([['1.1', null, null, null, null, null]]);
  });

  it('writes one row per supply instance (last value wins), in a fixed instance order', async () => {
    const rows = [
      row(PRINTER_OIDS.suppliesLevel, '1.2', '20'),
      row(PRINTER_OIDS.suppliesLevel, '1.10', '30'),
      row(PRINTER_OIDS.suppliesLevel, '1.1', '10'),
      row(PRINTER_OIDS.suppliesLevel, '1.1', '15'), // a repeated instance must not reach ON CONFLICT twice
    ];
    await expect(recordPrinterPoll({ snmpDeviceId: ID, observedAt: NOW, rows })).resolves.toBe('written');

    const supplies = dialect.sqlToQuery(executeMock.mock.calls[SUPPLIES]![0] as SQL);
    const tuples = supplyTuples(supplies.params, 3);
    expect(tuples.map((t) => t[0])).toEqual(['1.1', '1.10', '1.2']);
    expect(tuples.map((t) => t[4])).toEqual([15, 30, 20]);
  });

  it('keeps at most 64 supplies of one poll, the lowest instances', async () => {
    const rows = Array.from({ length: 70 }, (_, i) => row(PRINTER_OIDS.suppliesLevel, `2.${String(i).padStart(3, '0')}`, '50'));
    await expect(recordPrinterPoll({ snmpDeviceId: ID, observedAt: NOW, rows })).resolves.toBe('written');
    const supplies = dialect.sqlToQuery(executeMock.mock.calls[SUPPLIES]![0] as SQL);
    const tuples = supplyTuples(supplies.params, 64);
    expect(tuples[0]![0]).toBe('2.000');
    expect(tuples[63]![0]).toBe('2.063');
  });

  it('keeps RFC 3805 sentinels raw, and a sentinel-only poll is still a printer poll', async () => {
    const rows = [
      row(PRINTER_OIDS.suppliesLevel, '1.1', '-3'), // "some remaining"
      row(PRINTER_OIDS.suppliesMaxCapacity, '1.1', '-2'), // unknown capacity
    ];
    const poll = extractPrinterPoll(rows);
    expect(poll?.supplies).toEqual([expect.objectContaining({ instance: '1.1', level: -3, maxCapacity: -2 })]);

    await expect(recordPrinterPoll({ snmpDeviceId: ID, observedAt: NOW, rows })).resolves.toBe('written');
    const supplies = dialect.sqlToQuery(executeMock.mock.calls[SUPPLIES]![0] as SQL);
    expect(supplyTuples(supplies.params, 1)[0]!.slice(4)).toEqual([-3, -2]);
    const daily = dialect.sqlToQuery(executeMock.mock.calls[SUPPLY_DAILY]![0] as SQL);
    expect(daily.sql).toContain('INSERT INTO network_printer_supply_daily_readings');
    expect(daily.params).toEqual(expect.arrayContaining([-3, -2]));
  });
});
