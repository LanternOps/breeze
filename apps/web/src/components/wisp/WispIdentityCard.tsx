import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Sparkles } from 'lucide-react';
import type { CurrentActivity } from '@breeze/shared';
import type { WispState } from '@/stores/aiStore';
import { spendMeterState } from './wispSpend';

const STATUS_DOT: Record<string, string> = {
  active: 'bg-success',
  paused: 'bg-warning-strong',
};

export default function WispIdentityCard({
  wisp,
  orgName,
  currentActivity,
  currentUnread = false,
  actions,
  children,
}: {
  wisp: NonNullable<WispState>;
  orgName: string | null;
  currentActivity: CurrentActivity;
  /** The live activity could not be read: no `currentActivity` does not mean idle. */
  currentUnread?: boolean;
  /** Buttons at the end of the title row (the rail's grant actions). */
  actions?: ReactNode;
  children?: ReactNode;
}) {
  const { t } = useTranslation('ai');
  const scopeLabel = wisp.scopeOrgId === null ? t('wisp.header.scopeAll') : (orgName ?? '');
  // Same rule as WispThreadHeader (#10145): the grant stays active when the day's budget is spent, so say so.
  const budgetReached =
    wisp.status === 'active' && typeof wisp.spentTodayCents === 'number' && spendMeterState(wisp.spentTodayCents, wisp.budgetCentsPerDay) === 'exhausted';

  return (
    <div data-testid="wisp-identity" className="space-y-3 p-4">
      <div className="flex items-center gap-3" data-testid="wisp-identity-title">
        <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-primary/10 text-primary-ink" aria-hidden="true">
          <Sparkles className="h-5 w-5" />
        </div>
        <div className="min-w-0 flex-1">
          <h2 className="text-sm font-semibold">{t('wisp.title')}</h2>
          <p
            data-testid="wisp-state-line"
            aria-live="polite"
            className="flex items-center gap-1.5 text-xs text-muted-foreground"
          >
            {currentActivity ? (
              <>
                <span className="h-1.5 w-1.5 shrink-0 animate-pulse rounded-full bg-primary" aria-hidden="true" />
                <span>
                  {currentActivity.orgName
                    ? t('wisp.live.checking', { org: currentActivity.orgName })
                    : t('wisp.live.checkingUnnamed')}
                </span>
              </>
            ) : (
              <>
                <span
                  className={`h-1.5 w-1.5 shrink-0 rounded-full ${STATUS_DOT[budgetReached ? 'paused' : wisp.status] ?? 'bg-chart-neutral'}`}
                  aria-hidden="true"
                />
                <span>
                  {t(/* i18n-dynamic */ `wisp.header.status.${budgetReached ? 'budgetReached' : wisp.status}`)}
                  {scopeLabel ? ` · ${scopeLabel}` : ''}
                  {currentUnread ? ` · ${t('wisp.live.unread')}` : ''}
                </span>
              </>
            )}
          </p>
        </div>
        {actions && (
          <div className="flex shrink-0 items-center gap-1" data-testid="wisp-identity-actions">{actions}</div>
        )}
      </div>
      {children}
    </div>
  );
}
