import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import type { FlowRunDetailDto } from '@breeze/shared';
import ReadFailed from '../shared/ReadFailed';
import { useRead } from '../shared/states';
import { getFlow } from './api';
import { FlowRunDialog } from './FlowRunDialog';

/**
 * Start again, on a run that ended without completing: a new run of the flow as it is now,
 * through the question of Run now and under its rule. Mount it only for a viewer with
 * `automations:write`.
 */
export function FlowRunAgain({ run }: { run: Pick<FlowRunDetailDto, 'flowId' | 'orgId'> }) {
  const { t } = useTranslation('flows');
  const [asking, setAsking] = useState(false);
  const [sending, setSending] = useState(false);
  const read = useRead(run.flowId, async (flowId) => (await getFlow(flowId)).flow);
  if (read.error) {
    // The run outlives a flow that is gone or refused: there is nothing to start then, and no use in asking again.
    if (read.error.kind === 'notFound' || read.error.kind === 'forbidden') return null;
    return (
      <ReadFailed
        message={t('runDetail.again.readFailed')}
        onRetry={read.reload}
        testId="flow-run-again-error"
        retryTestId="flow-run-again-retry"
      />
    );
  }
  const flow = read.data;
  if (!flow) return null;
  const manual = flow.definition.version === 2 || flow.definition.trigger.type === 'manual';
  if (flow.status !== 'enabled' || !manual) {
    return (
      <p className="text-sm text-muted-foreground" data-testid="flow-run-again-refused">
        {flow.status !== 'enabled' ? t('run.notEnabled') : t('run.notManual')}
      </p>
    );
  }
  return (
    <div className="space-y-1 pt-1">
      <button
        type="button"
        className="rounded border px-3 py-1.5 text-sm disabled:opacity-50"
        data-testid="flow-run-again"
        disabled={sending}
        onClick={() => setAsking(true)}
      >
        {t('runDetail.again.button')}
      </button>
      <p className="text-xs text-muted-foreground" data-testid="flow-run-again-hint">
        {t('runDetail.again.hint')}
        {flow.definition.inputs.length > 0 && <>{' '}{t('runDetail.again.hintInputs')}</>}
      </p>
      {asking && <FlowRunDialog open flow={flow} earlierOrgId={run.orgId} onClose={() => setAsking(false)} onSendingChange={setSending} />}
    </div>
  );
}
