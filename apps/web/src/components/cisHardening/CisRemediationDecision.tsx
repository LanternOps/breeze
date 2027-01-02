import { useId, useState } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { formatNumber } from '@/lib/i18n/format';
import { ActionError } from '@/lib/runAction';
import { useDiscardGuard } from '../settings/useDiscardGuard';
import { Dialog } from '../shared/Dialog';
import { showToast } from '../shared/Toast';
import { decideRemediations, deviceLabel, requestReason, type DecisionOutcome, type Remediation } from './cisRemediation';

/** What is asked: these requests, as they were when it was asked. */
export interface Decision {
  remediations: Remediation[];
  approved: boolean;
}

const isRetryableDecisionError = (err: unknown) =>
  !(err instanceof ActionError) ||
  err.status === 0 ||
  err.status >= 500 ||
  err.code === 'MFA_REQUIRED';

interface CisRemediationDecisionProps {
  decision: Decision;
  onClose: () => void;
  /** The server answered, or refused: what is on the page may be old. Null: it refused as a whole. */
  onAnswered: (outcome: DecisionOutcome | null) => void;
}

/** The one question before one or several requests are approved or rejected, with a note. */
export default function CisRemediationDecision({ decision, onClose, onAnswered }: CisRemediationDecisionProps) {
  const { t } = useTranslation('security');
  const { remediations, approved } = decision;
  const uid = useId();
  const [note, setNote] = useState('');
  const [deciding, setDeciding] = useState(false);
  const { requestClose, discardDialog } = useDiscardGuard({ dirty: note.trim() !== '', busy: deciding, onClose });
  const single = remediations.length === 1 ? remediations[0]! : null;

  const say = ({ done, refused }: DecisionOutcome) => {
    if (single) {
      const { checkId } = single;
      const reason = refused.get(single.id);
      if (!reason) {
        showToast({
          type: 'success',
          message: approved
            ? t('cisHardeningCisRemediationsTab.decision.approved', { checkId })
            : t('cisHardeningCisRemediationsTab.decision.rejected', { checkId }),
        });
      } else {
        // The route answers 200 even when the approval was recorded but the job could not be
        // queued: it puts the row back to pending. A success would claim a fix is on its way.
        showToast({
          type: reason === 'refused.notQueued' ? 'warning' : 'error',
          message: reason === 'refused.notQueued'
            ? t('cisHardeningCisRemediationsTab.decision.queueFailed')
            : t(/* i18n-dynamic */ `cisHardeningCisRemediationsTab.bulk.${reason}`),
        });
      }
      return;
    }
    if (refused.size === 0) {
      const count = done.length;
      const formatted = formatNumber(count);
      showToast({
        type: 'success',
        message: approved ? t('cisHardeningCisRemediationsTab.bulk.approved', { count, formatted }) : t('cisHardeningCisRemediationsTab.bulk.rejected', { count, formatted }),
      });
      return;
    }
    const counts = { done: formatNumber(done.length), total: formatNumber(remediations.length) };
    showToast({
      type: done.length > 0 ? 'warning' : 'error',
      message: approved ? t('cisHardeningCisRemediationsTab.bulk.approvedPart', counts) : t('cisHardeningCisRemediationsTab.bulk.rejectedPart', counts),
      detail: t('cisHardeningCisRemediationsTab.bulk.seeRows'),
    });
  };

  const decide = async () => {
    const errorFallback = approved
      ? t('cisHardeningCisRemediationsTab.decision.approveFailed')
      : t('cisHardeningCisRemediationsTab.decision.rejectFailed');
    setDeciding(true);
    try {
      const outcome = await decideRemediations(remediations.map(({ id }) => id), approved, note.trim(), {
        errorFallback,
        friendly: (code) => (code === 'MFA_REQUIRED' ? t('cisHardeningCisRemediationsTab.decision.mfaRequired') : undefined),
      });
      say(outcome);
      // It went back to pending and asks for the same approval again: the note stays.
      if (!single || outcome.refused.get(single.id) !== 'refused.notQueued') onClose();
      onAnswered(outcome);
    } catch (err) {
      if (err instanceof ActionError && err.status === 401) return;
      if (!(err instanceof ActionError)) showToast({ type: 'error', message: errorFallback });
      // Keep the dialog (and its note) open only when a retry can succeed: network failure, a
      // server error, or MFA (after signing in again). Any other 4xx (already decided by someone
      // else, gone, out of scope) would fail the same way again, so close it.
      if (!isRetryableDecisionError(err)) onClose();
      // The row may have been decided by someone else meanwhile: read again either way.
      onAnswered(null);
    } finally {
      setDeciding(false);
    }
  };

  const devicesOf = (rows: Remediation[]) => new Set(rows.map(({ deviceId }) => deviceId)).size;
  const checks = [...new Set(remediations.map(({ checkId }) => checkId))]
    .map((checkId) => ({ checkId, onDevices: devicesOf(remediations.filter((rem) => rem.checkId === checkId)) }));
  const reasons = [...new Set(remediations.flatMap((rem) => requestReason(rem) ?? []))];

  let title: string;
  let message: string;
  if (single) {
    const about = { checkId: single.checkId, device: deviceLabel(single) };
    title = approved ? t('cisHardeningCisRemediationsTab.decision.approveTitle') : t('cisHardeningCisRemediationsTab.decision.rejectTitle');
    message = approved
      ? t('cisHardeningCisRemediationsTab.decision.approveMessage', about)
      : t('cisHardeningCisRemediationsTab.decision.rejectMessage', about);
  } else {
    const requests = remediations.length;
    const devices = devicesOf(remediations);
    title = approved
      ? t('cisHardeningCisRemediationsTab.bulk.approveTitle', { count: requests, formatted: formatNumber(requests) })
      : t('cisHardeningCisRemediationsTab.bulk.rejectTitle', { count: requests, formatted: formatNumber(requests) });
    message = approved
      ? t('cisHardeningCisRemediationsTab.bulk.approveMessage', { count: devices, formatted: formatNumber(devices) })
      : t('cisHardeningCisRemediationsTab.bulk.rejectMessage', { count: devices, formatted: formatNumber(devices) });
  }

  return (
    <>
    <Dialog
      open
      onClose={requestClose}
      title={title}
      labelledBy={`${uid}-title`}
      describedBy={`${uid}-message`}
      maxWidth="md"
      className={!single ? 'flex max-h-full flex-col p-6' : 'p-6'}
    >
      <div {...(!single ? { className: 'min-h-0 overflow-y-auto', tabIndex: 0, role: 'group', 'aria-label': title } : {})}>
        <h2 id={`${uid}-title`} className="text-base font-semibold [overflow-wrap:anywhere]">{title}</h2>
        <p id={`${uid}-message`} className="mb-4 mt-1 text-sm text-muted-foreground [overflow-wrap:anywhere]">{message}</p>
        {!single && (
          <div className="mb-3 text-sm">
            <p className="font-medium">{t('cisHardeningCisRemediationsTab.bulk.checks')}</p>
            <ul className="mt-1 max-h-32 space-y-1 overflow-y-auto" data-testid="cis-remediation-decision-checks">
              {checks.map(({ checkId, onDevices }) => (
                <li key={checkId}>
                  <code className="font-mono text-xs">{checkId}</code>{' '}
                  <span className="text-muted-foreground">
                    {t('cisHardeningCisRemediationsTab.bulk.onDevices', { count: onDevices, formatted: formatNumber(onDevices) })}
                  </span>
                </li>
              ))}
            </ul>
          </div>
        )}
        {reasons.length > 0 && (
          <div className="mb-3 max-h-32 overflow-y-auto wrap-break-word text-sm" data-testid="cis-remediation-decision-reason">
            <span className="font-medium">{t('cisHardeningCisRemediationsTab.detail.reason')}:</span>{' '}
            {reasons.length === 1 ? reasons[0] : reasons.map((reason) => <p key={reason}>{reason}</p>)}
          </div>
        )}
        <label className="block text-sm font-medium" htmlFor="cis-remediation-decision-note">
          {t('cisHardeningCisRemediationsTab.decision.noteLabel')}
        </label>
        <textarea
          id="cis-remediation-decision-note"
          data-testid="cis-remediation-decision-note"
          value={note}
          onChange={(e) => setNote(e.target.value)}
          readOnly={deciding}
          maxLength={1000}
          rows={3}
          className="mt-1 w-full rounded-md border bg-background px-3 py-2 text-sm"
        />
      </div>
      <div className="mt-6 flex shrink-0 justify-end gap-3">
        <button
          type="button"
          onClick={requestClose}
          aria-disabled={deciding}
          className="rounded-md border px-4 py-2 text-sm font-medium hover:bg-muted aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
        >
          {t('common:actions.cancel')}
        </button>
        <button
          type="button"
          onClick={deciding ? undefined : () => void decide()}
          aria-disabled={deciding}
          aria-busy={deciding}
          data-testid="cis-remediation-decision-confirm"
          className={`rounded-md px-4 py-2 text-sm font-medium aria-disabled:cursor-not-allowed aria-disabled:opacity-50 ${!approved ? 'bg-destructive text-destructive-foreground hover:bg-destructive/90' : 'bg-primary text-primary-foreground hover:bg-primary/90'}`}
        >
          {deciding ? t('common:states.processing') : approved ? t('cisHardeningCisRemediationsTab.decision.approve') : t('cisHardeningCisRemediationsTab.decision.reject')}
        </button>
      </div>
    </Dialog>
    {discardDialog}
    </>
  );
}
