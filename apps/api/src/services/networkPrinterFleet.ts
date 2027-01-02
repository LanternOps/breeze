/**
 * Printer supplies fleet and usage read model (#13018 W02, spec §6 and §7).
 *
 * Runs in the CALLER's db access context: every statement here is an ordinary
 * read on the request's connection, in sequence. No system-context escalation.
 * One savepoint: the supply history, whose read may run into the time limit.
 *
 * Tenancy: RLS is the backstop, not the filter. Every statement carries the
 * caller's org predicate (`scope.orgCondition`, plus equality on `scope.orgId`
 * when one is selected) on EACH table's own org column, so a partner-wide read
 * never leaves the planner to discover the tenant boundary from the policy. The
 * site restriction is applied through `discovered_assets.site_id` whenever the
 * caller is restricted, whether or not a `siteId` filter was sent.
 */
import { and, asc, eq, exists, gt, gte, inArray, isNull, lte, ne, or, sql, type SQL } from 'drizzle-orm';
import type { PgColumn } from 'drizzle-orm/pg-core';
import {
  PRINTER_THRESHOLDS,
  buildPageSeries,
  decodeErrorState,
  derivePrinterState,
  detectReplacements,
  estimateRunOutOfRun,
  findWebPages,
  isRetiredSupply,
  pagesInWindow,
  supplyKind,
  supplyLabel,
  supplyLevelState,
  supplyPercent,
  supplyTypeName,
  type DailyCountRow,
  type PageSeries,
  type PrinterFleetResponse,
  type PrinterFleetRow,
  type PrinterFleetSummary,
  type PrinterSupplyView,
  type PrinterUsageOrg,
  type PrinterUsageResponse,
  type PrinterUsageRow,
} from '@breeze/shared';
import { db, withDbTransactionIfHeld } from '../db';
import { isStatementTimeoutError } from '../db/requestStatementTimeout';
import {
  discoveredAssets,
  networkPrinterDailyReadings,
  networkPrinters,
  networkPrinterSupplies,
  networkPrinterSupplyDailyReadings,
  organizations,
  sites,
  snmpDevices,
} from '../db/schema';
import { deriveDeviceCollectionStatus } from './snmpCollectionState';

export const PRINTER_FLEET_MAX_ROWS = 2000;
/** Most daily history rows the usage report loads from either daily table. */
export const PRINTER_MAX_HISTORY_ROWS = 500_000;
/**
 * Most daily supply rows the fleet's estimates are computed over, in the database (16 supplies on each of 2000
 * printers for 31 days). The request itself loads one row per supply.
 */
export const PRINTER_MAX_SUPPLY_HISTORY_ROWS = 1_000_000;

/**
 * The usage range needs more daily counter rows than one request may load. Page totals are never served partial,
 * so the route answers 400 and asks the caller to narrow the scope or the dates.
 */
export class PrinterUsageRangeTooLargeError extends Error {
  constructor(message = 'printer usage range exceeds the history row cap') {
    super(message);
    this.name = 'PrinterUsageRangeTooLargeError';
  }
}

export type PrinterReadScope = {
  orgCondition: (column: PgColumn) => SQL | undefined;
  orgId: string | null;
  siteId: string | null;
  allowedSiteIds: string[] | undefined;
};

const DAY_MS = 86_400_000;
/** Count history read for "pages 30 d": the 30-day window plus a baseline lookback before it. */
const FLEET_COUNT_LOOKBACK_DAYS = 65;

// ---------------------------------------------------------------------------
// Scope predicates
// ---------------------------------------------------------------------------

/**
 * The caller's org reach on one table's org column. Fails closed: a scope that
 * yields no org predicate at all (system scope with no org selected) would scan
 * every tenant, and the routes reject it before calling here.
 */
function orgPredicates(scope: PrinterReadScope, column: PgColumn): SQL[] {
  const out: SQL[] = [];
  const condition = scope.orgCondition(column);
  if (condition) out.push(condition);
  if (scope.orgId) out.push(eq(column, scope.orgId));
  if (out.length === 0) throw new Error('printer read requires an org scope');
  return out;
}

