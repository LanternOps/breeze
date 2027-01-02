import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { TRUST_DOCUMENTS_MAX, type TrustDocumentVisibility } from '@breeze/shared';
import { ConfirmDialog } from '@/components/shared/ConfirmDialog';
import HashLink from '@/components/shared/HashLink';
import type { OrgFetch } from '@/components/organizations/record/orgRecordFetch';
import { listOrgDocuments, type OrgDocument } from '@/lib/api/orgDocuments';
import { getTrustPage, updateTrustDocuments, type TrustLinkedDocument } from '@/lib/api/trustPage';
import { usePermissions } from '@/lib/permissions';
import { handleActionError, runAction } from '@/lib/runAction';
import { changedFields, openConflicts, quietWhenStale, saveTrustDraft, useTrustDraft, type SameField } from './trustDraft';
import { TrustConflictChoice, TrustTakenOver, useSaveOutcomeToast } from './TrustDraftNotices';

export interface LinkedTrustDocument {
  documentId: string;
  /** Remembered so a superseded/missing link can still be named. */
  title: string;
  /** Public: anyone with the page link downloads it. Gated: only requesters the MSP approves (W02d). */
  visibility: TrustDocumentVisibility;
  disclosureConfirmed: boolean;
  /** This person confirmed this visibility here, and no save has carried that confirmation yet. */
  decidedHere?: boolean;
}

/** What the open disclosure dialog confirms: a new link, or a linked document whose visibility changed. */
type PendingDisclosure =
  | { kind: 'add'; doc: OrgDocument; visibility: TrustDocumentVisibility }
  | { kind: 'reconfirm'; documentId: string; title: string; visibility: TrustDocumentVisibility };

const PRIORITY: Record<string, number> = { policy: 0, report: 1, evidence: 2 };

const linksOf = (documents: TrustLinkedDocument[]): LinkedTrustDocument[] =>
  [...documents].sort((a, b) => a.sortOrder - b.sortOrder).map((d) => ({
    documentId: d.documentId,
    title: d.title,
    visibility: d.visibility ?? 'public',
    disclosureConfirmed: d.disclosureConfirmedAt !== null,
  }));
// Replace-all on the server, so the whole list is ONE field: two different lists cannot be joined by guessing.
interface DocumentValues { links: LinkedTrustDocument[] }
const sameLinks: SameField<DocumentValues> = (_key, a, b) => {
  const key = (v: DocumentValues) => JSON.stringify(v.links.map((l) => [l.documentId, l.visibility, l.disclosureConfirmed]));
  return key(a) === key(b);
};

/**
 * The own list on top of what is saved NOW. A confirmation the server no longer holds for this visibility does not
 * carry over: a link the other side removed or made gated is a new disclosure decision, unless this person made
 * that very decision here and no save has carried it yet.
 */
function keepOwnLinks(own: LinkedTrustDocument[], saved: LinkedTrustDocument[]): LinkedTrustDocument[] {
  const savedById = new Map(saved.map((l) => [l.documentId, l]));
  return own.map((l) => {
    const now = savedById.get(l.documentId);
    return {
      ...l,
      disclosureConfirmed: l.decidedHere === true || (now?.visibility === l.visibility && (l.disclosureConfirmed || now.disclosureConfirmed)),
    };
  });
}

/**
 * After an own save: what the list (edited on meanwhile, perhaps) still holds of the confirmations. Those that were
 * sent are spent, and a visibility other than the one now saved needs one of its own.
 */
function spendConfirmations(links: LinkedTrustDocument[], sent: LinkedTrustDocument[]): LinkedTrustDocument[] {
  const sentById = new Map(sent.map((l) => [l.documentId, l]));
  return links.map((l) => {
    const was = sentById.get(l.documentId);
    if (!was) return l;
    return was.visibility === l.visibility
      ? { ...l, decidedHere: false }
      : { ...l, disclosureConfirmed: l.disclosureConfirmed && l.decidedHere === true };
  });
}

interface Props {
  orgId: string;
  orgFetch: OrgFetch;
  canWrite: boolean;
  /** Server-saved links; merged into the local list, which keeps its unsaved edits. */
  documents: TrustLinkedDocument[];
  onReload: () => Promise<void>;
  /** The page revision the editor loaded; when given it is sent, so a concurrent edit is a 409, not an overwrite. */
  expectedRevision?: number;
}

