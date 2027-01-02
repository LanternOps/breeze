import { useMemo, type ReactNode } from 'react';
import { Trash2 } from 'lucide-react';
import type { FilterCondition, FilterFieldDefinition, FilterOperator, FilterValue } from '@breeze/shared';
import { FieldSelector } from './FieldSelector';
import { OperatorSelector } from './OperatorSelector';
import { ValueInput } from './ValueInput';
import { todayLocalDate } from '../../lib/filterDateTime';
import { useTranslation } from 'react-i18next';
import { fieldBaseKey } from './fieldBaseKey';

interface ConditionRowProps {
  value: FilterCondition;
  onChange: (value: FilterCondition) => void;
  onRemove: () => void;
  filterFields: FilterFieldDefinition[];
  canRemove?: boolean;
  /** One control per line, for a narrow drawer. */
  stacked?: boolean;
  /** The page's own editor for a condition, in place of the operator and value inputs; undefined for those. */
  conditionEditor?: (field: FilterFieldDefinition, condition: FilterCondition, onChange: (next: FilterCondition) => void) => ReactNode | undefined;
}

export function ConditionRow({
  value,
  onChange,
  onRemove,
  filterFields,
  canRemove = true,
  stacked = false,
  conditionEditor
}: ConditionRowProps) {
  const { t } = useTranslation('common');
  const selectedField = useMemo(() => {
    return filterFields.find(f => f.key === value.field);
  }, [filterFields, value.field]);

  const handleFieldChange = (fieldKey: string) => {
    const field = filterFields.find(f => f.key === fieldKey);
    if (field) {
      // Reset operator and value when field changes
      const defaultOperator = field.operators[0] ?? 'equals';
      onChange({
        field: fieldKey,
        operator: defaultOperator,
        value: fieldBaseKey(field) === 'software.version'
          ? { name: '', version: '' }
          : getDefaultValue(field.type, defaultOperator, startsEmpty(field) ? undefined : field.enumValues)
      });
    }
  };

  // A value is kept across operators that take the same shape of value
  // (equals → contains); otherwise it starts over at the new operator's
  // default (getDefaultValue). A date-time default is the current instant,
  // held as UTC and shown by the value input as the user's local time; a date
  // default is today's local date, shown and held as that day.
  const handleOperatorChange = (operator: FilterOperator) => {
    const shape = valueShape(operator);
    // A value held with an operator the field does not take (a link's text match on an option list) was not made for this field.
    const keep = !selectedField || (selectedField.operators.includes(value.operator) && shape === valueShape(value.operator)) || fieldBaseKey(selectedField) === 'software.version';
    onChange({
      ...value,
      operator,
      value: shape === 'none'
        ? ''
        : keep ? value.value : getDefaultValue(selectedField.type, operator, startsEmpty(selectedField) ? undefined : selectedField.enumValues)
    });
  };

  const handleValueChange = (newValue: FilterValue) => {
    onChange({ ...value, value: newValue });
  };

  const fieldName = selectedField?.label ?? value.field;
  const ownEditor = selectedField && conditionEditor?.(selectedField, value, onChange);

  return (
    <div className={`flex gap-2 rounded-md border bg-background p-2 ${stacked ? 'flex-col items-stretch' : 'items-center max-sm:flex-col max-sm:items-stretch'}`}>
      <FieldSelector
        value={value.field}
        onChange={handleFieldChange}
        fields={filterFields}
      />

      {ownEditor ? (
        <div className="min-w-0 flex-1">{ownEditor}</div>
      ) : (
        <>
          <OperatorSelector
            value={value.operator}
            onChange={handleOperatorChange}
            operators={selectedField?.operators || []}
            fieldType={selectedField?.type || 'string'}
            label={t('filterBar.operator', { field: fieldName })}
            fieldKey={value.field}
          />

          <div className="flex-1">
            <ValueInput
              value={value.value}
              onChange={handleValueChange}
              field={selectedField}
              operator={value.operator}
            />
          </div>
        </>
      )}

      <button
        type="button"
        onClick={onRemove}
        disabled={!canRemove}
        className="inline-flex h-9 w-9 items-center justify-center rounded-md text-muted-foreground transition hover:bg-muted hover:text-destructive disabled:opacity-40 disabled:cursor-not-allowed"
        aria-label={t('filters.removeCondition')}
        title={t('filters.removeCondition')}
      >
        <Trash2 className="h-4 w-4" />
      </button>
    </div>
  );
}

// A Device Group condition starts at "Select a value", not at the first group
// (#14316). An empty value is a half-built condition: save blocks it and the
// preview leaves it out.
function startsEmpty(field: FilterFieldDefinition): boolean {
  return fieldBaseKey(field) === 'groupId';
}

type ValueShape = 'none' | 'list' | 'duration' | 'range' | 'scalar';

export function valueShape(operator: FilterOperator): ValueShape {
  if (['isNull', 'isNotNull', 'isEmpty', 'isNotEmpty'].includes(operator)) return 'none';
  if (operator === 'in' || operator === 'notIn' || operator === 'hasAny' || operator === 'hasAll') return 'list';
  if (operator === 'withinLast' || operator === 'notWithinLast') return 'duration';
  if (operator === 'between') return 'range';
  return 'scalar';
}

export function getDefaultValue(type: string, operator: FilterOperator, enumValues?: string[]): FilterValue {
  if (['isNull', 'isNotNull', 'isEmpty', 'isNotEmpty'].includes(operator)) {
    return '';
  }

  if (operator === 'withinLast' || operator === 'notWithinLast') {
    return { amount: 7, unit: 'days' };
  }

  if (operator === 'between') {
    return { from: new Date(), to: new Date() };
  }

  if (operator === 'in' || operator === 'notIn' || operator === 'hasAny' || operator === 'hasAll') {
    return [];
  }

  switch (type) {
    case 'boolean':
      return true;
    case 'date':
      return todayLocalDate();
    case 'datetime':
      return new Date().toISOString();
    case 'enum':
      return enumValues?.[0] ?? '';
    default:
      return '';
  }
}

export default ConditionRow;
