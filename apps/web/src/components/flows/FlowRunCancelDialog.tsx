import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import type { FlowRunDetailDto } from '@breeze/shared';
import { ConfirmDialog } from '../shared/ConfirmDialog';

type Progress = 'done' | 'underWay' | 'notStarted';
type StepStatus = FlowRunDetailDto['steps'][number]['status'];
interface CancelStep {
  id: string;
  /** How the step ended; null for one that is not over, or that had nothing to do. */
  ended: StepStatus | null;
}

/** For a step with several items: the end that a person has to know about first. */
const WORST_FIRST: readonly StepStatus[] = ['unknown_outcome', 'failed', 'cancelled', 'completed', 'skipped'];

function endOf(rows: FlowRunDetailDto['steps']): StepStatus | null {
  // The newest attempt of each item counts.
  const newest = new Map<number | null, FlowRunDetailDto['steps'][number]>();
  for (const row of rows) if ((newest.get(row.itemIndex)?.attempt ?? 0) <= row.attempt) newest.set(row.itemIndex, row);
  const ends = new Set([...newest.values()].map((row) => row.status));
  return WORST_FIRST.find((status) => ends.has(status)) ?? null;
}

/** What a cancel finds: the steps that are over, the one under way, and those that had not started when the run was last read. */
export function stepsByProgress(run: Pick<FlowRunDetailDto, 'definition' | 'steps' | 'status' | 'currentStepId'>): Record<Progress, CancelStep[]> {
  const result: Record<Progress, CancelStep[]> = { done: [], underWay: [], notStarted: [] };
  const { steps } = run.definition;
  // Steps run in their order. A step before the last one reached is over, also when it had no items and left no row.
  const reached = Math.max(-1, ...steps.flatMap((step, i) => (run.steps.some((row) => row.stepId === step.id) ? [i] : [])));
  steps.forEach((step, index) => {
    const rows = run.steps.filter((row) => row.stepId === step.id);
    const active = rows.some((row) => row.status === 'running' || row.status === 'awaiting_approval');
    const end = endOf(rows);
    // The run stands at this step: it may be about to start, between two items, or before another attempt.
    const current = run.currentStepId === step.id && (rows.length > 0 || run.status === 'running');
    const over = !step.forEach && (end === 'completed' || end === 'skipped');
    // The row of a wait is written as completed when the wait begins, and the run then stands at the next step.
    const stillWaiting = run.status === 'waiting' && step.tool === 'wait' && index === reached;
    if (active || stillWaiting || (current && !over)) result.underWay.push({ id: step.id, ended: null });
    else if (rows.length > 0 || index < reached) result.done.push({ id: step.id, ended: end });
    else result.notStarted.push({ id: step.id, ended: null });
  });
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
        ? (
          <ul className="list-disc pl-5 text-xs">
            {steps[progress].map(({ id, ended }) => (
              <li key={id} className="wrap-break-word">
                <span className="font-mono">{id}</span>
                {ended && <span className="text-muted-foreground">{' '}{t(/* i18n-dynamic */ `runDetail.step.status.${ended}`)}</span>}
              </li>
            ))}
          </ul>
        )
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
      scrollBody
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
        <p className="text-xs text-muted-foreground">{t('runDetail.cancel.meanwhile')}</p>
      </div>
    </ConfirmDialog>
  );
}
