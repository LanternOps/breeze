import { Plus, Trash2, ChevronDown, ChevronRight } from 'lucide-react';
import { useState, type ComponentProps } from 'react';
import type { FilterCondition, FilterConditionGroup, FilterFieldDefinition } from '@breeze/shared';
import { ConditionRow } from './ConditionRow';
import { useTranslation } from 'react-i18next';

interface ConditionGroupProps {
  value: FilterConditionGroup;
  onChange: (value: FilterConditionGroup) => void;
  onRemove: () => void;
  filterFields: FilterFieldDefinition[];
  depth?: number;
  /** What an added condition starts as. Defaults to the device builder's hostname condition. */
  createCondition?: () => FilterCondition;
  /** The fields offered for the condition at a path, when they differ by place. Defaults to `filterFields`. */
  fieldsAt?: (path: number[], condition: FilterCondition) => FilterFieldDefinition[];
  /** One control per line, for a narrow drawer. */
  stacked?: boolean;
  /** This group's own place in the filter. */
  path?: number[];
  /** The page's own editor for a condition; see `ConditionRow`. */
  conditionEditor?: ComponentProps<typeof ConditionRow>['conditionEditor'];
}

function isConditionGroup(item: FilterCondition | FilterConditionGroup): item is FilterConditionGroup {
  return 'operator' in item && 'conditions' in item;
}

function createEmptyCondition(): FilterCondition {
  return {
    field: 'hostname',
    operator: 'contains',
    value: ''
  };
}

function createEmptyGroup(operator: 'AND' | 'OR', createCondition: () => FilterCondition): FilterConditionGroup {
  return {
    operator,
    conditions: [createCondition()]
  };
}

export function ConditionGroup({
  value,
  onChange,
  onRemove,
  filterFields,
  depth = 0,
  createCondition = createEmptyCondition,
  fieldsAt,
  stacked = false,
  path = [],
  conditionEditor
}: ConditionGroupProps) {
  const { t } = useTranslation('common');
  const [isCollapsed, setIsCollapsed] = useState(false);
  const maxDepth = 3;
  const canNest = depth < maxDepth;

  const handleOperatorChange = (operator: 'AND' | 'OR') => {
    onChange({ ...value, operator });
  };

  const handleAddCondition = () => {
    onChange({
      ...value,
      conditions: [...value.conditions, createCondition()]
    });
  };

  const handleAddGroup = () => {
    if (!canNest) return;
    const newOperator = value.operator === 'AND' ? 'OR' : 'AND';
    onChange({
      ...value,
      conditions: [...value.conditions, createEmptyGroup(newOperator, createCondition)]
    });
  };

  const handleConditionChange = (index: number, condition: FilterCondition | FilterConditionGroup) => {
    const newConditions = [...value.conditions];
    newConditions[index] = condition;
    onChange({ ...value, conditions: newConditions });
  };

  const handleRemoveCondition = (index: number) => {
    const newConditions = value.conditions.filter((_, i) => i !== index);
    if (newConditions.length === 0) {
      newConditions.push(createCondition());
    }
    onChange({ ...value, conditions: newConditions });
  };

  // Color coding for nested groups
  const borderColors = [
    'border-l-blue-500',
    'border-l-green-500',
    'border-l-amber-500',
    'border-l-purple-500'
  ];
  const borderColor = borderColors[depth % borderColors.length];

  return (
    <div className={`rounded-md border border-l-4 ${borderColor} bg-muted/20 p-3`}>
      <div className={`mb-3 flex flex-wrap items-center justify-between gap-2`}>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => setIsCollapsed(!isCollapsed)}
            className="inline-flex h-6 w-6 items-center justify-center rounded text-muted-foreground hover:bg-muted"
          >
            {isCollapsed ? (
              <ChevronRight className="h-4 w-4" />
            ) : (
              <ChevronDown className="h-4 w-4" />
            )}
          </button>
          <span className="text-xs font-medium text-muted-foreground">{t('filters.group.match')}</span>
          <select
            aria-label={t('filters.group.match')}
            value={value.operator}
            onChange={(e) => handleOperatorChange(e.target.value as 'AND' | 'OR')}
            className="h-7 py-0 rounded border bg-background px-2 text-xs focus:outline-hidden focus:ring-2 focus:ring-ring"
          >
            <option value="AND">{t('filters.group.all')}</option>
            <option value="OR">{t('filters.group.any')}</option>
          </select>
          <span className="text-xs text-muted-foreground">
            {t('filters.conditionCount', { count: value.conditions.length })}
          </span>
        </div>
        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={handleAddCondition}
            className="inline-flex h-7 items-center gap-1 rounded border px-2 text-xs font-medium transition hover:bg-muted"
          >
            <Plus className="h-3 w-3" />
            {t('filters.condition')}
          </button>
          {canNest && (
            <button
              type="button"
              onClick={handleAddGroup}
              className="inline-flex h-7 items-center gap-1 rounded border px-2 text-xs font-medium transition hover:bg-muted"
            >
              <Plus className="h-3 w-3" />
              {t('filters.group.label')}
            </button>
          )}
          <button
            type="button"
            onClick={onRemove}
            className="inline-flex h-7 w-7 items-center justify-center rounded text-muted-foreground transition hover:bg-muted hover:text-destructive"
            title={t('filters.group.remove')}
          >
            <Trash2 className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      {!isCollapsed && (
        <div className={stacked ? 'space-y-2' : 'space-y-2 pl-6 max-sm:pl-0'}>
          {value.conditions.map((condition, index) => (
            <div key={index} className={stacked ? 'space-y-2' : 'flex items-start gap-2 max-sm:flex-col max-sm:items-stretch'}>
              {index > 0 && (
                <div className="flex h-9 w-10 items-center justify-center text-xs font-medium text-muted-foreground">
                  {value.operator}
                </div>
              )}
              <div className={`min-w-0 flex-1 ${index === 0 && !stacked ? 'ml-12 max-sm:ml-0' : ''}`}>
                {isConditionGroup(condition) ? (
                  <ConditionGroup
                    value={condition}
                    onChange={(newValue) => handleConditionChange(index, newValue)}
                    onRemove={() => handleRemoveCondition(index)}
                    filterFields={filterFields}
                    depth={depth + 1}
                    createCondition={createCondition}
                    fieldsAt={fieldsAt}
                    stacked={stacked}
                    path={[...path, index]}
                    conditionEditor={conditionEditor}
                  />
                ) : (
                  <ConditionRow
                    value={condition}
                    onChange={(newValue) => handleConditionChange(index, newValue)}
                    onRemove={() => handleRemoveCondition(index)}
                    filterFields={fieldsAt?.([...path, index], condition) ?? filterFields}
                    canRemove={value.conditions.length > 1}
                    stacked={stacked}
                    conditionEditor={conditionEditor}
                  />
                )}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

export default ConditionGroup;
