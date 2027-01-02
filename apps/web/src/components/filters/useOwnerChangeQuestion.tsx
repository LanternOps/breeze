import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { DeploymentTargetConfig } from '@breeze/shared';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import { targetIsOrgBound } from './orgBoundFilter';

/** Whether another owner takes something away that the person picked: a target with nothing in it yet loses nothing. */
export const targetHasOrgPicks = (target: DeploymentTargetConfig): boolean =>
  targetIsOrgBound(target)
  && (target.type === 'filter' || ((target.type === 'groups' ? target.groupIds : target.deviceIds)?.length ?? 0) > 0);

/**
 * Asks before a change of owner that drops the picked devices, groups and
 * sites. `guard` makes the change at once when nothing is lost; Cancel leaves
 * the owner and the picks as they were.
 */
export function useOwnerChangeQuestion(): { guard: (loses: boolean, change: () => void) => void; question: ReactNode } {
  const { t } = useTranslation('common');
  const [pending, setPending] = useState<{ change: () => void } | null>(null);
  return {
    guard: (loses, change) => (loses ? setPending({ change }) : change()),
    question: (
      <ConfirmDialog
        open={pending !== null}
        onClose={() => setPending(null)}
        onConfirm={() => {
          pending?.change();
          setPending(null);
        }}
        variant="warning"
        title={t('filters.targets.ownerChange.title')}
        message={t('filters.targets.ownerChange.message')}
        confirmLabel={t('filters.targets.ownerChange.confirm')}
        confirmTestId="target-owner-change-confirm"
        dialogTestId="target-owner-change"
      />
    ),
  };
}
