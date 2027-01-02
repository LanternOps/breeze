import type { FilterCondition, FilterConditionGroup, FilterFieldDefinition, FilterOperator } from '@breeze/shared';
import { FILTER_FIELDS } from '../filters/filterFields';
import { operatorLabel as operatorText } from '../filters/OperatorSelector';
import { formatHeldDateTime } from '../../lib/filterDateTime';
import { i18n } from '@/lib/i18n';
import { filterValueLabel } from '../filters/filterValueLabels';

interface LegacyDeviceGroupRule {
  id: string;
  field: 'os' | 'site' | 'tag' | 'hostname';
  operator: 'is' | 'is_not' | 'contains' | 'not_contains' | 'matches' | 'not_matches';
  value: string;
}

const FIELD_MAP: Record<string, string> = {
  os: 'osType',
  site: 'siteId',
  tag: 'tags',
  hostname: 'hostname'
};

const OPERATOR_MAP: Record<string, Record<string, string>> = {
  os: { is: 'equals', is_not: 'notEquals' },
  site: { is: 'equals', is_not: 'notEquals' },
  tag: { contains: 'hasAny', not_contains: 'hasAny' },
  hostname: {
    contains: 'contains',
    not_contains: 'notContains',
    matches: 'matches',
    not_matches: 'matches'
  }
};

export function legacyRulesToFilterConditions(rules: LegacyDeviceGroupRule[]): FilterConditionGroup {
  if (rules.length === 0) {
    return {
      operator: 'AND',
      conditions: [{ field: 'hostname', operator: 'contains', value: '' }]
    };
  }

  const conditions: FilterCondition[] = rules.map(rule => {
    const field = FIELD_MAP[rule.field] ?? rule.field;
    const operatorMapping = OPERATOR_MAP[rule.field] ?? {};
    const operator = (operatorMapping[rule.operator] ?? 'equals') as FilterCondition['operator'];

    let value: FilterCondition['value'] = rule.value;

    // Tags use hasAny which expects an array
    if (rule.field === 'tag') {
      value = [rule.value];
    }

    return { field, operator, value };
  });

  return { operator: 'AND', conditions };
}

/** Field key -> its definition (the label, and the type and fixed values that pick how a value reads). */
type FieldLabels = ReadonlyMap<string, FilterFieldDefinition>;

/** Id -> name tables for the org/site/group fields (same shape the /devices chips use). */
export interface DescribeLookups {
  orgs?: readonly { id: string; name: string }[];
  sites?: readonly { id: string; name: string }[];
  groups?: readonly { id: string; name: string }[];
}

const LOOKUP_KEY_BY_FIELD: Record<string, keyof DescribeLookups> = {
  orgId: 'orgs',
  siteId: 'sites',
  groupId: 'groups',
};


const fieldLabels = (fields: readonly FilterFieldDefinition[]): FieldLabels =>
  new Map(fields.map(field => [field.key, field]));
const FIELD_LABELS: FieldLabels = fieldLabels(FILTER_FIELDS);

export const NO_VALUE_OPERATORS: FilterOperator[] = ['isNull', 'isNotNull', 'isEmpty', 'isNotEmpty'];

function isConditionGroup(entry: FilterCondition | FilterConditionGroup): entry is FilterConditionGroup {
  return entry !== null && typeof entry === 'object' && Array.isArray((entry as FilterConditionGroup).conditions);
}

function formatFilterValue(value: unknown, names?: ReadonlyMap<string, string>, field?: FilterFieldDefinition): string {
  if (value === null || value === undefined) return '';
  if (Array.isArray(value)) return value.map(item => formatFilterValue(item, names, field)).filter(Boolean).join(', ');
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    if ('name' in record && 'version' in record) return `${record.name} ${record.version}`.trim();
    if ('amount' in record && 'unit' in record) return `${record.amount} ${record.unit}`;
    if ('from' in record && 'to' in record) return `${formatFilterValue(record.from)} - ${formatFilterValue(record.to)}`;
    return '';
  }
  const raw = String(value);
  // A group the lookup does not list is gone or not readable: say so rather than show its id (#14316).
  if (names && field?.key === 'groupId' && !names.has(raw)) return i18n.t('common:filters.value.unknownGroup');
  // A fixed value or a yes/no reads as its label, as on the chips (#14387).
  return names?.get(raw) ?? filterValueLabel(field, value);
}

