// Pure RFC 3805 / HOST-RESOURCES-MIB decoding for the printer Health card.
// Kept out of the component so every table below is unit-testable against a
// real device's `collection` payload without rendering anything.
//
// The OIDs and names match the shipped built-in "Generic Printer (RFC 3805)"
// template seed (apps/api/migrations/2026-05-22-snmp-multi-vendor-templates.sql).

import {
  PRINTER_OIDS,
  HR_PRINTER_STATUS,
  HR_DEVICE_STATUS,
  PRINTER_ERROR_BITS,
  decodeErrorState,
  supplyLevelState,
  supplyPercent,
  type SupplyLevelState,
} from '@breeze/shared';
import type { Collection, CollectionOid, CollectionOidInstance, CollectionOidState } from '../types';

export {
  PRINTER_OIDS,
  HR_PRINTER_STATUS,
  HR_DEVICE_STATUS,
  PRINTER_ERROR_BITS,
  decodeErrorState,
};

function oidRows(collection: Collection | null, baseOid: string): CollectionOidInstance[] {
  if (!collection) return [];
  const entry: CollectionOid | undefined = collection.oids.find((o) => o.baseOid === baseOid);
  return entry?.instances ?? [];
}

function byInstance(rows: CollectionOidInstance[]): Map<string, string | null> {
  return new Map(rows.map((row) => [row.instance, row.value]));
}

function toInt(value: string | null | undefined): number | null {
  if (value === null || value === undefined || value.trim() === '') return null;
  const n = Number.parseInt(value, 10);
  return Number.isFinite(n) ? n : null;
}

export type ReadingFreshness = { state: CollectionOidState; observedAt: string | null };

function readingFreshness(collection: Collection | null, baseOid: string): ReadingFreshness | null {
  const entry = collection?.oids.find((oid) => oid.baseOid === baseOid);
  return entry ? { state: entry.state, observedAt: entry.observedAt } : null;
}

export type SupplyReading = ReadingFreshness & {
  instance: string;
  description: string | null;
  colorant: string | null;
  level: number | null;
  maxCapacity: number | null;
  percent: number | null;
  unknown: boolean;
  /** 'ok' is RFC 3805's "some remaining" (-3): a real statement with no number. */
  levelState: SupplyLevelState;
};

/**
 * One reading per supply, joined across the four supply OIDs BY INSTANCE
 * INDEX. Position-based joining breaks the moment a walk returns supplies out
 * of order or skips an index, which real printers do.
 */
export function groupSupplies(collection: Collection | null): SupplyReading[] {
  const levels = oidRows(collection, PRINTER_OIDS.suppliesLevel);
  if (levels.length === 0) return [];

  const descriptions = byInstance(oidRows(collection, PRINTER_OIDS.suppliesDescription));
  const capacities = byInstance(oidRows(collection, PRINTER_OIDS.suppliesMaxCapacity));
  const colorants = byInstance(oidRows(collection, PRINTER_OIDS.colorantValue));

  return levels.map((row) => {
    const level = toInt(row.value);
    const maxCapacity = toInt(capacities.get(row.instance) ?? null);
    // Negative sentinels and non-positive capacities mean "no number to draw".
    const levelState = supplyLevelState(level, maxCapacity);
    const unknown = levelState !== 'numeric';
    // A percentage depends on both the level and capacity; a stale input
    // makes the combined reading stale even if the other walk is current.
    const sources = [PRINTER_OIDS.suppliesLevel, PRINTER_OIDS.suppliesMaxCapacity,
      PRINTER_OIDS.suppliesDescription, PRINTER_OIDS.colorantValue]
      .map((oid) => collection?.oids.find((entry) => entry.baseOid === oid && entry.instances.some((instance) => instance.instance === row.instance)))
      .filter((entry): entry is CollectionOid => Boolean(entry));
    const staleSources = sources.filter((entry) => entry.state === 'stale');
    const source = (staleSources.length ? staleSources : sources)
      .reduce((oldest, entry) => !oldest || (entry.observedAt && (!oldest.observedAt || entry.observedAt < oldest.observedAt)) ? entry : oldest, undefined as CollectionOid | undefined);
    return {
      state: source?.state ?? 'unknown',
      observedAt: source?.observedAt ?? null,
      instance: row.instance,
      description: descriptions.get(row.instance) ?? null,
      colorant: colorants.get(row.instance) ?? null,
      level,
      maxCapacity,
      percent: supplyPercent(level, maxCapacity),
      unknown,
      levelState,
    };
  });
}

export function lowestSupply(collection: Collection | null): SupplyReading | null {
  const known = groupSupplies(collection).filter((s) => s.percent !== null);
  if (known.length === 0) return null;
  return known.reduce((lowest, s) => (s.percent! < lowest.percent! ? s : lowest));
}

export function readPageCount(collection: Collection | null): { instanceOid: string; value: number } | null {
  const rows = oidRows(collection, PRINTER_OIDS.lifeCount);
  for (const row of rows) {
    const value = toInt(row.value);
    if (value !== null && value >= 0) return { instanceOid: row.oid, value };
  }
  return null;
}

export function readStatusWords(collection: Collection | null): {
  printerStatus: string | null;
  deviceStatus: string | null;
  errors: string[];
  freshness: {
    printerStatus: ReadingFreshness | null;
    deviceStatus: ReadingFreshness | null;
    errors: ReadingFreshness | null;
  };
} {
  const printerRow = oidRows(collection, PRINTER_OIDS.printerStatus)[0];
  const deviceRow = oidRows(collection, PRINTER_OIDS.deviceStatus)[0];
  const errorRow = oidRows(collection, PRINTER_OIDS.detectedErrorState)[0];
  const printerValue = toInt(printerRow?.value);
  const deviceValue = toInt(deviceRow?.value);
  return {
    printerStatus: printerValue === null ? null : (HR_PRINTER_STATUS[printerValue] ?? null),
    deviceStatus: deviceValue === null ? null : (HR_DEVICE_STATUS[deviceValue] ?? null),
    errors: decodeErrorState(errorRow?.value ?? null),
    freshness: {
      printerStatus: readingFreshness(collection, PRINTER_OIDS.printerStatus),
      deviceStatus: readingFreshness(collection, PRINTER_OIDS.deviceStatus),
      errors: readingFreshness(collection, PRINTER_OIDS.detectedErrorState),
    },
  };
}

/** `points` are already reset-aware deltas (`/metrics?delta=1`, bucket=1d), oldest first. */
export function summariseDeltas(points: Array<[string, number]>): {
  yesterday: number | null;
  lastWeek: number | null;
} {
  if (points.length === 0) return { yesterday: null, lastWeek: null };
  // Pages are whole. The API differences bucket maxima, so these are integers
  // already; rounding keeps an older API's averaged buckets off the card.
  const yesterday = Math.round(points[points.length - 1][1]);
  // Claiming a week from fewer than seven buckets would under-report it as a
  // fact rather than a partial window, so it stays null.
  const lastWeek = points.length >= 7
    ? Math.round(points.slice(-7).reduce((sum, [, value]) => sum + value, 0))
    : null;
  return { yesterday, lastWeek };
}
