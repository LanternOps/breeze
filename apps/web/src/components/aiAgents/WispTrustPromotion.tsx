/**
 * Wisp autonomy ladder W03a (#12956, plan Task 10, A20): the pilot row's
 * promotion block in the Wisp trust section.
 *
 * - Proven restarts against the bar, the first proven restart, and why a
 *   promotion cannot be requested yet, in words.
 * - **Request promotion** raises the four-eyes request for the Wisp lane. It is
 *   offered only when the report says this person can make one now
 *   (`requestRefusal` null); otherwise the reason is said in words: proof
 *   collection switched off, a promotion to remove first, a request already
 *   waiting (who asked and when, from `pendingRequest`), the evidence (the
 *   blocked reason), the partner's triage agent switched off or not the one
 *   this organization uses, or nobody else here who could approve it. A
 *   refused request re-reads the report.
 * - Nothing about a request is remembered in the browser: the block shows what
 *   the report holds on each read, so a request approved, rejected, expired or
 *   removed elsewhere reads as it is now.
 * - The current promotion: who promoted it and when, and that unattended action
 *   is off (W03a arms nothing); or why it no longer counts.
 * - **Remove promotion** names the shown promotion by its id, after a confirm
 *   step, so a removal aimed at one promotion can never touch a newer one. It
 *   is offered for any promotion not yet removed, valid or ended: an ended
 *   promotion that was never removed holds back every new one at the server
 *   until it is removed, so **Request promotion** is not offered beside it.
 * - Both writes go through `runAction`; afterwards the section re-reads the
 *   report and shows what the server holds.
 * - Text is for a person: the operation key, the promotion id or an error code
 *   never reaches it. A refusal the page does not know is said with a plain
 *   sentence, never the server's own text (an older server's validation
 *   refusal would name request fields).
 */
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import {
  AI_AGENT_GRADUATION_MIN_AGE_DAYS,
  WISP_PILOT_OP_KEY,
  type WispPromotionBlockedReason,
  type WispPromotionCurrentDto,
  type WispPromotionInvalidBy,
  type WispTrustPromotionDto,
} from '@breeze/shared';
import { useDiscardGuard } from '@/components/settings/useDiscardGuard';
import { Dialog } from '@/components/shared/Dialog';
import { showToast } from '@/components/shared/Toast';
import { ActionError, runAction } from '@/lib/runAction';
import { formatDate } from '@/lib/dateTimeFormat';
import { formatNumber } from '@/lib/i18n/format';
import { fetchWithAuth } from '../../stores/auth';

/** The agent kind Wisp's assessments run as; the only kind the Wisp lane accepts. */
const WISP_PROMOTION_AGENT_KIND = 'triage';
/** The revoke route's reason bound (code points after trimming). */
const REMOVE_REASON_MAX = 500;

export interface WispTrustPromotionProps {
  /** The organization the shown report belongs to. */
  orgId: string;
  promotion: WispTrustPromotionDto;
  /** Whether this viewer may request or remove a promotion (`ai_agents:write`). */
  canWrite: boolean;
  /** The server changed (or may have): re-read the report. */
  onChanged: () => void;
}

/** A validation refusal (`lib/validation.ts`'s body): its text names request fields, never shown to a person. */
function isValidationRefusal(body: unknown): boolean {
  if (typeof body !== 'object' || body === null) return false;
  const details = (body as { details?: unknown }).details;
  return typeof details === 'object' && details !== null && ('fieldErrors' in details || 'formErrors' in details);
}

