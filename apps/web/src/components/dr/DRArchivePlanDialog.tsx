import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ActionError, runAction } from '@/lib/runAction';
import { fetchWithAuth } from '../../stores/auth';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import type { DRPlan } from './useDrDashboardData';

/** Asks before a plan is archived. Mount it per plan; a refusal is told in the question. */
export function DRArchivePlanDialog({ plan, devices, onClose, onArchived }: {
  plan: DRPlan;
  /** Undefined while the plan's groups are not known. */
  devices: number | undefined;
  onClose: () => void;
  onArchived: () => void;
}) {
  const { t } = useTranslation('backup');
  const [archiving, setArchiving] = useState(false);
  const [refusal, setRefusal] = useState<string>();

  const archive = async () => {
    setArchiving(true);
    setRefusal(undefined);
    try {
      await runAction({
        request: () => fetchWithAuth(`/dr/plans/${plan.id}`, { method: 'DELETE' }),
        errorFallback: t('dRDashboard.archiveFailed'),
        successMessage: t('dRDashboard.archived', { name: plan.name }),
        friendly: (code) => (code === 'dr_plan_execution_in_progress' ? t('dRDashboard.archiveInProgress') : undefined),
      });
      onArchived();
    } catch (err) {
      if (err instanceof ActionError && err.status === 401) return;
      setRefusal(err instanceof ActionError ? err.message : t('dRDashboard.archiveFailed'));
    } finally {
      setArchiving(false);
    }
  };

  return (
    <ConfirmDialog
      open
      variant="warning"
      onClose={() => { if (!archiving) onClose(); }}
      onConfirm={() => void archive()}
      title={t('dRDashboard.archiveTitle')}
      message={devices === undefined ? t('dRDashboard.planFactsUncounted', { name: plan.name }) : t('dRDashboard.planFacts', { name: plan.name, count: devices })}
      confirmLabel={t('dRDashboard.archive')}
      isLoading={archiving}
      dialogTestId="dr-archive-dialog"
      confirmTestId="dr-archive-confirm"
    >
      <p className="text-sm text-foreground">{t('dRDashboard.archiveEffect')}</p>
      {refusal && (
        <p role="alert" className="mt-4 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">
          {refusal}
        </p>
      )}
    </ConfirmDialog>
  );
}