/** Site narrowing through the asset. Both apply when both are present; an empty allow-list matches nothing. */
function sitePredicates(scope: PrinterReadScope): SQL[] {
  const out: SQL[] = [];
  if (scope.siteId) out.push(eq(discoveredAssets.siteId, scope.siteId));
  if (scope.allowedSiteIds) {
    out.push(scope.allowedSiteIds.length > 0 ? inArray(discoveredAssets.siteId, scope.allowedSiteIds) : sql`false`);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Date helpers (UTC YYYY-MM-DD)
// ---------------------------------------------------------------------------

function isoDay(value: Date | string): string {
  return typeof value === 'string' ? value.slice(0, 10) : value.toISOString().slice(0, 10);
}

function addDays(date: string, days: number): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);
}

function daysInclusive(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS) + 1;
}

function toIso(value: Date | string | null): string | null {
  if (value === null) return null;
  const ms = value instanceof Date ? value.getTime() : Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

function assetName(a: { label: string | null; hostname: string | null; ipAddress: string | null; id: string }): string {
  return a.label ?? a.hostname ?? a.ipAddress ?? a.id;
}

const ASSET_NAME_SQL = sql`coalesce(${discoveredAssets.label}, ${discoveredAssets.hostname}, host(${discoveredAssets.ipAddress}))`;

type Enrollment = {
  id: string;
  assetId: string | null;
  orgId: string;
  isActive: boolean;
  lastStatus: string | null;
  lastPolled: Date | null;
  createdAt: Date;
};

/** Active before switched-off, then newest (same rule as GET /monitoring/assets/:id). */
function canonicalEnrollment(rows: Enrollment[]): Enrollment | null {
  if (rows.length === 0) return null;
  return [...rows].sort((a, b) => {
    if (a.isActive !== b.isActive) return a.isActive ? -1 : 1;
    return b.createdAt.getTime() - a.createdAt.getTime();
  })[0]!;
}

/**
 * The current supply rows of these enrollments ranked per enrollment, most recently observed first. Callers keep
 * `slotRank <= maxSupplySlots`, so a table that holds more rows for one enrollment (a responder that churns supply
 * instances) still yields a bounded read. The org predicate rides on the supplies table's own org column.
 */
function rankedSupplySlots(scope: PrinterReadScope, enrollmentIds: string[]) {
  return db
    .select({
      snmpDeviceId: networkPrinterSupplies.snmpDeviceId,
      supplyInstance: networkPrinterSupplies.supplyInstance,
      supplyType: networkPrinterSupplies.supplyType,
      description: networkPrinterSupplies.description,
      colorant: networkPrinterSupplies.colorant,
      level: networkPrinterSupplies.level,
      maxCapacity: networkPrinterSupplies.maxCapacity,
      observedAt: networkPrinterSupplies.observedAt,
      slotRank: sql<number>`row_number() over (partition by ${networkPrinterSupplies.snmpDeviceId}
        order by ${networkPrinterSupplies.observedAt} desc, ${networkPrinterSupplies.supplyInstance} asc)`.as('slot_rank'),
    })
    .from(networkPrinterSupplies)
    .where(and(
      inArray(networkPrinterSupplies.snmpDeviceId, enrollmentIds),
      ...orgPredicates(scope, networkPrinterSupplies.orgId),
    ))
    .as('supply_slots');
}

function groupBy<T, K>(rows: readonly T[], key: (row: T) => K): Map<K, T[]> {
  const map = new Map<K, T[]>();
  for (const row of rows) {
    const k = key(row);
    const list = map.get(k);
    if (list) list.push(row);
    else map.set(k, [row]);
  }
  return map;
}

/**
 * One row per supply with readings: its last replacement in the estimate window, and the run of numeric readings
 * since then. Null when the history has more than `maxRows` daily rows: a partial one would give some printers
 * estimates and silently not others. The percent and the replacement rise are those of `supplyPercent` and `detectReplacements`; the
 * integration test holds the two together.
 */
async function readSupplyRuns(scope: PrinterReadScope, enrollmentIds: string[], today: string, maxRows: number) {
  const daily = networkPrinterSupplyDailyReadings;
  const slots = rankedSupplySlots(scope, enrollmentIds);
  const days = db
    .select({
      snmpDeviceId: daily.snmpDeviceId,
      supplyInstance: daily.supplyInstance,
      readingDate: daily.readingDate,
      percent: sql<number>`least(100, greatest(0,
        floor(${daily.level}::float8 / ${daily.maxCapacity}::float8 * 100 + 0.5)))`.as('percent'),
    })
    .from(daily)
    .innerJoin(slots, and(eq(slots.snmpDeviceId, daily.snmpDeviceId), eq(slots.supplyInstance, daily.supplyInstance)))
    .where(and(
      lte(slots.slotRank, PRINTER_THRESHOLDS.maxSupplySlots),
      inArray(daily.snmpDeviceId, enrollmentIds),
      gte(daily.readingDate, addDays(today, -PRINTER_THRESHOLDS.estimateWindowDays)),
      lte(daily.readingDate, today),
      gte(daily.level, 0),
      gt(daily.maxCapacity, 0),
      ...orgPredicates(scope, daily.orgId),
    ))
    .limit(maxRows + 1)
    .as('supply_days');
  const points = db
    .select({
      snmpDeviceId: days.snmpDeviceId,
      supplyInstance: days.supplyInstance,
      readingDate: days.readingDate,
      percent: days.percent,
      rise: sql<number | null>`${days.percent} - lag(${days.percent}) over (partition by ${days.snmpDeviceId},
        ${days.supplyInstance} order by ${days.readingDate})`.as('rise'),
      rowsRead: sql<number>`count(*) over ()`.as('rows_read'),
    })
    .from(days)
    .as('supply_points');
  const runs = db
    .select({
      snmpDeviceId: points.snmpDeviceId,
      supplyInstance: points.supplyInstance,
      readingDate: points.readingDate,
      percent: points.percent,
      rowsRead: points.rowsRead,
      replacedOn: sql<string | null>`max(${points.readingDate})
        filter (where ${points.rise} >= ${PRINTER_THRESHOLDS.replacementRisePoints})
        over (partition by ${points.snmpDeviceId}, ${points.supplyInstance})`.as('replaced_on'),
    })
    .from(points)
    .as('supply_runs');
  const rows = await db
    .select({
      snmpDeviceId: runs.snmpDeviceId,
      supplyInstance: runs.supplyInstance,
      replacedOn: sql<string | null>`max(${runs.replacedOn})::text`,
      points: sql<number>`count(*)::int`,
      rowsRead: sql<number>`max(${runs.rowsRead})::int`,
      firstOn: sql<string>`min(${runs.readingDate})::text`,
      lastOn: sql<string>`max(${runs.readingDate})::text`,
      firstPercent: sql<number>`(array_agg(${runs.percent} order by ${runs.readingDate} asc))[1]`.mapWith(Number),
      lastPercent: sql<number>`(array_agg(${runs.percent} order by ${runs.readingDate} desc))[1]`.mapWith(Number),
    })
    .from(runs)
    .where(or(isNull(runs.replacedOn), gte(runs.readingDate, runs.replacedOn)))
    .groupBy(runs.snmpDeviceId, runs.supplyInstance);
  return rows.length > 0 && rows[0]!.rowsRead > maxRows ? null : rows;
}

// ---------------------------------------------------------------------------
// Fleet
// ---------------------------------------------------------------------------

export async function loadPrinterFleet(
  scope: PrinterReadScope,
  opts: { now?: Date; maxRows?: number; maxHistoryRows?: number } = {},
): Promise<PrinterFleetResponse> {
  const now = opts.now ?? new Date();
  const maxRows = opts.maxRows ?? PRINTER_FLEET_MAX_ROWS;
  const maxHistoryRows = opts.maxHistoryRows ?? PRINTER_MAX_SUPPLY_HISTORY_ROWS;
  const today = isoDay(now);

  // 1. Assets: typed printer and not dismissed, or with an enrollment that returned printer data.
  const hasPrinterData = exists(
    db.select({ one: sql`1` })
      .from(networkPrinters)
      .innerJoin(snmpDevices, and(
        eq(snmpDevices.id, networkPrinters.snmpDeviceId),
        eq(snmpDevices.orgId, networkPrinters.orgId),
      ))
      .where(and(
        eq(snmpDevices.assetId, discoveredAssets.id),
        eq(networkPrinters.orgId, discoveredAssets.orgId),
        ...orgPredicates(scope, networkPrinters.orgId),
        ...orgPredicates(scope, snmpDevices.orgId),
      )),
  );
  const assetRows = await db
    .select({
      id: discoveredAssets.id,
      orgId: discoveredAssets.orgId,
      orgName: organizations.name,
      siteId: discoveredAssets.siteId,
      siteName: sites.name,
      label: discoveredAssets.label,
      hostname: discoveredAssets.hostname,
      ipAddress: discoveredAssets.ipAddress,
      manufacturer: discoveredAssets.manufacturer,
      model: discoveredAssets.model,
      openPorts: discoveredAssets.openPorts,
    })
    .from(discoveredAssets)
    .innerJoin(organizations, eq(organizations.id, discoveredAssets.orgId))
    .leftJoin(sites, eq(sites.id, discoveredAssets.siteId))
    .where(and(
      ...orgPredicates(scope, discoveredAssets.orgId),
      ...sitePredicates(scope),
      or(
        and(eq(discoveredAssets.assetType, 'printer'), ne(discoveredAssets.approvalStatus, 'dismissed')),
        hasPrinterData,
      ),
    ))
    .orderBy(asc(organizations.name), asc(ASSET_NAME_SQL), asc(discoveredAssets.id))
    .limit(maxRows + 1);

  const truncated = assetRows.length > maxRows;
  const assets = assetRows.slice(0, maxRows);
  const assetIds = assets.map((a) => a.id);
  const assetOrg = new Map(assets.map((a) => [a.id, a.orgId]));

  // 2. Enrollments for those assets; the canonical one per asset.
  const enrollments: Enrollment[] = assetIds.length === 0 ? [] : (await db
    .select({
      id: snmpDevices.id,
      assetId: snmpDevices.assetId,
      orgId: snmpDevices.orgId,
      isActive: snmpDevices.isActive,
      lastStatus: snmpDevices.lastStatus,
      lastPolled: snmpDevices.lastPolled,
      createdAt: snmpDevices.createdAt,
    })
    .from(snmpDevices)
    .where(and(inArray(snmpDevices.assetId, assetIds), ...orgPredicates(scope, snmpDevices.orgId))))
    // An enrollment counts for an asset only within the asset's own org.
    .filter((e) => e.assetId !== null && assetOrg.get(e.assetId) === e.orgId);
  const enrollmentsByAsset = groupBy(enrollments, (e) => e.assetId!);
  const canonicalByAsset = new Map<string, Enrollment>();
  for (const [assetId, rows] of enrollmentsByAsset) {
    const canonical = canonicalEnrollment(rows);
    if (canonical) canonicalByAsset.set(assetId, canonical);
  }
  const canonicalIds = [...canonicalByAsset.values()].map((e) => e.id);
  const allEnrollmentIds = enrollments.map((e) => e.id);

  // 3. Current printer and supply rows for the canonical enrollments.
  const printerRows = canonicalIds.length === 0 ? [] : await db
    .select()
    .from(networkPrinters)
    .where(and(inArray(networkPrinters.snmpDeviceId, canonicalIds), ...orgPredicates(scope, networkPrinters.orgId)));
  const printerByEnrollment = new Map(printerRows.map((p) => [p.snmpDeviceId, p]));

  //    At most `maxSupplySlots` supplies per enrollment, enforced in SQL (most recently observed first).
  const slots = rankedSupplySlots(scope, canonicalIds);
  const supplyRows = canonicalIds.length === 0 ? [] : await db
    .select({
      snmpDeviceId: slots.snmpDeviceId,
      supplyInstance: slots.supplyInstance,
      supplyType: slots.supplyType,
      description: slots.description,
      colorant: slots.colorant,
      level: slots.level,
      maxCapacity: slots.maxCapacity,
      observedAt: slots.observedAt,
    })
    .from(slots)
    .where(lte(slots.slotRank, PRINTER_THRESHOLDS.maxSupplySlots))
    .orderBy(asc(slots.supplyInstance));
  const currentSupplies = supplyRows.filter((s) => {
    const printer = printerByEnrollment.get(s.snmpDeviceId);
    return !printer || !isRetiredSupply(s.observedAt, printer.observedAt);
  });

  // 4. Supply history over the estimate window, for the slots read above only. Without it no supply gets an
  //    estimate or a replacement date.
  const supplyRuns = canonicalIds.length === 0 ? [] : await withDbTransactionIfHeld(
    () => readSupplyRuns(scope, canonicalIds, today, maxHistoryRows),
  ).catch((err: unknown) => {
    // Cancelled by the time limit: the printers still stand, without estimates.
    if (isStatementTimeoutError(err)) return null;
    throw err;
  });
  const supplyHistoryTruncated = supplyRuns === null;
  const runBySupply = new Map((supplyRuns ?? []).map((r) => [`${r.snmpDeviceId}\u0000${r.supplyInstance}`, r]));

  // 5. Pages over the last 30 days, per ASSET, from every enrollment's daily counts. Computed here,
  //    before supplies are attached, so a printer's page total is never multiplied by its cartridges.
  const countFrom = addDays(today, -FLEET_COUNT_LOOKBACK_DAYS);
  const countRows = allEnrollmentIds.length === 0 ? [] : await db
    .select({
      snmpDeviceId: networkPrinterDailyReadings.snmpDeviceId,
      readingDate: networkPrinterDailyReadings.readingDate,
      lifeCount: networkPrinterDailyReadings.lifeCount,
      serialNumber: networkPrinterDailyReadings.serialNumber,
    })
    .from(networkPrinterDailyReadings)
    .where(and(
      inArray(networkPrinterDailyReadings.snmpDeviceId, allEnrollmentIds),
      gte(networkPrinterDailyReadings.readingDate, countFrom),
      lte(networkPrinterDailyReadings.readingDate, today),
      ...orgPredicates(scope, networkPrinterDailyReadings.orgId),
    ));
  const assetOfEnrollment = new Map(enrollments.map((e) => [e.id, e.assetId!]));
  const countsByAsset = groupBy(countRows, (r) => assetOfEnrollment.get(r.snmpDeviceId)!);
  const pagesWindowFrom = addDays(today, -29);
  const pagesByAsset = new Map<string, { pages30d: number | null; partial: boolean }>();
  for (const assetId of assetIds) {
    const rows: DailyCountRow[] = (countsByAsset.get(assetId) ?? []).map((r) => ({
      date: isoDay(r.readingDate), lifeCount: r.lifeCount, serialNumber: r.serialNumber,
    }));
    const series = buildPageSeries(rows);
    if (series.length === 0) {
      pagesByAsset.set(assetId, { pages30d: null, partial: false });
      continue;
    }
    let pages = 0;
    let partial = false;
    for (const s of series) {
      const result = pagesInWindow(s, pagesWindowFrom, today);
      pages += result.pages;
      partial ||= result.partial;
    }
    pagesByAsset.set(assetId, { pages30d: pages, partial });
  }

  // 6. Per printer.
  const suppliesByEnrollment = groupBy(currentSupplies, (s) => s.snmpDeviceId);
  const printers: PrinterFleetRow[] = assets.map((a) => {
    const canonical = canonicalByAsset.get(a.id) ?? null;
    const printer = canonical ? printerByEnrollment.get(canonical.id) ?? null : null;
    const supplies: PrinterSupplyView[] = (canonical ? suppliesByEnrollment.get(canonical.id) ?? [] : []).map((s) => {
      const levelState = supplyLevelState(s.level, s.maxCapacity);
      const run = runBySupply.get(`${s.snmpDeviceId}\u0000${s.supplyInstance}`);
      // A sentinel supply never gets a run-out estimate (spec §6.1), and no supply does past the history cap.
      const estimate = levelState === 'numeric' && run ? estimateRunOutOfRun(run) : null;
      return {
        instance: s.supplyInstance,
        label: supplyLabel({
          instance: s.supplyInstance, supplyType: s.supplyType, description: s.description, colorant: s.colorant,
        }),
        colorant: s.colorant,
        type: supplyTypeName(s.supplyType),
        kind: supplyKind(s.supplyType),
        percent: supplyPercent(s.level, s.maxCapacity),
        levelState,
        runsOutInDays: estimate?.days ?? null,
        runsOutCapped: estimate?.capped ?? false,
        estimateBasis: estimate
          ? { fromPercent: estimate.fromPercent, toPercent: estimate.toPercent, spanDays: estimate.spanDays }
          : null,
        lastReplacedOn: run?.replacedOn ?? null,
      };
    });
    const errors = decodeErrorState(printer?.detectedErrorState ?? null);
    const { state, reason } = derivePrinterState({
      hasEnrollment: canonical !== null,
      hasPrinterData: printer !== null,
      collectionStatus: canonical ? deriveDeviceCollectionStatus(canonical) : null,
      supplies,
      errors,
    });
    const pages = pagesByAsset.get(a.id) ?? { pages30d: null, partial: false };
    return {
      assetId: a.id,
      name: assetName(a),
      orgId: a.orgId,
      orgName: a.orgName,
      siteId: a.siteId,
      siteName: a.siteName ?? null,
      ipAddress: a.ipAddress ?? null,
      manufacturer: a.manufacturer,
      model: a.model,
      serialNumber: printer?.serialNumber ?? null,
      state,
      stateReason: reason,
      lastPolledAt: toIso(canonical?.lastPolled ?? null),
      lifeCount: printer?.lifeCount ?? null,
      pages30d: pages.pages30d,
      pages30dPartial: pages.partial,
      errors,
      supplies,
      webPages: findWebPages(a.openPorts),
    };
  });

  // 7. Summary.
  const summary: PrinterFleetSummary = { monitored: 0, low: 0, critical: 0, runsOutSoon: 0, notReporting: 0, notMonitored: 0 };
  for (const p of printers) {
    if (p.state !== 'not_monitored') summary.monitored += 1;
    if (p.state === 'low') summary.low += 1;
    if (p.state === 'critical') summary.critical += 1;
    if (p.state === 'not_reporting') summary.notReporting += 1;
    if (p.state === 'not_monitored') summary.notMonitored += 1;
    if (p.supplies.some((s) => s.runsOutInDays !== null && s.runsOutInDays <= PRINTER_THRESHOLDS.soonDays)) {
      summary.runsOutSoon += 1;
    }
  }

  return { generatedAt: now.toISOString(), truncated, supplyHistoryTruncated, summary, printers };
}

// ---------------------------------------------------------------------------
// Usage
// ---------------------------------------------------------------------------

export async function loadPrinterUsage(
  scope: PrinterReadScope,
  range: { from: string; to: string },
  opts: { maxRows?: number; maxHistoryRows?: number } = {},
): Promise<PrinterUsageResponse> {
  const maxRows = opts.maxRows ?? PRINTER_FLEET_MAX_ROWS;
  const maxHistoryRows = opts.maxHistoryRows ?? PRINTER_MAX_HISTORY_ROWS;
  const { from, to } = range;
  const rangeOut = { from, to, days: daysInclusive(from, to) };

  // 1. Daily counts from the baseline lookback to the end of the range, for enrollments whose asset is in scope.
  //    Switched-off enrollments are included: the read is driven by readings, not by current monitoring.
  const countFrom = addDays(from, -PRINTER_THRESHOLDS.baselineLookbackDays);
  const countRows = await db
    .select({
      snmpDeviceId: networkPrinterDailyReadings.snmpDeviceId,
      assetId: discoveredAssets.id,
      readingDate: networkPrinterDailyReadings.readingDate,
      lifeCount: networkPrinterDailyReadings.lifeCount,
      serialNumber: networkPrinterDailyReadings.serialNumber,
    })
    .from(networkPrinterDailyReadings)
    .innerJoin(snmpDevices, and(
      eq(snmpDevices.id, networkPrinterDailyReadings.snmpDeviceId),
      eq(snmpDevices.orgId, networkPrinterDailyReadings.orgId),
    ))
    .innerJoin(discoveredAssets, and(
      eq(discoveredAssets.id, snmpDevices.assetId),
      eq(discoveredAssets.orgId, snmpDevices.orgId),
    ))
    .where(and(
      gte(networkPrinterDailyReadings.readingDate, countFrom),
      lte(networkPrinterDailyReadings.readingDate, to),
      ...orgPredicates(scope, networkPrinterDailyReadings.orgId),
      ...orgPredicates(scope, snmpDevices.orgId),
      ...orgPredicates(scope, discoveredAssets.orgId),
      ...sitePredicates(scope),
    ))
    .limit(maxHistoryRows + 1);
  // Page totals are never served partial: past the cap the caller must narrow the scope or the dates.
  if (countRows.length > maxHistoryRows) throw new PrinterUsageRangeTooLargeError();

  // 2. One row per series with readings inside the range.
  type Pending = { assetId: string; series: PageSeries; result: ReturnType<typeof pagesInWindow> };
  const pending: Pending[] = [];
  const enrollmentSerial = new Map<string, { date: string; serial: string | null }>();
  for (const [assetId, rows] of groupBy(countRows, (r) => r.assetId)) {
    const daily: DailyCountRow[] = rows.map((r) => ({
      date: isoDay(r.readingDate), lifeCount: r.lifeCount, serialNumber: r.serialNumber,
    }));
    for (const series of buildPageSeries(daily)) {
      const result = pagesInWindow(series, from, to);
      if (result.daysCovered === 0) continue;
      pending.push({ assetId, series, result });
    }
    // The serial each enrollment reported last, to file its replacements under the right series.
    for (const r of rows) {
      const date = isoDay(r.readingDate);
      const prev = enrollmentSerial.get(r.snmpDeviceId);
      if (!prev || date >= prev.date) enrollmentSerial.set(r.snmpDeviceId, { date, serial: r.serialNumber });
    }
  }

  const inPlayAssetSet = new Set(pending.map((p) => p.assetId));
  const inPlayAssets = [...inPlayAssetSet];
  const inPlayEnrollments = [...new Set(
    countRows.filter((r) => inPlayAssetSet.has(r.assetId)).map((r) => r.snmpDeviceId),
  )];
  const assetOfEnrollment = new Map(countRows.map((r) => [r.snmpDeviceId, r.assetId]));

  // Asset, org and site names for the rows.
  const assetMeta = inPlayAssets.length === 0 ? [] : await db
    .select({
      id: discoveredAssets.id,
      orgId: discoveredAssets.orgId,
      orgName: organizations.name,
      siteName: sites.name,
      label: discoveredAssets.label,
      hostname: discoveredAssets.hostname,
      ipAddress: discoveredAssets.ipAddress,
    })
    .from(discoveredAssets)
    .innerJoin(organizations, eq(organizations.id, discoveredAssets.orgId))
    .leftJoin(sites, eq(sites.id, discoveredAssets.siteId))
    .where(and(
      inArray(discoveredAssets.id, inPlayAssets),
      ...orgPredicates(scope, discoveredAssets.orgId),
      ...sitePredicates(scope),
    ));
  const metaById = new Map(assetMeta.map((m) => [m.id, m]));

  // 3. Replacements inside the range, from supply readings starting one day before it. Labels come from the
  //    enrollment's current slots, at most `maxSupplySlots` of them (as in the fleet read). Past the history cap no
  //    row gets replacements, rather than some rows getting them.
  const replacedByAsset = new Map<string, Array<{ serial: string | null; label: string; on: string }>>();
  let replacementsTruncated = false;
  if (inPlayEnrollments.length > 0) {
    const slots = rankedSupplySlots(scope, inPlayEnrollments);
    const supplyRows = await db
      .select({
        snmpDeviceId: slots.snmpDeviceId,
        supplyInstance: slots.supplyInstance,
        supplyType: slots.supplyType,
        description: slots.description,
        colorant: slots.colorant,
      })
      .from(slots)
      .where(lte(slots.slotRank, PRINTER_THRESHOLDS.maxSupplySlots));
    const labelOf = new Map(supplyRows.map((s) => [
      `${s.snmpDeviceId}\u0000${s.supplyInstance}`,
      supplyLabel({ instance: s.supplyInstance, supplyType: s.supplyType, description: s.description, colorant: s.colorant }),
    ]));

    const levelRows = await db
      .select({
        snmpDeviceId: networkPrinterSupplyDailyReadings.snmpDeviceId,
        supplyInstance: networkPrinterSupplyDailyReadings.supplyInstance,
        readingDate: networkPrinterSupplyDailyReadings.readingDate,
        level: networkPrinterSupplyDailyReadings.level,
        maxCapacity: networkPrinterSupplyDailyReadings.maxCapacity,
      })
      .from(networkPrinterSupplyDailyReadings)
      .where(and(
        inArray(networkPrinterSupplyDailyReadings.snmpDeviceId, inPlayEnrollments),
        gte(networkPrinterSupplyDailyReadings.readingDate, addDays(from, -1)),
        lte(networkPrinterSupplyDailyReadings.readingDate, to),
        ...orgPredicates(scope, networkPrinterSupplyDailyReadings.orgId),
      ))
      .limit(maxHistoryRows + 1);
    replacementsTruncated = levelRows.length > maxHistoryRows;
    for (const [key, rows] of groupBy(replacementsTruncated ? [] : levelRows, (r) => `${r.snmpDeviceId}\u0000${r.supplyInstance}`)) {
      const first = rows[0]!;
      const points = rows.map((r) => ({ date: isoDay(r.readingDate), percent: supplyPercent(r.level, r.maxCapacity) }));
      const dates = detectReplacements(points).filter((d) => d >= from && d <= to);
      if (dates.length === 0) continue;
      const assetId = assetOfEnrollment.get(first.snmpDeviceId);
      if (!assetId) continue;
      const label = labelOf.get(key)
        ?? supplyLabel({ instance: first.supplyInstance, supplyType: null, description: null, colorant: null });
      const serial = enrollmentSerial.get(first.snmpDeviceId)?.serial ?? null;
      const list = replacedByAsset.get(assetId) ?? [];
      for (const on of dates) list.push({ serial, label, on });
      replacedByAsset.set(assetId, list);
    }
  }

  // Build rows. Replacements go to the asset's series with the enrollment's serial, else its first series;
  // the same replacement seen by two enrollments of one printer is reported once.
  const rows: Array<PrinterUsageRow & { orgId: string; orgName: string }> = [];
  const pendingByAsset = groupBy(pending, (p) => p.assetId);
  for (const [assetId, list] of pendingByAsset) {
    const meta = metaById.get(assetId);
    if (!meta) continue;
    const replaced = replacedByAsset.get(assetId) ?? [];
    const placed = list.map(() => new Map<string, { label: string; on: string }>());
    for (const r of replaced) {
      const index = list.findIndex((p) => p.series.serialNumber === r.serial);
      placed[index >= 0 ? index : 0]!.set(`${r.label}\u0000${r.on}`, { label: r.label, on: r.on });
    }
    list.forEach((p, i) => {
      const { result } = p;
      rows.push({
        orgId: meta.orgId,
        orgName: meta.orgName,
        assetId,
        name: assetName(meta),
        siteName: meta.siteName ?? null,
        serialNumber: p.series.serialNumber,
        startCount: result.startCount,
        endCount: result.endCount,
        pages: result.pages,
        // Over the elapsed days, not the days that have a reading: a gap in readings must not inflate the rate.
        pagesPerDay: result.partial ? null : Math.round(result.pages / Math.max(1, result.spanDays)),
        daysCovered: result.daysCovered,
        partial: result.partial,
        firstReadingOn: result.firstReadingOn,
        breaks: result.breaks,
        replaced: [...placed[i]!.values()].sort((x, y) => (x.on < y.on ? -1 : x.on > y.on ? 1 : x.label.localeCompare(y.label))),
      });
    });
  }

  // 4. Group by org, ordered by org name then printer name; cap the rows.
  rows.sort((a, b) => a.orgName.localeCompare(b.orgName)
    || a.orgId.localeCompare(b.orgId)
    || a.name.localeCompare(b.name)
    || a.assetId.localeCompare(b.assetId)
    || (a.serialNumber ?? '').localeCompare(b.serialNumber ?? ''));
  const truncated = rows.length > maxRows || replacementsTruncated;
  const kept = rows.slice(0, maxRows);

  const orgs: PrinterUsageOrg[] = [];
  for (const row of kept) {
    const { orgId, orgName, ...printer } = row;
    let org = orgs[orgs.length - 1];
    if (!org || org.orgId !== orgId) {
      org = { orgId, orgName, totalPages: 0, printerCount: 0, replacements: 0, printers: [] };
      orgs.push(org);
    }
    org.printers.push(printer);
    org.totalPages += printer.pages;
    org.replacements += printer.replaced.length;
  }
  for (const org of orgs) org.printerCount = new Set(org.printers.map((p) => p.assetId)).size;

  return { range: rangeOut, truncated, orgs };
}
