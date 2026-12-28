import { useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import type { ListRowSelection } from './parts';

const boxClass = 'h-4 w-4 shrink-0 rounded border-border disabled:cursor-not-allowed disabled:opacity-50';

/** "Select all on this page", for a body that has no header row to carry it. */
export function SelectPageBox<Row>({ selection, testId }: { selection: ListRowSelection<Row>; testId: string }) {
  const { t } = useTranslation('common');
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (ref.current) ref.current.indeterminate = selection.pageState === 'some';
  }, [selection.pageState]);
  return (
    <label className="inline-flex cursor-pointer items-center gap-2 text-sm text-muted-foreground">
      <input
        ref={ref}
        type="checkbox"
        checked={selection.pageState === 'all'}
        onChange={() => selection.onTogglePage()}
        data-testid={testId}
        className={boxClass}
      />
      {t('list.selection.selectPage')}
    </label>
  );
}

/** The checkbox of one row; with Shift it ticks the range from the last one. */
export function SelectRowBox<Row>({ row, id, selection, testId }: { row: Row; id: string; selection: ListRowSelection<Row>; testId: string }) {
  const { t } = useTranslation('common');
  const reason = selection.selectableReason(row);
  return (
    <input
      type="checkbox"
      aria-label={t('list.selection.selectRow', { name: selection.rowLabel(row) })}
      checked={selection.isSelected(id)}
      disabled={reason !== null}
      title={reason ?? undefined}
      onChange={() => {}}
      onClick={(e) => selection.onToggleRow(row, e.shiftKey)}
      data-testid={testId}
      className={boxClass}
    />
  );
}
