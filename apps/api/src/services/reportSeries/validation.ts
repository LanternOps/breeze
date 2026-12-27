/**
 * Multi-org report series — definition rules (spec §3.2 "Series
 * restrictions"). Pure; throws ReportSeriesError with the INDEX codes.
 */
import { BUSINESS_REPORT_TYPES } from '@breeze/shared';
import { selectsSomething } from '../reportConfigSchemas';
import { REPORT_GENERATORS, type ReportTypeDef } from '../reportRegistry';
import { ReportSeriesError } from './errors';

/**
 * Mirrors routes/reports/schemas.ts INTERNAL_REPORT_TYPES (the service layer
 * must not import the route layer); validation.test.ts pins that every
 * internal type is refused here.
 */
const SYSTEM_AUTHORED_REPORT_TYPES: ReadonlySet<string> = new Set(['ai_org_narrative', 'ai_fleet_design']);
const BUSINESS_TYPES: ReadonlySet<string> = new Set(BUSINESS_REPORT_TYPES);
function unsupported(type: string, reason: string): ReportSeriesError {
  return new ReportSeriesError('series_type_unsupported', 400, { type, reason });
}

/**
 * A series type must run for ONE organization under a human principal:
 *  - business types are partner aggregates by nature (PARTNER_ONLY_DELIVERY /
 *    audience msp_staff) — the "combined" report is a partner-owned row;
 *  - narrative / fleet design are system-authored;
 *  - managed-evidence types (registry `execution: 'managed_evidence'`) are
 *    refused per spec §3.2, even though they also have user-authored
 *    definitions (plan Contract concern 3).
 */
export function assertSeriesTypeSupported(type: string): void {
  const def = (REPORT_GENERATORS as Readonly<Record<string, ReportTypeDef | undefined>>)[type];
  if (!def) throw unsupported(type, 'unknown_type');
  if (SYSTEM_AUTHORED_REPORT_TYPES.has(type)) throw unsupported(type, 'system_authored');
  if (BUSINESS_TYPES.has(type) || def.audience === 'msp_staff') throw unsupported(type, 'partner_aggregate');
  if (def.execution !== 'user') throw unsupported(type, 'managed_evidence');
  if (!def.supportedScopes.includes('organization')) throw unsupported(type, 'not_org_executable');
}

/** Top-level config keys that select org-specific objects. */
const ORG_SPECIFIC_KEYS = ['sites', 'siteIds', 'deviceIds', 'groupIds', 'deviceGroupIds', 'orgId', 'orgIds'] as const;
/** `config.filters` keys that name org-specific objects (builder filters). */
const ORG_SPECIFIC_FILTER_KEYS = ['siteIds', 'deviceIds', 'groupIds', 'deviceGroupIds'] as const;
/** Builder `filterConditions[].field` values that name org-specific objects
 *  (`site` is the builder's field id; the others cover stored/legacy shapes). */
const ORG_SPECIFIC_CONDITION_FIELDS: ReadonlySet<string> = new Set(['site', 'siteId', 'device', 'deviceId', 'group', 'groupId']);

/**
 * The first condition of a report's own filter, at any depth, on a field that
 * names a site, device or group. Reads the stored shape without trusting it,
 * and without recursion, because nothing has bounded its depth here.
 */
function orgSpecificSelectionField(selection: unknown): string | null {
  const pending: unknown[] = [(selection as { filter?: unknown } | null | undefined)?.filter];
  while (pending.length > 0) {
    const node = pending.pop();
    if (!node || typeof node !== 'object') continue;
    const { field, conditions } = node as { field?: unknown; conditions?: unknown };
    if (typeof field === 'string' && ORG_SPECIFIC_CONDITION_FIELDS.has(field)) return field;
    if (Array.isArray(conditions)) for (const condition of conditions) pending.push(condition);
  }
  return null;
}

function orgSpecific(key: string): ReportSeriesError {
  return new ReportSeriesError('series_config_org_specific', 400, { key });
}

