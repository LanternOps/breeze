import { useId, useRef, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { X } from 'lucide-react';
import { i18n } from '../../../lib/i18n';
import { handleActionError } from '../../../lib/runAction';
import { formatNumber } from '../../../lib/i18n/format';
import { ActionMenu, type ActionMenuItem } from '../ActionMenu';
import { bulkMenuNote, overCapText, type OffLine } from './bulkMenuNote';
import type { MatchingCount, ObjectAction } from './types';
import type { TickedRow } from './useListSelection';

/** An action's standing against the current selection. */
export interface BulkGate {
  eligible: number;
  selected: number;
  /** Why the action cannot run on this selection, or null when it can. */
  reason: string | null;
}

export type BulkGateInput<Row> =
  | { mode: 'ids'; rows: ReadonlyMap<string, TickedRow<Row>> }
  /**
   * `count`: the server's preflight answer; 'pending' while it runs;
   * 'unavailable' when it failed or gave no answer for this action (the action
   * stays disabled); null only when the list has no preflight at all.
   */
  | { mode: 'matching'; selected: number; count: MatchingCount | 'pending' | 'unavailable' | null };

function capReason<Row, Q>(action: ObjectAction<Row, Q>, eligible: number): string | null {
  if (action.maxTargets !== undefined && eligible > action.maxTargets) {
    if (action.overCapReason) return action.overCapReason;
    return overCapText(action, eligible);
  }
  if (action.minTargets !== undefined && eligible < action.minTargets) {
    return i18n.t('common:list.bulk.belowMin', { action: action.label, min: formatNumber(action.minTargets) });
  }
  return null;
}

/** Action ids already warned about a `sameOrg` check without row facts (development only). */
const warnedSameOrgWithoutFacts = new Set<string>();

/**
 * Gates an action on the selected rows it applies to (spec §3.4): from the
 * facts captured at tick time in `ids` mode, from the server's preflight count
 * in `matching` mode. Order in `ids` mode: nothing eligible, then `sameOrg`
 * (eligible rows only; a row without facts counts as an organization of its
 * own), then the cap and the minimum. `visibleFor` plays no part here: it
 * shapes row menus only.
 */
export function gateBulkAction<Row, Q>(action: ObjectAction<Row, Q>, input: BulkGateInput<Row>): BulkGate {
  if (input.mode === 'ids') {
    let eligible = 0;
    const orgs = new Set<string | null>();
    let withoutFacts = 0;
    const refusals = new Set<string>();
    for (const { row, facts } of input.rows.values()) {
      const verdict = action.appliesToFacts && facts ? action.appliesToFacts(facts) : action.appliesTo(row);
      if (verdict !== true) {
        refusals.add(verdict.reason);
        continue;
      }
      eligible += 1;
      if (!action.sameOrg) continue;
      if (facts) orgs.add(facts.orgId);
      else withoutFacts += 1;
    }
    const selected = input.rows.size;
    if (action.blockedReason) return { eligible, selected, reason: action.blockedReason };
    if (eligible === 0 && action.explainIneligible && refusals.size === 1) return { eligible, selected, reason: [...refusals][0]! };
    if (eligible === 0) return { eligible, selected, reason: i18n.t('common:list.bulk.noneEligible', { action: action.label }) };
    if (withoutFacts > 0 && import.meta.env.DEV && !warnedSameOrgWithoutFacts.has(action.id)) {
      warnedSameOrgWithoutFacts.add(action.id);
      console.warn(`[list] action "${action.id}" sets sameOrg but the list gives no row facts, so it is blocked for more than one row; pass getRowFacts.`);
    }
    if (orgs.size + withoutFacts > 1) return { eligible, selected, reason: i18n.t('common:list.bulk.mixedOrg') };
    return { eligible, selected, reason: capReason(action, eligible) };
  }

  const { selected, count } = input;
  if (action.blockedReason) return { eligible: 0, selected, reason: action.blockedReason };
  if (count === 'pending') return { eligible: selected, selected, reason: i18n.t('common:list.bulk.counting') };
  if (count === 'unavailable') return { eligible: 0, selected, reason: i18n.t('common:list.bulk.countFailed') };
  if (count === null) return { eligible: selected, selected, reason: capReason(action, selected) };
  const { eligible } = count;
  if (count.blockReason === 'mixedOrg') return { eligible, selected, reason: i18n.t('common:list.bulk.mixedOrg') };
  if (count.blockReason === 'belowMin' || (action.minTargets !== undefined && eligible < action.minTargets)) {
    return { eligible, selected, reason: i18n.t('common:list.bulk.belowMin', { action: action.label, min: formatNumber(action.minTargets ?? 1) }) };
  }
  if (eligible === 0) return { eligible, selected, reason: i18n.t('common:list.bulk.noneEligible', { action: action.label }) };
  if (count.overCap) {
    return {
      eligible,
      selected,
      reason: action.overCapReason ?? overCapText(action, eligible),
    };
  }
  return { eligible, selected, reason: capReason(action, eligible) };
}

export interface BulkBarProps<Row, Q> {
  /** "3 selected" or "All 3,214 matching selected". */
  selectedLabel: string;
  /** Bulk-surface actions the viewer may use. */
  actions: readonly ObjectAction<Row, Q>[];
  gateFor(action: ObjectAction<Row, Q>): BulkGate;
  onRun(action: ObjectAction<Row, Q>): Promise<void>;
  onClear(): void;
  /** Set when no bulk action can run (the list did not load); shown on every action. */
  unavailable?: string | null;
  /** Shown beside the count when `actions` is empty: why the bar offers nothing. */
  emptyHint?: string;
  /** Shown beside the count: what the selection includes that the list does not draw (#14316). */
  note?: string;
  /** Actions shown as buttons; the rest go to the overflow menu. */
  inlineCount?: number;
  /** Stays in the flow of its list on a phone too, instead of docking to the window. */
  inList?: boolean;
  testId: string;
}

const ACTION_BUTTON =
  'inline-flex h-9 items-center rounded-md border bg-background px-3 text-sm font-medium hover:bg-muted aria-disabled:cursor-not-allowed aria-disabled:opacity-50 aria-disabled:hover:bg-background';
const DESTRUCTIVE_BUTTON =
  'inline-flex h-9 items-center rounded-md border border-destructive/40 bg-background px-3 text-sm font-medium text-destructive hover:bg-destructive/10 aria-disabled:cursor-not-allowed aria-disabled:opacity-50 aria-disabled:hover:bg-background';

// `m-0`: the spacing of its list would lift it off the lower edge, and the messages would not find it docked there (useToastPhonePlace).
const DOCKED_BAR =
  'fixed inset-x-0 bottom-0 z-20 max-sm:m-0 flex flex-wrap items-center gap-2 border-t bg-card px-4 py-3 shadow-lg sm:sticky sm:top-0 sm:rounded-md sm:border sm:px-3 sm:py-2 sm:shadow-xs';
const IN_LIST_BAR = 'sticky top-0 z-20 flex flex-wrap items-center gap-2 rounded-md border bg-card px-3 py-2 shadow-xs';

/**
 * The list's bulk bar: a labelled toolbar with the selected count, the first
 * actions as buttons and the rest in an `ActionMenu`. Docked to the bottom of
 * the viewport on a phone, unless `inList`; from `sm` up it sits above the rows and sticks to
 * the top of the scrolling page, so the count stays in view while rows below
 * the fold are ticked (#14316).
 */
export function BulkBar<Row, Q>({ selectedLabel, actions, gateFor, onRun, onClear, unavailable, emptyHint, note, inlineCount = 3, inList = false, testId }: BulkBarProps<Row, Q>) {
  const { t } = useTranslation('common');
  const barRef = useRef<HTMLDivElement>(null);
  const reasonIdBase = useId();

  const stateOf = (action: ObjectAction<Row, Q>) => {
    if (unavailable) return { disabled: true, hint: unavailable, cap: undefined };
    const gate = gateFor(action);
    if (gate.reason !== null) {
      const cap = gate.reason === overCapText(action, gate.eligible) ? { max: action.maxTargets ?? gate.eligible, eligible: gate.eligible } : undefined;
      return { disabled: true, hint: gate.reason, cap };
    }
    const skipped = gate.selected - gate.eligible;
    const hint = skipped > 0 ? t('list.bulk.skipped', { skipped: formatNumber(skipped), selected: formatNumber(gate.selected) }) : null;
    return { disabled: false, hint, cap: undefined };
  };

  /** Runs the action, then puts focus back on `trigger` if the action's dialog left it nowhere. */
  const runFrom = async (action: ObjectAction<Row, Q>, trigger: () => HTMLElement | null) => {
    try {
      await onRun(action);
    } catch (err) {
      // An ActionError was already toasted by runAction; anything else gets a toast here.
      console.error(`[list] bulk action "${action.id}" failed`, err);
      handleActionError(err, t('list.actionFailed'));
    } finally {
      const el = trigger();
      const active = document.activeElement;
      if (el?.isConnected && (!active || active === document.body)) el.focus();
    }
  };

  const inline = actions.slice(0, inlineCount);
  const overflow = actions.slice(inlineCount);
  const moreTrigger = () => barRef.current?.querySelector<HTMLElement>(`[data-testid="${testId}-more"]`) ?? null;

  const overflowStates = overflow.map((action) => ({ action, ...stateOf(action) }));
  const menuNote = bulkMenuNote(overflowStates.flatMap(({ action, disabled, hint, cap }): OffLine[] => (disabled && hint ? [{ id: action.id, reason: hint, cap }] : [])), overflow.length);
  const items: ActionMenuItem[] = overflowStates.map(({ action, disabled, hint }) => {
    const byNote = menuNote?.ids.has(action.id) ?? false;
    return {
      id: action.id,
      label: action.label,
      description: byNote ? undefined : hint ?? undefined,
      describedByNote: byNote,
      disabled,
      tone: action.confirm === 'destructive' ? 'destructive' : 'default',
      testId: `${testId}-action-${action.id}`,
      onSelect: () => void runFrom(action, moreTrigger),
    };
  });

  // A disabled button's reason is shown as text and wired with aria-describedby,
  // so a keyboard or screen-reader user gets it without hovering (#14316).
  // Identical reasons share one line.
  const disabledReasons: string[] = [];
  for (const action of inline) {
    const { disabled, hint } = stateOf(action);
    if (disabled && hint && !disabledReasons.includes(hint)) disabledReasons.push(hint);
  }
  const reasonIdFor = (hint: string) => `${reasonIdBase}-reason-${disabledReasons.indexOf(hint)}`;

  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    const controls = Array.from(barRef.current?.querySelectorAll<HTMLElement>('button') ?? []);
    const index = controls.indexOf(event.target as HTMLElement);
    if (index === -1 || controls.length === 0) return;
    event.preventDefault();
    const next =
      event.key === 'Home' ? 0
      : event.key === 'End' ? controls.length - 1
      : event.key === 'ArrowLeft' ? Math.max(0, index - 1)
      : Math.min(controls.length - 1, index + 1);
    controls[next]?.focus();
  };

  return (
    <div
      ref={barRef}
      role="toolbar"
      aria-label={t('list.bulk.toolbarLabel')}
      onKeyDown={onKeyDown}
      data-testid={testId}
      className={inList ? IN_LIST_BAR : DOCKED_BAR}
      data-selection-bar={inList ? undefined : ""}
    >
      <span className="mr-1 text-sm font-medium tabular-nums" data-testid={`${testId}-count`}>
        {selectedLabel}
      </span>
      {note && (
        <span className="text-sm text-muted-foreground" data-testid={`${testId}-note`}>
          {note}
        </span>
      )}
      {actions.length === 0 && emptyHint && (
        <span className="text-sm text-muted-foreground" data-testid={`${testId}-empty-hint`}>
          {emptyHint}
        </span>
      )}
      {inline.map((action) => {
        const { disabled, hint } = stateOf(action);
        return (
          <button
            key={action.id}
            type="button"
            className={action.confirm === 'destructive' ? DESTRUCTIVE_BUTTON : ACTION_BUTTON}
            aria-disabled={disabled ? 'true' : undefined}
            title={hint ?? undefined}
            aria-describedby={disabled && hint ? reasonIdFor(hint) : undefined}
            data-testid={`${testId}-action-${action.id}`}
            onClick={(event: ReactMouseEvent<HTMLButtonElement>) => {
              if (disabled) return;
              const trigger = event.currentTarget;
              void runFrom(action, () => trigger);
            }}
          >
            {action.label}
          </button>
        );
      })}
      {items.length > 0 && <ActionMenu label={t('list.bulk.more')} items={items} note={menuNote?.text} testId={`${testId}-more`} />}
      <button
        type="button"
        className="ml-auto inline-flex h-9 items-center gap-1.5 rounded-md px-3 text-sm font-medium text-muted-foreground hover:bg-muted hover:text-foreground"
        onClick={onClear}
        data-testid={`${testId}-clear`}
      >
        <X className="h-4 w-4" aria-hidden="true" />
        {t('list.selection.clear')}
      </button>
      {disabledReasons.map((reason) => (
        <span
          key={reason}
          id={reasonIdFor(reason)}
          className="w-full text-xs text-muted-foreground"
          data-testid={`${testId}-disabled-reason`}
        >
          {reason}
        </span>
      ))}
    </div>
  );
}
