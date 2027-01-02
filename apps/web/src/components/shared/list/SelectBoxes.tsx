import { useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { cn } from '@/lib/utils';
import type { ListRowSelection } from './parts';

const boxClass = 'print:hidden h-5 w-5 shrink-0 rounded border-border disabled:cursor-not-allowed disabled:opacity-50';

interface SelectPageBoxProps<Row> {
  selection: ListRowSelection<Row>;
  testId: string;
  /** For a list without pages, or a part of a list. Default: "Select all on this page". */
  label?: string;
  /** In a header cell: the label is for screen readers only. */
  hideLabel?: boolean;
  disabled?: boolean;
  /** Classes on the label, which takes the press too. */
  className?: string;
}

/** "Select all on this page", for a body that has no header row to carry it. */
export function SelectPageBox<Row>({ selection, testId, label, hideLabel = false, disabled = false, className }: SelectPageBoxProps<Row>) {
  const { t } = useTranslation('common');
  const ref = useRef<HTMLInputElement>(null);
  // After every render: a press takes the mark away in the browser, also when the state stays "some" (a limit).
  useEffect(() => {
    if (ref.current) ref.current.indeterminate = selection.pageState === 'some';
  });
  return (
    <label className={cn('print:hidden inline-flex cursor-pointer items-center gap-2 text-sm text-muted-foreground', className)}>
      <input
        ref={ref}
        type="checkbox"
        checked={selection.pageState === 'all'}
        disabled={disabled || selection.pageReason != null}
        title={selection.pageReason || undefined}
        onChange={() => selection.onTogglePage()}
        data-testid={testId}
        className={boxClass}
      />
      <span className={hideLabel ? 'sr-only' : undefined}>{label ?? selection.pageLabel ?? t('list.selection.selectPage')}</span>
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
