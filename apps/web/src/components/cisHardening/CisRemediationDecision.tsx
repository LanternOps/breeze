import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { formatNumber } from '@/lib/i18n/format';
import { ActionError } from '@/lib/runAction';
import { ConfirmDialog } from '../shared/ConfirmDialog';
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
  const [note, setNote] = useState('');
  const [deciding, setDeciding] = useState(false);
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
      onClose();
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
    <ConfirmDialog
      open
      onClose={onClose}
      onConfirm={() => void decide()}
      variant={approved ? 'warning' : 'destructive'}
      isLoading={deciding}
      scrollBody={!single}
      confirmTestId="cis-remediation-decision-confirm"
      title={title}
      message={message}
      confirmLabel={approved ? t('cisHardeningCisRemediationsTab.decision.approve') : t('cisHardeningCisRemediationsTab.decision.reject')}
    >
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
    </ConfirmDialog>
  );
}
