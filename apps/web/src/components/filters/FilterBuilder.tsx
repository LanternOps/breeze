import { Plus, X, ChevronDown, ChevronRight, GripVertical, RefreshCw } from 'lucide-react';
import type {
  FilterCondition,
  FilterConditionGroup,
  FilterFieldDefinition,
  FilterOperator,
  FilterValue
} from '@breeze/shared';
import { ConditionRow } from './ConditionRow';
import { ConditionGroup } from './ConditionGroup';
import { FilterPreview } from './FilterPreview';
import { FILTER_FIELDS } from './filterFields';
import { enterInValue } from './enterKey';
import { useFilterPreview } from '../../hooks/useFilterPreview';
import { useTranslation } from 'react-i18next';

// The canonical device filter catalog (mirrors the backend filterEngine —
// see ./filterFields). Re-exported as DEFAULT_FILTER_FIELDS for the components
// that import it from here, instead of hand-maintaining a second copy.
const DEFAULT_FILTER_FIELDS: FilterFieldDefinition[] = FILTER_FIELDS;

interface FilterBuilderProps {
  value: FilterConditionGroup;
  onChange: (value: FilterConditionGroup) => void;
  filterFields?: FilterFieldDefinition[];
  showPreview?: boolean;
  previewDebounceMs?: number;
  className?: string;
}

function isConditionGroup(item: FilterCondition | FilterConditionGroup): item is FilterConditionGroup {
  return 'operator' in item && ('conditions' in item);
}

function createEmptyCondition(): FilterCondition {
  return {
    field: 'hostname',
    operator: 'contains',
    value: ''
  };
}

function createEmptyGroup(operator: 'AND' | 'OR' = 'AND'): FilterConditionGroup {
  return {
    operator,
    conditions: [createEmptyCondition()]
  };
}

export function FilterBuilder({
  value,
  onChange,
  filterFields = DEFAULT_FILTER_FIELDS,
  showPreview = true,
  previewDebounceMs = 500,
  className = ''
}: FilterBuilderProps) {
  const { t } = useTranslation('common');
  const { preview, loading: previewLoading, error: previewError, incomplete: previewIncomplete, refresh } = useFilterPreview(value, {
    enabled: showPreview,
    debounceMs: previewDebounceMs,
  });

  const handleOperatorChange = (operator: 'AND' | 'OR') => {
    onChange({ ...value, operator });
  };

  const handleAddCondition = () => {
    onChange({
      ...value,
      conditions: [...value.conditions, createEmptyCondition()]
    });
  };

  const handleAddGroup = () => {
    const newOperator = value.operator === 'AND' ? 'OR' : 'AND';
    onChange({
      ...value,
      conditions: [...value.conditions, createEmptyGroup(newOperator)]
    });
  };

  const handleConditionChange = (index: number, condition: FilterCondition | FilterConditionGroup) => {
    const newConditions = [...value.conditions];
    newConditions[index] = condition;
    onChange({ ...value, conditions: newConditions });
  };

  const handleRemoveCondition = (index: number) => {
    const newConditions = value.conditions.filter((_, i) => i !== index);
    // Ensure at least one condition remains
    if (newConditions.length === 0) {
      newConditions.push(createEmptyCondition());
    }
    onChange({ ...value, conditions: newConditions });
  };

  return (
    <div className={`space-y-4 ${className}`}>
      <div className="rounded-lg border bg-card p-4">
        <div className="flex flex-wrap items-center justify-between gap-2 mb-4">
          <div className="flex min-w-0 max-w-full items-center gap-2">
            <span className="text-sm font-medium">{t('filters.match')}</span>
            <select
              aria-label={t('filters.match')}
              value={value.operator}
              onChange={(e) => handleOperatorChange(e.target.value as 'AND' | 'OR')}
              className="min-w-0 rounded-md border bg-background px-2 py-1.5 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
            >
              <option value="AND">{t('filters.allConditions')}</option>
              <option value="OR">{t('filters.anyCondition')}</option>
            </select>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={handleAddCondition}
              className="inline-flex h-8 items-center gap-1 rounded-md border px-3 text-xs font-medium transition hover:bg-muted"
            >
              <Plus className="h-3 w-3" />
              {t('filters.addCondition')}
            </button>
            <button
              type="button"
              onClick={handleAddGroup}
              className="inline-flex h-8 items-center gap-1 rounded-md border px-3 text-xs font-medium transition hover:bg-muted"
            >
              <Plus className="h-3 w-3" />
              {t('filters.addGroup')}
            </button>
          </div>
        </div>

        {/* A value applies as it is typed; Enter only must not submit a form around the filter. */}
        <div className="space-y-2" onKeyDown={enterInValue}>
          {value.conditions.map((condition, index) => (
            <div key={index} className="flex items-start gap-2 max-sm:flex-col max-sm:items-stretch">
              {index > 0 && (
                <div className="flex h-10 w-12 items-center justify-center text-xs font-medium text-muted-foreground">
                  {value.operator}
                </div>
              )}
              <div className={`min-w-0 flex-1 ${index === 0 ? 'ml-14 max-sm:ml-0' : ''}`}>
                {isConditionGroup(condition) ? (
                  <ConditionGroup
                    value={condition}
                    onChange={(newValue) => handleConditionChange(index, newValue)}
                    onRemove={() => handleRemoveCondition(index)}
                    filterFields={filterFields}
                    depth={1}
                  />
                ) : (
                  <ConditionRow
                    value={condition}
                    onChange={(newValue) => handleConditionChange(index, newValue)}
                    onRemove={() => handleRemoveCondition(index)}
                    filterFields={filterFields}
                    canRemove={value.conditions.length > 1}
                  />
                )}
              </div>
            </div>
          ))}
        </div>
      </div>

      {showPreview && (
        <FilterPreview
          preview={preview}
          loading={previewLoading}
          error={previewError}
          incomplete={previewIncomplete}
          onRefresh={refresh}
        />
      )}
    </div>
  );
}

export default FilterBuilder;
export { DEFAULT_FILTER_FIELDS };
export type { FilterBuilderProps };
