import { useEffect, useRef, useState } from 'react';
import type { FilterCondition, FilterConditionGroup } from '@breeze/shared';
import { conditionIsComplete } from '../../../lib/filterConditionCompleteness';
import { ConditionGroup } from '../../filters/ConditionGroup';
import { valueShape } from '../../filters/ConditionRow';
import { defaultFilterValue } from '../../filters/defaultFilterValue';
import { fieldsAt, type FieldLookup } from './fieldLookup';
import { isGroup } from './filterGroup';
import type { FilterSupports } from './types';

/** The group without its half-built rows; null when nothing is left. */
function completeOnly(group: FilterConditionGroup, lookup: FieldLookup): FilterConditionGroup | null {
  const conditions = group.conditions.flatMap((entry): FilterConditionGroup['conditions'] => {
    if (isGroup(entry)) {
      const inner = completeOnly(entry, lookup);
      return inner ? [inner] : [];
    }
    return conditionIsComplete(entry, lookup.get(entry.field)) ? [entry] : [];
  });
  return conditions.length > 0 ? { ...group, conditions } : null;
}

export interface AdvancedFilterProps {
  filter: FilterConditionGroup | null;
  lookup: FieldLookup;
  supports?: FilterSupports;
  /** Two choices on one field as one row; applied here too, so the rows show what the filter holds. */
  normalize(group: FilterConditionGroup): FilterConditionGroup | null;
  onChange(next: FilterConditionGroup | null): void;
  stacked?: boolean;
  testId: string;
}

/** The whole filter as rows and groups. A half-built row stays here; only complete conditions reach the filter. */
export function AdvancedFilter({ filter, lookup, supports, normalize, onChange, stacked, testId }: AdvancedFilterProps) {
  // Starts with no value, so a new row filters on nothing until one is chosen.
  const blank = (): FilterCondition => {
    const field = lookup.offered[0];
    const operator = field?.operators[0] ?? 'equals';
    const waits = valueShape(operator) === 'scalar' || !field;
    return { field: field?.key ?? '', operator, value: waits ? '' : defaultFilterValue(field, operator) };
  };
  const [rows, setRows] = useState<FilterConditionGroup>(() => filter ?? { operator: 'AND', conditions: [blank()] });
  const sent = useRef(JSON.stringify(filter));

  // A change from elsewhere (a chip, a quick filter, Clear) replaces the rows.
  const current = JSON.stringify(filter);
  useEffect(() => {
    if (current === sent.current) return;
    sent.current = current;
    setRows(filter ?? { operator: 'AND', conditions: [blank()] });
    // `current` stands in for the filter, which is a new object on each read of the URL.
  }, [current]);

  return (
    <div data-testid={`${testId}-advanced-panel`}>
      <ConditionGroup
        value={rows}
        onChange={(next) => {
          const shown = normalize(next) ?? next;
          setRows(shown);
          const complete = completeOnly(shown, lookup);
          const text = JSON.stringify(complete);
          if (text === sent.current) return;
          sent.current = text;
          onChange(complete);
        }}
        onRemove={() => {
          setRows({ operator: 'AND', conditions: [blank()] });
          if (sent.current === 'null') return;
          sent.current = 'null';
          onChange(null);
        }}
        filterFields={[...lookup.offered]}
        fieldsAt={(path, condition) => fieldsAt(lookup, condition, rows, path, supports)}
        createCondition={blank}
        stacked={stacked}
      />
    </div>
  );
}
