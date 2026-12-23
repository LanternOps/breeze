import { CheckCircle, ChevronDown } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import '../../lib/i18n';
import { cn } from '@/lib/utils';
import { ActionMenu } from '../shared/ActionMenu';

type ResolveButtonProps = {
  alertTitle: string;
  /** `row` = a quiet text button in a list row; `bar` = the filled button of a page or drawer. */
  look: 'row' | 'bar';
  disabled?: boolean;
  onResolve: () => void;
  onResolveWithNote: () => void;
  testId?: string;
};

const LOOK = {
  row: {
    main: 'inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium text-success-ink hover:bg-success/10',
    menu: 'inline-flex items-center rounded-md px-1 py-1 text-success-ink hover:bg-success/10',
    icon: 'h-3.5 w-3.5',
  },
  bar: {
    main: 'inline-flex h-9 items-center gap-1.5 whitespace-nowrap rounded-l-md bg-success px-4 text-sm font-medium text-success-foreground hover:bg-success/90',
    menu: 'inline-flex h-9 items-center rounded-r-md border-l border-success-foreground/30 bg-success px-2 text-success-foreground hover:bg-success/90',
    icon: 'h-4 w-4',
  },
} as const;

/**
 * Resolve, the same in every place: one press resolves the alert, and a note is
 * an extra choice beside it, never a question in the way.
 */
export default function ResolveButton({ alertTitle, look, disabled = false, onResolve, onResolveWithNote, testId }: ResolveButtonProps) {
  const { t } = useTranslation('alerts');
  const style = LOOK[look];
  return (
    // A row opens the alert on click; neither the button nor its menu may do that.
    <span className="inline-flex items-center" onClick={(e) => e.stopPropagation()}>
      <button
        type="button"
        onClick={onResolve}
        disabled={disabled}
        data-testid={testId}
        title={t('alertList.closeThisAlertMarksTheIssueAs')}
        aria-label={look === 'row' ? t('alertList.resolveAlert', { title: alertTitle }) : undefined}
        className={cn(style.main, 'disabled:cursor-not-allowed disabled:opacity-50')}
      >
        <CheckCircle className={style.icon} aria-hidden="true" />
        {t('alertList.resolve')}
      </button>
      <ActionMenu
        label={t('alertActions.resolveOptions', { title: alertTitle })}
        testId="alert-resolve-options"
        triggerClassName={cn(style.menu, disabled && 'opacity-50')}
        trigger={<ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />}
        items={[{ id: 'resolve-note', label: t('alertActions.resolveWithNote'), onSelect: onResolveWithNote, disabled }]}
      />
    </span>
  );
}