export default function TrustDocumentsSection({ orgId, orgFetch, canWrite, documents, onReload, expectedRevision }: Props) {
  const { t } = useTranslation('organizations');
  const tr = useCallback(
    (key: string, vars?: Record<string, unknown>) => t(/* i18n-dynamic */ `orgRecord.trust.${key}`, vars ?? {}),
    [t],
  );
  // The library has permissions of its own, apart from those of this page: it is not
  // asked for, and not drawn, without them. What the page links comes with the page.
  const { can } = usePermissions();
  const mayReadLibrary = can('documents', 'read');
  const mayUpload = mayReadLibrary && can('documents', 'write');
  const [library, setLibrary] = useState<OrgDocument[] | null>(null);
  const [libraryFailed, setLibraryFailed] = useState(false);
  const { t: tc } = useTranslation('trustCenter');
  const revision = expectedRevision ?? 0;
  const draft = useTrustDraft<DocumentValues>(sameLinks, () => ({ values: { links: linksOf(documents) }, revision }));
  useEffect(() => { draft.merge({ links: linksOf(documents) }, revision); }, [draft, documents, revision]);
  const current = draft.get()!;
  const links = current.values.links;
  const savedLinks = current.base.links;
  const setLinks = (fn: (prev: LinkedTrustDocument[]) => LinkedTrustDocument[]) => draft.edit((v) => ({ links: fn(v.links) }));
  const conflict = openConflicts(current, sameLinks).length > 0;
  const changed = changedFields(current, sameLinks).length > 0;
  const saving = useRef(false);
  const [askedBySave, setAskedBySave] = useState(false);
  const tellOutcome = useSaveOutcomeToast(tr('sections.documentsHeading'));
  const heading = useRef<HTMLHeadingElement>(null);
  const [pending, setPending] = useState<PendingDisclosure | null>(null);
  const [checked, setChecked] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!mayReadLibrary) return;
    let cancelled = false;
    listOrgDocuments(orgFetch, orgId, { includeSuperseded: false })
      .then((docs) => { if (!cancelled) setLibrary(docs); })
      .catch((err: unknown) => {
        console.error('[TrustDocumentsSection] failed to load the document library', err);
        if (!cancelled) setLibraryFailed(true);
      });
    return () => { cancelled = true; };
  }, [orgFetch, orgId, mayReadLibrary]);

  const libraryById = useMemo(() => new Map((library ?? []).map((d) => [d.id, d])), [library]);
  // Superseded or deleted is a fact about the document, not part of the list the person edits.
  const unavailableIds = useMemo(
    () => new Set(documents.filter((d) => d.supersededByDocumentId !== null || d.deleted).map((d) => d.documentId)),
    [documents],
  );
  const linkedIds = useMemo(() => new Set(links.map((l) => l.documentId)), [links]);
  const available = useMemo(
    () => (library ?? [])
      .filter((d) => d.supersededByDocumentId === null && !linkedIds.has(d.id))
      .sort((a, b) => (PRIORITY[a.category] ?? 3) - (PRIORITY[b.category] ?? 3)),
    [library, linkedIds],
  );
  const atMax = links.length >= TRUST_DOCUMENTS_MAX;
  const unconfirmed = links.some((l) => !l.disclosureConfirmed);

  const openAdd = (doc: OrgDocument) => {
    if (!canWrite) return;
    setChecked(false);
    setPending({ kind: 'add', doc, visibility: 'public' });
  };
  const openReconfirm = (l: LinkedTrustDocument) => {
    if (!canWrite) return;
    setChecked(false);
    setPending({ kind: 'reconfirm', documentId: l.documentId, title: libraryById.get(l.documentId)?.title ?? l.title, visibility: l.visibility });
  };
  const confirmPending = () => {
    if (!pending || !checked) return;
    if (pending.kind === 'add') {
      const { doc, visibility } = pending;
      setLinks((prev) => [...prev, { documentId: doc.id, title: doc.title, visibility, disclosureConfirmed: true, decidedHere: true }]);
    } else {
      const id = pending.documentId;
      setLinks((prev) => prev.map((l) => (l.documentId === id ? { ...l, disclosureConfirmed: true, decidedHere: true } : l)));
    }
    setPending(null);
  };
  /**
   * A visibility change is a new disclosure decision (public reaches anyone; gated reaches approved requesters),
   * so it needs a fresh confirmation — unless it returns to the visibility the server already holds one for.
   */
  const setVisibility = (id: string, visibility: TrustDocumentVisibility) => setLinks((prev) => prev.map((l) => {
    if (l.documentId !== id) return l;
    const confirmedOnServer = savedLinks.some((d) => d.documentId === id && d.visibility === visibility && d.disclosureConfirmed);
    return { ...l, visibility, disclosureConfirmed: confirmedOnServer, decidedHere: false };
  }));
  const move = (index: number, delta: -1 | 1) => setLinks((prev) => {
    const to = index + delta;
    if (to < 0 || to >= prev.length) return prev;
    const next = [...prev];
    [next[index], next[to]] = [next[to], next[index]];
    return next;
  });
  const remove = (id: string) => setLinks((prev) => prev.filter((l) => l.documentId !== id));

  const save = async () => {
    if (!canWrite || unconfirmed || conflict || !changed || saving.current) return;
    saving.current = true;
    setBusy(true);
    setError(null);
    setAskedBySave(false);
    try {
      const outcome = await saveTrustDraft<DocumentValues>({
        draft,
        same: sameLinks,
        keys: ['links'],
        send: async (sent, draftRevision) => {
          const sending = sent.links ?? links;
          const body = sending.map((l) => ({ documentId: l.documentId, visibility: l.visibility, disclosureConfirmed: l.disclosureConfirmed }));
          const saved = await runAction({
            request: () => (expectedRevision === undefined
              ? updateTrustDocuments(orgFetch, orgId, body)
              : updateTrustDocuments(orgFetch, orgId, body, draftRevision)),
            parseSuccess: (d) => (d as { data?: { publicationRevision?: number } } | null)?.data,
            successMessage: tr('documents.saved'),
            errorFallback: tr('documents.saveFailed'),
            suppressErrorToast: (status, code) => code === 'DOCUMENT_UNAVAILABLE' || quietWhenStale(status, code),
            friendly: (code, _message, answer) => {
              if (code !== 'DOCUMENT_UNAVAILABLE') return undefined;
              const ids = (answer as { details?: { documentIds?: string[] } } | undefined)?.details?.documentIds ?? [];
              const names = ids.map((id) => sending.find((l) => l.documentId === id)?.title ?? libraryById.get(id)?.title ?? id);
              const msg = tr('documents.unavailable', { titles: names.join(', ') });
              setError(msg);
              return msg;
            },
          });
          setLinks((now) => spendConfirmations(now, sending));
          // The answer repeats the links it was sent; titles and availability come with the reload.
          return saved?.publicationRevision !== undefined
            ? { values: { links: spendConfirmations(sending, sending) }, revision: saved.publicationRevision }
            : null;
        },
        reread: async () => {
          const fresh = await getTrustPage(orgFetch, orgId);
          return { values: { links: linksOf(fresh.documents) }, revision: fresh.page.publicationRevision };
        },
      });
      if (outcome === 'conflict') setAskedBySave(true);
      tellOutcome(outcome, tr('documents.saved'));
      if (outcome !== 'unread') await onReload();
    } catch (err) {
      handleActionError(err, tr('documents.saveFailed'));
    } finally {
      saving.current = false;
      setBusy(false);
    }
  };
  /** After the choice its box is gone: the focus goes to the heading of the list it was about. */
  const choose = (take: 'useSaved' | 'keepMine') => {
    if (take === 'useSaved') draft.useSaved('links');
    else draft.keepMine('links', keepOwnLinks(links, savedLinks));
    setPending(null);
    heading.current?.focus();
  };
  const linksAsText = (list: LinkedTrustDocument[]) => list.map((l, i) => (
    `${i + 1}. ${libraryById.get(l.documentId)?.title ?? l.title} · ${tr(l.visibility === 'gated' ? 'documents.visibilityGated' : 'documents.visibilityPublic')}`
  )).join('\n') || tc('conflict.empty');

  const gatedPending = pending?.visibility === 'gated';
  const pendingTitle = pending ? (pending.kind === 'add' ? pending.doc.title : pending.title) : '';

  return (
    <section className="space-y-4 rounded-lg border bg-card p-4" data-testid="trust-documents-section">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h3 className="text-base font-semibold">{tr('sections.documentsHeading')}</h3>
          <p className="mt-1 text-sm text-muted-foreground">{tr('documents.description')}</p>
        </div>
        {mayUpload && (
          <HashLink hash="documents" className="text-sm text-primary underline" data-testid="trust-docs-upload-link">
            {tr('documents.upload')}
          </HashLink>
        )}
      </div>

      {error && <p className="rounded-md border border-destructive/40 bg-destructive/10 p-3 text-sm [overflow-wrap:anywhere]" role="alert" data-testid="trust-docs-error">{error}</p>}
      <TrustTakenOver fields={current.takenOver.length > 0 ? [tr('sections.documentsHeading')] : []} testId="trust-docs-taken-over" />
      {conflict && (
        <TrustConflictChoice
          field={tr('sections.documentsHeading')}
          saved={linksAsText(savedLinks)}
          own={linksAsText(links)}
          onUseSaved={() => choose('useSaved')}
          onKeepMine={() => choose('keepMine')}
          disabled={!canWrite || busy}
          focus={askedBySave}
          testId="trust-docs-conflict"
        />
      )}

      <div className={`grid grid-cols-1 gap-4 ${mayReadLibrary ? 'md:grid-cols-2' : ''}`}>
        {mayReadLibrary && <div data-testid="trust-docs-library">
          <h4 className="mb-2 text-sm font-semibold">{tr('documents.library')}</h4>
          {libraryFailed ? (
            <p className="text-sm text-destructive" role="alert">{tr('documents.libraryFailed')}</p>
          ) : library === null ? (
            <p className="text-sm text-muted-foreground">{tr('loading')}</p>
          ) : available.length === 0 ? (
            <p className="text-sm text-muted-foreground" data-testid="trust-docs-library-empty">{tr('documents.libraryEmpty')}</p>
          ) : (
            <ul className="divide-y rounded-md border">
              {available.map((d) => (
                <li key={d.id} className="flex items-center justify-between gap-2 p-2 text-sm" data-testid={`trust-doc-lib-${d.id}`}>
                  <div className="min-w-0">
                    <div className="truncate font-medium">{d.title}</div>
                    <div className="text-xs text-muted-foreground">{d.category}</div>
                  </div>
                  <button
                    type="button"
                    disabled={!canWrite || atMax}
                    onClick={() => openAdd(d)}
                    className="shrink-0 rounded-md border px-2 py-1 text-xs hover:bg-muted disabled:cursor-not-allowed disabled:opacity-50"
                    data-testid={`trust-doc-add-${d.id}`}
                  >
                    {tr('documents.add')}
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>}

        <div>
          <h4 ref={heading} tabIndex={-1} className="mb-2 text-sm font-semibold">{tr('documents.linked', { count: links.length, max: TRUST_DOCUMENTS_MAX })}</h4>
          {links.length === 0 ? (
            <p className="text-sm text-muted-foreground" data-testid="trust-docs-linked-empty">{tr('documents.linkedEmpty')}</p>
          ) : (
            <ul className="divide-y rounded-md border">
              {links.map((l, i) => {
                const row = libraryById.get(l.documentId);
                const unavailable = unavailableIds.has(l.documentId) || (library !== null && (!row || row.supersededByDocumentId !== null));
                return (
                  <li key={l.documentId} className="flex items-center justify-between gap-2 p-2 text-sm" data-testid={`trust-doc-linked-${l.documentId}`}>
                    <div className="min-w-0">
                      <div className="truncate font-medium">{row?.title ?? l.title}</div>
                      {unavailable && (
                        <div className="text-xs text-warning-ink" data-testid={`trust-doc-superseded-${l.documentId}`}>
                          {tr('documents.superseded')}
                        </div>
                      )}
                      <div className="mt-1 flex flex-wrap items-center gap-2">
                        <select
                          value={l.visibility}
                          disabled={!canWrite}
                          onChange={(e) => setVisibility(l.documentId, e.target.value as TrustDocumentVisibility)}
                          aria-label={tr('documents.visibilityLabel')}
                          className="rounded-md border bg-background px-1.5 py-0.5 text-xs disabled:opacity-50"
                          data-testid={`trust-doc-visibility-${l.documentId}`}
                        >
                          <option value="public">{tr('documents.visibilityPublic')}</option>
                          <option value="gated">{tr('documents.visibilityGated')}</option>
                        </select>
                        {!l.disclosureConfirmed && (
                          <button
                            type="button"
                            disabled={!canWrite}
                            onClick={() => openReconfirm(l)}
                            className="rounded-md border border-warning px-2 py-0.5 text-xs hover:bg-muted disabled:opacity-50"
                            data-testid={`trust-doc-reconfirm-${l.documentId}`}
                          >
                            {tr('documents.reconfirm')}
                          </button>
                        )}
                      </div>
                    </div>
                    <div className="flex shrink-0 gap-1">
                      <button type="button" disabled={!canWrite || i === 0} onClick={() => move(i, -1)} aria-label={tr('documents.moveUp')}
                        className="rounded-md border px-2 py-1 text-xs hover:bg-muted disabled:opacity-50" data-testid={`trust-doc-up-${l.documentId}`}>↑</button>
                      <button type="button" disabled={!canWrite || i === links.length - 1} onClick={() => move(i, 1)} aria-label={tr('documents.moveDown')}
                        className="rounded-md border px-2 py-1 text-xs hover:bg-muted disabled:opacity-50" data-testid={`trust-doc-down-${l.documentId}`}>↓</button>
                      <button type="button" disabled={!canWrite} onClick={() => remove(l.documentId)}
                        className="rounded-md border px-2 py-1 text-xs hover:bg-muted disabled:opacity-50" data-testid={`trust-doc-remove-${l.documentId}`}>
                        {tr('documents.remove')}
                      </button>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </div>

      {unconfirmed && (
        <p className="text-sm text-warning-ink" data-testid="trust-docs-reconfirm-needed">{tr('documents.reconfirmNeeded')}</p>
      )}
      <button
        type="button"
        disabled={!canWrite || busy || unconfirmed || conflict || !changed}
        onClick={() => void save()}
        className="rounded-md bg-primary px-3 py-1.5 text-sm text-primary-foreground disabled:cursor-not-allowed disabled:opacity-50"
        data-testid="trust-docs-save"
      >
        {tr('documents.save')}
      </button>

      <ConfirmDialog
        open={pending !== null}
        onClose={() => setPending(null)}
        onConfirm={confirmPending}
        title={tr(gatedPending ? 'documents.disclosureTitleGated' : 'documents.disclosureTitle')}
        message={tr(gatedPending ? 'documents.disclosureMessageGated' : 'documents.disclosureMessage', { title: pendingTitle })}
        confirmLabel={tr(pending?.kind === 'reconfirm' ? 'documents.disclosureConfirmChange' : 'documents.disclosureConfirm')}
        variant="warning"
        confirmDisabled={!checked}
        confirmTestId="trust-doc-disclosure-confirm"
      >
        {pending?.kind === 'add' && (
          <label className="mt-3 flex items-center gap-2 text-sm">
            <span>{tr('documents.visibilityLabel')}</span>
            <select
              value={pending.visibility}
              onChange={(e) => { setChecked(false); setPending({ ...pending, visibility: e.target.value as TrustDocumentVisibility }); }}
              className="rounded-md border bg-background px-1.5 py-0.5 text-sm"
              data-testid="trust-doc-add-visibility"
            >
              <option value="public">{tr('documents.visibilityPublic')}</option>
              <option value="gated">{tr('documents.visibilityGated')}</option>
            </select>
          </label>
        )}
        <label className="mt-3 flex items-start gap-2 text-sm">
          <input type="checkbox" checked={checked} onChange={(e) => setChecked(e.target.checked)} data-testid="trust-doc-disclosure-checkbox" />
          <span>{tr(gatedPending ? 'documents.disclosureCheckboxGated' : 'documents.disclosureCheckbox')}</span>
        </label>
      </ConfirmDialog>
    </section>
  );
}
