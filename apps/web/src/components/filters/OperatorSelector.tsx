import type { FilterOperator, FilterFieldType } from '@breeze/shared';
import { useTranslation } from 'react-i18next';
import { i18n } from '@/lib/i18n';

interface OperatorSelectorProps {
  value: FilterOperator;
  onChange: (operator: FilterOperator) => void;
  operators: FilterOperator[];
  fieldType: FilterFieldType;
  className?: string;
  /** Accessible name, where no visible label names it. */
  label?: string;
}

// One wording for every operator: the group dialog, the list's filter builder
// and the group card all read these keys. Each key is a literal on purpose.
const OPERATOR_LABELS: Record<FilterOperator, () => string> = {
  equals: () => i18n.t('common:filters.operators.equals'),
  below: () => i18n.t('common:filters.operators.below'),
  atLeast: () => i18n.t('common:filters.operators.atLeast'),
  notEquals: () => i18n.t('common:filters.operators.notEquals'),
  contains: () => i18n.t('common:filters.operators.contains'),
  notContains: () => i18n.t('common:filters.operators.notContains'),
  startsWith: () => i18n.t('common:filters.operators.startsWith'),
  endsWith: () => i18n.t('common:filters.operators.endsWith'),
  matches: () => i18n.t('common:filters.operators.matches'),
  greaterThan: () => i18n.t('common:filters.operators.greaterThan'),
  greaterThanOrEquals: () => i18n.t('common:filters.operators.greaterThanOrEquals'),
  lessThan: () => i18n.t('common:filters.operators.lessThan'),
  lessThanOrEquals: () => i18n.t('common:filters.operators.lessThanOrEquals'),
  in: () => i18n.t('common:filters.operators.in'),
  notIn: () => i18n.t('common:filters.operators.notIn'),
  hasAny: () => i18n.t('common:filters.operators.hasAny'),
  hasAll: () => i18n.t('common:filters.operators.hasAll'),
  isEmpty: () => i18n.t('common:filters.operators.isEmpty'),
  isNotEmpty: () => i18n.t('common:filters.operators.isNotEmpty'),
  isNull: () => i18n.t('common:filters.operators.isNull'),
  isNotNull: () => i18n.t('common:filters.operators.isNotNull'),
  before: () => i18n.t('common:filters.operators.before'),
  after: () => i18n.t('common:filters.operators.after'),
  between: () => i18n.t('common:filters.operators.between'),
  withinLast: () => i18n.t('common:filters.operators.withinLast'),
  notWithinLast: () => i18n.t('common:filters.operators.notWithinLast'),
};

/** The words an operator reads as, in the current language. */
export function operatorLabel(op: FilterOperator): string {
  return Object.hasOwn(OPERATOR_LABELS, op) ? OPERATOR_LABELS[op]() : String(op);
}

// Shorter labels for compact display
const SHORT_LABELS: Partial<Record<FilterOperator, string>> = {
  greaterThan: '>',
  greaterThanOrEquals: '>=',
  lessThan: '<',
  lessThanOrEquals: '<=',
  equals: '=',
  notEquals: '!=',
  contains: 'contains',
  notContains: '!contains'
};

export function OperatorSelector({
  value,
  onChange,
  operators,
  fieldType,
  className = '',
  label
}: OperatorSelectorProps) {
  // Subscribes the dropdown to language changes; the words come from operatorLabel.
  useTranslation('common');
  // Filter operators based on field type for better UX
  const availableOperators = operators.filter(op => {
    // Hide operators that don't make sense for certain types
    if (fieldType === 'boolean') {
      return ['equals', 'notEquals'].includes(op);
    }
    return true;
  });

  if (availableOperators.length === 0) {
    return null;
  }

  return (
    <select
      aria-label={label}
      value={value}
      onChange={(e) => onChange(e.target.value as FilterOperator)}
      className={`min-w-[140px] rounded-md border bg-background px-2 py-2 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring ${className}`}
    >
      {/* One the field does not take is shown as it is stored, not as the first choice. */}
      {(availableOperators.includes(value) ? availableOperators : [value, ...availableOperators]).map((operator) => (
        <option key={operator} value={operator}>
          {operatorLabel(operator)}
        </option>
      ))}
    </select>
  );
}

export default OperatorSelector;
export { SHORT_LABELS };
