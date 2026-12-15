import { useState } from 'react';
import { ChevronDown, ChevronUp, X, Filter } from 'lucide-react';
import type { FilterConditionGroup } from '@breeze/shared';
import { FilterBuilder } from './FilterBuilder';
import { useDeviceFilterFields } from './useDeviceFilterFields';
import { useTranslation } from 'react-i18next';

interface DeviceFilterBarProps {
  value: FilterConditionGroup | null;
  onChange: (value: FilterConditionGroup | null) => void;
  collapsible?: boolean;
  defaultExpanded?: boolean;
  className?: string;
}

const EMPTY_FILTER: FilterConditionGroup = {
  operator: 'AND',
  conditions: [{ field: 'hostname', operator: 'contains', value: '' }]
};

function countConditions(group: FilterConditionGroup): number {
  let count = 0;
  for (const c of group.conditions) {
    if ('conditions' in c) {
      count += countConditions(c);
    } else {
      if (c.value !== '' && c.value !== null && c.value !== undefined) {
        count++;
      }
    }
  }
  return count;
}

export function DeviceFilterBar({
  value,
  onChange,
  collapsible = true,
  defaultExpanded = false,
  className = ''
}: DeviceFilterBarProps) {
  const { t } = useTranslation('common');
  const [expanded, setExpanded] = useState(defaultExpanded);

  // #6594 — org/partner custom fields as selectable `custom.<key>` fields in
  // this legacy builder's field picker, same as the default chip-bar UI.
  const filterFields = useDeviceFilterFields();

  const conditionCount = value ? countConditions(value) : 0;

  const handleClear = () => {
    onChange(null);
  };

  return (
    <div className={`rounded-lg border bg-card ${className}`}>
      {/* Collapsed bar */}
      <div className="flex items-center gap-3 px-4 py-3">
        <Filter className="h-4 w-4 text-muted-foreground shrink-0" />

        {conditionCount > 0 && (
          <span className="inline-flex items-center rounded-full bg-primary/10 px-2.5 py-0.5 text-xs font-medium text-primary">
            {t('filters.activeConditionCount', { count: conditionCount })}
          </span>
        )}

        <div className="flex-1" />

        {value && (
          <button
            type="button"
            onClick={handleClear}
            className="inline-flex h-7 items-center gap-1 rounded border px-2 text-xs font-medium text-muted-foreground transition hover:bg-muted hover:text-foreground"
          >
            <X className="h-3 w-3" />
            {t('actions.clear')}
          </button>
        )}

        {collapsible && (
          <button
            type="button"
            onClick={() => setExpanded(!expanded)}
            className="inline-flex h-7 items-center gap-1 rounded border px-2 text-xs font-medium transition hover:bg-muted"
          >
            {expanded ? (
              <>
                <ChevronUp className="h-3 w-3" />
                {t('filters.collapse')}
              </>
            ) : (
              <>
                <ChevronDown className="h-3 w-3" />
                {t('filters.advanced')}
              </>
            )}
          </button>
        )}
      </div>

      {/* Expanded filter builder */}
      {expanded && (
        <div className="border-t px-4 py-4 space-y-4">
          <FilterBuilder
            value={value ?? EMPTY_FILTER}
            onChange={onChange}
            filterFields={filterFields}
            showPreview={false}
          />
        </div>
      )}
    </div>
  );
}

export default DeviceFilterBar;
