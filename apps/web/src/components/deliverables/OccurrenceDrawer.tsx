import { useEffect, useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import type { DeliverOccurrenceInput } from '@breeze/shared';
import {
  addEvidence,
  deliverOccurrence,
  listOccurrences,
  removeEvidence,
  uploadEvidence,
  reopenOccurrence,
  rescheduleOccurrence,
  waiveOccurrence,
  type Deliverable,
  type Fetcher,
  type Occurrence,
  type OccurrenceEvidence,
  type OccurrenceStatus,
} from '../../lib/api/serviceDeliverables';
import { listOrgDocuments, type OrgDocument } from '../../lib/api/orgDocuments';
import { listOrgSignedAgreements, type ContractDocument } from '../../lib/api/contractDocuments';
import { ActionError, handleActionError } from '../../lib/runAction';
import { formatDate } from '../billing/shared/format';
import { Drawer } from '../shared/Drawer';
import { useDiscardGuard } from '../settings/useDiscardGuard';
import { focusLost } from '../shared/overlayFocus';
import { scrollWithinNearest } from '../../lib/scrollWithin';
import { runClientAction } from '../../lib/runClientAction';
import { usePermissions } from '../../lib/permissions';
import TicketChecklistCard from '../tickets/TicketChecklistCard';
import { ReportRunField } from './ReportRunField';
import { useStableT } from '@/lib/i18n/useStableT';
import { friendlyFetchError } from '@/lib/utils';

export interface OccurrenceDrawerProps {
  fetcher: Fetcher;
  orgId: string;
  deliverable: Deliverable;
  onClose: () => void;
  /** Fired after any occurrence changed, so the parent table can refresh its
   *  derived status / next-due columns. */
  onChanged?: () => void;
}

type ActionKind = 'deliver' | 'waive' | 'reschedule';
/** Which existing-record picker is open: a library document (#9311) or a
 *  signed agreement (#9312). One picker at a time across the whole drawer. */
type LinkSource = 'document' | 'agreement';

// Mirrors the API state machine (serviceDeliverableState.ts): deliver/waive
// need an ACTIVE occurrence, reopen a terminal one, reschedule any non-terminal.
const CAN_DELIVER_OR_WAIVE: ReadonlySet<OccurrenceStatus> = new Set(['open', 'awaiting_evidence', 'missed']);
const CAN_REOPEN: ReadonlySet<OccurrenceStatus> = new Set(['delivered', 'waived']);
const CAN_RESCHEDULE: ReadonlySet<OccurrenceStatus> = new Set(['scheduled', 'open', 'awaiting_evidence', 'missed']);

const STATUS_PILL: Record<OccurrenceStatus, string> = {
  scheduled: 'bg-muted text-muted-foreground',
  open: 'bg-sky-500/10 text-sky-700 dark:text-sky-400',
  awaiting_evidence: 'bg-amber-500/10 text-amber-700 dark:text-amber-400',
  delivered: 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-400',
  missed: 'bg-destructive/10 text-destructive',
  waived: 'bg-muted text-muted-foreground',
};

const LATE_PILL = 'inline-flex items-center rounded-full bg-destructive/10 px-2 py-0.5 text-xs font-medium text-destructive';
const ACTION_BTN = 'rounded-md border px-2 py-1 text-xs font-medium hover:bg-muted disabled:opacity-50';
const INPUT = 'w-full rounded-md border bg-background px-2 py-1.5 text-sm';

/** Upload failures the document service can answer with; anything else falls
 *  back to the generic message. */
const UPLOAD_ERROR_KEYS: Record<string, string> = {
  FILE_TOO_LARGE: 'errors.tooLarge',
  UNSUPPORTED_DOCUMENT_TYPE: 'errors.unsupportedType',
  STORAGE_UNAVAILABLE: 'errors.storageUnavailable',
};

function isEvidenceRequired(err: unknown): boolean {
  if (!(err instanceof ActionError)) return false;
  if (err.code === 'EVIDENCE_REQUIRED') return true;
  const body = err.body as { code?: unknown } | undefined;
  return Boolean(body && typeof body === 'object' && body.code === 'EVIDENCE_REQUIRED');
}

/** Short-id fallback for a chip whose record the API could not name (#9961). */
function evidenceRef(ev: OccurrenceEvidence): string {
  const raw = ev.kind === 'document' ? ev.documentId
    : ev.kind === 'contract_document' ? ev.contractDocumentId
      : ev.reportRunId;
  return raw ? raw.slice(0, 8) : ev.id.slice(0, 8);
}

const EVIDENCE_KIND_KEY: Record<OccurrenceEvidence['kind'], string> = {
  document: 'evidence.document',
  report_run: 'evidence.reportRun',
  contract_document: 'evidence.signedAgreement',
};

/** "Master services agreement v3 — Jane Doe, Sep 15, 2026" */
function agreementLabel(a: ContractDocument): string {
  const who = [a.signerName, formatDate(a.signedAt ?? a.createdAt)].filter(Boolean).join(', ');
  return `${a.templateName} v${a.templateVersionNumber}${who ? ` — ${who}` : ''}`;
}

export default function OccurrenceDrawer({ fetcher, orgId, deliverable, onClose, onChanged }: OccurrenceDrawerProps) {
  const { t } = useTranslation('deliverables');
  const stableT = useStableT(t); // #3632: effect-safe translator; JSX keeps `t`
  const uid = useId();
  // As routes/serviceDeliverables.ts asks: every change for contracts:write, a file
  // for documents:write as well, a signed agreement for agreements:read as well.
  const { can } = usePermissions();
  const canWrite = can('contracts', 'write');
  const canUpload = canWrite && can('documents', 'write');
  const canCiteAgreement = canWrite && can('agreements', 'read');
  // The list of runs asks for reports:read.
  const canCiteRun = canWrite && can('reports', 'read');
  const [rows, setRows] = useState<Occurrence[]>([]);
  const [evidenceFiles, setEvidenceFiles] = useState<Record<string, File | null>>({});
  const [loading, setLoading] = useState(true);
  // The error itself: its sentence is made when it is drawn, in the language of that moment.
  const [failure, setError] = useState<unknown>(null);
  const error = failure === null ? null : friendlyFetchError(failure, t('errors.loadFailed'));
  const [action, setAction] = useState<{ id: string; kind: ActionKind } | null>(null);
  const [note, setNote] = useState('');
  const [reportRunId, setReportRunId] = useState('');
  const [reason, setReason] = useState('');
  const [dueAt, setDueAt] = useState('');
  const [inlineError, setInlineError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // #5808 W03 — lazy checklist expansion: at most one occurrence's
  // TicketChecklistCard is ever mounted at a time, so opening a fleet-sized
  // deliverable never fires two dozen checklist fetches on drawer open.
  // #9311 — "link existing document": one picker open at a time, library
  // fetched each time a picker opens. #9312 adds the signed-agreement picker
  // under the same one-at-a-time rule.
  const [linking, setLinking] = useState<{ id: string; source: LinkSource } | null>(null);
  const [linkDocId, setLinkDocId] = useState('');
  const [library, setLibrary] = useState<OrgDocument[] | null>(null);
  const [libraryLoading, setLibraryLoading] = useState(false);
  const [libraryError, setLibraryError] = useState(false);
  const [linkAgreementId, setLinkAgreementId] = useState('');
  const [agreements, setAgreements] = useState<ContractDocument[] | null>(null);
  const [agreementsLoading, setAgreementsLoading] = useState(false);
  // 'forbidden': a 403 (no agreements:read) — retrying cannot help, so it
  // gets its own message and no Retry button.
  const [agreementsError, setAgreementsError] = useState<null | 'failed' | 'forbidden'>(null);
  const [expandedId, setExpandedId] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      setLoading(true);
      setError(null);
      try {
        const data = await listOccurrences(fetcher, orgId, deliverable.id, 24);
        if (!cancelled) setRows(data);
      } catch (err) {
        if (!cancelled) setError(err);
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [fetcher, orgId, deliverable.id, stableT]);

  // Where the keyboard goes on after a press whose button goes away: the form that
  // opens, the same form once Save was refused or, once Reopen is answered, the
  // actions that the row then has.
  const bodyRef = useRef<HTMLDivElement>(null);
  const goOnAt = useRef<{ part: string; late?: true } | null>(null);
  useEffect(() => {
    const next = goOnAt.current;
    if (!next || busy) return;
    goOnAt.current = null;
    const part = document.getElementById(next.part);
    // Not when the person went elsewhere during the wait. The drawer itself takes a focus that was lost.
    if (!part || (next.late && !focusLost() && !document.activeElement?.matches('[role="dialog"]') && !part.contains(document.activeElement))) return;
    part.querySelector<HTMLElement>('textarea, input, button')?.focus({ preventScroll: true });
    // One that is in view stays where the pointer is.
    const { top, bottom } = part.getBoundingClientRect();
    if (bottom > window.innerHeight || top < (bodyRef.current?.getBoundingClientRect().top ?? 0)) scrollWithinNearest(part);
  }, [action, busy]);

  const openAction = (id: string, kind: ActionKind, current?: Occurrence) => {
    setAction({ id, kind });
    goOnAt.current = { part: `${uid}-form` };
    setInlineError(null);
    setNote('');
    setReportRunId('');
    setReason('');
    setDueAt(current?.dueAt ?? '');
  };

  const closeAction = () => {
    setAction(null);
    setInlineError(null);
  };

  const applyResult = (next: Occurrence) => {
    setRows((prev) => prev.map((r) => (r.id === next.id ? next : r)));
    onChanged?.();
  };

  const run = async (label: string, work: () => Promise<Occurrence>) => {
    if (busy) return;
    setBusy(true);
    setInlineError(null);
    try {
      const next = await runClientAction(work, { errorFallback: t('errors.actionFailed'), successMessage: label });
      applyResult(next);
      closeAction();
    } catch (err) {
      if (isEvidenceRequired(err)) setInlineError(t('errors.evidenceRequired'));
      handleActionError(err, t('errors.actionFailed'));
    } finally {
      setBusy(false);
    }
  };

  const submitAction = () => {
    if (!action) return;
    const { id, kind } = action;
    // Save is switched off while it runs, which takes the focus from it. After a refusal the form is still there.
    const save = (label: string, work: () => Promise<Occurrence>) => {
      goOnAt.current = { part: `${uid}-form`, late: true };
      void run(label, work);
    };
    if (kind === 'deliver') {
      const body: DeliverOccurrenceInput = {
        note: note.trim() ? note.trim() : undefined,
        ...(reportRunId ? { evidence: [{ kind: 'report_run' as const, reportRunId }] } : {}),
      };
      save(t('toast.delivered'), () => deliverOccurrence(fetcher, orgId, id, body));
    } else if (kind === 'waive') {
      const trimmed = reason.trim();
      if (!trimmed) return;
      save(t('toast.waived'), () => waiveOccurrence(fetcher, orgId, id, { reason: trimmed }));
    } else {
      if (!dueAt) return;
      save(t('toast.rescheduled'), () => rescheduleOccurrence(fetcher, orgId, id, { dueAt }));
    }
  };

  /** Spec §7 upload-on-deliver: the file becomes an `evidence`-category
   *  document in this org's library (inheriting the deliverable's portal flag)
   *  and is linked to the occurrence in one request. */
  const uploadEvidenceFile = async (id: string) => {
    const file = evidenceFiles[id];
    if (!file || busy) return;
    const form = new FormData();
    form.append('file', file);
    form.append('title', file.name);
    setBusy(true);
    setInlineError(null);
    try {
      const next = await runClientAction(() => uploadEvidence(fetcher, orgId, id, form), {
        errorFallback: t('errors.uploadFailed'),
        successMessage: t('toast.evidenceUploaded'),
        friendly: (code) => (UPLOAD_ERROR_KEYS[code] ? t(/* i18n-dynamic */ UPLOAD_ERROR_KEYS[code]) : undefined),
      });
      applyResult(next);
      setEvidenceFiles((prev) => ({ ...prev, [id]: null }));
    } catch (err) {
      handleActionError(err, t('errors.uploadFailed'));
    } finally {
      setBusy(false);
    }
  };

  const loadLibrary = async () => {
    setLibraryLoading(true);
    setLibraryError(false);
    try {
      setLibrary(await listOrgDocuments(fetcher, orgId));
    } catch (err) {
      console.error('[OccurrenceDrawer] document library load failed', err);
      // 401: the auth redirect is already taking over; don't flash an error.
      if (!(err instanceof ActionError && err.status === 401)) setLibraryError(true);
    } finally {
      setLibraryLoading(false);
    }
  };

  const loadAgreements = async () => {
    setAgreementsLoading(true);
    setAgreementsError(null);
    try {
      setAgreements(await listOrgSignedAgreements(fetcher, orgId));
    } catch (err) {
      console.error('[OccurrenceDrawer] signed agreements load failed', err);
      // 401: the auth redirect is already taking over; don't flash an error.
      if (err instanceof ActionError && err.status === 401) return;
      setAgreementsError(err instanceof ActionError && err.status === 403 ? 'forbidden' : 'failed');
    } finally {
      setAgreementsLoading(false);
    }
  };

  const toggleLink = (id: string, source: LinkSource) => {
    if (linking?.id === id && linking.source === source) {
      setLinking(null);
      return;
    }
    setLinking({ id, source });
    // Refetch on every open so a record added since the last open (here or
    // elsewhere) is linkable; the previous list stays visible meanwhile.
    if (source === 'document') {
      setLinkDocId('');
      if (!libraryLoading) void loadLibrary();
    } else {
      setLinkAgreementId('');
      if (!agreementsLoading) void loadAgreements();
    }
  };

  /** #9311: attach a document already in the org library (no re-upload). */
  const linkDocument = async (id: string) => {
    if (!linkDocId || busy) return;
    setBusy(true);
    setInlineError(null);
    try {
      const next = await runClientAction(
        () => addEvidence(fetcher, orgId, id, { kind: 'document', documentId: linkDocId }),
        { errorFallback: t('errors.linkFailed'), successMessage: t('toast.evidenceLinked') },
      );
      applyResult(next);
      setLinking(null);
      setLinkDocId('');
    } catch (err) {
      handleActionError(err, t('errors.linkFailed'));
    } finally {
      setBusy(false);
    }
  };

  /** #9312: cite a signed agreement already stored in Breeze — by reference,
   *  never by re-uploading its PDF into the library. */
  const linkAgreement = async (id: string) => {
    if (!linkAgreementId || busy) return;
    setBusy(true);
    setInlineError(null);
    try {
      const next = await runClientAction(
        () => addEvidence(fetcher, orgId, id, { kind: 'contract_document', contractDocumentId: linkAgreementId }),
        { errorFallback: t('errors.linkFailed'), successMessage: t('toast.evidenceLinked') },
      );
      applyResult(next);
      setLinking(null);
      setLinkAgreementId('');
    } catch (err) {
      handleActionError(err, t('errors.linkFailed'));
    } finally {
      setBusy(false);
    }
  };

  const reopen = (id: string) => {
    goOnAt.current = { part: `${uid}-actions-${id}`, late: true };
    void run(t('toast.reopened'), () => reopenOccurrence(fetcher, orgId, id));
  };
  const remove = (id: string, evidenceId: string) =>
    void run(t('toast.evidenceRemoved'), () => removeEvidence(fetcher, orgId, id, evidenceId));

  // Nothing is materialized until the sweep reaches the lead window, so the
  // empty state names the next due date: the server-derived nextDue, else the
  // anchor when it is still ahead of us (a past anchor of a recurring
  // deliverable says nothing about the next period, so omit the date then).
  // anchorDueDate/nextDue are plain dates (no timezone), so "today" must be
  // the viewer's LOCAL calendar date, not UTC (see OrgServiceTab's todayIso) —
  // otherwise this is off by a day near midnight for anyone not on UTC.
  const now = new Date();
  const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  const firstDue =
    deliverable.nextDue ?? (deliverable.anchorDueDate.slice(0, 10) >= today ? deliverable.anchorDueDate : null);

  const saveDisabled =
    busy ||
    !action ||
    (action.kind === 'waive' && !reason.trim()) ||
    (action.kind === 'reschedule' && !dueAt);

  const typed = {
    deliver: note.trim() !== '' || reportRunId !== '',
    waive: reason.trim() !== '',
    reschedule: dueAt !== rows.find((row) => row.id === action?.id)?.dueAt,
  };
  const { requestClose, discardDialog } = useDiscardGuard({ dirty: action !== null && typed[action.kind], busy, onClose });

  return (
    <>
    <Drawer
      open
      onClose={requestClose}
      title={`${deliverable.name} — ${t('drawer.title')}`}
      width="max-w-xl"
      dataTestId="occurrence-drawer"
      closeDisabled={busy}
    >
      <div ref={bodyRef} className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
        {loading ? (
          <div className="flex items-center justify-center py-8" data-testid="occurrence-drawer-loading">
            <div className="h-6 w-6 animate-spin rounded-full border-4 border-primary border-t-transparent" />
          </div>
        ) : error ? (
          <div className="px-3 py-6 text-center text-sm text-destructive" data-testid="occurrence-drawer-error">
            {error}
          </div>
        ) : rows.length === 0 ? (
          <div className="px-3 py-8 text-center text-sm text-muted-foreground" data-testid="occurrence-empty">
            {firstDue
              ? t('drawer.emptyWithDate', { count: deliverable.leadDays, date: formatDate(firstDue) })
              : t('drawer.empty', { count: deliverable.leadDays })}
          </div>
        ) : (
          <ul className="divide-y" data-testid="occurrence-list">
            {rows.map((occ) => {
              const active = action?.id === occ.id ? action : null;
              const rescheduled = occ.originalDueAt !== occ.dueAt;
              return (
                <li key={occ.id} className="space-y-2 px-1 py-3" data-testid={`occurrence-row-${occ.id}`}>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="text-sm">
                      <div className="font-medium">
                        {formatDate(occ.periodStart)} – {formatDate(occ.periodEnd)}
                      </div>
                      <div className="text-xs text-muted-foreground">
                        {t('drawer.due')}: {formatDate(occ.dueAt)}
                        {rescheduled && (
                          <span className="ml-1">({t('drawer.rescheduledFrom', { date: formatDate(occ.originalDueAt) })})</span>
                        )}
                      </div>
                    </div>
                    <div className="flex items-center gap-1.5">
                      {occ.late && occ.status !== 'missed' && <span className={LATE_PILL}>{t('drawer.late')}</span>}
                      {occ.status === 'awaiting_evidence' && (
                        <span className="text-xs text-amber-700 dark:text-amber-400" data-testid={`occurrence-awaiting-evidence-hint-${occ.id}`}>
                          {t('drawer.awaitingEvidenceHint')}
                        </span>
                      )}
                      {occ.checklist !== null && (
                        <span
                          className="inline-flex items-center rounded-full bg-muted px-2 py-0.5 text-xs font-medium text-muted-foreground"
                          data-testid={`occurrence-checklist-chip-${occ.id}`}
                        >
                          {t('drawer.checklistProgress', { done: occ.checklist.done, total: occ.checklist.total })}
                        </span>
                      )}
                      <span
                        className={`inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium ${STATUS_PILL[occ.status]}`}
                        data-testid={`occurrence-status-${occ.id}`}
                      >
                        {t(/* i18n-dynamic */ `occurrence.status.${occ.status}`)}
                      </span>
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5 text-xs">
                    <span className="text-muted-foreground">{t('drawer.evidence')}:</span>
                    {occ.evidence.length === 0 ? (
                      <span className="text-muted-foreground">{t('drawer.noEvidence')}</span>
                    ) : (
                      occ.evidence.map((ev) => (
                        <span
                          key={ev.id}
                          className="inline-flex items-center gap-1 rounded-full bg-primary/10 px-2 py-0.5 font-medium text-primary"
                          data-testid={`evidence-chip-${ev.id}`}
                        >
                          {t(/* i18n-dynamic */ EVIDENCE_KIND_KEY[ev.kind])}
                          {ev.label ? (
                            <span className="max-w-[16rem] truncate" title={ev.label}>{ev.label}</span>
                          ) : (
                            <span className="font-mono">{evidenceRef(ev)}</span>
                          )}
                          {canWrite && (
                            <button
                              type="button"
                              onClick={() => remove(occ.id, ev.id)}
                              disabled={busy}
                              aria-label={t('actions.removeEvidence')}
                              className="ml-0.5 rounded-full px-1 leading-none hover:bg-primary/20 disabled:opacity-50"
                              data-testid={`evidence-remove-${ev.id}`}
                            >
                              ×
                            </button>
                          )}
                        </span>
                      ))
                    )}
                  </div>

                  {canWrite && occ.status !== 'waived' && (
                    <div className="flex flex-wrap items-center gap-2 text-xs">
                      {canUpload && (
                        <>
                          <label className="sr-only" htmlFor={`${uid}-evidence-file-${occ.id}`}>
                            {t('drawer.uploadEvidence')}
                          </label>
                          <input
                            id={`${uid}-evidence-file-${occ.id}`}
                            type="file"
                            accept="application/pdf,image/jpeg,image/png,image/webp"
                            className="max-w-[16rem] text-xs"
                            data-testid={`occurrence-evidence-file-${occ.id}`}
                            onChange={(e) =>
                              setEvidenceFiles((prev) => ({ ...prev, [occ.id]: e.target.files?.[0] ?? null }))}
                          />
                          <button
                            type="button"
                            onClick={() => void uploadEvidenceFile(occ.id)}
                            disabled={busy || !evidenceFiles[occ.id]}
                            className={ACTION_BTN}
                            data-testid={`occurrence-evidence-upload-${occ.id}`}
                          >
                            {t('drawer.upload')}
                          </button>
                          <span className="text-muted-foreground">{t('drawer.uploadEvidenceHint')}</span>
                        </>
                      )}
                      <button
                        type="button"
                        onClick={() => toggleLink(occ.id, 'document')}
                        disabled={busy}
                        aria-expanded={linking?.id === occ.id && linking.source === 'document'}
                        className={ACTION_BTN}
                        data-testid={`occurrence-evidence-link-${occ.id}`}
                      >
                        {t('drawer.linkDocument')}
                      </button>
                      {canCiteAgreement && (
                        <button
                          type="button"
                          onClick={() => toggleLink(occ.id, 'agreement')}
                          disabled={busy}
                          aria-expanded={linking?.id === occ.id && linking.source === 'agreement'}
                          className={ACTION_BTN}
                          data-testid={`occurrence-evidence-link-agreement-${occ.id}`}
                        >
                          {t('drawer.linkAgreement')}
                        </button>
                      )}
                    </div>
                  )}

                  {canCiteAgreement && occ.status !== 'waived' && linking?.id === occ.id && linking.source === 'agreement' && (
                    <div className="flex flex-wrap items-center gap-2 text-xs" data-testid={`occurrence-evidence-agreement-panel-${occ.id}`}>
                      <label className="sr-only" htmlFor={`${uid}-agreement-${occ.id}`}>
                        {t('drawer.linkAgreementSelect')}
                      </label>
                      <select
                        id={`${uid}-agreement-${occ.id}`}
                        className="max-w-[20rem] rounded-md border bg-background px-2 py-1 text-xs"
                        value={linkAgreementId}
                        onChange={(e) => setLinkAgreementId(e.target.value)}
                        disabled={agreementsLoading || busy}
                        data-testid={`occurrence-evidence-agreement-select-${occ.id}`}
                      >
                        <option value="">
                          {agreementsLoading ? t('drawer.linkAgreementLoading') : t('drawer.linkAgreementPlaceholder')}
                        </option>
                        {(agreements ?? []).map((a) => (
                          <option key={a.id} value={a.id}>
                            {agreementLabel(a)}
                          </option>
                        ))}
                      </select>
                      <button
                        type="button"
                        onClick={() => void linkAgreement(occ.id)}
                        disabled={busy || !linkAgreementId}
                        className={ACTION_BTN}
                        data-testid={`occurrence-evidence-agreement-save-${occ.id}`}
                      >
                        {t('drawer.link')}
                      </button>
                      {agreementsError === 'forbidden' && (
                        <span className="text-destructive" role="alert">
                          {t('errors.agreementsForbidden')}
                        </span>
                      )}
                      {agreementsError === 'failed' && (
                        <span className="inline-flex items-center gap-1.5 text-destructive" role="alert">
                          {t('errors.agreementsLoadFailed')}
                          <button
                            type="button"
                            onClick={() => void loadAgreements()}
                            disabled={agreementsLoading}
                            className={ACTION_BTN}
                            data-testid={`occurrence-evidence-agreement-retry-${occ.id}`}
                          >
                            {t('actions.retry')}
                          </button>
                        </span>
                      )}
                      {agreements !== null && agreements.length === 0 && (
                        <span className="text-muted-foreground">{t('drawer.linkAgreementEmpty')}</span>
                      )}
                    </div>
                  )}

                  {canWrite && occ.status !== 'waived' && linking?.id === occ.id && linking.source === 'document' && (
                    <div className="flex flex-wrap items-center gap-2 text-xs" data-testid={`occurrence-evidence-link-panel-${occ.id}`}>
                      <label className="sr-only" htmlFor={`${uid}-doc-${occ.id}`}>
                        {t('drawer.linkDocumentSelect')}
                      </label>
                      <select
                        id={`${uid}-doc-${occ.id}`}
                        className="max-w-[16rem] rounded-md border bg-background px-2 py-1 text-xs"
                        value={linkDocId}
                        onChange={(e) => setLinkDocId(e.target.value)}
                        disabled={libraryLoading || busy}
                        data-testid={`occurrence-evidence-doc-select-${occ.id}`}
                      >
                        <option value="">
                          {libraryLoading ? t('drawer.linkDocumentLoading') : t('drawer.linkDocumentPlaceholder')}
                        </option>
                        {(library ?? []).map((d) => (
                          <option key={d.id} value={d.id}>
                            {d.title} ({d.originalFilename})
                          </option>
                        ))}
                      </select>
                      <button
                        type="button"
                        onClick={() => void linkDocument(occ.id)}
                        disabled={busy || !linkDocId}
                        className={ACTION_BTN}
                        data-testid={`occurrence-evidence-link-save-${occ.id}`}
                      >
                        {t('drawer.link')}
                      </button>
                      {libraryError && (
                        <span className="inline-flex items-center gap-1.5 text-destructive" role="alert">
                          {t('errors.libraryLoadFailed')}
                          <button
                            type="button"
                            onClick={() => void loadLibrary()}
                            disabled={libraryLoading}
                            className={ACTION_BTN}
                            data-testid={`occurrence-evidence-library-retry-${occ.id}`}
                          >
                            {t('actions.retry')}
                          </button>
                        </span>
                      )}
                      {library !== null && library.length === 0 && (
                        <span className="text-muted-foreground">{t('drawer.linkDocumentEmpty')}</span>
                      )}
                    </div>
                  )}

                  {occ.checklist !== null && occ.ticketId && (
                    <div className="text-xs">
                      <button
                        type="button"
                        onClick={() => setExpandedId((cur) => (cur === occ.id ? null : occ.id))}
                        className="text-muted-foreground underline hover:text-foreground"
                        data-testid={`occurrence-checklist-expand-${occ.id}`}
                      >
                        {expandedId === occ.id ? t('drawer.hideChecklist') : t('drawer.showChecklist')}
                      </button>
                      {expandedId === occ.id && (
                        <TicketChecklistCard ticketId={occ.ticketId} mode="compact" />
                      )}
                    </div>
                  )}

                  {occ.deliveryNote && <p className="text-xs text-muted-foreground">{occ.deliveryNote}</p>}
                  {occ.waivedReason && <p className="text-xs text-muted-foreground">{occ.waivedReason}</p>}

                  {canWrite && !active && (
                    <div id={`${uid}-actions-${occ.id}`} className="flex flex-wrap gap-1.5">
                      {CAN_DELIVER_OR_WAIVE.has(occ.status) && (
                        <button
                          type="button"
                          onClick={() => openAction(occ.id, 'deliver', occ)}
                          disabled={busy}
                          className={ACTION_BTN}
                          data-testid={`occurrence-deliver-${occ.id}`}
                        >
                          {t('actions.deliver')}
                        </button>
                      )}
                      {CAN_DELIVER_OR_WAIVE.has(occ.status) && (
                        <button
                          type="button"
                          onClick={() => openAction(occ.id, 'waive', occ)}
                          disabled={busy}
                          className={ACTION_BTN}
                          data-testid={`occurrence-waive-${occ.id}`}
                        >
                          {t('actions.waive')}
                        </button>
                      )}
                      {CAN_REOPEN.has(occ.status) && (
                        <button
                          type="button"
                          onClick={() => reopen(occ.id)}
                          disabled={busy}
                          className={ACTION_BTN}
                          data-testid={`occurrence-reopen-${occ.id}`}
                        >
                          {t('actions.reopen')}
                        </button>
                      )}
                      {CAN_RESCHEDULE.has(occ.status) && (
                        <button
                          type="button"
                          onClick={() => openAction(occ.id, 'reschedule', occ)}
                          disabled={busy}
                          className={ACTION_BTN}
                          data-testid={`occurrence-reschedule-${occ.id}`}
                        >
                          {t('actions.reschedule')}
                        </button>
                      )}
                    </div>
                  )}

                  {canWrite && active && (
                    <div id={`${uid}-form`} className="space-y-2 rounded-lg border bg-muted/30 p-3" data-testid={`occurrence-action-${occ.id}`}>
                      {active.kind === 'deliver' && (
                        <>
                          <div>
                            <label htmlFor={`${uid}-note`} className="block text-xs font-medium text-muted-foreground">
                              {t('drawer.deliveryNote')}
                            </label>
                            <textarea
                              id={`${uid}-note`}
                              rows={2}
                              className={INPUT}
                              value={note}
                              onChange={(e) => setNote(e.target.value)}
                              maxLength={4000}
                            />
                          </div>
                          {canCiteRun && (
                            <ReportRunField
                              fetcher={fetcher}
                              orgId={orgId}
                              value={reportRunId}
                              onChange={setReportRunId}
                              disabled={busy}
                              className={INPUT}
                              labelClassName="block text-xs font-medium text-muted-foreground"
                            />
                          )}
                        </>
                      )}
                      {active.kind === 'waive' && (
                        <div>
                          <label htmlFor={`${uid}-reason`} className="block text-xs font-medium text-muted-foreground">
                            {t('drawer.waivedReason')}
                          </label>
                          <textarea
                            id={`${uid}-reason`}
                            rows={2}
                            className={INPUT}
                            value={reason}
                            onChange={(e) => setReason(e.target.value)}
                            maxLength={2000}
                          />
                        </div>
                      )}
                      {active.kind === 'reschedule' && (
                        <div>
                          <label htmlFor={`${uid}-due`} className="block text-xs font-medium text-muted-foreground">
                            {t('drawer.newDueDate')}
                          </label>
                          <input
                            id={`${uid}-due`}
                            type="date"
                            className={INPUT}
                            value={dueAt}
                            onChange={(e) => setDueAt(e.target.value)}
                          />
                        </div>
                      )}
                      {inlineError && (
                        <p className="text-sm text-destructive" role="alert" data-testid="occurrence-action-error">
                          {inlineError}
                        </p>
                      )}
                      <div className="flex justify-end gap-2">
                        <button
                          type="button"
                          onClick={closeAction}
                          disabled={busy}
                          className={ACTION_BTN}
                          data-testid="occurrence-action-cancel"
                        >
                          {t('actions.cancel')}
                        </button>
                        <button
                          type="button"
                          onClick={submitAction}
                          disabled={saveDisabled}
                          className="rounded-md bg-primary px-2 py-1 text-xs font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
                          data-testid="occurrence-action-save"
                        >
                          {t('actions.save')}
                        </button>
                      </div>
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </Drawer>
    {discardDialog}
    </>
  );
}
