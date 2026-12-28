/**
 * #13018 W01b — printer readings written at SNMP poll ingest, on real Postgres.
 *
 * `processPollResults` gains a final phase after the raw insert and device stamp commit: a poll that carries
 * Printer-MIB data upserts the four printer tables in its own system context. The properties below need a live
 * database: the upsert guards (GREATEST, COALESCE, the observed_at and one-hour checks), the org taken from
 * snmp_devices, concurrent writers for one enrollment, and a failed printer write that must not take the raw
 * poll with it (a real trigger failure, not a mock).
 */
import './setup';

import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PRINTER_OIDS } from '@breeze/shared';

vi.mock('bullmq', () => ({
  Queue: class {},
  Worker: class { close = vi.fn(); on = vi.fn(); },
  Job: class {},
}));
vi.mock('../../services/redis', () => ({
  getBullMQConnection: vi.fn(() => ({ host: 'localhost', port: 6379 })),
}));
vi.mock('../../jobs/workerObservability', () => ({ attachWorkerObservability: vi.fn() }));

import { snmpDevices } from '../../db/schema';
import { __testables, type SnmpMetricResult } from '../../jobs/snmpWorker';
import { recordPrinterPoll } from '../../services/networkPrinterReadings';
import { clearStatementFaults, failWritesOn } from './caughtQueryFaults';
import { createOrganization, createPartner } from './db-utils';
import { getTestDb } from './setup';

const { processPollResults } = __testables;

const T = (iso: string) => new Date(iso);

let orgId: string;
let snmpDeviceId: string;

type PollSpec = {
  levels: Record<string, number>;
  capacities: Record<string, number>;
  descriptions?: Record<string, string>;
  lifeCount?: number;
  serial?: string;
  at?: string;
};

function metric(baseOid: string, instance: string, value: string | number, at: string): SnmpMetricResult {
  return { oid: `${baseOid}.${instance}`, baseOid, instance, name: baseOid, value, timestamp: at };
}

function printerPoll({ levels, capacities, descriptions = {}, lifeCount, serial, at = '2026-12-03T10:00:00.000Z' }: PollSpec): SnmpMetricResult[] {
  const out: SnmpMetricResult[] = [];
  for (const [i, v] of Object.entries(levels)) out.push(metric(PRINTER_OIDS.suppliesLevel, i, v, at));
  for (const [i, v] of Object.entries(capacities)) out.push(metric(PRINTER_OIDS.suppliesMaxCapacity, i, v, at));
  for (const [i, v] of Object.entries(descriptions)) out.push(metric(PRINTER_OIDS.suppliesDescription, i, v, at));
  if (lifeCount !== undefined) out.push(metric(PRINTER_OIDS.lifeCount, '1.1', lifeCount, at));
  if (serial !== undefined) out.push(metric(PRINTER_OIDS.serialNumber, '1', serial, at));
  return out;
}

const switchPoll = (): SnmpMetricResult[] => [
  metric('1.3.6.1.2.1.2.2.1.10', '1', 4096, '2026-12-03T10:00:00.000Z'),
  metric('1.3.6.1.2.1.2.2.1.16', '1', 8192, '2026-12-03T10:00:00.000Z'),
];

// Each result answers the poll the device is waiting on, as the poll worker
// records it when it sends one.
async function run(metrics: SnmpMetricResult[], receivedAt: Date) {
  const pollId = `snmp-${snmpDeviceId}-${randomUUID()}`;
  await (getTestDb() as any).execute(sql`UPDATE snmp_devices SET pending_poll_id = ${pollId} WHERE id = ${snmpDeviceId}`);
  return processPollResults({ type: 'process-poll-results', deviceId: snmpDeviceId, pollId, protocol: 2, metrics }, receivedAt);
}

function printerRows(metrics: SnmpMetricResult[]) {
  return metrics.map((m) => ({ oid: m.oid, baseOid: m.baseOid!, instance: m.instance!, value: String(m.value), error: null }));
}

const KEY_COLUMN: Record<string, string> = { snmp_devices: 'id', snmp_metrics: 'device_id' };

async function rowsOf(table: string, extra = ''): Promise<Record<string, unknown>[]> {
  const key = KEY_COLUMN[table] ?? 'snmp_device_id';
  const result = await getTestDb().execute(
    sql`SELECT * FROM ${sql.raw(table)} WHERE ${sql.raw(key)} = ${snmpDeviceId}::uuid ${sql.raw(extra)}`,
  );
  return [...(result as unknown as Record<string, unknown>[])];
}