/** Options for {@link assertSeriesConfigOrgAgnostic}. */
export interface SeriesConfigOptions {
  /**
   * #13138 ruling R1: the partner-wide groups (`org_id IS NULL`) of the series'
   * own partner among the ids the config names, lower-cased
   * (`readSeriesPartnerGroupIds`). Such a group is resolved inside each child's
   * organization, so it does not name one tenant's object.
   */
  partnerGroupIds?: ReadonlySet<string>;
}

/** The ids `filters.groupIds` and `legacyFilters.groupIds` name, lower-cased
 *  and distinct (non-string entries ignored), for the partner-group read. */
export function seriesConfigGroupIds(config: unknown): string[] {
  if (!config || typeof config !== 'object' || Array.isArray(config)) return [];
  const ids = new Set<string>();
  for (const nestedKey of ['filters', 'legacyFilters'] as const) {
    const nested = (config as Record<string, unknown>)[nestedKey];
    if (!nested || typeof nested !== 'object' || Array.isArray(nested)) continue;
    const groupIds = (nested as Record<string, unknown>).groupIds;
    if (!Array.isArray(groupIds)) continue;
    for (const id of groupIds) if (typeof id === 'string') ids.add(id.toLowerCase());
  }
  return [...ids];
}

/** Every id is a string naming one of the series' partner-wide groups. */
function onlyPartnerGroups(value: unknown, partnerGroupIds: ReadonlySet<string> | undefined): boolean {
  return partnerGroupIds !== undefined
    && Array.isArray(value)
    && value.every((id) => typeof id === 'string' && partnerGroupIds.has(id.toLowerCase()));
}

/**
 * A series config is copied verbatim onto every child, so it must not name a
 * site, device, group or org of any one tenant. "Names" means "selects
 * something" (reportConfigSchemas.selectsSomething): `sites: []` and
 * `filters: {}` are the org-wide default, not a selection. The one exception
 * is `filters.groupIds` / `legacyFilters.groupIds` naming only partner-wide
 * groups of the series' partner (`opts.partnerGroupIds`, #13138 ruling R1);
 * top-level `groupIds`, `deviceGroupIds` and a group condition stay refused.
 */
export function assertSeriesConfigOrgAgnostic(config: unknown, opts: SeriesConfigOptions = {}): void {
  if (config === undefined || config === null) return;
  if (typeof config !== 'object' || Array.isArray(config)) throw orgSpecific('config');
  const record = config as Record<string, unknown>;
  for (const key of ORG_SPECIFIC_KEYS) {
    if (selectsSomething(record[key])) throw orgSpecific(key);
  }
  // `filters` (legacy schema) and `legacyFilters` (the builder's round-trip of
  // them) both carry org-specific selectors.
  for (const nestedKey of ['filters', 'legacyFilters'] as const) {
    const nested = record[nestedKey];
    if (nested && typeof nested === 'object' && !Array.isArray(nested)) {
      for (const key of ORG_SPECIFIC_FILTER_KEYS) {
        const value = (nested as Record<string, unknown>)[key];
        if (key === 'groupIds' && onlyPartnerGroups(value, opts.partnerGroupIds)) continue;
        if (selectsSomething(value)) throw orgSpecific(`${nestedKey}.${key}`);
      }
    }
  }
  // A builder condition on a site/device/group field names one org's object.
  if (Array.isArray(record.filterConditions)) {
    for (const condition of record.filterConditions) {
      const field = condition && typeof condition === 'object' ? (condition as Record<string, unknown>).field : undefined;
      if (typeof field === 'string' && ORG_SPECIFIC_CONDITION_FIELDS.has(field)) throw orgSpecific(`filterConditions.${field}`);
    }
  }
  const selected = orgSpecificSelectionField(record.selection);
  if (selected !== null) throw orgSpecific(`selection.filter.${selected}`);
}
