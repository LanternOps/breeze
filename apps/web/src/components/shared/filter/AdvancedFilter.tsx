import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { AlertTriangle } from 'lucide-react';
import type { FilterCondition, FilterConditionGroup, FilterOperator } from '@breeze/shared';
import { ConditionGroup } from '../../filters/ConditionGroup';
import { valueShape } from '../../filters/ConditionRow';
import { defaultFilterValue } from '../../filters/defaultFilterValue';
import { operatorLabel } from '../../filters/OperatorSelector';
import { readDamagedFilter, type DamagedPart } from '../list/listFilterCodec';
import { conditionIsReady } from './conditionIsReady';
import { fieldsAt, type FieldLookup } from './fieldLookup';
import { isGroup } from './filterGroup';
import type { ConditionEditorSlot, FilterSupports } from './types';

/** The group without its half-built rows; null when nothing is left. */
function completeOnly(group: FilterConditionGroup, lookup: FieldLookup): FilterConditionGroup | null {
  const conditions = group.conditions.flatMap((entry): FilterConditionGroup['conditions'] => {
    if (isGroup(entry)) {
      const inner = completeOnly(entry, lookup);
      return inner ? [inner] : [];
    }
    return conditionIsReady(entry, lookup.get(entry.field)) ? [entry] : [];
  });
  return conditions.length > 0 ? { ...group, conditions } : null;
}

/** How many of the group's conditions are not whole. */
function halfBuilt(group: FilterConditionGroup, lookup: FieldLookup): number {
  return group.conditions.reduce(
    (n, entry) => n + (isGroup(entry) ? halfBuilt(entry, lookup) : conditionIsReady(entry, lookup.get(entry.field)) ? 0 : 1),
    0,
  );
}

export interface AdvancedFilterProps {
  filter: FilterConditionGroup | null;
  /**
   * The link value of a filter that cannot be read. The rows show what of it
   * can, under a notice that names the rest. Nothing is applied until a row is
   * edited or the group removed.
   */
  unreadableFilter?: string;
  lookup: FieldLookup;
  supports?: FilterSupports;
  /** Two choices on one field as one row; applied here too, so the rows show what the filter holds. */
  normalize(group: FilterConditionGroup): FilterConditionGroup | null;
  onChange(next: FilterConditionGroup | null): void;
  conditionEditor?: ConditionEditorSlot;
  /** Drawn under the rows, for the conditions that are complete. */
  footer?(filter: FilterConditionGroup | null): ReactNode;
  stacked?: boolean;
  testId: string;
}

/** The whole filter as rows and groups. A half-built row stays here; only complete conditions reach the filter. */
export function AdvancedFilter({ filter, unreadableFilter, lookup, supports, normalize, onChange, conditionEditor, footer, stacked, testId }: AdvancedFilterProps) {
  const damaged = useMemo(() => (unreadableFilter === undefined ? null : readDamagedFilter(unreadableFilter)), [unreadableFilter]);
  const start = damaged ? damaged.rest : filter;

  // Starts with no value, so a new row filters on nothing until one is chosen.
  const blank = (): FilterCondition => {
    const field = lookup.offered[0];
    const operator = field?.operators[0] ?? 'equals';
    const waits = valueShape(operator) === 'scalar' || !field;
    return { field: field?.key ?? '', operator, value: waits ? '' : defaultFilterValue(field, operator) };
  };
  const [rows, setRows] = useState<FilterConditionGroup>(() => start ?? { operator: 'AND', conditions: [blank()] });
  // What the rows were last in step with: the filter, or the readable part of a damaged one.
  const sent = useRef(JSON.stringify(start));

  // A change from elsewhere (a chip, a quick filter, a group's rule, Clear) replaces the rows.
  const current = JSON.stringify(start);
  useEffect(() => {
    if (current === sent.current) return;
    sent.current = current;
    setRows(start ?? { operator: 'AND', conditions: [blank()] });
    // `current` stands in for the filter, which is a new object on each read of the URL.
  }, [current]);

  return (
    <div className="space-y-2" data-testid={testId}>
      {damaged && <DamagedNotice parts={damaged.parts} lookup={lookup} />}
      <ConditionGroup
        value={rows}
        onChange={(next) => {
          const shown = normalize(next) ?? next;
          setRows(shown);
          const complete = completeOnly(shown, lookup);
          const text = JSON.stringify(complete);
          if (text === sent.current) return;
          if (start) {
            // A filter that came with a condition without a value (from a link) is held whole, and the rows
            // wait with it until that condition gets its value or goes: without it the list would show more.
            const waiting = halfBuilt(start, lookup);
            if (waiting > 0 && halfBuilt(shown, lookup) >= waiting) return;
            // A new row alone changes nothing, also when the rows now show two choices on a field as one.
            const same = normalize(start);
            if (waiting === 0 && text === JSON.stringify(same && completeOnly(same, lookup))) return;
          }
          sent.current = text;
          onChange(complete);
        }}
        onRemove={() => {
          setRows({ operator: 'AND', conditions: [blank()] });
          // A damaged filter is there to be cleared also when none of it could be read.
          if (sent.current === 'null' && !damaged) return;
          sent.current = 'null';
          onChange(null);
        }}
        filterFields={[...lookup.offered]}
        fieldsAt={(path, condition) => fieldsAt(lookup, condition, rows, path, supports)}
        createCondition={blank}
        conditionEditor={conditionEditor}
        stacked={stacked}
      />
      {footer && <div className="text-xs text-muted-foreground">{footer(damaged ? null : filter)}</div>}
    </div>
  );
}

/** Says that the rows are not the whole filter, and names what is missing. */
function DamagedNotice({ parts, lookup }: { parts: readonly DamagedPart[]; lookup: FieldLookup }) {
  const { t } = useTranslation('common');
  const nameOf = (part: DamagedPart): string => {
    if (part.kind === 'group') return t('filterBar.unreadable.group');
    if (part.field === undefined) return t('filterBar.unreadable.condition');
    const label = lookup.get(part.field)?.label ?? part.field;
    return part.operator === undefined ? label : `${label} ${operatorLabel(part.operator as FilterOperator)}`;
  };
  return (
    <div role="alert" className="flex items-start gap-2 rounded-md border border-warning/30 bg-warning/15 px-3 py-2 text-sm text-warning-ink">
      <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
      <div className="min-w-0 space-y-1">
        <p>{t('filterBar.unreadable.notice')}</p>
        {parts.length > 0 && (
          <>
            <p>{t('filterBar.unreadable.missing')}</p>
            <ul className="list-disc pl-5">
              {parts.map((part, i) => (
                <li key={i} className="break-words">{nameOf(part)}</li>
              ))}
            </ul>
          </>
        )}
      </div>
    </div>
  );
}
