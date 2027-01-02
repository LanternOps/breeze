import { Fragment, useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type MutableRefObject, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { AlertTriangle, Lock, X } from 'lucide-react';
import type { FilterCondition, FilterConditionGroup, FilterFieldDefinition } from '@breeze/shared';
import { useClickOutside } from '../../../hooks/useClickOutside';
import { formatNumber } from '../../../lib/i18n/format';
import { ConditionEditor } from './ConditionEditor';
import { conditionIsReady } from './conditionIsReady';
import { conditionText } from './conditionText';
import { enterInValue } from '../../filters/enterKey';
import { fieldAt, fieldForNew, type FieldLookup } from './fieldLookup';
import { editRefusals, isAnyOf, isGroup, ownConditions, refusals, removeAt, replaceAt, withCondition } from './filterGroup';
import type { PartId } from './partId';
import type { ConditionEditorSlot, FilterSupports, PresetChip } from './types';

const useIsomorphicLayoutEffect = typeof window === 'undefined' ? useEffect : useLayoutEffect;
const EDITOR_WIDTH = 288;

export interface ActiveChipsProps {
  filter: FilterConditionGroup | null;
  /** Changes with the filter and the list it is of: an editor open on another one closes without applying. */
  filterKey: string;
  lookup: FieldLookup;
  supports?: FilterSupports;
  /** What the list starts with: such a condition's chip says so. */
  impliedConditions?: readonly FilterCondition[];
  /** A field just added whose condition has no value yet; drawn last, with its editor open. */
  draft: FilterCondition | null;
  presetChip?: PresetChip;
  /** The link's filter cannot be read. */
  unreadable: boolean;
  /** What a condition reads as, when a quick filter names it. */
  labelFor?(condition: FilterCondition): string | undefined;
  valueFooter?(field: FilterFieldDefinition, condition: FilterCondition): ReactNode;
  conditionEditor?: ConditionEditorSlot;
  onEdit(next: FilterConditionGroup): void;
  onRemove(next: FilterConditionGroup | null): void;
  /** The draft's editor closed: `condition` when it holds a value and was not cancelled. */
  onDraftDone(condition: FilterCondition | null): void;
  /** Absent: a nested group cannot be opened here, only removed. */
  onOpenAdvanced?(): void;
  /** Where focus goes once the row is drawn again: a chip that took a removed one's place, or a condition's own. */
  focusNext: MutableRefObject<number | FilterCondition | null>;
  /** Focus goes here when no chip is left to take it. */
  focusFallback(): void;
  onClear?(): void;
  idOf: PartId;
}

const CHIP = 'inline-flex max-w-full items-center gap-1 rounded-full border pl-2.5 text-xs max-sm:min-h-10';
const CHIP_BUTTON = 'min-w-0 truncate py-1 text-left hover:underline max-sm:min-h-10';
const REMOVE = 'inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full hover:bg-muted hover:text-destructive max-sm:h-10 max-sm:w-10';

/** The condition itself, else the last one on its field: its choices can have been merged into it. */
function placeOfCondition(conditions: FilterConditionGroup['conditions'], target: FilterCondition): number {
  const same = conditions.findIndex((c) => JSON.stringify(c) === JSON.stringify(target));
  return same >= 0 ? same : conditions.findLastIndex((c) => !isGroup(c) && c.field === target.field);
}

/**
 * The bar's active row: the page's locked preset, the filter's top-level
 * conditions as chips, and Clear. A chip opens its editor; a nested group is
 * one chip that opens Advanced. Edits apply when the editor closes; Escape
 * leaves the condition as it was.
 */
export function ActiveChips(props: ActiveChipsProps) {
  const { filter, filterKey, lookup, supports, draft, presetChip, unreadable, labelFor, valueFooter, conditionEditor, idOf } = props;
  const { t } = useTranslation('common');
  const rowRef = useRef<HTMLDivElement>(null);
  const reasonId = useId();
  const { focusFallback, focusNext } = props;

  useEffect(() => {
    const target = focusNext.current;
    if (target === null) return;
    focusNext.current = null;
    const conditions = filter?.conditions ?? [];
    const index =
      typeof target === 'number'
        ? Math.min(target, conditions.length - 1)
        : placeOfCondition(conditions, target);
    const chip = index < 0 ? null : rowRef.current?.querySelector<HTMLElement>(`[data-chip="${index}"]`);
    if (chip) chip.focus();
    else focusFallback();
  });

  const refused = refusals(supports, filter);
  const reasons = [...new Set(refused.map((r) => r.reason))];
  const reasonsAt = (index: number) => [...new Set(refused.filter((r) => r.path[0] === index).map((r) => r.reason))];

  const own = ownConditions(filter, props.impliedConditions);

  const remove = (index: number) => {
    if (!filter) return;
    focusNext.current = index;
    props.onRemove(removeAt(filter, index));
  };

  // Mounted while it has nothing to show, so focus still finds its way when the last chip goes.
  if (!presetChip && !unreadable && !filter && !draft && !props.onClear) return null;
  return (
    <div className="space-y-1.5">
      <div ref={rowRef} className="flex flex-wrap items-center gap-2" data-testid={idOf('active')}>
        {presetChip?.onRemove && (
          <span className={`${CHIP} bg-muted py-1 pr-1 font-medium`} data-testid={presetChip.testId ?? idOf('preset')}>
            <span className="min-w-0 truncate" title={presetChip.label}>{presetChip.label}</span>
            <button
              type="button"
              onClick={(event) => {
                presetChip.onRemove?.();
                // The button goes away with its chip. A page that has put the focus somewhere itself keeps it there.
                const { activeElement } = document;
                if (activeElement === event.currentTarget || activeElement === document.body) focusFallback();
              }}
              aria-label={t('filterBar.remove', { filter: presetChip.label })}
              className={REMOVE}
            >
              <X className="h-3 w-3" aria-hidden="true" />
            </button>
          </span>
        )}
        {presetChip && !presetChip.onRemove && (
          <span
            className={`${CHIP} bg-muted py-1 pr-2.5 font-medium`}
            title={t('list.preset.locked')}
            data-testid={presetChip.testId ?? idOf('preset')}
          >
            <Lock className="h-3 w-3 shrink-0" aria-hidden="true" />
            <span className="min-w-0 truncate" title={presetChip.label}>{presetChip.label}</span>
            <span className="sr-only">{t('list.preset.locked')}</span>
          </span>
        )}
        {unreadable && (
          <span
            className={`${CHIP} border-warning/30 bg-warning/15 py-1 pr-2.5 font-medium text-warning-ink`}
            data-testid={idOf('unreadable')}
          >
            <AlertTriangle className="h-3 w-3 shrink-0" aria-hidden="true" />
            {t('filterBar.unreadable.chip')}
          </span>
        )}
        {filter?.conditions.map((entry, index) => {
          const chipReasons = reasonsAt(index);
          const shared = {
            index,
            reason: chipReasons.length > 0 ? chipReasons.join(' ') : null,
            reasonId: `${reasonId}-reasons`,
            onRemove: () => remove(index),
          };
          return (
            // The place in the group is what an edit writes to. With the condition in the key, an open
            // editor closes when another condition takes its place, and never writes over it.
            <Fragment key={`${index}-${JSON.stringify(entry)}`}>
              {index > 0 && isAnyOf(filter) && <span className="text-xs text-muted-foreground">{t('filterBar.or')}</span>}
              {isGroup(entry) ? (
                <GroupChip {...shared} group={entry} onOpen={props.onOpenAdvanced} part={`chip-${index}`} idOf={idOf} />
              ) : (
                <ConditionChip
                  {...shared}
                  filterKey={filterKey}
                  condition={entry}
                  implied={!own.includes(entry)}
                  field={lookup.get(entry.field)}
                  label={labelFor?.(entry)}
                  editorField={(field, condition) => fieldAt(field, condition, filter, [index], supports)}
                  refusedWhy={(condition) => editRefusals(supports, filter, replaceAt(filter, [index], condition), index)}
                  valueFooter={valueFooter}
                  onDone={(next, byKeyboard) => {
                    if (!next) return;
                    if (byKeyboard) focusNext.current = index;
                    props.onEdit(replaceAt(filter, [index], next));
                  }}
                  conditionEditor={conditionEditor}
                  part={`chip-${entry.field}`}
                  idOf={idOf}
                />
              )}
            </Fragment>
          );
        })}
        {draft && (
          <ConditionChip
            key={`draft-${draft.field}`}
            filterKey={filterKey}
            condition={draft}
            field={lookup.get(draft.field)}
            editorField={(field, condition) => fieldForNew(lookup, field, condition, filter, supports)}
            refusedWhy={(condition) => editRefusals(supports, filter, withCondition(filter, condition, lookup.holdsOne))}
            valueFooter={valueFooter}
            startOpen
            reason={null}
            reasonId={reasonId}
            onRemove={() => {
              props.onDraftDone(null);
              focusFallback();
            }}
            onDone={(next, byKeyboard) => {
              // The draft chip goes: the condition's own chip takes focus, or the control that added it.
              if (byKeyboard && next) focusNext.current = next;
              else if (byKeyboard) focusFallback();
              props.onDraftDone(next);
            }}
            conditionEditor={conditionEditor}
            part={`chip-${draft.field}`}
            idOf={idOf}
          />
        )}
        {props.onClear && (
          <button
            type="button"
            onClick={props.onClear}
            data-testid={idOf('clear')}
            className="ml-auto inline-flex min-h-6 items-center rounded-md px-1 text-xs font-medium text-muted-foreground hover:text-foreground max-sm:min-h-10"
          >
            {t('filterBar.clear')}
          </button>
        )}
      </div>
      {reasons.length > 0 && (
        <p id={`${reasonId}-reasons`} className="text-xs text-warning-ink" data-testid={idOf('reasons')}>
          {reasons.join(' ')}
        </p>
      )}
    </div>
  );
}

interface SharedChipProps {
  /** Why the page cannot send it, or null. */
  reason: string | null;
  reasonId: string;
  onRemove(): void;
  /** The chip's name for `idOf`. */
  part: string;
  idOf: PartId;
}

const toneOf = (reason: string | null, applied = true) =>
  reason !== null
    ? 'border-warning/30 bg-warning/15 text-warning-ink'
    : applied
      ? 'bg-primary/10 text-foreground'
      : 'border-dashed text-muted-foreground';

function RefusedMark({ reason }: { reason: string | null }) {
  const { t } = useTranslation('common');
  if (reason === null) return null;
  return (
    <>
      <AlertTriangle className="h-3 w-3 shrink-0" aria-hidden="true" />
      <span className="sr-only">{t('filterBar.refused')}</span>
    </>
  );
}

function GroupChip({ index, group, reason, reasonId, onRemove, onOpen, part, idOf }: SharedChipProps & { index: number; group: FilterConditionGroup; onOpen?: () => void }) {
  const { t } = useTranslation('common');
  const count = countConditions(group);
  const text = t('filterBar.nested', { count, formatted: formatNumber(count) });
  return (
    <span className={`${CHIP} pr-1 ${toneOf(reason)}`} title={reason ?? undefined}>
      <RefusedMark reason={reason} />
      {onOpen ? (
        <button
          type="button"
          onClick={onOpen}
          data-chip={index}
          data-testid={idOf(part)}
          aria-describedby={reason ? reasonId : undefined}
          title={t('filterBar.openInAdvanced')}
          className={CHIP_BUTTON}
        >
          {text}
        </button>
      ) : (
        <span className="py-1" data-testid={idOf(part)}>{text}</span>
      )}
      <button
        type="button"
        onClick={onRemove}
        aria-label={t('filterBar.remove', { filter: text })}
        data-chip={onOpen ? undefined : index}
        data-testid={idOf(`${part}-remove`)}
        className={REMOVE}
      >
        <X className="h-3 w-3" aria-hidden="true" />
      </button>
    </span>
  );
}

const countConditions = (group: FilterConditionGroup): number =>
  group.conditions.reduce((n, entry) => n + (isGroup(entry) ? countConditions(entry) : 1), 0);

interface ConditionChipProps extends SharedChipProps {
  index?: number;
  filterKey: string;
  condition: FilterCondition;
  /** The list starts with it. */
  implied?: boolean;
  /** Undefined: a field this list does not know; the chip can only be removed. */
  field: FilterFieldDefinition | undefined;
  label?: string;
  editorField(field: FilterFieldDefinition, condition: FilterCondition): FilterFieldDefinition;
  /** Why the list would refuse the condition as edited; empty when it takes it. */
  refusedWhy(condition: FilterCondition): string[];
  valueFooter?(field: FilterFieldDefinition, condition: FilterCondition): ReactNode;
  conditionEditor?: ConditionEditorSlot;
  startOpen?: boolean;
  /** The editor closed; `next` is null when nothing is to be applied. */
  onDone(next: FilterCondition | null, byKeyboard: boolean): void;
}

function ConditionChip({ index, filterKey, condition, implied = false, field, label, reason, reasonId, editorField, refusedWhy, valueFooter, startOpen = false, conditionEditor, onRemove, onDone, part, idOf }: ConditionChipProps) {
  const { t } = useTranslation('common');
  const [open, setOpen] = useState(startOpen);
  const [openedOn, setOpenedOn] = useState(filterKey);
  if (open && openedOn !== filterKey) setOpen(false);
  const [edited, setEdited] = useState(condition);
  const [alignRight, setAlignRight] = useState(false);
  const [atBottom, setAtBottom] = useState(false);
  const ref = useRef<HTMLSpanElement>(null);
  const editorRef = useRef<HTMLDivElement>(null);
  const impliedId = useId();

  // One without a value yet is not refused, it is not ready.
  const ready = conditionIsReady(edited, field);
  const refused = open && ready ? refusedWhy(edited) : [];
  const mayApply = ready && refused.length === 0;

  const start = () => {
    setEdited(condition);
    setOpenedOn(filterKey);
    setOpen(true);
  };
  const close = useCallback(
    (how: 'apply' | 'outside' | 'cancel') => {
      setOpen(false);
      const changed = startOpen || JSON.stringify(edited) !== JSON.stringify(condition);
      const next = how !== 'cancel' && changed && mayApply ? edited : null;
      // A click outside has chosen its own focus. Before `onDone`, which moves it on when this chip goes.
      if (how !== 'outside') ref.current?.querySelector<HTMLElement>('[data-chip]')?.focus();
      onDone(next, how !== 'outside');
    },
    [startOpen, edited, condition, mayApply, onDone],
  );
  useClickOutside(open, ref, () => close('outside'));

  // Before paint: near the right edge of the window the editor opens to the left. Below `sm` it does not
  // scroll with the page, so one that would end below the window is held at its lower edge.
  useIsomorphicLayoutEffect(() => {
    setAtBottom(open && (editorRef.current?.getBoundingClientRect().bottom ?? 0) > window.innerHeight);
    if (!open || !ref.current) return;
    setAlignRight(ref.current.getBoundingClientRect().left + EDITOR_WIDTH > window.innerWidth);
  }, [open]);
  useEffect(() => {
    if (!open) return;
    // A number or text field just added waits for its value, so typing goes there at once.
    const box = startOpen ? editorRef.current?.querySelector<HTMLElement>('[data-single-value]') : null;
    (box ?? editorRef.current?.querySelector<HTMLElement>('select, input'))?.focus();
  }, [open]);

  const text = field ? (label ?? conditionText(field, condition)) : t('filterBar.unknownField', { field: condition.field });
  // A condition with no value says nothing yet: a page leaves it out of its query.
  const applied = conditionIsReady(condition);
  const shown = field && !applied ? t('filterBar.notApplied', { field: field.label }) : text;
  const editing = open && field ? editorField(field, edited) : null;

  const onKeyDown = (event: KeyboardEvent) => {
    if (enterInValue(event)) {
      // Unlike Apply on a field just added, it does not take away one that has no value yet.
      if (mayApply) close('apply');
      return;
    }
    if (event.key !== 'Escape') return;
    event.preventDefault();
    event.stopPropagation();
    close('cancel');
  };

  return (
    <span ref={ref} className="relative inline-block max-w-full">
      <span className={`${CHIP} pr-1 ${implied && reason === null ? 'bg-muted' : toneOf(reason, applied)}`} title={reason ?? (implied ? t('filterBar.implied') : undefined)}>
        <RefusedMark reason={reason} />
        {field ? (
          <button
            type="button"
            onClick={() => (open ? close('apply') : start())}
            aria-expanded={open}
            aria-haspopup="dialog"
            aria-describedby={[reason && reasonId, implied && impliedId].filter(Boolean).join(' ') || undefined}
            data-chip={index ?? 'draft'}
            data-applied={applied}
            data-testid={idOf(part)}
            className={CHIP_BUTTON}
          >
            {shown}
          </button>
        ) : (
          <span className="min-w-0 truncate py-1" title={reason ? `${shown}. ${reason}` : shown} data-testid={idOf(part)}>{shown}</span>
        )}
        <button
          type="button"
          onClick={() => {
            setOpen(false);
            onRemove();
          }}
          aria-label={t('filterBar.remove', { filter: shown })}
          data-chip={field ? undefined : index}
          data-testid={idOf(`${part}-remove`)}
          className={REMOVE}
        >
          <X className="h-3 w-3" aria-hidden="true" />
        </button>
        {implied && <span id={impliedId} className="sr-only">{t('filterBar.implied')}</span>}
      </span>
      {editing && (
        <div
          ref={editorRef}
          role="dialog"
          aria-label={editing.label}
          onKeyDown={onKeyDown}
          data-testid={idOf(`${part}-editor`)}
          className={`absolute top-full z-30 mt-1 w-72 rounded-md border bg-popover p-3 shadow-lg max-sm:fixed max-sm:inset-x-4 max-sm:top-auto max-sm:w-auto ${atBottom ? 'max-sm:bottom-4' : ''} ${alignRight ? 'right-0' : 'left-0'}`}
        >
          <ConditionEditor
            field={editing}
            condition={edited}
            onChange={setEdited}
            onApply={() => close('apply')}
            // On a field just added, Apply without a value takes it away again.
            ready={mayApply || (startOpen && !ready)}
            refused={refused}
            footer={valueFooter?.(editing, edited)}
            editor={conditionEditor?.(editing, edited, setEdited)}
            testId={idOf(`${part}-apply`)}
          />
        </div>
      )}
    </span>
  );
}
