// Owner: W02d (NDA text, ticket-per-request setting, access-request inbox; plan W02d Task 6).
// The NDA text and the ticket switch are page settings saved with this section's Save (settings rule 7) through
// PUT /trust-page; the NDA reaches the public page only when the page is next published (frozen config).
// Mutations go through runAction (listed in no-silent-mutations TARGET_GLOBS).
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { TRUST_NDA_MAX_CHARS } from '@breeze/shared';
import { useUnsavedGuard } from '@/components/settings/partnerSettings/useUnsavedGuard';
import { ConfirmDialog } from '@/components/shared/ConfirmDialog';
import { getTrustPage, updateTrustPage, type TrustPageDraft, type TrustSectionProps } from '@/lib/api/trustPage';
import {
  approveTrustAccessRequest, denyTrustAccessRequest, resendTrustAccessGrant, revokeTrustAccessGrant,
  type TrustAccessRequestItem,
} from '@/lib/api/trustPageAccess';
import { ActionError, handleActionError, mayHaveHappened, runAction } from '@/lib/runAction';
import { useEmailConfigured } from '@/lib/useEmailConfigured';
import { TrustConflictChoice, TrustTakenOver, useSaveOutcomeToast } from './TrustDraftNotices';
import { changedFields, openConflicts, quietWhenStale, saveTrustDraft, useTrustDraft, type SameField } from './trustDraft';
import TrustAccessRequestList, { canDeny, type TrustAccessRequestListProps, type TrustAccessVerb } from './TrustAccessRequestList';

const ERROR_KEYS: Record<string, string> = {
  MFA_REQUIRED: 'access.errors.mfaRequired',
  INVALID_STATE: 'access.errors.invalidState',
  NO_GATED_DOCUMENTS: 'access.errors.noGatedDocuments',
  PAGE_NOT_PUBLISHED: 'access.errors.pageNotPublished',
  GRANT_EXPIRED: 'access.errors.grantExpired',
  REVISION_MISMATCH: 'errors.revisionMismatch',
};

