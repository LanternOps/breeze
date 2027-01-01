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
import { enterInValue } from '../../filters/enterKey';
import { fieldsAt, type FieldLookup } from './fieldLookup';
import { isGroup, refusals, rowRefusals } from './filterGroup';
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

/** Whether a condition at any depth is not whole. */
const hasHalfBuilt = (group: FilterConditionGroup, lookup: FieldLookup): boolean =>
  group.conditions.some((entry) => (isGroup(entry) ? hasHalfBuilt(entry, lookup) : !conditionIsReady(entry, lookup.get(entry.field))));

export interface AdvancedFilterProps {
  filter: FilterConditionGroup | null;
  /** Changes with the filter and the list it is of: rows not applied yet go when it does. */
  filterKey: string;
  /**
   * The link value of a filter that cannot be read. The rows show what of it
   * can, under a notice that names the rest. Nothing is applied until a row is
   * edited or the group removed.
   */
  unreadableFilter?: string;
  lookup: FieldLookup;
  supports?: FilterSupports;
  /** Joins a new choice with the one before it on a field that holds one value; applied here too, so the rows show what the filter holds. */
  normalize(before: FilterConditionGroup | null, group: FilterConditionGroup): FilterConditionGroup | null;
  onChange(next: FilterConditionGroup | null): void;
  conditionEditor?: ConditionEditorSlot;
  /** Drawn under the rows for the applied filter; null while the list holds it or a condition has no usable value, so nothing is counted for rows that are not shown. */
  footer?(filter: FilterConditionGroup | null): ReactNode;
  stacked?: boolean;
  testId: string;
}

/** The whole filter as rows and groups. A half-built row stays here; only complete conditions reach the filter. */
export function AdvancedFilter({ filter, filterKey, unreadableFilter, lookup, supports, normalize, onChange, conditionEditor, footer, stacked, testId }: AdvancedFilterProps) {
  const { t } = useTranslation('common');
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
  const shownKey = useRef(filterKey);
  // An edit made here is on its way back as the filter; the rows stay, with what is still being built in them.
  const own = useRef(false);

  // A change from elsewhere (a chip, a quick filter, a group's rule, Clear) replaces the rows.
  const current = JSON.stringify(start);
  useEffect(() => {
    if (shownKey.current === filterKey) return;
    shownKey.current = filterKey;
    const mine = own.current && current === sent.current;
    own.current = false;
    if (mine) return;
    sent.current = current;
    setRows(start ?? { operator: 'AND', conditions: [blank()] });
    // The key stands in for the filter, which is a new object on each read of the URL.
  }, [filterKey]);

  // Not counted: a filter the list refuses, or one with a value that does not suit its field.
  const uncounted = damaged !== null || (filter !== null && (hasHalfBuilt(filter, lookup) || refusals(supports, filter).length > 0));
  // Merged again without the rows still being built: those keep two choices on their field apart.
  const applicable = (group: FilterConditionGroup) => {
    const complete = completeOnly(group, lookup);
    return complete && normalize(start, complete);
  };
  // Why the rows as they are may not reach the list; it keeps its filter until they may.
  const held = rowRefusals(supports, start, applicable(rows));
  const apply = (next: FilterConditionGroup | null) => {
    sent.current = JSON.stringify(next);
    own.current = true;
    onChange(next);
  };

  return (
    // A value applies as it is typed; Enter only must not submit a form around the filter.
    <div className="space-y-2" data-testid={testId} onKeyDown={enterInValue}>
      {damaged && <DamagedNotice parts={damaged.parts} lookup={lookup} />}
      <ConditionGroup
        value={rows}
        onChange={(next) => {
          const shown = normalize(start, next) ?? next;
          setRows(shown);
          const complete = applicable(shown);
          const text = JSON.stringify(complete);
          if (text === sent.current || rowRefusals(supports, start, complete).length > 0) return;
          if (start) {
            // A filter that came with a condition without a value (from a link) is held whole. The rows wait
            // with it until every condition has a value: without the others the list would show more.
            const waiting = hasHalfBuilt(start, lookup);
            if (waiting && hasHalfBuilt(shown, lookup)) return;
            // A new row alone changes nothing, also when the rows now show two choices on a field as one.
            if (!waiting && text === JSON.stringify(applicable(start))) return;
          }
          apply(complete);
        }}
        onRemove={() => {
          setRows({ operator: 'AND', conditions: [blank()] });
          // A damaged filter is there to be cleared also when none of it could be read.
          if (sent.current === 'null' && !damaged) return;
          apply(null);
        }}
        filterFields={[...lookup.offered]}
        fieldsAt={(path, condition) => fieldsAt(lookup, condition, rows, path, supports)}
        createCondition={blank}
        conditionEditor={conditionEditor}
        stacked={stacked}
      />
      {/* Always here, so that a screen reader reads the reason when it appears. */}
      <div role="status" className={held.length > 0 ? 'text-xs text-warning-ink' : 'sr-only'}>
        {held.length > 0 && <p data-testid={`${testId}-held`}>{t('filterBar.heldBack')} {held.join(' ')}</p>}
      </div>
      {footer && <div className="text-xs text-muted-foreground">{footer(uncounted ? null : filter)}</div>}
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
    return part.operator === undefined ? label : `${label} ${operatorLabel(part.operator as FilterOperator, part.field)}`;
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
