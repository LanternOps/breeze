import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import type { FlowRunDetailDto } from '@breeze/shared';
import { ConfirmDialog } from '../shared/ConfirmDialog';

type Progress = 'done' | 'underWay' | 'notStarted';

/** What a cancel finds: the steps that are over, the one it interrupts, and those that it keeps from starting. */
export function stepsByProgress(run: Pick<FlowRunDetailDto, 'definition' | 'steps' | 'status' | 'currentStepId'>): Record<Progress, string[]> {
  const result: Record<Progress, string[]> = { done: [], underWay: [], notStarted: [] };
  for (const step of run.definition.steps) {
    const rows = run.steps.filter((row) => row.stepId === step.id);
    const active = rows.some((row) => row.status === 'running' || row.status === 'awaiting_approval');
    const newest = rows.reduce<(typeof rows)[number] | null>((last, row) => (last === null || row.attempt >= last.attempt ? row : last), null);
    // The run stands at this step: it may be about to start, between two items, or before another attempt.
    const current = run.currentStepId === step.id && (rows.length > 0 || run.status === 'running');
    const over = !step.forEach && (newest?.status === 'completed' || newest?.status === 'skipped');
    result[active || (current && !over) ? 'underWay' : rows.length > 0 ? 'done' : 'notStarted'].push(step.id);
  }
  return result;
}

/** The question before a run is cancelled. */
export function FlowRunCancelDialog({ run, orgName, busy, onClose, onConfirm }: {
  run: FlowRunDetailDto;
  orgName: string;
  busy: boolean;
  onClose: () => void;
  onConfirm: () => void;
}) {
  const { t } = useTranslation('flows');
  const steps = stepsByProgress(run);
  const part = (progress: Progress, testId: string, note?: string) => (
    <div data-testid={testId}>
      <h4 className="font-medium">{t(/* i18n-dynamic */ `runDetail.cancel.${progress}`)}</h4>
      {steps[progress].length > 0
        ? <ul className="max-h-32 list-disc overflow-y-auto pl-5 font-mono text-xs">{steps[progress].map((id) => <li key={id} className="wrap-break-word">{id}</li>)}</ul>
        : <p className="text-muted-foreground">{t('runDetail.cancel.none')}</p>}
      {note && <p className="text-xs text-muted-foreground">{note}</p>}
    </div>
  );
  return (
    <ConfirmDialog
      open
      onClose={onClose}
      onConfirm={onConfirm}
      isLoading={busy}
      dialogTestId="flow-run-cancel-question"
      confirmTestId="flow-run-cancel-confirm"
      title={t('runDetail.cancel.title', { flow: run.flowName })}
      message={t('runDetail.cancel.message', { org: orgName })}
      confirmLabel={t('actions.cancelRun')}
      cancelLabel={t('runDetail.cancel.keep')}
    >
      <div className="space-y-3 text-sm">
        {part('done', 'flow-run-cancel-done')}
        {steps.underWay.length > 0 && part(
          'underWay',
          'flow-run-cancel-under-way',
          run.status === 'running' ? t('runDetail.cancel.mayFinish') : run.status === 'awaiting_approval' ? t('runDetail.cancel.requestWithdrawn') : undefined,
        )}
        {part('notStarted', 'flow-run-cancel-not-started')}
      </div>
    </ConfirmDialog>
  );
}