export default function WispTrustPromotion({ orgId, promotion, canWrite, onChanged }: WispTrustPromotionProps) {
  const { t } = useTranslation('settings');
  const [requesting, setRequesting] = useState(false);
  const [removing, setRemoving] = useState<WispPromotionCurrentDto | null>(null);
  const [reason, setReason] = useState('');
  const [busyRemoving, setBusyRemoving] = useState(false);
  const { requestClose, discardDialog } = useDiscardGuard({
    dirty: removing !== null && reason.trim() !== '',
    busy: busyRemoving,
    onClose: () => setRemoving(null),
  });

  const current = promotion.current;
  const valid = current?.valid === true;
  /** Not removed yet (valid, or ended some other way): the server refuses a new promotion until it is. */
  const unremoved = current !== null && current.invalidBy !== 'revoked';
  /** The report's word, for this person, on this read: nothing is remembered between reads. */
  const refusal = promotion.requestRefusal;
  const canRequest = canWrite && refusal === null;
  const canRemove = canWrite && unremoved;

  const blockedSentence = (reasonKey: WispPromotionBlockedReason): string => {
    switch (reasonKey) {
      case 'not_pilot': return t('aiAgentsPage.wispTrust.promotion.blocked.not_pilot');
      case 'has_failures': return t('aiAgentsPage.wispTrust.promotion.blocked.has_failures');
      case 'below_assessment_threshold': return t('aiAgentsPage.wispTrust.promotion.blocked.below_assessment_threshold');
      case 'too_recent': return t('aiAgentsPage.wispTrust.promotion.blocked.too_recent', { days: formatNumber(AI_AGENT_GRADUATION_MIN_AGE_DAYS) });
      case 'already_promoted': return t('aiAgentsPage.wispTrust.promotion.blocked.already_promoted');
    }
  };

  const endedSentence = (invalidBy: WispPromotionInvalidBy): string => {
    switch (invalidBy) {
      case 'revoked': return t('aiAgentsPage.wispTrust.promotion.endedBy.revoked');
      case 'adverse_after': return t('aiAgentsPage.wispTrust.promotion.endedBy.adverse_after');
      case 'baseline_replaced': return t('aiAgentsPage.wispTrust.promotion.endedBy.baseline_replaced');
    }
  };

  /**
   * The routes answer `{ error: <code> }`: a known code in words; a validation
   * refusal (an older server that does not know a field this page sends) in
   * one plain sentence; anything else as the fallback. Never the server's text.
   */
  const friendly = (fallback: string) => (code: string, _message: string, body?: unknown): string => {
    switch (code) {
      case 'wisp_evidence_disabled': return t('aiAgentsPage.wispTrust.promotion.errors.disabled');
      case 'not_pilot': return t('aiAgentsPage.wispTrust.promotion.blocked.not_pilot');
      case 'no_promotion': return t('aiAgentsPage.wispTrust.promotion.errors.noPromotion');
      case 'already_revoked': return t('aiAgentsPage.wispTrust.promotion.errors.alreadyRevoked');
      case 'person_required': return t('aiAgentsPage.wispTrust.promotion.errors.personRequired');
      case 'no_eligible_approvers':
      case 'no_eligible_approvers_site_ceiling':
        return t('aiAgentsPage.wispTrust.promotion.errors.noSecondApprover');
      default: return isValidationRefusal(body) ? t('aiAgentsPage.wispTrust.promotion.errors.notAccepted') : fallback;
    }
  };

  const request = async () => {
    if (!canRequest || requesting) return;
    setRequesting(true);
    const fallback = t('aiAgentsPage.wispTrust.promotion.requestFailed');
    try {
      await runAction({
        request: () =>
          fetchWithAuth('/ai/agents/graduation/promote', {
            method: 'POST',
            body: JSON.stringify({ orgId, kind: WISP_PROMOTION_AGENT_KIND, opKey: WISP_PILOT_OP_KEY, lane: 'wisp' }),
          }),
        errorFallback: fallback,
        successMessage: t('aiAgentsPage.wispTrust.promotion.requested'),
        friendly: friendly(fallback),
      });
    } catch (err) {
      setRequesting(false);
      if (err instanceof ActionError && err.status === 401) return; // the auth redirect handles it
      if (!(err instanceof ActionError)) showToast({ type: 'error', message: fallback });
      // Refused: what is shown may be stale (another person asked first, the
      // last other approver left, proof collection was switched off), so re-read it.
      if (err instanceof ActionError && (err.status === 400 || err.status === 403 || err.status === 409)) onChanged();
      return;
    }
    setRequesting(false);
    // The waiting request is shown from the report, re-read now.
    onChanged();
  };

  const remove = async () => {
    if (!removing || busyRemoving) return;
    setBusyRemoving(true);
    const fallback = t('aiAgentsPage.wispTrust.promotion.removeFailed');
    const note = reason.trim();
    try {
      await runAction({
        request: () =>
          fetchWithAuth('/ai/agents/graduation/revoke', {
            method: 'POST',
            body: JSON.stringify({
              orgId,
              opKey: WISP_PILOT_OP_KEY,
              lane: 'wisp',
              promotionId: removing.id,
              ...(note ? { reason: note } : {}),
            }),
          }),
        errorFallback: fallback,
        successMessage: t('aiAgentsPage.wispTrust.promotion.removed'),
        friendly: friendly(fallback),
      });
    } catch (err) {
      setBusyRemoving(false);
      if (err instanceof ActionError && err.status === 401) return; // the auth redirect handles it
      if (!(err instanceof ActionError)) showToast({ type: 'error', message: fallback });
      // Gone or already removed: what is shown is stale, so re-read it.
      if (err instanceof ActionError && (err.status === 404 || err.status === 409)) {
        setRemoving(null);
        onChanged();
      }
      return;
    }
    setBusyRemoving(false);
    setRemoving(null);
    setReason('');
    onChanged();
  };

  const who = current ? { requestedBy: current.requestedBy, approvedBy: current.approvedBy, date: formatDate(current.promotedAt) } : null;
  // "Already promoted" next to the promotion it refers to says nothing new;
  // with proof collection off, the evidence is not why (C-7): that is said instead.
  const showBlocked = promotion.blockedReason !== null
    && refusal !== 'evidence_off'
    && !(valid && promotion.blockedReason === 'already_promoted');
  const pending = promotion.pendingRequest;

  return (
    <div className="mt-3 space-y-2 border-t pt-3" data-testid="wisp-trust-promotion">
      <p className="text-sm font-medium">{t('aiAgentsPage.wispTrust.promotion.heading')}</p>
      <p className="text-xs text-muted-foreground">{t('aiAgentsPage.wispTrust.promotion.intro')}</p>
      <p className="text-sm" data-testid="wisp-trust-promotion-progress">
        {t('aiAgentsPage.wispTrust.promotion.progress', { n: formatNumber(promotion.creditedHeld), bar: formatNumber(promotion.bar) })}
        {promotion.earliestCreditedAt && (
          <> {t('aiAgentsPage.wispTrust.promotion.earliest', { date: formatDate(promotion.earliestCreditedAt) })}</>
        )}
      </p>
      {showBlocked && promotion.blockedReason && (
        <p className="text-sm text-muted-foreground" data-testid="wisp-trust-promotion-blocked">{blockedSentence(promotion.blockedReason)}</p>
      )}
      {current && who && (
        <p className="text-sm" data-testid="wisp-trust-promotion-current">
          {valid ? (
            t('aiAgentsPage.wispTrust.promotion.current', who)
          ) : (
            <>
              {t('aiAgentsPage.wispTrust.promotion.ended', who)}
              {current.invalidBy && <> {endedSentence(current.invalidBy)}</>}
            </>
          )}
        </p>
      )}
      {refusal === 'evidence_off' && (
        <p className="text-sm text-muted-foreground" data-testid="wisp-trust-promotion-evidence-off">{t('aiAgentsPage.wispTrust.promotion.evidenceOff')}</p>
      )}
      {pending && (
        <p role="status" className="text-sm" data-testid="wisp-trust-promotion-pending">
          {t('aiAgentsPage.wispTrust.promotion.pending', { requestedBy: pending.requestedBy, date: formatDate(pending.requestedAt) })}
        </p>
      )}
      {refusal === 'promotion_not_removed' && !valid && canWrite && (
        <p className="text-sm text-muted-foreground" data-testid="wisp-trust-promotion-remove-first">{t('aiAgentsPage.wispTrust.promotion.removeFirst')}</p>
      )}
      {refusal === 'baseline_off' && canWrite && (
        <p className="text-sm text-muted-foreground" data-testid="wisp-trust-promotion-baseline-off">{t('aiAgentsPage.wispTrust.promotion.baselineOff')}</p>
      )}
      {refusal === 'no_second_person' && canWrite && (
        <p className="text-sm text-muted-foreground" data-testid="wisp-trust-promotion-no-second-person">{t('aiAgentsPage.wispTrust.promotion.noSecondPerson')}</p>
      )}
      <p className="text-xs text-muted-foreground" data-testid="wisp-trust-promotion-second-person">{t('aiAgentsPage.wispTrust.promotion.secondPerson')}</p>
      {!canWrite && (
        <p className="text-xs text-muted-foreground" data-testid="wisp-trust-promotion-no-write">{t('aiAgentsPage.wispTrust.promotion.noWrite')}</p>
      )}
      {(canRequest || canRemove) && (
        <div className="flex flex-wrap gap-2">
          {canRequest && (
            <button
              type="button"
              className="rounded-md bg-primary px-3 py-1.5 text-sm text-primary-foreground disabled:opacity-50"
              disabled={requesting}
              onClick={() => void request()}
              data-testid="wisp-trust-promotion-request"
            >
              {requesting ? t('aiAgentsPage.wispTrust.promotion.requesting') : t('aiAgentsPage.wispTrust.promotion.request')}
            </button>
          )}
          {canRemove && current && (
            <button
              type="button"
              className="rounded-md border border-destructive/40 px-3 py-1.5 text-sm text-destructive"
              onClick={() => { setReason(''); setRemoving(current); }}
              data-testid="wisp-trust-promotion-remove"
            >
              {t('aiAgentsPage.wispTrust.promotion.remove')}
            </button>
          )}
        </div>
      )}
      {removing && (
        <Dialog
          open
          onClose={requestClose}
          title={t('aiAgentsPage.wispTrust.promotion.removeTitle')}
          maxWidth="md"
          className="p-5"
        >
          <div className="space-y-4" data-testid="wisp-trust-promotion-remove-dialog">
            <h2 className="text-base font-semibold">{t('aiAgentsPage.wispTrust.promotion.removeTitle')}</h2>
            <p className="text-sm">
              {t('aiAgentsPage.wispTrust.promotion.current', {
                requestedBy: removing.requestedBy,
                approvedBy: removing.approvedBy,
                date: formatDate(removing.promotedAt),
              })}
            </p>
            <p className="text-sm text-muted-foreground">{t('aiAgentsPage.wispTrust.promotion.removeBody')}</p>
            <label className="block text-sm font-medium">
              {t('aiAgentsPage.wispTrust.promotion.removeReasonLabel')}
              <textarea
                data-testid="wisp-trust-promotion-remove-reason"
                className="mt-1 w-full rounded-md border bg-background px-3 py-2 text-sm"
                rows={2}
                maxLength={REMOVE_REASON_MAX}
                value={reason}
                disabled={busyRemoving}
                onChange={(e) => setReason(e.target.value)}
              />
            </label>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                className="rounded-md border px-3 py-1.5 text-sm disabled:opacity-50"
                disabled={busyRemoving}
                onClick={requestClose}
                data-testid="wisp-trust-promotion-remove-cancel"
              >
                {t('aiAgentsPage.wispTrust.promotion.removeCancel')}
              </button>
              <button
                type="button"
                className="rounded-md bg-destructive px-3 py-1.5 text-sm text-destructive-foreground disabled:opacity-50"
                disabled={busyRemoving}
                onClick={() => void remove()}
                data-testid="wisp-trust-promotion-remove-confirm"
              >
                {busyRemoving ? t('aiAgentsPage.wispTrust.promotion.removing') : t('aiAgentsPage.wispTrust.promotion.removeConfirm')}
              </button>
            </div>
          </div>
        </Dialog>
      )}
      {discardDialog}
    </div>
  );
}
