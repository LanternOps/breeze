import { Fragment, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { i18n } from '../../lib/i18n';
import { cn } from '@/lib/utils';
import { EntityLink } from '../shared/EntityLink';
import ReadFailed from '../shared/ReadFailed';
import type { LoadError } from '../shared/states';

/**
 * Small pieces the wizard's steps share (#8313 W6).
 */
export type TFunction = ReturnType<typeof useTranslation>['t'];

/**
 * runAction's `friendly`: the import and window refusals in this namespace's
 * own words (`ticketImport:errors.<CODE>`); anything else keeps the API's
 * message (or the shared `errors:` catalog runAction already consulted).
 */
export function importFriendly(t: TFunction) {
  return (code: string): string | undefined => {
    const key = `ticketImport:errors.${code}`;
    return i18n.exists(key) ? t(/* i18n-dynamic */ key) : undefined;
  };
}

export function Panel({ title, testId, children, actions, className }: {
  title?: ReactNode;
  testId: string;
  children: ReactNode;
  actions?: ReactNode;
  className?: string;
}) {
  return (
    <section className={cn('rounded-lg border bg-card p-4', className)} data-testid={testId}>
      {(title || actions) && (
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          {title && <h2 className="text-base font-semibold">{title}</h2>}
          {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
        </div>
      )}
      {children}
    </section>
  );
}

export const buttonPrimary = 'inline-flex items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50';
export const buttonSecondary = 'inline-flex items-center gap-1.5 rounded-md border px-3 py-1.5 text-sm hover:bg-muted disabled:opacity-50';
export const buttonDanger = 'inline-flex items-center gap-1.5 rounded-md border border-destructive/40 px-3 py-1.5 text-sm text-destructive hover:bg-destructive/10 disabled:opacity-50';
export const inputClass = 'h-9 w-full rounded-md border bg-background px-3 text-sm';
export const labelClass = 'block text-sm font-medium';

export function Notice({ tone = 'info', testId, children }: { tone?: 'info' | 'warning' | 'error' | 'success'; testId?: string; children: ReactNode }) {
  return (
    <div
      role={tone === 'error' ? 'alert' : 'status'}
      data-testid={testId}
      className={cn(
        'rounded-md border px-3 py-2 text-sm',
        tone === 'info' && 'border-border bg-muted/50',
        tone === 'warning' && 'border-warning/40 bg-warning/10',
        tone === 'error' && 'border-destructive/40 bg-destructive/10 text-destructive',
        tone === 'success' && 'border-success/40 bg-success/10',
      )}
    >
      {children}
    </div>
  );
}

/** A failed read of the wizard: Retry on a fault, the missing access without one on a refusal. */
export function ImportReadFailed({ error, message, onRetry, testId, retryTestId = `${testId}-retry`, variant = 'warning' }: {
  error: LoadError;
  message: string;
  onRetry: () => unknown;
  testId: string;
  retryTestId?: string;
  variant?: 'inline' | 'warning';
}) {
  const { t } = useTranslation('common');
  if (error.kind === 'forbidden') {
    return (
      <div role="alert" data-testid={testId}
        className={variant === 'inline' ? 'text-xs text-muted-foreground' : 'rounded-md border border-border bg-muted/50 px-3 py-2 text-sm'}>
        {message} {t('shared.accessDenied.message')}
      </div>
    );
  }
  return <ReadFailed variant={variant} message={message} onRetry={onRetry} testId={testId} retryTestId={retryTestId} />;
}

/** An organization as a link to its record; an id without a known name stays text. */
export function OrgName({ orgId, nameOf }: { orgId: string; nameOf: (orgId: string) => string }) {
  const name = nameOf(orgId);
  return name === orgId ? <>{name}</> : <EntityLink kind="org" id={orgId} name={name} />;
}

export function OrgNames({ orgIds, nameOf }: { orgIds: string[]; nameOf: (orgId: string) => string }) {
  return (
    <>
      {orgIds.map((orgId, i) => (
        <Fragment key={orgId}>{i > 0 && ', '}<OrgName orgId={orgId} nameOf={nameOf} /></Fragment>
      ))}
    </>
  );
}
