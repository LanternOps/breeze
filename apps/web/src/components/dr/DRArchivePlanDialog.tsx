import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ActionError, runAction } from '@/lib/runAction';
import { fetchWithAuth } from '../../stores/auth';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import { showToast } from '../shared/Toast';
import { isAnswerLost, sameOrganization, suppressLostAnswerToast } from './drAnswer';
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
  // No answer came, and the plan could not be read either: nothing is sent until it is.
  const [unknown, setUnknown] = useState(false);

  /** After an archival without an answer: only the plan itself says whether it happened. */
  const checkArchived = async () => {
    const stillShown = sameOrganization();
    let status: unknown;
    try {
      const response = await fetchWithAuth(`/dr/plans/${plan.id}`);
      if (response.ok) status = (await response.json())?.data?.status;
    } catch { /* told below */ }
    if (!stillShown()) return;
    if (typeof status !== 'string') {
      setUnknown(true);
      setRefusal(t('dRDashboard.archiveNotKnown'));
      return;
    }
    setUnknown(false);
    if (status !== 'archived') {
      setRefusal(t('dRDashboard.archiveNotDone'));
      return;
    }
    showToast({ type: 'success', message: t('dRDashboard.archived', { name: plan.name }) });
    onArchived();
  };

  const archive = async () => {
    const stillShown = sameOrganization();
    setArchiving(true);
    setRefusal(undefined);
    try {
      if (unknown) {
        await checkArchived();
        return;
      }
      await runAction({
        request: () => fetchWithAuth(`/dr/plans/${plan.id}`, { method: 'DELETE' }),
        errorFallback: t('dRDashboard.archiveFailed'),
        suppressErrorToast: (...failure) => !stillShown() || suppressLostAnswerToast(...failure),
        friendly: (code) => (code === 'dr_plan_execution_in_progress' ? t('dRDashboard.archiveInProgress') : undefined),
      });
      if (!stillShown()) return;
      showToast({ type: 'success', message: t('dRDashboard.archived', { name: plan.name }) });
      onArchived();
    } catch (err) {
      if ((err instanceof ActionError && err.status === 401) || !stillShown()) return;
      if (isAnswerLost(err)) await checkArchived();
      else setRefusal((err as ActionError).message);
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
      confirmLabel={unknown ? t('dRDashboard.checkAgain') : t('dRDashboard.archive')}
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
