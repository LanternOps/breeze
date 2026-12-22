/**
 * Printer readings writer (#13018 W01b, spec §5.4).
 *
 * The final phase of SNMP poll ingest: when a poll carries Printer-MIB data, project it into the four printer
 * tables (current printer, current supplies, daily counter, daily supply level). Runs AFTER the raw metric insert
 * and device stamp have committed, in its own DB context, and never throws: a failure is logged and dropped, and
 * the next poll writes the same rows again.
 *
 * Every statement is an idempotent upsert of the form `INSERT … SELECT … FROM snmp_devices sd WHERE sd.id = $1`,
 * so `org_id` always comes from the enrollment row and a missing enrollment writes nothing (the one DELETE, the supply
 * slot eviction, is keyed the same way through `snmp_devices sd`). Raw values are stored
 * (negative RFC 3805 sentinels included); decoding happens at read time.
 */
import { sql, type SQL } from 'drizzle-orm';
import {
  decodePrinterPoll,
  PRINTER_OIDS,
  PRINTER_THRESHOLDS,
  type DecodedPrinterPoll,
  type DecodedSupply,
} from '@breeze/shared';
import { db, withSystemDbAccessContextIsolated } from '../db';
import { safeErrorMessage } from './aiModels/safeDbError';

/** A shaped poll metric row. `SnmpMetricInsertRow` in jobs/snmpWorker.ts is structurally one. */
export type PollMetricRow = { oid: string; baseOid: string; instance: string; value: string | null; error: string | null };

const PRINTER_BASE_OIDS: ReadonlySet<string> = new Set(Object.values(PRINTER_OIDS));
const SIGNAL_BASE_OIDS: ReadonlySet<string> = new Set([PRINTER_OIDS.suppliesLevel, PRINTER_OIDS.lifeCount]);

/**
 * Pure: the printer readings in a poll, or null when it holds none (a switch or UPS poll). Error rows are
 * dropped. A non-printer poll costs one pass over the rows and allocates nothing.
 */
export function extractPrinterPoll(rows: readonly PollMetricRow[]): DecodedPrinterPoll | null {
  if (!rows.some((r) => r.error === null && r.value !== null && SIGNAL_BASE_OIDS.has(r.baseOid))) return null;
  const printerRows = rows
    .filter((r) => r.error === null && PRINTER_BASE_OIDS.has(r.baseOid))
    .map((r) => ({ baseOid: r.baseOid, instance: r.instance, value: r.value }));
  return decodePrinterPoll(printerRows);
}

// Column ranges. A value a column cannot hold would abort the statement (and with it every printer write for
// this enrollment, on every poll), so an out-of-range number is stored as NULL. The MIB types (Integer32,
// Counter32) never exceed these; only a misbehaving agent does.
const INT4_MIN = -2147483648;
const INT4_MAX = 2147483647;
const INT2_MIN = -32768;
const INT2_MAX = 32767;

function inRange(n: number | null, min: number, max: number): number | null {
  return n !== null && Number.isSafeInteger(n) && n >= min && n <= max ? n : null;
}

/**
 * One supply per instance (last wins), sorted by instance. ON CONFLICT DO UPDATE cannot touch one row twice in
 * a statement, and a fixed order means two concurrent writers for one enrollment take row locks in the same order.
 */
function normalizeSupplies(supplies: readonly DecodedSupply[]): DecodedSupply[] {
  const byInstance = new Map<string, DecodedSupply>();
  for (const s of supplies) byInstance.set(s.instance, s);
  return [...byInstance.values()].sort((a, b) => (a.instance < b.instance ? -1 : a.instance > b.instance ? 1 : 0));
}

const MAX_SUPPLY_SLOTS = PRINTER_THRESHOLDS.maxSupplySlots;
const SLOT_EVICT_AFTER_DAYS = PRINTER_THRESHOLDS.slotEvictAfterDays;

