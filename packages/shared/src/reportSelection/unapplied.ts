import { isReportSelectionType } from './types';

/**
 * A rule the old report builder stored and no report ever applied, as it was
 * stored: `field` is the builder's own name (`os`, `rule`, `platform`), and
 * `operator` one of its words (`is`, `is_not`, `contains`, `gt`, `lt`). It is
 * shown to a person and never converted into a filter: the two do not mean
 * the same.
 */
export interface UnappliedRule {
  /** How the rule joins the one before it; null for the first. */
  join: 'and' | 'or' | null;
  field: string;
  operator: string;
  /** Several values are one text, "critical, high". */
  value: string;
}

const asRecord = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};

const texts = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string' && entry.trim() !== '') : [];

const scalarText = (value: unknown): string =>
  typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean' ? String(value).trim() : '';

/**
 * The old rules of a stored report config that nobody has decided about; `[]`
 * when there is nothing to decide. Choices that never changed even the old
 * preview (alert status, time window, region) and stored columns do not count.
 * A part of the config that cannot be read counts as absent.
 */
export function unappliedReportRules(type: string, config: unknown): UnappliedRule[] {
  if (!isReportSelectionType(type)) return [];
  const stored = asRecord(config);
  if (asRecord(stored.selection).filter != null) return [];

  const rules: UnappliedRule[] = [];
  const add = (join: 'and' | 'or', field: string, operator: string, value: string) => {
    if (field && value) rules.push({ join: rules.length === 0 ? null : join, field, operator, value });
  };

  for (const entry of Array.isArray(stored.filterConditions) ? stored.filterConditions : []) {
    const rule = asRecord(entry);
    add(rule.logic === 'or' ? 'or' : 'and', scalarText(rule.field), scalarText(rule.operator) || 'is', scalarText(rule.value));
  }

  // What `filters` holds, the report already applies; the old preview showed the same rows then.
  const filters = asRecord(stored.filters);
  const source = asRecord(stored.dataSource);
  const chosen = (key: string) => (typeof source[key] === 'string' && source[key] !== 'all' ? texts([source[key]]) : []);

  // Two places held a severity, and the old preview read them as one list.
  const applied = texts(filters.severity);
  const severities = new Set([
    ...texts(asRecord(stored.legacyFilters).severity),
    // The data source belongs to one tile of the old builder.
    ...(type === 'alert_summary' ? chosen('severity') : []),
  ]);
  add('and', 'severity', 'is', [...severities].filter((severity) => !applied.includes(severity)).join(', '));

  if (type === 'device_inventory') {
    // The preview showed this platform alone, whatever `filters` held.
    const osTypes = texts(filters.osTypes);
    const [platform = ''] = chosen('platform');
    if (osTypes.length !== 1 || osTypes[0] !== platform) add('and', 'platform', 'is', platform);
  }
  return rules;
}