interface AccessValues { nda: string; ticket: boolean }
const accessOf = (page: TrustPageDraft): AccessValues => ({ nda: page.ndaText ?? '', ticket: page.accessRequestCreatesTicket });
const sameAccess: SameField<AccessValues> = (key, a, b) => (key === 'nda' ? a.nda.trim() === b.nda.trim() : a[key] === b[key]);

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
  const { t: tc } = useTranslation('trustCenter');
  const { t: ts } = useTranslation('settings');
  const draft = useTrustDraft(sameAccess, () => ({ values: accessOf(page), revision: page.publicationRevision }));
  useEffect(() => { draft.merge(accessOf(page), page.publicationRevision); }, [draft, page]);
  const current = draft.get()!;
  const { nda, ticket } = current.values;
  const changed = changedFields(current, sameAccess);
  // Only the terms can need a choice: two changes to an on/off setting always end at the same value.
  const conflict = openConflicts(current, sameAccess).includes('nda');
  const [saving, setSaving] = useState(false);
  const savingNow = useRef(false);
  const [askedBySave, setAskedBySave] = useState(false);
  const tellOutcome = useSaveOutcomeToast(t('orgRecord.trust.access.title'));
  const ndaField = useRef<HTMLTextAreaElement>(null);
  const [refreshToken, setRefreshToken] = useState(0);
  const [acting, setActing] = useState<string | null>(null);
  const sending = useRef(new Set<string>());
  const [confirming, setConfirming] = useState<Confirming>(null);
  const [note, setNote] = useState('');
  const noteFor = useRef<TrustAccessRequestItem | null>(null);
  /** The request of the note is decided, so nobody can open its question again. */
  const [noteSettled, setNoteSettled] = useState(false);

  const hasGated = state.documents.some((d) => d.visibility === 'gated');

  const saveSettings = async () => {
    if (!canWrite || changed.length === 0 || conflict || savingNow.current) return;
    savingNow.current = true;
    setSaving(true);
    setAskedBySave(false);
    try {
      const outcome = await saveTrustDraft<AccessValues>({
        draft,
        same: sameAccess,
        keys: changed,
        send: async (sent, expectedRevision) => {
          const saved = await runAction({
            request: () => updateTrustPage(orgFetch, orgId, {
              ...(sent.nda !== undefined ? { ndaText: sent.nda.trim() === '' ? null : sent.nda.trim() } : {}),
              ...(sent.ticket !== undefined ? { accessRequestCreatesTicket: sent.ticket } : {}),
              expectedRevision,
            }),
            parseSuccess: (d) => (d as { data?: { page?: TrustPageDraft } } | null)?.data?.page,
            successMessage: tr('access.saved'),
            errorFallback: tr('access.saveFailed'),
            friendly,
            suppressErrorToast: quietWhenStale,
          });
          return saved ? { values: accessOf(saved), revision: saved.publicationRevision } : null;
        },
        reread: async () => {
          const fresh = (await getTrustPage(orgFetch, orgId)).page;
          return { values: accessOf(fresh), revision: fresh.publicationRevision };
        },
      });
      if (outcome === 'conflict') setAskedBySave(true);
      tellOutcome(outcome, tr('access.saved'));
      if (outcome !== 'unread') await onReload();
    } catch (err) {
      handleActionError(err, tr('access.saveFailed'));
    } finally {
      savingNow.current = false;
      setSaving(false);
    }
  };
  /** After the choice its box is gone: the focus goes to the field it was about. */
  const choose = (take: 'useSaved' | 'keepMine') => { draft[take]('nda'); ndaField.current?.focus(); };

  const act = async (id: string, request: () => Promise<Response>, successKey: string, failKey: string) => {
    if (sending.current.has(id)) return;
    sending.current.add(id);
    setActing(id);
    let settled = false;
    try {
      await runAction({ request, successMessage: tr(successKey), errorFallback: tr(failKey), friendly });
      setRefreshToken((n) => n + 1);
      settled = true;
    } catch (err) {
      handleActionError(err, tr(failKey));
      // Somebody else decided it meanwhile, or it is gone: the row on screen is old.
      settled = err instanceof ActionError && (err.status === 409 || err.status === 404);
      // Without an answer it may have been decided all the same.
      if (settled || mayHaveHappened(err)) setRefreshToken((n) => n + 1);
    } finally {
      if (settled && noteFor.current?.id === id) setNote('');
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
    if (noteFor.current?.id !== request.id) setNote('');
    noteFor.current = request;
    setNoteSettled(false);
    setConfirming({ kind, request });
  };
  const onAct = (verb: TrustAccessVerb, request: TrustAccessRequestItem) => {
    if (verb === 'approve') void approve(request);
    else if (verb === 'resend') void resend(request);
    else openConfirm(verb, request);
  };
  /** Somebody else can have decided the request of the note: the next read of the list tells. */
  const onRead = useCallback<TrustAccessRequestListProps['onRead']>((requests, covers) => {
    const noted = noteFor.current;
    if (!noted) return;
    const row = requests.find((r) => r.id === noted.id);
    // Not in the list proves it only where it would have to be: an unverified request can become a verified one.
    const missing = covers('pending_approval') && (noted.status === 'pending_approval' || covers('pending_verification'));
    if (row || missing) setNoteSettled(!row || !canDeny(row));
  }, []);
  // Closing keeps the note for the same request and asks nothing; leaving the page loses it.
  useUnsavedGuard(note.trim() !== '' && (confirming !== null || !noteSettled), `${ts('discardChanges.title')} ${ts('discardChanges.message')}`);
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
        <TrustTakenOver
          fields={current.takenOver.map((key) => tr(key === 'nda' ? 'access.ndaLabel' : 'access.ticketLabel'))}
          testId="trust-access-taken-over"
        />
        <label className="block text-sm">
          <span className="font-medium">{tr('access.ndaLabel')}</span>
          <textarea
            ref={ndaField}
            value={nda}
            onChange={(e) => draft.edit({ nda: e.target.value })}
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
        {conflict && (
          <TrustConflictChoice
            field={tr('access.ndaLabel')}
            saved={current.base.nda.trim() || tc('conflict.empty')}
            own={nda.trim() || tc('conflict.empty')}
            onUseSaved={() => choose('useSaved')}
            onKeepMine={() => choose('keepMine')}
            disabled={!canWrite || saving}
            focus={askedBySave}
            testId="trust-access-conflict-nda"
          />
        )}
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={ticket} disabled={!canWrite} onChange={(e) => draft.edit({ ticket: e.target.checked })} data-testid="trust-access-ticket" />
          <span>{tr('access.ticketLabel')}</span>
        </label>
        <button
          type="button"
          disabled={!canWrite || saving || changed.length === 0 || conflict}
          onClick={() => void saveSettings()}
          className="rounded-md bg-primary px-3 py-1.5 text-sm text-primary-foreground disabled:cursor-not-allowed disabled:opacity-50"
          data-testid="trust-access-save"
        >
          {tr('access.save')}
        </button>
      </div>

      <div className="space-y-2">
        <h4 className="text-sm font-semibold">{tr('access.requestsHeading')}</h4>
        <TrustAccessRequestList orgId={orgId} orgFetch={orgFetch} canWrite={canWrite} acting={acting} onAct={onAct} onRead={onRead} refreshToken={refreshToken} />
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
