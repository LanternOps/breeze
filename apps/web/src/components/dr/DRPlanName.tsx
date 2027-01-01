import type { JSX } from 'react';
import { useTranslation } from 'react-i18next';
import { cn } from '@/lib/utils';
import { claimSamePageHashClick } from '@/lib/samePageHashClick';
import { ENTITY_LINK_CLASS } from '../shared/EntityLink';
import { planHash } from './useDrAddress';

type DRPlanNameProps = {
  planId: string;
  /** The plan as it was read; null when it is not there any more. */
  plan: { name: string; status?: string } | null;
  /** Without a plan: whether plans are still being read, or could not be. Absent: they were read. */
  unread?: 'loading' | 'failed';
};

/**
 * The plan of an execution. Leads to that one plan in the list of plans; one
 * that is archived or gone stays text, and says so.
 */
export function DRPlanName({ planId, plan, unread }: DRPlanNameProps): JSX.Element {
  const { t } = useTranslation('backup');
  const shortId = planId.slice(0, 8);
  if (!plan) {
    if (unread === 'loading') return <span>…</span>;
    if (unread === 'failed') return <span>{shortId} ({t('dRDashboard.initiatedByUnread')})</span>;
    return <span>{shortId ? t('dRDashboard.planGone', { id: shortId }) : t('dRExecutionView.unknownPlan')}</span>;
  }
  if (plan.status === 'archived') return <span>{t('dRDashboard.planArchived', { name: plan.name })}</span>;
  return (
    <a href={planHash(planId)} onClick={(event) => claimSamePageHashClick(event)} className={cn(ENTITY_LINK_CLASS, 'text-foreground')}>
      {plan.name}
    </a>
  );
}