function describeEntry(
  entry: FilterCondition | FilterConditionGroup,
  labels: FieldLabels,
  lookups?: DescribeLookups
): string {
  if (isConditionGroup(entry)) {
    const inner = entry.conditions.map(child => describeEntry(child, labels, lookups)).filter(Boolean);
    if (inner.length === 0) return '';
    return `(${inner.join(entry.operator === 'OR' ? ' OR ' : ' AND ')})`;
  }

  const known = labels.get(entry.field);
  const fieldLabel = known?.label ?? entry.field;
  const operatorLabel = operatorText(entry.operator, entry.field);
  if (NO_VALUE_OPERATORS.includes(entry.operator)) return `${fieldLabel} ${operatorLabel}`;

  const table = lookups?.[LOOKUP_KEY_BY_FIELD[entry.field]];
  const names = table ? new Map(table.map(o => [o.id, o.name])) : undefined;
  // A date-time reads as the local time the value input shows.
  const value = known?.type === 'datetime' && typeof entry.value === 'string'
    ? formatHeldDateTime(entry.value)
    : formatFilterValue(entry.value, names, known);
  return value ? `${fieldLabel} ${operatorLabel} ${value}` : '';
}

/**
 * Human-readable chips for a `filterConditions` tree, using the same field and
 * operator vocabulary the FilterBuilder shows.
 *
 * This is the honest counterpart to `filterConditionsToLegacyRules`: the legacy
 * rule vocabulary covers four fields, the filter vocabulary covers forty, so
 * round-tripping a real filter through legacy rules for DISPLAY silently
 * relabels most conditions as "Hostname contains …". Describe the filter
 * directly instead.
 *
 * `fields` is the catalog to resolve labels from — pass the one the
 * FilterBuilder was given (useDeviceFilterFields) so `custom.<key>` conditions
 * read as the custom field's name (#8843). Defaults to the static catalog;
 * an unknown field falls back to its raw key.
 */
export function describeFilterConditions(
  conditions: FilterConditionGroup | null | undefined,
  fields?: readonly FilterFieldDefinition[],
  lookups?: DescribeLookups
): string[] {
  if (!conditions || !Array.isArray(conditions.conditions)) return [];
  const labels: FieldLabels = fields ? fieldLabels(fields) : FIELD_LABELS;
  const parts = conditions.conditions.map(entry => describeEntry(entry, labels, lookups)).filter(Boolean);
  // A top-level OR must not render as a list of chips — the card reads those
  // as ANDed. Collapse it into one chip that states the operator.
  if (conditions.operator === 'OR' && parts.length > 1) return [parts.join(' OR ')];
  return parts;
}

export function filterConditionsToLegacyRules(
  conditions: FilterConditionGroup
): LegacyDeviceGroupRule[] {
  // Best-effort reverse conversion for backward compatibility
  let idCounter = 0;
  const rules: LegacyDeviceGroupRule[] = [];

  for (const c of conditions.conditions) {
    if ('conditions' in c) continue; // Skip nested groups

    idCounter++;
    const condition = c as FilterCondition;

    let field: LegacyDeviceGroupRule['field'] = 'hostname';
    let operator: LegacyDeviceGroupRule['operator'] = 'contains';
    let value = String(condition.value ?? '');

    if (condition.field === 'osType') {
      field = 'os';
      operator = condition.operator === 'notEquals' ? 'is_not' : 'is';
    } else if (condition.field === 'siteId') {
      field = 'site';
      operator = condition.operator === 'notEquals' ? 'is_not' : 'is';
    } else if (condition.field === 'tags') {
      field = 'tag';
      operator = 'contains';
      value = Array.isArray(condition.value) ? String(condition.value[0] ?? '') : value;
    } else if (condition.field === 'hostname') {
      field = 'hostname';
      if (condition.operator === 'contains') operator = 'contains';
      else if (condition.operator === 'notContains') operator = 'not_contains';
      else if (condition.operator === 'matches') operator = 'matches';
      else operator = 'contains';
    }

    rules.push({ id: `migrated-${idCounter}`, field, operator, value });
  }

  return rules;
}