/**
 * Caller holds a system DB context. Four idempotent upserts and one slot eviction (two upserts when the poll has
 * no supplies).
 *
 * Supply slots are capped at `maxSupplySlots` per enrollment: an SNMP responder can report new supply instances on
 * every poll, and nothing else retires a slot. An existing slot always updates; a new one is admitted only while the
 * enrollment is under the cap, after slots unseen for `slotEvictAfterDays` are evicted to make room. The count is
 * exact under concurrent writers for one enrollment because statement 1 locks the enrollment's `network_printers`
 * row (ON CONFLICT DO UPDATE locks the conflicting row even when its WHERE skips the update), so a second writer
 * waits there until the first commits and then counts the first one's slots.
 */
export async function writePrinterReadings(input: {
  snmpDeviceId: string;
  observedAt: Date;
  poll: DecodedPrinterPoll;
}): Promise<void> {
  const { snmpDeviceId, poll } = input;
  const observedAt = input.observedAt.toISOString();
  const readingDate = observedAt.slice(0, 10);
  const lifeCount = inRange(poll.lifeCount, 0, Number.MAX_SAFE_INTEGER);
  const supplies = normalizeSupplies(poll.supplies).slice(0, MAX_SUPPLY_SLOTS);

  // 1. Current printer. Last value wins; a poll that lacks a field keeps the stored one. Skipped (no row
  //    rewrite) when the stored row is newer, or when nothing changed and it was written within the hour.
  await db.execute(sql`
    INSERT INTO network_printers (snmp_device_id, org_id, serial_number, life_count, life_count_instance,
                                  detected_error_state, first_reading_at, observed_at)
    SELECT sd.id, sd.org_id, ${poll.serialNumber}::varchar, ${lifeCount}::bigint, ${poll.lifeCountInstance}::varchar,
           ${poll.detectedErrorState}::varchar, ${observedAt}::timestamptz, ${observedAt}::timestamptz
      FROM snmp_devices sd WHERE sd.id = ${snmpDeviceId}::uuid
    ON CONFLICT (snmp_device_id) DO UPDATE SET
      serial_number = COALESCE(EXCLUDED.serial_number, network_printers.serial_number),
      life_count = COALESCE(EXCLUDED.life_count, network_printers.life_count),
      life_count_instance = COALESCE(EXCLUDED.life_count_instance, network_printers.life_count_instance),
      detected_error_state = COALESCE(EXCLUDED.detected_error_state, network_printers.detected_error_state),
      observed_at = EXCLUDED.observed_at
    WHERE EXCLUDED.observed_at >= network_printers.observed_at
      AND ( (network_printers.serial_number, network_printers.life_count, network_printers.life_count_instance,
             network_printers.detected_error_state)
            IS DISTINCT FROM
            (COALESCE(EXCLUDED.serial_number, network_printers.serial_number),
             COALESCE(EXCLUDED.life_count, network_printers.life_count),
             COALESCE(EXCLUDED.life_count_instance, network_printers.life_count_instance),
             COALESCE(EXCLUDED.detected_error_state, network_printers.detected_error_state))
         OR network_printers.observed_at < EXCLUDED.observed_at - interval '1 hour' )`);

  // 2a. Slot eviction, only when this poll's new instances would take the enrollment over the cap: drop the slots
  //     not observed for `slotEvictAfterDays` before this poll. A slot this poll reports is never evicted.
  if (supplies.length > 0) {
    const pollInstances = sql.join(supplies.map((s) => sql`(${s.instance}::varchar)`), sql`, `);
    await db.execute(sql`
      DELETE FROM network_printer_supplies s
       WHERE (s.snmp_device_id, s.org_id) IN (SELECT sd.id, sd.org_id FROM snmp_devices sd WHERE sd.id = ${snmpDeviceId}::uuid)
         AND s.observed_at < ${observedAt}::timestamptz - make_interval(days => ${SLOT_EVICT_AFTER_DAYS}::int)
         AND s.supply_instance NOT IN (SELECT p.supply_instance FROM (VALUES ${pollInstances}) AS p (supply_instance))
         AND (SELECT count(*) FROM network_printer_supplies c WHERE c.snmp_device_id = s.snmp_device_id)
             + (SELECT count(*) FROM (VALUES ${pollInstances}) AS p (supply_instance)
                 WHERE NOT EXISTS (SELECT 1 FROM network_printer_supplies c
                                    WHERE c.snmp_device_id = s.snmp_device_id AND c.supply_instance = p.supply_instance))
             > ${MAX_SUPPLY_SLOTS}::int`);
  }

  // 2b. Current supplies, one multi-row statement. Level is last value wins (NULL included); capacity, type,
  //     description and colorant arrive on the slow cadence only, so a poll without them keeps the stored ones.
  //     An instance with a slot always upserts; new instances are admitted, lowest instance first (the same
  //     code-unit order as normalizeSupplies, hence COLLATE "C"), only into the room left under the cap.
  if (supplies.length > 0) {
    const values = sql.join(
      supplies.map((s) => sql`(${s.instance}::varchar, ${inRange(s.supplyType, INT2_MIN, INT2_MAX)}::smallint,
        ${s.description}::varchar, ${s.colorant}::varchar, ${inRange(s.level, INT4_MIN, INT4_MAX)}::integer,
        ${inRange(s.maxCapacity, INT4_MIN, INT4_MAX)}::integer)`),
      sql`, `,
    );
    await db.execute(sql`
      INSERT INTO network_printer_supplies (snmp_device_id, org_id, supply_instance, supply_type, description,
                                            colorant, level, max_capacity, first_seen_at, observed_at)
      SELECT sd.id, sd.org_id, v.supply_instance, v.supply_type, v.description, v.colorant, v.level, v.max_capacity,
             ${observedAt}::timestamptz, ${observedAt}::timestamptz
        FROM snmp_devices sd
        CROSS JOIN LATERAL (
          SELECT p.*, e.supply_instance IS NOT NULL AS has_slot,
                 row_number() OVER (PARTITION BY e.supply_instance IS NULL ORDER BY p.supply_instance COLLATE "C") AS new_rank
            FROM (VALUES ${values}) AS p (supply_instance, supply_type, description, colorant, level, max_capacity)
            LEFT JOIN network_printer_supplies e ON e.snmp_device_id = sd.id AND e.supply_instance = p.supply_instance
        ) AS v
       WHERE sd.id = ${snmpDeviceId}::uuid
         AND ( v.has_slot
            OR v.new_rank <= ${MAX_SUPPLY_SLOTS}::int
                             - (SELECT count(*) FROM network_printer_supplies c WHERE c.snmp_device_id = sd.id) )
      ON CONFLICT (snmp_device_id, supply_instance) DO UPDATE SET
        level = EXCLUDED.level,
        max_capacity = COALESCE(EXCLUDED.max_capacity, network_printer_supplies.max_capacity),
        supply_type = COALESCE(EXCLUDED.supply_type, network_printer_supplies.supply_type),
        description = COALESCE(EXCLUDED.description, network_printer_supplies.description),
        colorant = COALESCE(EXCLUDED.colorant, network_printer_supplies.colorant),
        observed_at = EXCLUDED.observed_at
      WHERE EXCLUDED.observed_at >= network_printer_supplies.observed_at
        AND ( (network_printer_supplies.level, network_printer_supplies.max_capacity,
               network_printer_supplies.supply_type, network_printer_supplies.description,
               network_printer_supplies.colorant)
              IS DISTINCT FROM
              (EXCLUDED.level,
               COALESCE(EXCLUDED.max_capacity, network_printer_supplies.max_capacity),
               COALESCE(EXCLUDED.supply_type, network_printer_supplies.supply_type),
               COALESCE(EXCLUDED.description, network_printer_supplies.description),
               COALESCE(EXCLUDED.colorant, network_printer_supplies.colorant))
           OR network_printer_supplies.observed_at < EXCLUDED.observed_at - interval '1 hour' )`);
  }

  // 3. Daily counter. GREATEST is order-independent and idempotent: a late or replayed result cannot move the
  //    day's count backwards, and a transient 0 is not a reset. GREATEST ignores NULL, so a poll with no count
  //    keeps the stored one.
  await db.execute(sql`
    INSERT INTO network_printer_daily_readings (snmp_device_id, org_id, reading_date, life_count, serial_number)
    SELECT sd.id, sd.org_id, ${readingDate}::date, ${lifeCount}::bigint, ${poll.serialNumber}::varchar
      FROM snmp_devices sd WHERE sd.id = ${snmpDeviceId}::uuid
    ON CONFLICT (snmp_device_id, reading_date) DO UPDATE SET
      life_count = GREATEST(network_printer_daily_readings.life_count, EXCLUDED.life_count),
      serial_number = COALESCE(EXCLUDED.serial_number, network_printer_daily_readings.serial_number)
    WHERE (network_printer_daily_readings.life_count, network_printer_daily_readings.serial_number)
          IS DISTINCT FROM
          (GREATEST(network_printer_daily_readings.life_count, EXCLUDED.life_count),
           COALESCE(EXCLUDED.serial_number, network_printer_daily_readings.serial_number))`);

  // 4. Daily supply levels, one multi-row statement. Last value of the day wins. Only for instances that hold a
  //    slot after 2a and 2b, so the history table is bounded by the same cap.
  if (supplies.length > 0) {
    const values = sql.join(
      supplies.map((s) => sql`(${s.instance}::varchar, ${inRange(s.level, INT4_MIN, INT4_MAX)}::integer,
        ${inRange(s.maxCapacity, INT4_MIN, INT4_MAX)}::integer)`),
      sql`, `,
    );
    await db.execute(sql`
      INSERT INTO network_printer_supply_daily_readings (snmp_device_id, org_id, supply_instance, reading_date,
                                                         level, max_capacity)
      SELECT sd.id, sd.org_id, v.supply_instance, ${readingDate}::date, v.level, v.max_capacity
        FROM snmp_devices sd
        CROSS JOIN (VALUES ${values}) AS v (supply_instance, level, max_capacity)
       WHERE sd.id = ${snmpDeviceId}::uuid
         AND EXISTS (SELECT 1 FROM network_printer_supplies s
                      WHERE s.snmp_device_id = sd.id AND s.supply_instance = v.supply_instance)
      ON CONFLICT (snmp_device_id, supply_instance, reading_date) DO UPDATE SET
        level = EXCLUDED.level,
        max_capacity = COALESCE(EXCLUDED.max_capacity, network_printer_supply_daily_readings.max_capacity)
      WHERE (network_printer_supply_daily_readings.level, network_printer_supply_daily_readings.max_capacity)
            IS DISTINCT FROM
            (EXCLUDED.level,
             COALESCE(EXCLUDED.max_capacity, network_printer_supply_daily_readings.max_capacity))`);
  }
}

/**
 * Never throws. Opens its own context only when the poll has printer data.
 *
 * The catch sits OUTSIDE `withSystemDbAccessContextIsolated`: with no context held (the SNMP worker) that is a
 * system context of its own; with one held it is a savepoint, so a failed statement never reaches the caller's
 * transaction (docs/agents/tenancy-rls.md, #11203 / #11225).
 */
export async function recordPrinterPoll(input: {
  snmpDeviceId: string;
  /** Only for the failure log (spec 5.4 names org and enrollment); the writes resolve nothing from it. */
  orgId?: string;
  observedAt: Date;
  rows: readonly PollMetricRow[];
}): Promise<'skipped' | 'written' | 'failed'> {
  const { snmpDeviceId, orgId, observedAt } = input;
  try {
    const poll = extractPrinterPoll(input.rows);
    if (!poll) return 'skipped';
    await withSystemDbAccessContextIsolated(() => writePrinterReadings({ snmpDeviceId, observedAt, poll }));
    return 'written';
  } catch (err) {
    console.error('[PrinterReadings] write failed', { snmpDeviceId, orgId, error: safeErrorMessage(err) });
    return 'failed';
  }
}