async function one(table: string): Promise<Record<string, unknown>> {
  const rows = await rowsOf(table);
  expect(rows).toHaveLength(1);
  return rows[0]!;
}

async function count(table: string): Promise<number> {
  return (await rowsOf(table)).length;
}

/** observed_at as minute-precision UTC ISO, independent of the session time zone and the driver's parser. */
async function observedAt(table: 'network_printers' | 'network_printer_supplies'): Promise<string> {
  const result = await getTestDb().execute(sql`
    SELECT to_char(observed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI') AS at
      FROM ${sql.raw(table)} WHERE snmp_device_id = ${snmpDeviceId}::uuid`);
  const rows = [...(result as unknown as Array<{ at: string }>)];
  expect(rows).toHaveLength(1);
  return rows[0]!.at;
}

beforeEach(async () => {
  vi.clearAllMocks();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const [snmp] = await (getTestDb() as any).insert(snmpDevices).values({
    orgId: org.id,
    name: 'Synthetic printer',
    ipAddress: '192.0.2.40',
    snmpVersion: 'v2c',
    community: 'synthetic-encrypted-community',
    isActive: true,
  }).returning();
  orgId = org.id as string;
  snmpDeviceId = snmp.id as string;
});

afterEach(async () => {
  await clearStatementFaults();
  vi.restoreAllMocks();
});

