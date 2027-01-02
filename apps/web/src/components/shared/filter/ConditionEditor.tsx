import { useId, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { FilterCondition, FilterFieldDefinition, FilterOperator } from '@breeze/shared';
import { valueShape } from '../../filters/ConditionRow';
import { defaultFilterValue } from '../../filters/defaultFilterValue';
import { OperatorSelector } from '../../filters/OperatorSelector';
import { ValueInput } from '../../filters/ValueInput';
import { fieldBaseKey } from '../../filters/fieldBaseKey';

export interface ConditionEditorProps {
  /** The condition's field, with only the operators and values that may be offered. */
  field: FilterFieldDefinition;
  condition: FilterCondition;
  onChange(next: FilterCondition): void;
  onApply(): void;
  /** Whether the condition can be applied as it is. */
  ready: boolean;
  /** Why the list refuses the condition as it is, shown beside Apply. */
  refused?: readonly string[];
  footer?: ReactNode;
  /** The page's own editor, in place of the operator and value inputs. */
  editor?: ReactNode;
  /** Test id of Apply. */
  testId: string;
}

/** The body of a chip's popover: operator, value, the page's footer and Apply. */
export function ConditionEditor({ field, condition, onChange, onApply, ready, refused = [], footer, editor, testId }: ConditionEditorProps) {
  const { t } = useTranslation('common');
  const reasonId = useId();
  const setOperator = (operator: FilterOperator) => {
    // A value of the same shape is kept (contains to starts with); any other, or one held with an operator
    // the field does not take, starts over.
    const keep = (field.operators.includes(condition.operator) && valueShape(operator) === valueShape(condition.operator)) || fieldBaseKey(field) === 'software.version';
    onChange({ ...condition, operator, value: keep ? condition.value : defaultFilterValue(field, operator) });
  };
  return (
    <>
      <div className="mb-2 text-sm font-semibold">{field.label}</div>
      <div className="space-y-2" role="group" aria-label={field.label}>
        {editor ?? (
          <>
            <OperatorSelector
              value={condition.operator}
              onChange={setOperator}
              operators={field.operators}
              fieldType={field.type}
              fieldKey={field.key}
              label={t('filterBar.operator', { field: field.label })}
              className="w-full"
            />
            <ValueInput value={condition.value} onChange={(value) => onChange({ ...condition, value })} field={field} operator={condition.operator} />
          </>
        )}
      </div>
      <div className="mt-3 flex items-center justify-between gap-2">
        <div className="min-w-0 text-xs text-muted-foreground">
          {refused.length > 0 && <p id={reasonId} className="text-warning-ink">{refused.join(' ')}</p>}
          {footer}
        </div>
        <button
          type="button"
          onClick={onApply}
          disabled={!ready}
          aria-describedby={refused.length > 0 ? reasonId : undefined}
          data-testid={testId}
          className="inline-flex h-8 shrink-0 items-center rounded-md bg-primary px-3 text-xs font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50 max-sm:h-10"
        >
          {t('actions.apply')}
        </button>
      </div>
    </>
  );
}
