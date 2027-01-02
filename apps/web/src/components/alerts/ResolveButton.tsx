import { CheckCircle } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import '../../lib/i18n';
import { cn } from '@/lib/utils';

type ResolveButtonProps = {
  alertTitle: string;
  /** `row` = a quiet text button in a list row; `bar` = the filled button of a page or drawer. */
  look: 'row' | 'bar';
  disabled?: boolean;
  /** Opens the question; a resolved alert cannot be opened again, so no press here resolves. */
  onResolve: () => void;
  testId?: string;
};

const LOOK = {
  row: {
    button: 'inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium text-success-ink hover:bg-success/10',
    icon: 'h-3.5 w-3.5',
  },
  bar: {
    button: 'inline-flex h-9 items-center gap-1.5 whitespace-nowrap rounded-md bg-success px-4 text-sm font-medium text-success-foreground hover:bg-success/90',
    icon: 'h-4 w-4',
  },
} as const;

/** Resolve, the same in every place: it opens the dialog of `AlertActionDialogs`. */
export default function ResolveButton({ alertTitle, look, disabled = false, onResolve, testId }: ResolveButtonProps) {
  const { t } = useTranslation('alerts');
  const style = LOOK[look];
  return (
    <button
      type="button"
      onClick={(e) => {
        // A row opens the alert on click.
        e.stopPropagation();
        if (disabled) return;
        onResolve();
      }}
      // Not `disabled`, which would drop the focus.
      aria-disabled={disabled || undefined}
      data-testid={testId}
      title={t('alertList.closeThisAlertMarksTheIssueAs')}
      aria-label={look === 'row' ? t('alertList.resolveAlert', { title: alertTitle }) : undefined}
      className={cn(style.button, 'aria-disabled:cursor-not-allowed aria-disabled:opacity-50')}
    >
      <CheckCircle className={style.icon} aria-hidden="true" />
      {t('alertList.resolve')}
    </button>
  );
}
