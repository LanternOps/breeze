import { isRecord, stringList } from './builderReportConfig';

export const RULE_OPERATORS = ['is', 'is_not', 'contains', 'gt', 'lt'] as const;
export type RuleOperator = (typeof RULE_OPERATORS)[number];

/** A rule the old builder stored and no report ever applied. */
export interface UnappliedRule {
  field: string;
  operator: RuleOperator;
  value: string;
  /** How the rule joins the one before it; absent on the first. */
  logic?: 'and' | 'or';
}

/**
 * The unapplied rules of a stored builder report: rules with a value, a
 * `legacyFilters` severity that is not in `filters`, and a data source platform
 * or alert severity other than "all" (unless `filters` already has it). Alert
 * status, time window, region and columns were defaults of every report, so
 * they say nothing about what the user wanted.
 */
export function unappliedRulesOf(config: Record<string, unknown> | undefined): UnappliedRule[] {
  if (!config) return [];
  const filters = isRecord(config.filters) ? config.filters : {};
  const applied = { severity: stringList(filters.severity), platform: stringList(filters.osTypes) };

  const rules: UnappliedRule[] = [];
  for (const item of Array.isArray(config.filterConditions) ? config.filterConditions : []) {
    if (!isRecord(item) || typeof item.field !== 'string' || !['string', 'number'].includes(typeof item.value)) continue;
    const value = String(item.value).trim();
    if (!value) continue;
    rules.push({
      field: item.field,
      operator: RULE_OPERATORS.find((operator) => operator === item.operator) ?? 'is',
      value,
      ...(rules.length > 0 ? { logic: item.logic === 'or' ? 'or' : 'and' } : {}),
    });
  }

  const add = (field: 'severity' | 'platform', value: unknown) => {
    if (typeof value !== 'string' || !value || value === 'all' || applied[field].includes(value)) return;
    if (rules.some((rule) => rule.field === field && rule.operator === 'is' && rule.value === value)) return;
    rules.push({ field, operator: 'is', value });
  };
  if (isRecord(config.legacyFilters)) stringList(config.legacyFilters.severity).forEach((value) => add('severity', value));
  if (isRecord(config.dataSource)) {
    add('platform', config.dataSource.platform);
    add('severity', config.dataSource.severity);
  }
  return rules;
}

/** The section of `reportBuilder.fields` that names a stored rule's fields. */
const FIELD_SECTIONS: Record<string, string> = {
  device_inventory: 'devices',
  alert_summary: 'alerts',
  software_inventory: 'patches',
  compliance: 'compliance',
  performance: 'activity',
};

/** The old builder kept its own type beside the rules; it names the fields when present. */
export function ruleFieldSection(type: string, config: Record<string, unknown> | undefined): string {
  const stored = config?.builderType;
  const sections = Object.values(FIELD_SECTIONS);
  return typeof stored === 'string' && sections.includes(stored) ? stored : (FIELD_SECTIONS[type] ?? 'devices');
}
