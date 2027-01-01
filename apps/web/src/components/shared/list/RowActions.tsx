import { useTranslation } from 'react-i18next';
import { claimSamePageHashClick } from '../../../lib/samePageHashClick';
import { handleActionError } from '../../../lib/runAction';
import { ActionMenu, type ActionMenuItem } from '../ActionMenu';
import type { ActionTargets, ObjectAction, RowFacts } from './types';

export interface RowActionsProps<Row, Q> {
  row: Row;
  rowId: string;
  /** The row's name, for the menu's accessible name. */
  rowLabel: string;
  /** `ActionMenu`'s `noTitle`: the row's name must not appear in a tooltip. */
  noMenuTitle?: boolean;
  actions: readonly ObjectAction<Row, Q>[];
  /** Whether the viewer holds a permission string such as `devices:execute`. */
  permits(permission: string): boolean;
  getRowFacts?(row: Row): RowFacts;
  testId: string;
}

/** The row-surface actions the viewer may use on rows of this list. */
export function rowSurfaceActions<Row, Q>(
  actions: readonly ObjectAction<Row, Q>[],
  permits: (permission: string) => boolean,
): ObjectAction<Row, Q>[] {
  return actions.filter((a) => a.surfaces.includes('row') && (!a.permission || permits(a.permission)));
}

/**
 * The row-surface actions shown on this row: those the viewer may use, minus
 * any whose `visibleFor` leaves this row out (it does not belong to that kind
 * of row at all, so it is omitted rather than shown disabled).
 */
export function visibleRowActions<Row, Q>(
  actions: readonly ObjectAction<Row, Q>[],
  row: Row,
  permits: (permission: string) => boolean,
): ObjectAction<Row, Q>[] {
  return rowSurfaceActions(actions, permits).filter((a) => !a.visibleFor || a.visibleFor(row));
}

function reasonFor<Row, Q>(action: ObjectAction<Row, Q>, row: Row): string | null {
  if (action.blockedReason) return action.blockedReason;
  const verdict = action.appliesTo(row);
  return verdict === true ? null : verdict.reason;
}

const INLINE_BUTTON =
  'inline-flex h-8 shrink-0 items-center whitespace-nowrap rounded-md border bg-background px-2.5 text-sm font-medium hover:bg-muted aria-disabled:cursor-not-allowed aria-disabled:opacity-50 aria-disabled:hover:bg-background';
const MENU_TRIGGER =
  'inline-flex h-8 w-8 items-center justify-center rounded-md text-muted-foreground transition hover:bg-muted hover:text-foreground';

/**
 * A row's actions (ui-coherence rule 3): at most one inline primary action,
 * then the row menu with every other row action. An action that does not apply
 * to the row stays visible, disabled, with its reason; one the viewer lacks the
 * permission for, or whose `visibleFor` leaves this row out, is left out. The
 * inline slot takes the first primary action left. With nothing left the row
 * renders nothing: no menu button and no focus stop.
 */
export function RowActions<Row, Q>({ row, rowId, rowLabel, actions, permits, getRowFacts, noMenuTitle, testId }: RowActionsProps<Row, Q>) {
  const { t } = useTranslation('common');
  const available = visibleRowActions(actions, row, permits);
  const primary = available.find((a) => a.primary);
  const inMenu = available.filter((a) => a !== primary);

  const run = (action: ObjectAction<Row, Q>) => {
    if (reasonFor(action, row) !== null) return;
    const targets: ActionTargets<Q> = { mode: 'ids', ids: [rowId], facts: getRowFacts ? [getRowFacts(row)] : [] };
    // An ActionError was already toasted by runAction; anything else gets a toast here.
    void Promise.resolve()
      .then(() => action.run(targets, [row]))
      .catch((err: unknown) => {
        console.error(`[list] row action "${action.id}" failed`, err);
        handleActionError(err, t('list.actionFailed'));
      });
  };

  const items: ActionMenuItem[] = inMenu.map((action) => {
    const reason = reasonFor(action, row);
    return {
      id: action.id,
      label: action.rowLabel?.(row) ?? action.label,
      description: reason ?? undefined,
      hint: reason === null ? action.hint?.(row) : undefined,
      disabled: reason !== null,
      // One that does not apply is no link: a middle click would open it all the same.
      href: reason === null ? action.href?.(row) : undefined,
      onSelect: () => run(action),
      tone: action.confirm === 'destructive' ? 'destructive' : 'default',
      testId: `${testId}-action-${action.id}-${rowId}`,
    };
  });

  if (available.length === 0) return null;

  const primaryReason = primary ? reasonFor(primary, row) : null;

  return (
    <div className="flex items-center justify-end gap-1">
      {primary?.href && primaryReason === null ? (
        <a
          className={INLINE_BUTTON}
          href={primary.href(row)}
          onClick={(event) => { claimSamePageHashClick(event); run(primary); }}
          aria-label={primary.accessibleName?.(row)}
          data-testid={`${testId}-inline-${primary.id}-${rowId}`}
        >
          {primary.rowLabel?.(row) ?? primary.label}
        </a>
      ) : primary && (
        <button
          type="button"
          className={INLINE_BUTTON}
          aria-label={primary.accessibleName?.(row)}
          aria-disabled={primaryReason !== null ? 'true' : undefined}
          title={primaryReason ?? undefined}
          onClick={() => run(primary)}
          data-testid={`${testId}-inline-${primary.id}-${rowId}`}
        >
          {primary.rowLabel?.(row) ?? primary.label}
        </button>
      )}
      <ActionMenu
        label={t('list.row.menuLabel', { name: rowLabel })}
        items={items}
        testId={`${testId}-menu-${rowId}`}
        triggerClassName={MENU_TRIGGER}
        noTitle={noMenuTitle}
      />
    </div>
  );
}
