import { useEffect, useMemo, useRef, useState } from 'react';
import { CheckCircle, XCircle, Clock, Loader2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { cn } from '@/lib/utils';
import type { Patch } from './PatchList';
import { parsePatchesHash } from './patchesHash';
import { Dialog } from '../shared/Dialog';
import { useDiscardGuard } from '../settings/useDiscardGuard';
import { showToast } from '../shared/Toast';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import { fetchWithAuth } from '../../stores/auth';
import { navigateTo } from '@/lib/navigation';
import { runAction, ActionError } from '@/lib/runAction';
import { getJwtClaims, useJwtClaims } from '../../lib/authScope';

export type PatchApprovalAction = 'approve' | 'decline' | 'defer';

type PatchApprovalModalProps = {
  open: boolean;
  patch?: Pick<Patch, 'id' | 'title'> & { approvalStatus?: string } | null;
  ringId?: string | null;
  /** Name of the selected ring, for the confirm message (ring approvals span all organizations). */
  ringName?: string | null;
  /** Number of devices in the target ring/scope, for the confirm message. */
  ringDeviceCount?: number | null;
  /** Which action tab is preselected on open (default 'approve'). Used by the
   * "Unapprove" row action to open straight into 'decline' (#5585). */
  initialAction?: PatchApprovalAction;
  onClose: () => void;
  /** The decision is saved: also when this review was closed, or another one opened, meanwhile.
   *  The modal closes itself. `deferUntil` (ISO) comes with a deferral only. */
  onSubmit?: (patchId: string, action: PatchApprovalAction, notes: string, deferUntil?: string) => void | Promise<void>;
  loading?: boolean;
  /** Set when the viewer is a partner user the API refuses approvals for
   *  (org access is not "all", #14047; or a role without devices:execute,
   *  #14309): submit is disabled and this is the visible reason. */
  partnerWideDeniedReason?: string;
};

const actionConfig: Record<PatchApprovalAction, { labelKey: string; descriptionKey: string; color: string; icon: typeof CheckCircle }> = {
  approve: {
    labelKey: 'patchApprovalModal.actions.approve.label',
    descriptionKey: 'patchApprovalModal.actions.approve.description',
    color: 'border-success/30 bg-success/10 text-success-ink',
    icon: CheckCircle
  },
  decline: {
    labelKey: 'patchApprovalModal.actions.decline.label',
    descriptionKey: 'patchApprovalModal.actions.decline.description',
    color: 'border-destructive/30 bg-destructive/10 text-destructive-ink',
    icon: XCircle
  },
  defer: {
    labelKey: 'patchApprovalModal.actions.defer.label',
    descriptionKey: 'patchApprovalModal.actions.defer.description',
    color: 'border-warning/30 bg-warning/10 text-warning-ink',
    icon: Clock
  }
};

function getDefaultDeferUntil(): string {
  const date = new Date();
  date.setDate(date.getDate() + 7);
  date.setHours(9, 0, 0, 0);
  // The field speaks the user's own time, not UTC.
  const two = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}T${two(date.getHours())}:${two(date.getMinutes())}`;
}

export default function PatchApprovalModal({
  open,
  patch,
  ringId,
  ringName,
  ringDeviceCount,
  initialAction,
  onClose,
  onSubmit,
  loading,
  partnerWideDeniedReason
}: PatchApprovalModalProps) {
  const { t } = useTranslation('patches');
  const [action, setAction] = useState<PatchApprovalAction>('approve');
  const [notes, setNotes] = useState('');
  const [deferUntil, setDeferUntil] = useState(getDefaultDeferUntil);
  const [suggestedDeferUntil, setSuggestedDeferUntil] = useState(deferUntil);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string>();
  const [approveConfirmOpen, setApproveConfirmOpen] = useState(false);
  // Decline-only: clear every ring approval for this patch, not just the
  // current/blanket scope (#5585). Reset alongside the rest of the form.
  const [allRings, setAllRings] = useState(false);

  // Counts the openings, so that an answer finds out whether its review is still the open one.
  const opening = useRef(0);

  useEffect(() => {
    opening.current += 1;
    // The question belongs to its review: it goes with it, and none begins with one.
    setApproveConfirmOpen(false);
    if (open) {
      setAction(initialAction ?? 'approve');
      setNotes('');
      const suggested = getDefaultDeferUntil();
      setDeferUntil(suggested);
      setSuggestedDeferUntil(suggested);
      setSubmitting(false);
      setSubmitError(undefined);
      setAllRings(false);
    }
  }, [open, patch?.id, initialAction]);

  const isSubmitting = useMemo(() => loading ?? submitting, [loading, submitting]);
  // Approval is partner-scoped. Partner/system users can approve partner-wide
  // (no ring) or ring-scoped (ring selected). Org-scoped users cannot approve.
  //
  // THREE states, not two (#4013). PatchesPage renders this modal
  // UNCONDITIONALLY — it is not behind `{modalOpen && ...}` — so it first
  // renders during the page's cold load, long before the user opens it and
  // before /auth/refresh has produced an access token. Access tokens are never
  // persisted, so at that moment every user decodes as `scope: null`. The
  // previous `useMemo(() => getJwtClaims().scope === 'organization', [])` froze
  // that answer for the life of the PAGE, so an org-scoped user who cold-loaded
  // /patches was shown an enabled Approve button with no explanation.
  //
  // 'unresolved' is neither: not a denial (no "partner level" banner — we have
  // not been told no), and not a grant (submit stays disabled — we have not been
  // told yes). Only a resolved org scope is 'denied', which keeps this gate on
  // the same predicate `handleSubmit` and the server enforce.
  //
  // Note the deliberate contrast with `ringAccess` in PatchesPage.tsx, which
  // looks like the same pattern and treats one case the opposite way: a resolved
  // but UNDECODABLE token (all-null claims) is 'denied' there and 'allowed'
  // here. That is not drift. `ringAccess` gates visibility of a whole feature
  // surface with no matching server predicate to mirror, so the conservative
  // default is to hide it. This gates one mutating action whose server-side rule
  // already exists, so inventing a stricter client rule would show a false "you
  // cannot do this" for a case the server does not actually reject on scope —
  // it rejects the broken token itself, with a 401. Do not "harmonize" these
  // two without reading both.
  const jwt = useJwtClaims();
  const approvalAccess: 'unresolved' | 'allowed' | 'denied' =
    jwt.status === 'unresolved'
      ? 'unresolved'
      : jwt.claims.scope === 'organization' || partnerWideDeniedReason !== undefined
        ? 'denied'
        : 'allowed';
  const deniedReason = partnerWideDeniedReason ?? t('patchApprovalModal.errors.partnerLevel');
  const canSubmit = useMemo(() => {
    if (isSubmitting) return false;
    if (approvalAccess !== 'allowed') return false;
    if (action !== 'defer') return true;
    return deferUntil.trim().length > 0;
  }, [action, deferUntil, isSubmitting, approvalAccess]);

  const { requestClose, discardDialog } = useDiscardGuard({
    dirty: open && Boolean(patch) && (notes.trim() !== '' || deferUntil !== suggestedDeferUntil),
    busy: isSubmitting,
    onClose,
    // The Patches page closes it for another ring only; on a device another tab takes it along.
    closesOnHash: (next, current) => window.location.pathname !== '/patches'
      || parsePatchesHash(next).ringId !== parsePatchesHash(current).ringId,
  });

  if (!patch) return null;

  const handleSubmit = async () => {
    if (isSubmitting) return;
    // Approval is partner-scoped. Org-scoped users cannot approve — block early
    // before opening the approve confirm dialog. The one-shot read is correct
    // HERE (and only here): an event handler wants the scope as of the click,
    // and the answer cannot outlive the call. Render-time gates use the reactive
    // `useJwtClaims()` above.
    const { scope } = getJwtClaims();
    if (scope === 'organization') {
      setSubmitError(t('patchApprovalModal.errors.partnerLevel'));
      return;
    }
    if (partnerWideDeniedReason !== undefined) {
      setSubmitError(partnerWideDeniedReason);
      return;
    }
    // Gate approve behind a scope-naming confirm dialog.
    if (action === 'approve') {
      setApproveConfirmOpen(true);
      return;
    }
    await doSubmit();
  };

  const doSubmit = async () => {
    if (isSubmitting) return;
    const mine = opening.current;
    const isStale = () => opening.current !== mine;
    const errorFallback = t('patchApprovalModal.errors.updateFailed');
    setSubmitting(true);
    setSubmitError(undefined);

    try {
      // Map actions to API endpoints: approve, decline, or defer
      const endpoint = action === 'approve' ? 'approve' : action === 'decline' ? 'decline' : 'defer';
      const declineAllRings = action === 'decline' && allRings;
      let deferUntilIso: string | undefined;
      const body: Record<string, unknown> = { note: notes };
      // allRings and ringId are mutually exclusive on the API — clearing every
      // ring approval supersedes whatever scope this modal opened in (#5585).
      if (declineAllRings) {
        body.allRings = true;
      } else if (ringId) {
        body.ringId = ringId;
      }
      // Partner-wide (no ring): the API resolves the partner from auth.partnerId.
      // Ring-scoped: the API resolves the org from the ring.
      if (action === 'defer') {
        if (!deferUntil.trim()) {
          throw new Error(t('patchApprovalModal.errors.chooseDeferUntil'));
        }
        const until = new Date(deferUntil);
        // A deferral that is over the moment it is made does nothing.
        if (!(until.getTime() > Date.now())) throw new Error(t('patchApprovalModal.errors.deferUntilPast'));
        deferUntilIso = until.toISOString();
        body.deferUntil = deferUntilIso;
      }

      const successMessage =
        action === 'approve'
          ? t('patchApprovalModal.toast.approved')
          : action === 'decline'
            ? isUnapprove
              ? declineAllRings
                ? t('patchApprovalModal.toast.unapprovedAllRings')
                : t('patchApprovalModal.toast.unapproved')
              : declineAllRings
                ? t('patchApprovalModal.toast.declinedAllRings')
                : t('patchApprovalModal.toast.declined')
            : t('patchApprovalModal.toast.deferred');

      // Surface success/failure via runAction (toast + HTTP-200 {success:false}
      // handling). Keep the inline submitError too so the message stays visible
      // inside the open modal, not just as a transient toast.
      await runAction({
        request: () =>
          fetchWithAuth(`/patches/${patch.id}/${endpoint}`, {
            method: 'POST',
            body: JSON.stringify(body),
          }),
        errorFallback,
        successMessage,
        // Told below, with the name of the patch.
        suppressErrorToast: isStale,
        onUnauthorized: () => void navigateTo('/login', { replace: true }),
      });

      await (deferUntilIso ? onSubmit?.(patch.id, action, notes, deferUntilIso) : onSubmit?.(patch.id, action, notes));
      if (!isStale()) onClose();
    } catch (err) {
      // 401 already redirected; ActionError was already toasted by runAction —
      // mirror it inline so it's visible in the modal. A pre-request throw (e.g.
      // the defer-date guard) lands here as a plain Error.
      if (err instanceof ActionError && err.status === 401) return;
      const message = err instanceof Error ? err.message : errorFallback;
      if (isStale()) {
        const failed = t('patchApprovalModal.errors.updateFailedFor', { patch: patch.title });
        showToast({ type: 'error', message: message === errorFallback ? failed : `${failed} ${message}` });
        return;
      }
      setSubmitError(message);
    } finally {
      // Not the form of a review opened since: that one may be sending by now.
      if (!isStale()) setSubmitting(false);
    }
  };

  // Row Unapprove on an approved patch reuses the decline flow (#5585); name it
  // for what the user clicked while the decline tab is still selected.
  // Opened from Unapprove, the dialog offers no other decision: the cards are
  // hidden and the one outcome is stated instead.
  const isUnapprove = initialAction === 'decline' && patch.approvalStatus === 'approved';
  const dialogTitle = isUnapprove ? t('patchApprovalModal.unapproveTitle') : t('patchApprovalModal.title');

  return (
    <>
    <Dialog open={open} onClose={requestClose} title={dialogTitle} className="p-6">
        <div className="flex items-start justify-between gap-4">
          <div>
            <h2 className="text-lg font-semibold">{dialogTitle}</h2>
            <p className="mt-1 text-sm text-muted-foreground">{patch.title}</p>
          </div>
          <button
            type="button"
            onClick={requestClose}
            className="rounded-md border px-2 py-1 text-xs font-medium text-muted-foreground hover:text-foreground"
            disabled={isSubmitting}
          >
            {t('patchApprovalModal.close')}
          </button>
        </div>

        {isUnapprove ? (
          <p
            data-testid="patch-unapprove-summary"
            className="mt-5 rounded-md border border-destructive/30 bg-destructive/10 px-4 py-3 text-sm text-destructive-ink"
          >
            {t('patchApprovalModal.unapproveSummary')}
          </p>
        ) : (
        <div className="mt-5 space-y-3">
          {(['approve', 'decline', 'defer'] as PatchApprovalAction[]).map(option => {
            const config = actionConfig[option];
            const Icon = config.icon;
            return (
              <button
                key={option}
                type="button"
                onClick={() => setAction(option)}
                disabled={isSubmitting}
                data-testid={`patch-approval-action-${option}`}
                aria-pressed={action === option}
                className={cn(
                  'flex w-full items-start gap-3 rounded-md border px-4 py-3 text-left transition',
                  action === option ? config.color : 'border-muted text-muted-foreground hover:text-foreground',
                  isSubmitting && 'cursor-not-allowed opacity-70'
                )}
              >
                <Icon className="mt-0.5 h-4 w-4" />
                <div>
                  <div className="text-sm font-medium">{t(/* i18n-dynamic */ config.labelKey)}</div>
                  <div className="text-xs text-muted-foreground">{t(/* i18n-dynamic */ config.descriptionKey)}</div>
                </div>
              </button>
            );
          })}
        </div>
        )}

        <div className="mt-6">
          <label htmlFor="patch-approval-notes" className="text-sm font-medium">{t('patchApprovalModal.notes.label')}</label>
          <textarea
            id="patch-approval-notes"
            value={notes}
            onChange={event => setNotes(event.target.value)}
            placeholder={t('patchApprovalModal.notes.placeholder')}
            className="mt-2 h-24 w-full rounded-md border bg-background px-3 py-2 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
            disabled={isSubmitting}
          />
        </div>

        {action === 'decline' && (
          <label
            htmlFor="patch-decline-all-rings"
            className="mt-4 flex items-start gap-2 rounded-md border px-3 py-2 text-sm"
          >
            <input
              id="patch-decline-all-rings"
              type="checkbox"
              checked={allRings}
              onChange={(event) => setAllRings(event.target.checked)}
              disabled={isSubmitting}
              className="mt-0.5 h-4 w-4 rounded border-muted-foreground/40"
            />
            <span>
              <span className="font-medium">{t('patchApprovalModal.allRings.label')}</span>
              <span className="block text-xs text-muted-foreground">
                {t('patchApprovalModal.allRings.description')}
              </span>
            </span>
          </label>
        )}

        {action === 'defer' && (
          <div className="mt-6">
            <label htmlFor="patch-defer-until" className="text-sm font-medium">
              {t('patchApprovalModal.deferUntil')}
            </label>
            <input
              id="patch-defer-until"
              type="datetime-local"
              value={deferUntil}
              onChange={(event) => setDeferUntil(event.target.value)}
              className="mt-2 h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
              disabled={isSubmitting}
            />
          </div>
        )}

        {/* Both non-'allowed' states disable submit, so both owe the user a
            VISIBLE reason. A disabled button is out of the tab order in every
            major browser and has no hover on touch, so the `title` below can
            never be the only explanation — that would make the modal read as
            broken rather than busy. */}
        {approvalAccess !== 'allowed' && !submitError && (
          <div
            data-testid="patch-approval-scope-notice"
            className="mt-4 rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-warning-ink"
          >
            {approvalAccess === 'denied'
              ? deniedReason
              : t('patchApprovalModal.checkingAccess')}
          </div>
        )}

        {submitError && (
          <div className="mt-4 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive-ink">
            {submitError}
          </div>
        )}

        <div className="mt-6 flex items-center justify-end gap-3">
          <button
            type="button"
            onClick={requestClose}
            className="h-10 rounded-md border px-4 text-sm font-medium text-muted-foreground transition hover:text-foreground"
            disabled={isSubmitting}
          >
            {t('patchApprovalModal.cancel')}
          </button>
          <button
            type="button"
            onClick={handleSubmit}
            disabled={!canSubmit}
            data-testid="patch-approval-submit"
            title={
              approvalAccess === 'denied'
                ? deniedReason
                : approvalAccess === 'unresolved'
                  ? t('patchApprovalModal.checkingAccess')
                  : undefined
            }
            className="h-10 rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground transition hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
          >
            <span className="inline-flex items-center gap-2">
              {isSubmitting && <Loader2 className="h-4 w-4 animate-spin" />}
              {isUnapprove ? t('patchList.actions.unapprove') : t(/* i18n-dynamic */ actionConfig[action].labelKey)}
            </span>
          </button>
        </div>
    </Dialog>
    {discardDialog}

    <ConfirmDialog
      open={open && approveConfirmOpen}
      onClose={() => setApproveConfirmOpen(false)}
      onConfirm={() => {
        setApproveConfirmOpen(false);
        void doSubmit();
      }}
      title={t('patchApprovalModal.confirm.title')}
      variant="warning"
      confirmLabel={t('patchApprovalModal.actions.approve.label')}
      confirmTestId="confirm-fleet-action"
      message={
        // No ring => the approval is partner-wide (patch_approvals.ring_id IS NULL)
        // and applies to every organization; never name a single org or a count.
        ringId
          ? t(
              /* i18n-dynamic */ ringDeviceCount == null
                ? 'patchApprovalModal.confirm.messageRingUncounted'
                : ringDeviceCount === 1
                  ? 'patchApprovalModal.confirm.messageRingOne'
                  : 'patchApprovalModal.confirm.messageRingMany',
              {
                patch: patch.title,
                count: ringDeviceCount ?? undefined,
                ring: ringName ?? t('patchApprovalModal.confirm.selectedRing'),
              }
            )
          : t('patchApprovalModal.confirm.messagePartnerWide', { patch: patch.title })
      }
    />
    </>
  );
}
