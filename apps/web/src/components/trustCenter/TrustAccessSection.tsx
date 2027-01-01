// Owner: W02d (NDA text, ticket-per-request setting, access-request inbox; plan W02d Task 6).
// The NDA text and the ticket switch are page settings saved with this section's Save (settings rule 7) through
// PUT /trust-page; the NDA reaches the public page only when the page is next published (frozen config).
// Mutations go through runAction (listed in no-silent-mutations TARGET_GLOBS).
import { useCallback, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { TRUST_NDA_MAX_CHARS } from '@breeze/shared';
import { ConfirmDialog } from '@/components/shared/ConfirmDialog';
import { updateTrustPage, type TrustSectionProps } from '@/lib/api/trustPage';
import {
  approveTrustAccessRequest, denyTrustAccessRequest, resendTrustAccessGrant, revokeTrustAccessGrant,
  type TrustAccessRequestItem,
} from '@/lib/api/trustPageAccess';
import { ActionError, handleActionError, runAction } from '@/lib/runAction';
import { useEmailConfigured } from '@/lib/useEmailConfigured';
import TrustAccessRequestList, { type TrustAccessVerb } from './TrustAccessRequestList';

const ERROR_KEYS: Record<string, string> = {
  MFA_REQUIRED: 'access.errors.mfaRequired',
  INVALID_STATE: 'access.errors.invalidState',
  NO_GATED_DOCUMENTS: 'access.errors.noGatedDocuments',
  PAGE_NOT_PUBLISHED: 'access.errors.pageNotPublished',
  GRANT_EXPIRED: 'access.errors.grantExpired',
  REVISION_MISMATCH: 'errors.revisionMismatch',
};

type Confirming = { kind: 'deny' | 'revoke'; request: TrustAccessRequestItem } | null;

export default function TrustAccessSection({ orgId, orgFetch, state, canWrite, onReload }: TrustSectionProps) {
  const { t } = useTranslation('organizations');
  const tr = useCallback(
    (key: string, vars?: Record<string, unknown>) => t(/* i18n-dynamic */ `orgRecord.trust.${key}`, vars ?? {}),
    [t],
  );
  const friendly = useCallback((code: string) => (ERROR_KEYS[code] ? tr(ERROR_KEYS[code]) : undefined), [tr]);
  const page = state.page;
  // #9256: only an explicit `false` (server has no email transport) changes the toast copy.
  const emailConfigured = useEmailConfigured();
  // Seeded once from the server page: other sections bump the revision and reload, which must not clobber edits here.
  const [nda, setNda] = useState(page.ndaText ?? '');
  const [ticket, setTicket] = useState(page.accessRequestCreatesTicket);
  const [saving, setSaving] = useState(false);
  const [refreshToken, setRefreshToken] = useState(0);
  const [acting, setActing] = useState<string | null>(null);
  const sending = useRef(new Set<string>());
  const [confirming, setConfirming] = useState<Confirming>(null);
  const [note, setNote] = useState('');
  const noteFor = useRef<string | null>(null);

  const hasGated = state.documents.some((d) => d.visibility === 'gated');

  const saveSettings = async () => {
    if (!canWrite) return;
    setSaving(true);
    try {
      await runAction({
        request: () => updateTrustPage(orgFetch, orgId, {
          ndaText: nda.trim() === '' ? null : nda.trim(),
          accessRequestCreatesTicket: ticket,
          expectedRevision: page.publicationRevision,
        }),
        successMessage: tr('access.saved'),
        errorFallback: tr('access.saveFailed'),
        friendly,
      });
      await onReload();
    } catch (err) {
      handleActionError(err, tr('access.saveFailed'));
    } finally {
      setSaving(false);
    }
  };

  const act = async (id: string, request: () => Promise<Response>, successKey: string, failKey: string) => {
    if (sending.current.has(id)) return;
    sending.current.add(id);
    setActing(id);
    try {
      await runAction({ request, successMessage: tr(successKey), errorFallback: tr(failKey), friendly });
      setRefreshToken((n) => n + 1);
    } catch (err) {
      handleActionError(err, tr(failKey));
      // Somebody else decided it meanwhile, or it is gone: the row on screen is old.
      if (err instanceof ActionError && (err.status === 409 || err.status === 404)) setRefreshToken((n) => n + 1);
    } finally {
      sending.current.delete(id);
      setActing((current) => (current === id ? null : current));
    }
  };
  const approve = (r: TrustAccessRequestItem) =>
    act(r.id, () => approveTrustAccessRequest(orgFetch, orgId, r.id), emailConfigured === false ? 'access.approvedNoEmail' : 'access.approved', 'access.approveFailed');
  const resend = (r: TrustAccessRequestItem) =>
    act(r.id, () => resendTrustAccessGrant(orgFetch, orgId, r.id), emailConfigured === false ? 'access.resentNoEmail' : 'access.resent', 'access.resendFailed');
  const openConfirm = (kind: 'deny' | 'revoke', request: TrustAccessRequestItem) => {
    // A refused answer, or a dialog closed by mistake, keeps the note for the same request.
    if (noteFor.current !== request.id) { setNote(''); noteFor.current = request.id; }
    setConfirming({ kind, request });
  };
  const onAct = (verb: TrustAccessVerb, request: TrustAccessRequestItem) => {
    if (verb === 'approve') void approve(request);
    else if (verb === 'resend') void resend(request);
    else openConfirm(verb, request);
  };
  const confirm = () => {
    if (!confirming) return;
    const { kind, request } = confirming;
    setConfirming(null);
    if (kind === 'deny') {
      const trimmed = note.trim();
      void act(request.id, () => denyTrustAccessRequest(orgFetch, orgId, request.id, trimmed === '' ? undefined : trimmed), 'access.denied', 'access.denyFailed');
    } else {
      void act(request.id, () => revokeTrustAccessGrant(orgFetch, orgId, request.id), 'access.revoked', 'access.revokeFailed');
    }
  };

  return (
    <section className="space-y-4 rounded-lg border bg-card p-4" data-testid="trust-access-section">
      <div>
        <h3 className="text-base font-semibold">{t('orgRecord.trust.access.title')}</h3>
        <p className="mt-1 text-sm text-muted-foreground">{tr('access.description')}</p>
      </div>

      {hasGated && !page.publishedAt && (
        <p className="rounded-md border border-warning/40 bg-warning/10 p-3 text-sm" role="status" data-testid="trust-access-unpublished">
          {tr('access.unpublishedBanner')}
        </p>
      )}
      {!hasGated && (
        <p className="text-sm text-muted-foreground" data-testid="trust-access-no-gated">{tr('access.noGatedHint')}</p>
      )}

      <div className="space-y-3">
        <label className="block text-sm">
          <span className="font-medium">{tr('access.ndaLabel')}</span>
          <textarea
            value={nda}
            onChange={(e) => setNda(e.target.value)}
            maxLength={TRUST_NDA_MAX_CHARS}
            rows={5}
            disabled={!canWrite}
            className="mt-1 block w-full rounded-md border bg-background p-2 text-sm disabled:opacity-60"
            data-testid="trust-access-nda"
          />
          <span className="mt-1 flex justify-between gap-2 text-xs text-muted-foreground">
            <span>{tr('access.ndaHelp')}</span>
            <span className="shrink-0">{tr('access.ndaCount', { count: nda.length, max: TRUST_NDA_MAX_CHARS })}</span>
          </span>
        </label>
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={ticket} disabled={!canWrite} onChange={(e) => setTicket(e.target.checked)} data-testid="trust-access-ticket" />
          <span>{tr('access.ticketLabel')}</span>
        </label>
        <button
          type="button"
          disabled={!canWrite || saving}
          onClick={() => void saveSettings()}
          className="rounded-md bg-primary px-3 py-1.5 text-sm text-primary-foreground disabled:cursor-not-allowed disabled:opacity-50"
          data-testid="trust-access-save"
        >
          {tr('access.save')}
        </button>
      </div>

      <div className="space-y-2">
        <h4 className="text-sm font-semibold">{tr('access.requestsHeading')}</h4>
        <TrustAccessRequestList orgId={orgId} orgFetch={orgFetch} canWrite={canWrite} acting={acting} onAct={onAct} refreshToken={refreshToken} />
      </div>

      <ConfirmDialog
        open={confirming !== null}
        onClose={() => setConfirming(null)}
        onConfirm={confirm}
        title={tr(confirming?.kind === 'revoke' ? 'access.revokeTitle' : 'access.denyTitle')}
        message={confirming?.kind === 'revoke'
          ? tr('access.revokeMessage', { name: confirming.request.requesterName })
          : tr('access.denyMessage', { name: confirming?.request.requesterName ?? '', company: confirming?.request.requesterCompany ?? '' })}
        confirmLabel={tr(confirming?.kind === 'revoke' ? 'access.revokeConfirm' : 'access.denyConfirm')}
        variant="destructive"
        confirmTestId={confirming?.kind === 'revoke' ? 'trust-access-revoke-confirm' : 'trust-access-deny-confirm'}
      >
        {confirming?.kind === 'deny' && (
          <label className="mt-3 block text-sm">
            <span>{tr('access.denyNoteLabel')}</span>
            <textarea
              value={note}
              onChange={(e) => setNote(e.target.value)}
              maxLength={500}
              rows={3}
              className="mt-1 block w-full rounded-md border bg-background p-2 text-sm"
              data-testid="trust-access-deny-note"
            />
          </label>
        )}
      </ConfirmDialog>
    </section>
  );
}
