/**
 * Canonical shape of the Hardware Lifecycle report's `summary` snapshot.
 * Single-sourced (API produces with `satisfies`, the shared PDF renderer and
 * the web preview consume) and persisted in report_runs.result, so every
 * field is optional — a legacy snapshot must still render. Mirrors
 * postureReport.ts / executiveSummaryReport.ts.
 *
 * Nulls are load-bearing: a device with no purchase date and no active
 * warranty is `replacement: 'unknown'` and `replaceBy: null` — never "new",
 * never "overdue". The report must not claim what it cannot prove (the
 * never-scanned ≠ verified-clean discipline from managementPostureReport).
 */

/** Replacement band, derived ONLY from the replace-by date. */
export type ReplacementStatus = 'supported' | 'due_soon' | 'replace' | 'unknown';

/**
 * OS support status. Conservative on purpose: anything we cannot positively
 * identify is `unclassified`, never `ended`. `na` marks a device with no OS
 * (network/print hardware, manual assets) — it is "other equipment", not a
 * computer, and replacement timelines do not apply.
 */
export type OsSupportStatus = 'supported' | 'ending' | 'ended' | 'unclassified' | 'na';

export type HardwareLifecycleDeviceRow = {
  /** Agent device id or manual asset id. */
  id: string;
  kind: 'device' | 'manual_asset';
  /** What the customer calls it: display name, else hostname, else asset name. */
  name: string;
  hostname?: string | null;
  /** Last signed-in person, cleaned of domain noise; null for servers,
   *  manual assets and service accounts. The customer-facing identity. */
  user?: string | null;
  /** Servers plan on their own replace-age and sit in their own section. */
  deviceKind?: 'workstation' | 'server';
  site?: string | null;
  manufacturer?: string | null;
  model?: string | null;
  serialNumber?: string | null;
  /** Cleaned for non-technical readers ("Windows 11 Pro", "macOS 26.3"). */
  os: string;
  osSupport: OsSupportStatus;
  /** YYYY-MM-DD or null. */
  purchaseDate: string | null;
  purchaseDateSource: 'manual' | 'vendor' | null;
  /** YYYY-MM-DD or null. Active-coverage end only matters when > today. */
  warrantyEndDate: string | null;
  /**
   * True when the most recent warranty vendor lookup errored (network,
   * expired API key, quota) rather than genuinely finding no coverage — the
   * two collapse to the same `warrantyEndDate: null` otherwise, so a fleet
   * whose sync has been failing for weeks would show "Replace now" with no
   * caveat (#5764). Absent on legacy snapshots predating this field.
   */
  warrantyLookupFailed?: boolean;
  /** Years since purchase, one decimal; null when purchase date is unknown. */
  ageYears: number | null;
  /** YYYY-MM-DD or null when neither date gives a defensible answer. */
  replaceBy: string | null;
  replacement: ReplacementStatus;
  /** True when active warranty coverage is what sets replaceBy. */
  warrantyExtended: boolean;
  /** Share of the purchase→replaceBy runway already used, 0..1; null without both dates. */
  lifeUsed: number | null;
};

export type HardwareLifecycleOtherRow = {
  id: string;
  kind: 'device' | 'manual_asset';
  name: string;
  manufacturer?: string | null;
  model?: string | null;
  serialNumber?: string | null;
  /** Device role / asset type, for the "network and print hardware" phrasing. */
  category?: string | null;
};

export type HardwareLifecycleSummary = {
  org?: { id?: string; name?: string };
  generatedAt?: string;
  /** The replacement age the bands were computed with (config, default 4). */
  replaceAgeYears?: number;
  /** Servers' replacement age (config, default 5); absent on legacy snapshots. */
  serverReplaceAgeYears?: number;
  computers?: {
    total?: number;
    byReplacement?: Partial<Record<ReplacementStatus, number>>;
    byOsSupport?: Partial<Record<Exclude<OsSupportStatus, 'na'>, number>>;
  };
  otherEquipmentCount?: number;
  /** Computers, most urgent first (earliest replaceBy; no-date rows last). */
  rows?: HardwareLifecycleDeviceRow[];
  other?: HardwareLifecycleOtherRow[];
  /** Plain-English staged plan, derived from the bands. No pricing claims. */
  recommendations?: string[];
  /**
   * Drives filling up, from the stored forecasts (disk space over time,
   * #13090). Absent on every run stored before this section existed: such a
   * run checked nothing, so a renderer draws no Storage section for it at all,
   * never "nothing will fill".
   */
  storage?: HardwareLifecycleStorageSection;
};

/**
 * One drive in the Storage section. Built from the forecast the nightly job
 * stored on `device_volumes`; the report never computes a forecast of its own.
 * Sizes are bytes, days `YYYY-MM-DD` (UTC).
 */
export type HardwareLifecycleStorageRow = {
  volumeId: string;
  deviceId: string;
  deviceName: string;
  site: string | null;
  mountPoint: string;
  /** The drive size the stored forecast used; always > 0. */
  totalBytes: number;
  /** `max(0, total - free)` from the stored sizes. */
  inUseBytes: number;
  /** Bytes a day; always > 0 (every listed drive is filling). */
  paceBytesPerDay: number;
  /** A UTC day; null only for a steady drive that would take more than three years to fill. */
  projectedFullOn: string | null;
  /** Space in use now plus one (three) years of growth at this pace. */
  needBytes1y: number;
  needBytes3y: number;
  /** The forecast leans partly on estimated system-drive history. */
  estimated: boolean;
};

/**
 * Lists, totals and `gatheringCount` leave out every row computed more than 7
 * days before `forecastsComputedFor`. Days count from the run's generated day.
 */
export type HardwareLifecycleStorageSection = {
  /** The newest day a forecast in scope was computed for; null = none yet. */
  forecastsComputedFor: string | null;
  /** Growing, full on or before the report day + 90 (a past date included). */
  within90: HardwareLifecycleStorageRow[];
  /** Growing, full on the report day + 91 to + 180. */
  within180: HardwareLifecycleStorageRow[];
  /**
   * Positive pace and in neither list above: growing drives full more than 180
   * days out, and steady drives that would take more than three years to fill
   * (`projectedFullOn: null`). Fastest pace first.
   */
  fastestGrowers: HardwareLifecycleStorageRow[];
  /** Full counts; each list above may be capped. */
  totals: { within90: number; within180: number; fastestGrowers: number };
  /** Drives still gathering enough history for a forecast. */
  gatheringCount: number;
};