describe('printer readings at SNMP poll ingest (#13018 W01b)', () => {
  it('a printer poll writes current and daily rows in the enrollment org', async () => {
    await run(printerPoll({ levels: { '1.1': 400 }, capacities: { '1.1': 1000 },
      descriptions: { '1.1': 'Black Toner' }, lifeCount: 187434, serial: 'VNB3K12345' }), T('2026-12-03T10:00:00Z'));
    expect(await one('network_printers')).toMatchObject({ org_id: orgId, serial_number: 'VNB3K12345', life_count: '187434' });
    expect(await one('network_printer_supplies')).toMatchObject({ org_id: orgId, supply_instance: '1.1', level: 400, max_capacity: 1000, description: 'Black Toner' });
    expect(await one('network_printer_daily_readings')).toMatchObject({ org_id: orgId, reading_date: '2026-12-03', life_count: '187434' });
    expect(await one('network_printer_supply_daily_readings')).toMatchObject({ org_id: orgId, reading_date: '2026-12-03', level: 400 });
  });

  it('a fast poll keeps the description', async () => {
    await run(printerPoll({ levels: { '1.1': 400 }, capacities: { '1.1': 1000 }, descriptions: { '1.1': 'Black Toner' } }),
      T('2026-12-03T10:00:00Z'));
    await run(printerPoll({ levels: { '1.1': 390 }, capacities: {} }), T('2026-12-03T10:05:00Z'));
    expect(await one('network_printer_supplies')).toMatchObject({ level: 390, max_capacity: 1000, description: 'Black Toner' });
    expect(await one('network_printer_supply_daily_readings')).toMatchObject({ level: 390, max_capacity: 1000 });
  });

  it('the daily counter never moves backwards and ignores a transient zero', async () => {
    await run(printerPoll({ levels: { '1.1': 400 }, capacities: {}, lifeCount: 1000 }), T('2026-12-03T10:00:00Z'));
    await run(printerPoll({ levels: { '1.1': 400 }, capacities: {}, lifeCount: 0 }), T('2026-12-03T10:05:00Z'));
    await run(printerPoll({ levels: { '1.1': 400 }, capacities: {}, lifeCount: 990 }), T('2026-12-03T10:10:00Z'));
    expect(await one('network_printer_daily_readings')).toMatchObject({ reading_date: '2026-12-03', life_count: '1000' });
    expect(await one('network_printers')).toMatchObject({ life_count: '990' });
  });

  it('stores a Counter32 at its maximum exactly', async () => {
    await run(printerPoll({ levels: { '1.1': 400 }, capacities: {}, lifeCount: 4294967295 }), T('2026-12-03T10:00:00Z'));
    expect(await one('network_printers')).toMatchObject({ life_count: '4294967295' });
    expect(await one('network_printer_daily_readings')).toMatchObject({ life_count: '4294967295' });
  });

  it('an agent timestamp a year ahead does not move the reading date', async () => {
    await run(printerPoll({ levels: { '1.1': 400 }, capacities: { '1.1': 1000 }, lifeCount: 5000, at: '2027-12-03T10:00:00.000Z' }),
      T('2026-12-03T10:00:00Z'));
    expect(await one('network_printer_daily_readings')).toMatchObject({ reading_date: '2026-12-03' });
    expect(await one('network_printer_supply_daily_readings')).toMatchObject({ reading_date: '2026-12-03' });
    expect(await observedAt('network_printers')).toBe('2026-12-03T10:00');
  });

  it('a result received after midnight UTC opens a new daily row', async () => {
    await run(printerPoll({ levels: { '1.1': 400 }, capacities: {}, lifeCount: 1000 }), T('2026-12-03T23:59:00Z'));
    await run(printerPoll({ levels: { '1.1': 399 }, capacities: {}, lifeCount: 1001 }), T('2026-12-04T00:01:00Z'));
    const daily = await rowsOf('network_printer_daily_readings', 'ORDER BY reading_date');
    expect(daily.map((r) => [r.reading_date, r.life_count])).toEqual([['2026-12-03', '1000'], ['2026-12-04', '1001']]);
    const supplyDaily = await rowsOf('network_printer_supply_daily_readings', 'ORDER BY reading_date');
    expect(supplyDaily.map((r) => [r.reading_date, r.level])).toEqual([['2026-12-03', 400], ['2026-12-04', 399]]);
  });

  it('an older result does not overwrite a newer level', async () => {
    await run(printerPoll({ levels: { '1.1': 300 }, capacities: {} }), T('2026-12-03T10:10:00Z'));
    await run(printerPoll({ levels: { '1.1': 400 }, capacities: {} }), T('2026-12-03T10:00:00Z'));
    expect(await one('network_printer_supplies')).toMatchObject({ level: 300 });
    expect(await observedAt('network_printer_supplies')).toBe('2026-12-03T10:10');
  });

  it('unchanged values inside the hour do not rewrite the row', async () => {
    const poll = () => printerPoll({ levels: { '1.1': 400 }, capacities: { '1.1': 1000 }, lifeCount: 1000, serial: 'S1' });
    await run(poll(), T('2026-12-03T10:00:00Z'));
    await run(poll(), T('2026-12-03T10:05:00Z'));
    expect(await observedAt('network_printers')).toBe('2026-12-03T10:00');
    expect(await observedAt('network_printer_supplies')).toBe('2026-12-03T10:00');
    await run(poll(), T('2026-12-03T11:01:00Z'));
    expect(await observedAt('network_printers')).toBe('2026-12-03T11:01');
    expect(await observedAt('network_printer_supplies')).toBe('2026-12-03T11:01');
  });

  it('a switch poll writes nothing', async () => {
    await expect(run(switchPoll(), T('2026-12-03T10:00:00Z'))).resolves.toEqual({ metricsWritten: 2 });
    expect(await count('snmp_metrics')).toBe(2);
    for (const table of ['network_printers', 'network_printer_supplies', 'network_printer_daily_readings',
      'network_printer_supply_daily_readings']) {
      expect(await count(table)).toBe(0);
    }
  });

  it('two concurrent printer writes for one enrollment at the same moment both succeed', async () => {
    const errors = vi.spyOn(console, 'error');
    const pollA = printerPoll({ levels: { '1.1': 400, '1.2': 80 }, capacities: { '1.1': 1000, '1.2': 100 }, lifeCount: 1000 });
    const pollB = printerPoll({ levels: { '1.2': 79, '1.1': 399 }, capacities: { '1.2': 100, '1.1': 1000 }, lifeCount: 1001 });
    // run() replaces the only pending poll ID. The worker must refuse a superseded result
    // (snmpPendingPoll.integration.test.ts). Race the two writes after that check instead,
    // each in the independent system context recordPrinterPoll opens for the worker.
    const results = await Promise.all([pollA, pollB].map((metrics) => recordPrinterPoll({
      snmpDeviceId, orgId, observedAt: T('2026-12-03T10:00:00Z'), rows: printerRows(metrics),
    })));
    expect(results).toEqual(['written', 'written']);
    expect(await count('network_printers')).toBe(1);
    expect(await count('network_printer_daily_readings')).toBe(1);
    expect(await count('network_printer_supplies')).toBe(2);
    expect(await count('network_printer_supply_daily_readings')).toBe(2);
    expect(await one('network_printer_daily_readings')).toMatchObject({ life_count: '1001' });
    expect(errors).not.toHaveBeenCalledWith('[PrinterReadings] write failed', expect.anything());
  });

  it('writes nothing when the enrollment is gone', async () => {
    const goneId = randomUUID();
    const rows = printerRows(printerPoll({ levels: { '1.1': 400 }, capacities: { '1.1': 1000 }, lifeCount: 1000 }));
    await expect(recordPrinterPoll({ snmpDeviceId: goneId, observedAt: T('2026-12-03T10:00:00Z'), rows })).resolves.toBe('written');
    for (const table of ['network_printers', 'network_printer_supplies', 'network_printer_daily_readings',
      'network_printer_supply_daily_readings']) {
      const result = await getTestDb().execute(
        sql`SELECT count(*)::int AS n FROM ${sql.raw(table)} WHERE snmp_device_id = ${goneId}::uuid`);
      expect([...(result as unknown as Array<{ n: number }>)][0]!.n).toBe(0);
    }
  });

  describe('supply slot cap (security review on #13109)', () => {
    // Instances `1.<n>` for n in [from, to]; level is the instance number so an update is visible.
    const levelsFor = (from: number, to: number, level?: number) =>
      Object.fromEntries(Array.from({ length: to - from + 1 }, (_, i) => [`1.${from + i}`, level ?? from + i]));

    const instances = async (table: string) =>
      (await rowsOf(table)).map((r) => r.supply_instance as string).sort();

    it('polls reporting 100 distinct instances leave 64 slots, still update an existing one, and daily rows only for slots', async () => {
      await run(printerPoll({ levels: levelsFor(1, 50), capacities: {} }), T('2026-12-03T10:00:00Z'));
      await run(printerPoll({ levels: levelsFor(51, 100), capacities: {} }), T('2026-12-03T10:05:00Z'));
      expect(await count('network_printer_supplies')).toBe(64);

      const slots = await instances('network_printer_supplies');
      expect(await instances('network_printer_supply_daily_readings')).toEqual(slots);

      // A later poll still updates an existing slot's level.
      await run(printerPoll({ levels: { '1.1': 7 }, capacities: {} }), T('2026-12-03T10:10:00Z'));
      const [slot] = await rowsOf('network_printer_supplies', `AND supply_instance = '1.1'`);
      expect(slot).toMatchObject({ level: 7 });
      expect(await count('network_printer_supplies')).toBe(64);
    });

    it('evicts slots unseen for 30 days when new instances would exceed the cap, and admits the new ones', async () => {
      // 64 slots: 1.1..1.10 last observed 31 days ago, 1.11..1.64 observed now.
      await run(printerPoll({ levels: levelsFor(1, 10), capacities: {} }), T('2026-11-02T10:00:00Z'));
      await run(printerPoll({ levels: levelsFor(11, 64), capacities: {} }), T('2026-12-03T10:00:00Z'));
      expect(await count('network_printer_supplies')).toBe(64);

      await run(printerPoll({ levels: levelsFor(101, 105), capacities: {} }), T('2026-12-03T10:05:00Z'));
      const slots = await instances('network_printer_supplies');
      expect(slots.length).toBeLessThanOrEqual(64);
      for (let n = 101; n <= 105; n++) expect(slots).toContain(`1.${n}`);
      for (let n = 1; n <= 10; n++) expect(slots).not.toContain(`1.${n}`);
      for (let n = 11; n <= 64; n++) expect(slots).toContain(`1.${n}`);
    });

    it('admits nothing new while every slot is fresh', async () => {
      await run(printerPoll({ levels: levelsFor(1, 64), capacities: {} }), T('2026-12-03T10:00:00Z'));
      await run(printerPoll({ levels: levelsFor(101, 105), capacities: {} }), T('2026-12-03T10:05:00Z'));
      const slots = await instances('network_printer_supplies');
      expect(slots).toHaveLength(64);
      expect(slots).not.toContain('1.101');
      expect(await instances('network_printer_supply_daily_readings')).toEqual(slots);
    });

    it('a single poll with 70 new instances on an empty enrollment leaves exactly 64 slots', async () => {
      await run(printerPoll({ levels: levelsFor(1, 70), capacities: {} }), T('2026-12-03T10:00:00Z'));
      expect(await count('network_printer_supplies')).toBe(64);
      expect(await count('network_printer_supply_daily_readings')).toBe(64);
    });
  });

  it('a failing printer write keeps the raw metrics and the device stamp', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    await failWritesOn('network_printers');
    await expect(run(printerPoll({ levels: { '1.1': 400 }, capacities: { '1.1': 1000 } }), T('2026-12-03T10:00:00Z')))
      .resolves.toEqual({ metricsWritten: 2 });
    expect(await count('snmp_metrics')).toBe(2);
    expect((await one('snmp_devices')).last_status).toBe('online');
    expect(await count('network_printers')).toBe(0);
    // The whole printer phase rolls back together: no supply rows without their printer.
    expect(await count('network_printer_supplies')).toBe(0);
    expect(errors).toHaveBeenCalledWith('[PrinterReadings] write failed', expect.objectContaining({ snmpDeviceId }));
  });
});
