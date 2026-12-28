/**
 * The report types the builder makes, and the one place that turns its form
 * into a report's `config`. Save, the live preview and the ad hoc page all send
 * what `buildReportConfig` returns, so a preview cannot differ from its report.
 */
import { omitConfigKeys } from './businessReportConfig';

export const BUILDER_REPORT_TYPES = [
  'device_inventory',
  'alert_summary',
  'software_inventory',
  'compliance',
  'performance',
] as const;

export type BuilderReportType = (typeof BUILDER_REPORT_TYPES)[number];

/** Whether the builder makes this report type. Every other type is created
 *  directly with its own options form (or, for the Executive Summary, none). */
export function reportTypeSurvivesBuilder(type: string | undefined): type is BuilderReportType {
  return (BUILDER_REPORT_TYPES as readonly string[]).includes(type ?? '');
}

export type ReportDateRange = { preset?: string; start?: string; end?: string };

/** Types whose generator reads `config.dateRange`; on the others it does nothing. */
const PERIOD_TYPES: ReadonlySet<string> = new Set(['alert_summary', 'performance']);
export const reportTypeHasPeriod = (type: string): boolean => PERIOD_TYPES.has(type);

/** The period of a new report that has one. */
export const NEW_REPORT_PERIOD: ReportDateRange = { preset: 'last_30_days' };

const ROLLING_PRESETS: readonly unknown[] = ['last_7_days', 'last_30_days', 'last_90_days'];
const dateText = (value: unknown) => (typeof value === 'string' && value !== '' ? value : undefined);

/**
 * A stored `config.dateRange` as the generators read it (`resolveReportDateRange`):
 * a date wins over a preset, and whatever names neither covers all time, which
 * is null here. Other writers store that as null or as a preset of their own,
 * and `PUT /reports/:id` refuses both.
 */
export function readDateRange(raw: unknown): ReportDateRange | null {
  if (!isRecord(raw)) return null;
  const [start, end] = [dateText(raw.start), dateText(raw.end)];
  const rolling = ROLLING_PRESETS.includes(raw.preset);
  if (!start && !end) return rolling ? { preset: raw.preset as string } : null;
  return {
    ...(rolling || raw.preset === 'custom' ? { preset: raw.preset as string } : {}),
    ...(start ? { start } : {}),
    ...(end ? { end } : {}),
  };
}

/** `config.filters` keys each type's generator reads, besides the device groups
 *  (services/reportGenerationService.ts). A filter not listed does nothing. */
const FIXED_FILTER_KEYS: Record<BuilderReportType, readonly FixedFilterKey[]> = {
  device_inventory: ['osTypes', 'siteIds', 'deviceIds', 'includeManualAssets'],
  alert_summary: ['severity'],
  software_inventory: ['siteIds', 'deviceIds'],
  compliance: ['siteIds'],
  performance: [],
};
type ListFilterKey = 'osTypes' | 'siteIds' | 'deviceIds' | 'severity';
type FixedFilterKey = ListFilterKey | 'includeManualAssets';
/** `includeManualAssets` limits a report only when it is false. */
export type FixedFilter = { key: ListFilterKey; value: string[] } | { key: 'includeManualAssets'; value: false };

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

/** The fixed filters that limit this report, empty ones left out. */
export function fixedFiltersOf(type: BuilderReportType, filters: unknown): FixedFilter[] {
  if (!isRecord(filters)) return [];
  return FIXED_FILTER_KEYS[type].flatMap((key): FixedFilter[] => {
    if (key === 'includeManualAssets') return filters[key] === false ? [{ key, value: false }] : [];
    const value = stringList(filters[key]);
    return value.length > 0 ? [{ key, value }] : [];
  });
}

const LIST_FILTERS = ['siteIds', 'deviceIds', 'groupIds', 'osTypes', 'status', 'severity'];

/**
 * `config` without the shapes that decide no row and that the API refuses: a
 * period that means all time, and a filter that is not a list. Every config
 * that the builder sends goes through this.
 */
export function storableConfig(config: Record<string, unknown>): Record<string, unknown> {
  const next = { ...config };
  if ('dateRange' in next) {
    const range = readDateRange(next.dateRange);
    if (range) next.dateRange = range;
    else delete next.dateRange;
  }
  if ('filters' in next) {
    if (isRecord(next.filters)) {
      next.filters = Object.fromEntries(Object.entries(next.filters).filter(([key, value]) =>
        key === 'includeManualAssets' ? typeof value === 'boolean' : !LIST_FILTERS.includes(key) || Array.isArray(value)));
    } else {
      delete next.filters;
    }
  }
  return next;
}

/**
 * State of the old custom builder. No generator reads it. A type the builder
 * does not make must never carry it (#9265); a builder report that has it keeps
 * it, except for `UNAPPLIED_RULE_KEYS` once a person removes those rules.
 */
export const BUILDER_STATE_KEYS = [
  'builderType',
  'dataSource',
  'columns',
  'filterConditions',
  'groupBy',
  'aggregation',
  'chartType',
  'saveTemplate',
  'templateName',
] as const;

/** Where the old builder stored rules that no report ever applied. */
export const UNAPPLIED_RULE_KEYS = ['filterConditions', 'legacyFilters', 'dataSource'] as const;

export interface BuilderConfigInput {
  type: BuilderReportType;
  /** The stored config of the report being edited: kept as it is, key by key. */
  baseConfig?: Record<string, unknown>;
  /** Stored (edit) or template (create) `config.filters`. */
  filters?: Record<string, unknown>;
  /** The chosen device groups; undefined when the type takes none. */
  groupIds?: readonly string[];
  /** The period to store; null = all time, undefined = leave the stored config alone. */
  dateRange?: ReportDateRange | null;
  removeUnappliedRules?: boolean;
}

/** The part of `config` that decides the report's rows. */
export function buildReportConfig({
  type,
  baseConfig,
  filters,
  groupIds,
  dateRange,
  removeUnappliedRules = false,
}: BuilderConfigInput): Record<string, unknown> {
  const config = omitConfigKeys(baseConfig, removeUnappliedRules ? UNAPPLIED_RULE_KEYS : []);
  // Nothing reads these two, but the API refuses a malformed one, and the form
  // has no field to repair it with.
  if (!Array.isArray(config.columns) || config.columns.some((column) => typeof column !== 'string')) delete config.columns;
  if (typeof config.groupBy !== 'string') delete config.groupBy;

  // A new report takes over only the filters its type reads; a stored one keeps all it has.
  const kept: Record<string, unknown> = baseConfig
    ? { ...filters }
    : Object.fromEntries(fixedFiltersOf(type, filters).map(({ key, value }) => [key, value]));
  if (groupIds) {
    delete kept.groupIds;
    if (groupIds.length > 0) kept.groupIds = [...groupIds];
  }
  if (Object.keys(kept).length > 0 || isRecord(baseConfig?.filters)) config.filters = kept;

  if (reportTypeHasPeriod(type) && dateRange !== undefined) {
    if (dateRange === null) delete config.dateRange;
    else config.dateRange = dateRange;
  }
  return storableConfig(config);
}
