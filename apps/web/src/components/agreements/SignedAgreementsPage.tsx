import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { FileText } from 'lucide-react';
import { QUOTE_ACCEPT_ON_BEHALF_METHODS } from '@breeze/shared';
import '@/lib/i18n';
import { navigateTo } from '@/lib/navigation';
import { useHashParam } from '@/lib/useHashParam';
import { useHashState } from '@/lib/useHashState';
import { fetchWithAuth } from '../../stores/auth';
import { fetchAllOrganizationsFrom } from '../../lib/fetchAllOrganizations';
import { runAction } from '../../lib/runAction';
import { reportActionError } from '../../lib/reportActionError';
import { isUnknownOutcome, requireApiAnswer } from '../../lib/unknownOutcome';
import { listAllContracts } from '../../lib/listAllContracts';
import { listContractDocuments, contractDocumentPdfPath, linkContractDocument, signedAgreementFilename, type ContractDocument, type SignedAgreementCopy } from '../../lib/api/contractDocuments';
import type { ContractSummary } from '../../lib/api/contracts';
import type { AgreementRequestBucket } from '../../lib/api/agreementRequests';
import { usePdfDownload } from '../billing/shared/usePdfDownload';
import { formatDate } from '../billing/invoiceTypes';
import { useStableT } from '@/lib/i18n/useStableT';
import { usePermissions } from '../../lib/permissions';
import { showToast } from '../shared/Toast';
import { Dialog } from '../shared/Dialog';
import { EntityLink } from '../shared/EntityLink';
import { PageHeader } from '../shared/PageHeader';
import RecordSignedAgreementDialog from './RecordSignedAgreementDialog';
import SendAgreementDialog from './SendAgreementDialog';
import AgreementRequestsTable from './AgreementRequestsTable';

export type StatusView = AgreementRequestBucket;
const STATUS_VIEWS: readonly StatusView[] = ['pending', 'signed', 'closed'];

const UNAUTHORIZED = () => void navigateTo('/login', { replace: true });

interface Organization {
  id: string;
  name: string;
}

/** Same reasoning as ContractDocumentsSection's DocumentDownloadButton - the
 *  download hook must be called once per row, not inside a `.map()`. The
 *  certified copy is always a PDF (agreement + signature certificate); the
 *  original streams the stored bytes, which for an externally signed scan is a
 *  PNG/JPEG. */
function DocumentDownloadButton({ doc, copy }: { doc: ContractDocument; copy: SignedAgreementCopy }) {
  const { t } = useTranslation('billing');
  const { download, downloading } = usePdfDownload({
    path: contractDocumentPdfPath(doc.id, copy),
    filename: signedAgreementFilename(doc, copy),
    errorMessage: t('contracts.contractDetail.documents.downloadError'),
    // The API serves the original instead when the certificate can't be built
    // and says so in X-Agreement-Copy; name the file for what it really is.
    onResponse: copy === 'certified'
      ? (res) => {
          if (res.headers.get('X-Agreement-Copy') !== 'original') return;
          showToast({ type: 'warning', message: t('agreements.signedPage.certifiedUnavailable') });
          return { filename: signedAgreementFilename(doc, 'original') };
        }
      : undefined,
  });
  const original = copy === 'original';
  return (
    <button
      type="button"
      onClick={() => void download()}
      disabled={downloading}
      data-testid={original ? `contract-document-download-original-${doc.id}` : `contract-document-download-${doc.id}`}
      className={
        original
          ? 'rounded-md px-2 py-1 text-xs font-medium text-muted-foreground hover:bg-muted disabled:opacity-50'
          : 'rounded-md border px-2 py-1 text-xs font-medium hover:bg-muted disabled:opacity-50'
      }
    >
      {downloading
        ? t('contracts.documentsTab.preparing')
        : original ? t('agreements.signedPage.downloadOriginal') : t('contracts.documentsTab.download')}
    </button>
  );
}

export interface SignedAgreementsPageProps {
  /** Org-record embed: pin the list to one organization and hide the Organization column. */
  lockedOrgId?: string;
  /** Contract-detail embed: pin the list to one contract, hide the Contract column and the link action. */
  lockedContractId?: string;
  /** Start with the "Unlinked only" chip on. Default false (W03 scope decision 2). */
  defaultUnlinkedOnly?: boolean;
  /** The view to open on. Default: signed. */
  defaultStatus?: StatusView;
}

/**
 * The signed-agreement inventory (spec §6) — every executed contract-document
 * snapshot the caller can read, not just the orphans the old Documents tab
 * showed. One component serves three surfaces: the standalone
 * /agreements/signed page, the org record (`lockedOrgId`) and contract detail
 * (`lockedContractId`), so there is no second table to keep in step.
 */
export default function SignedAgreementsPage({
  lockedOrgId,
  lockedContractId,
  defaultUnlinkedOnly = false,
  defaultStatus = 'signed',
}: SignedAgreementsPageProps = {}) {
  const { t } = useTranslation('billing');
  const stableT = useStableT(t); // #3632: effect-safe translator; JSX keeps `t`
  const locked = Boolean(lockedOrgId || lockedContractId);
  const { can } = usePermissions();
  // UX only — the record-signed route re-checks agreements:send server-side
  // (#9075 W2a moved it off agreements:write, OD7 B).
  const canRecord = can('agreements', 'send');
  // Sending creates a draft (write) and then sends it (send); server re-checks both.
  const canSendRequest = can('agreements', 'send') && can('agreements', 'write');
  const [recordOpen, setRecordOpen] = useState(false);
  const [sendOpen, setSendOpen] = useState(false);
  const [requestsReload, setRequestsReload] = useState(0);

  // In an organization's record the choices stand beside the open tab, under a
  // prefix of their own, as those of the lists around this one do.
  const inOrgRecord = Boolean(lockedOrgId);
  const [recordStatus, setRecordStatus] = useHashParam('agreements.status');
  const [recordUnlinked, setRecordUnlinked] = useHashParam('agreements.unlinked');
  // CLAUDE.md: hash for transient UI state, never query params. A contract's
  // list does NOT read these: it keeps the view that is shown when something
  // else on the page writes the hash.
  const shownRef = useRef({ unlinkedOnly: defaultUnlinkedOnly, status: defaultStatus });
  const mountedRef = useRef(false);
  useEffect(() => { mountedRef.current = true; }, []);
  const [ownUnlinked, setOwnUnlinked] = useHashState<boolean>(
    defaultUnlinkedOnly,
    (h) => (locked ? shownRef.current.unlinkedOnly : new URLSearchParams(h).get('unlinked') === '1' || undefined),
  );
  // `#status=pending|closed` (omitted for the default signed view), combined
  // with `unlinked=1`, which filters the signed view and stays in the address
  // while another view is open, so that a reload does not lose it.
  const [ownStatus, setOwnStatus] = useHashState<StatusView>(defaultStatus, (h) => {
    // The "under agreement" mark of the contract page names a signed one. Only a click
    // counts, not an address that still ends in it when this list is mounted again.
    if (lockedContractId && mountedRef.current && h === 'signed-agreements') return 'signed';
    if (locked) return shownRef.current.status;
    const v = new URLSearchParams(h).get('status');
    return STATUS_VIEWS.includes(v as StatusView) ? (v as StatusView) : undefined;
  });
  const unlinkedOnly = inOrgRecord ? recordUnlinked === '1' : ownUnlinked;
  const status = !inOrgRecord ? ownStatus : STATUS_VIEWS.find((view) => view === recordStatus) ?? defaultStatus;
  shownRef.current = { unlinkedOnly, status };
  const show = (nextStatus: StatusView, nextUnlinked: boolean) => {
    if (inOrgRecord) {
      setRecordStatus(nextStatus === defaultStatus ? '' : nextStatus);
      setRecordUnlinked(nextUnlinked ? '1' : '');
      return;
    }
    setOwnStatus(nextStatus);
    setOwnUnlinked(nextUnlinked);
    if (locked) return;
    const params = new URLSearchParams();
    if (nextStatus !== 'signed') params.set('status', nextStatus);
    if (nextUnlinked) params.set('unlinked', '1');
    window.location.hash = params.toString();
  };
  const toggleUnlinked = () => show(status, !unlinkedOnly);
  const selectStatus = (next: StatusView) => show(next, unlinkedOnly);

  const [documents, setDocuments] = useState<ContractDocument[]>([]);
  const [orgNames, setOrgNames] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string>();

  // Link dialog state.
  const [linkingDoc, setLinkingDoc] = useState<ContractDocument | null>(null);
  const [orgContracts, setOrgContracts] = useState<ContractSummary[]>([]);
  const [contractsLoading, setContractsLoading] = useState(false);
  const [selectedContractId, setSelectedContractId] = useState('');
  const [linkError, setLinkError] = useState<string>();
  const [linking, setLinking] = useState(false);

  // Latest wins: a slow answer for an earlier view or filter must not replace the rows of this one.
  const loadSeq = useRef(0);
  const load = useCallback(async () => {
    const seq = ++loadSeq.current;
    const superseded = () => seq !== loadSeq.current;
    if (status !== 'signed') { setLoading(false); return; }
    try {
      setLoading(true);
      setError(undefined);
      // `linked` MUST be sent explicitly — an omitted param means 'unlinked'
      // server-side (W03 Task 1), so the inventory would silently look empty.
      const res = await listContractDocuments(
        lockedContractId
          ? { contractId: lockedContractId }
          : { orgId: lockedOrgId, linked: unlinkedOnly ? 'unlinked' : 'all' },
      );
      if (superseded()) return;
      if (res.status === 401) return UNAUTHORIZED();
      if (!res.ok) throw new Error(stableT('contracts.documentsTab.loadError'));
      const body = (await res.json().catch(() => null)) as { data?: ContractDocument[] } | null;
      if (!body) throw new Error(stableT('contracts.documentsTab.loadError'));
      if (superseded()) return;
      setDocuments(body.data ?? []);
    } catch (err) {
      if (superseded()) return;
      setError(err instanceof Error ? err.message : stableT('contracts.documentsTab.loadError'));
    } finally {
      if (!superseded()) setLoading(false);
    }
  }, [stableT, status, unlinkedOnly, lockedOrgId, lockedContractId]);

  const [signedReload, setSignedReload] = useState(0);
  useEffect(() => {
    void load();
  }, [load, signedReload]);

  useEffect(() => {
    void (async () => {
      try {
        const list = await fetchAllOrganizationsFrom<Organization>('/orgs/organizations');
        setOrgNames(Object.fromEntries(list.map((o) => [o.id, o.name])));
      } catch {
        // Cosmetic org-name enrichment only — a failed GET just leaves the
        // organization column showing its '—' fallback. No toast.
      }
    })();
  }, []);

  const contractsSeq = useRef(0);
  const openLinkDialog = (doc: ContractDocument) => {
    const seq = ++contractsSeq.current;
    const current = () => seq === contractsSeq.current;
    setLinkingDoc(doc);
    setSelectedContractId('');
    setLinkError(undefined);
    setOrgContracts([]);
    setContractsLoading(true);
    void (async () => {
      try {
        const list = await listAllContracts(doc.orgId);
        if (current()) setOrgContracts(list);
      } catch (err) {
        if ((err as { status?: number }).status === 401) return UNAUTHORIZED();
        // An error is shown as one, never as an (empty) "no contracts" list.
        if (current()) setLinkError(t('contracts.documentsTab.linkDialog.loadContractsError'));
      } finally {
        if (current()) setContractsLoading(false);
      }
    })();
  };

  /** An MSP-recorded agreement is not the customer's own acceptance, so the row
   *  must not read "Accepted with quote … by …". Method label reuses the
   *  accept-on-behalf set (already translated); an unknown method is shown raw
   *  rather than hidden. A PNG/JPEG upload is a photo or scan, not a PDF, so
   *  say so. */
  const onBehalfSubtitle = (doc: ContractDocument): string => {
    const known = (QUOTE_ACCEPT_ON_BEHALF_METHODS as readonly string[]).includes(doc.acceptanceMethod ?? '');
    const method = known
      // i18n-dynamic: the key is built from the shared enum member.
      ? t(/* i18n-dynamic */ `quotes.actions.acceptOnBehalf.method.${doc.acceptanceMethod}`)
      : doc.acceptanceMethod ?? '—';
    const parts = [t('agreements.signedPage.source.recorded', { method })];
    if (doc.sourceKind === 'quote' && doc.quoteNumber) {
      parts.push(t('agreements.signedPage.source.quote', { number: doc.quoteNumber }));
    }
    parts.push(doc.signerName ?? '—', doc.signedAt ? formatDate(doc.signedAt) : '—');
    if (doc.mime?.startsWith('image/')) parts.push(t('agreements.signedPage.fileType.image'));
    return parts.join(' · ');
  };

  const confirmLink = async () => {
    if (linking) return;
    if (!linkingDoc || !selectedContractId) {
      setLinkError(t('contracts.documentsTab.linkDialog.selectContract'));
      return;
    }
    setLinkError(undefined);
    setLinking(true);
    try {
      await runAction({
        request: () => linkContractDocument(linkingDoc.id, selectedContractId),
        errorFallback: t('contracts.documentsTab.linkError'),
        successMessage: t('contracts.documentsTab.linkSuccess'),
        suppressErrorToast: isUnknownOutcome,
        parseSuccess: requireApiAnswer,
        onUnauthorized: UNAUTHORIZED,
      });
      setLinkingDoc(null);
      await load();
    } catch (err) {
      if (reportActionError(err, t('contracts.documentsTab.linkError'))) {
        setLinkingDoc(null);
        await load();
      }
    } finally {
      setLinking(false);
    }
  };

  /** After recording: the new agreement is on the signed view, and the unlinked
   *  filter would hide one that was filed against a contract. Without an answer
   *  the same view says whether it was recorded. */
  const showSigned = () => {
    setRecordOpen(false);
    show('signed', false);
    setSignedReload((n) => n + 1);
  };

  const headerActions = (
    <>
      {canSendRequest && (
        <button
          type="button"
          onClick={() => setSendOpen(true)}
          data-testid="agreements-send-open"
          className="rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground hover:opacity-90"
        >
          {t('agreements.signedPage.sendForSignature')}
        </button>
      )}
      {canRecord && (
        <button
          type="button"
          onClick={() => setRecordOpen(true)}
          data-testid="agreements-record-open"
          className={
            canSendRequest
              ? 'rounded-md border px-3 py-1.5 text-sm font-medium hover:bg-muted'
              : 'rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground hover:opacity-90'
          }
        >
          {t('agreements.signedPage.recordSigned')}
        </button>
      )}
    </>
  );

  return (
    <div className="space-y-4" data-testid="signed-agreements-tab">
      {/* Inside an embed the surrounding section already names this list (the
          org record's <summary>, the contract page's own heading), so the
          header row there holds only the record button. The button lives in
          this row on all three surfaces. */}
      {!locked ? (
        <PageHeader title={t('agreements.signedPage.title')} description={t('agreements.signedPage.description')} actions={headerActions} />
      ) : (canRecord || canSendRequest) && (
        <div className="flex items-center justify-end gap-2">{headerActions}</div>
      )}

      <div className="flex flex-wrap items-center gap-2">
        <div className="flex items-center gap-2" data-testid="agreements-status-filter">
          {STATUS_VIEWS.map((view) => (
            <button
              key={view}
              type="button"
              onClick={() => selectStatus(view)}
              aria-pressed={status === view}
              data-testid={`agreements-status-${view}`}
              className={`rounded-full border px-3 py-1 text-xs font-medium ${
                status === view ? 'border-primary bg-primary/10 text-primary' : 'text-muted-foreground hover:bg-muted'
              }`}
            >
              {/* i18n-dynamic: key built from the status view enum. */}
              {t(/* i18n-dynamic */ `agreements.signedPage.filter.${view}`)}
            </button>
          ))}
        </div>
        {status === 'signed' && !lockedContractId && (
          <button
            type="button"
            onClick={toggleUnlinked}
            aria-pressed={unlinkedOnly}
            data-testid="signed-agreements-unlinked-filter"
            className={`rounded-full border px-3 py-1 text-xs font-medium ${
              unlinkedOnly ? 'border-primary bg-primary/10 text-primary' : 'text-muted-foreground hover:bg-muted'
            }`}
          >
            {t('agreements.signedPage.unlinkedOnly')}
          </button>
        )}
      </div>

      {status !== 'signed' ? (
        <AgreementRequestsTable
          bucket={status}
          lockedOrgId={lockedOrgId}
          lockedContractId={lockedContractId}
          orgNames={orgNames}
          reloadKey={requestsReload}
        />
      ) : loading ? (
        <div className="flex items-center justify-center py-16" data-testid="contract-documents-loading">
          <div className="h-8 w-8 animate-spin rounded-full border-4 border-primary border-t-transparent" />
        </div>
      ) : error ? (
        <div
          className="rounded-lg border border-destructive/40 bg-destructive/10 p-6 text-center text-sm text-destructive"
          data-testid="contract-documents-error"
        >
          {error}
        </div>
      ) : documents.length === 0 ? (
        <div className="rounded-lg border border-dashed p-10 text-center" data-testid="contract-documents-empty">
          <FileText className="mx-auto h-8 w-8 text-muted-foreground" />
          {/* "No signed agreements yet" under an active filter is a lie. */}
          <p className="mt-2 text-sm font-medium">
            {unlinkedOnly
              ? t('agreements.signedPage.emptyUnlinked.title')
              : t('agreements.signedPage.empty.title')}
          </p>
          <p className="text-sm text-muted-foreground">
            {unlinkedOnly
              ? t('agreements.signedPage.emptyUnlinked.description')
              : t('agreements.signedPage.empty.description')}
          </p>
        </div>
      ) : (
        <div className="overflow-x-auto rounded-lg border">
          <table className="w-full text-sm">
            <thead className="bg-muted/40 text-left text-xs uppercase text-muted-foreground">
              <tr>
                <th className="px-3 py-2 font-medium">{t('contracts.documentsTab.columns.template')}</th>
                {!lockedOrgId && (
                  <th className="px-3 py-2 font-medium">{t('contracts.documentsTab.columns.organization')}</th>
                )}
                <th className="px-3 py-2 font-medium">{t('contracts.documentsTab.columns.signer')}</th>
                <th className="px-3 py-2 font-medium">{t('contracts.documentsTab.columns.signedAt')}</th>
                <th className="px-3 py-2 font-medium">{t('contracts.documentsTab.columns.quote')}</th>
                {!lockedContractId && (
                  <th className="px-3 py-2 font-medium">{t('agreements.signedPage.columns.contract')}</th>
                )}
                <th className="px-3 py-2" />
              </tr>
            </thead>
            <tbody>
              {documents.map((doc) => (
                <tr key={doc.id} data-testid="contract-document-row" className="border-t hover:bg-muted/20">
                  <td className="px-3 py-2">
                    <EntityLink
                      kind="agreementTemplate"
                      id={doc.templateId}
                      name={t('contracts.contractDetail.documents.templateVersion', {
                        name: doc.templateName,
                        number: doc.templateVersionNumber,
                      })}
                    />
                    {/* The no-quote variant exists because quoteId/quoteNumber are
                        left-joined and genuinely null for a deleted quote. */}
                    <div className="text-xs text-muted-foreground" data-testid="signed-agreement-subtitle">
                      {doc.evidenceAvailable === false
                        ? t('agreements.signedPage.evidenceUnavailable')
                        : doc.acceptanceOrigin === 'on_behalf'
                        ? onBehalfSubtitle(doc)
                        : doc.quoteNumber
                        ? t('agreements.signedPage.rowSubtitle', {
                            quoteNumber: doc.quoteNumber,
                            signer: doc.signerName ?? '—',
                            date: doc.signedAt ? formatDate(doc.signedAt) : '—',
                          })
                        : t('agreements.signedPage.rowSubtitleNoQuote', {
                            signer: doc.signerName ?? '—',
                            date: doc.signedAt ? formatDate(doc.signedAt) : '—',
                          })}
                    </div>
                  </td>
                  {!lockedOrgId && (
                    <td className="px-3 py-2">
                      <EntityLink kind="org" id={orgNames[doc.orgId] ? doc.orgId : ''} name={orgNames[doc.orgId] ?? '—'} tone="muted" />
                    </td>
                  )}
                  {/* Evidence snapshot (#8865 W1b): NULL only on a legacy quote row
                      whose acceptance was deleted before the back-fill. */}
                  <td className="px-3 py-2" data-testid="signed-agreement-signer">
                    {doc.signerName ?? t('agreements.signedPage.evidenceUnavailable')}
                  </td>
                  <td className="px-3 py-2">{doc.signedAt ? formatDate(doc.signedAt) : '—'}</td>
                  <td className="px-3 py-2">
                    {doc.quoteId ? (
                      <a
                        href={`/billing/quotes/${doc.quoteId}`}
                        data-testid={`contract-document-quote-link-${doc.id}`}
                        className="text-primary hover:underline"
                      >
                        {doc.quoteNumber ?? t('contracts.documentsTab.viewQuote')}
                      </a>
                    ) : (
                      <span className="text-muted-foreground">—</span>
                    )}
                  </td>
                  {!lockedContractId && (
                    <td className="max-w-48 px-3 py-2" title={doc.contractName ?? undefined}>
                      {/* The name is sent only to a reader who may open the contract. */}
                      {doc.contractId && doc.contractName ? (
                        <EntityLink kind="contract" id={doc.contractId} name={doc.contractName} testId="signed-agreement-contract-link" />
                      ) : doc.contractId ? (
                        <span className="text-muted-foreground">{t('agreements.signedPage.linked')}</span>
                      ) : (
                        <span className="text-muted-foreground">{t('agreements.signedPage.notLinked')}</span>
                      )}
                    </td>
                  )}
                  <td className="px-3 py-2 text-right">
                    <div className="flex items-center justify-end gap-2">
                      <DocumentDownloadButton doc={doc} copy="certified" />
                      <DocumentDownloadButton doc={doc} copy="original" />
                      {!doc.contractId && !lockedContractId && (
                        <button
                          type="button"
                          onClick={() => openLinkDialog(doc)}
                          data-testid="contract-document-link-open"
                          className="rounded-md border px-2 py-1 text-xs font-medium hover:bg-muted"
                        >
                          {t('contracts.documentsTab.linkAction')}
                        </button>
                      )}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {canRecord && (
        <RecordSignedAgreementDialog
          open={recordOpen}
          onClose={() => setRecordOpen(false)}
          lockedOrgId={lockedOrgId}
          lockedContractId={lockedContractId}
          onRecorded={showSigned}
          onResultUnknown={showSigned}
        />
      )}

      {canSendRequest && (
        <SendAgreementDialog
          open={sendOpen}
          onClose={() => setSendOpen(false)}
          lockedOrgId={lockedOrgId}
          lockedContractId={lockedContractId}
          onSent={(view = 'pending') => {
            setSendOpen(false);
            selectStatus(view);
            setRequestsReload((n) => n + 1);
          }}
        />
      )}

      <Dialog
        open={linkingDoc !== null}
        onClose={() => { if (!linking) setLinkingDoc(null); }}
        title={t('contracts.documentsTab.linkDialog.title')}
        labelledBy="contract-document-link-title"
        maxWidth="md"
        className="p-5"
      >
        <div className="space-y-4" data-testid="contract-document-link-dialog">
          <h3 id="contract-document-link-title" className="text-base font-semibold">{t('contracts.documentsTab.linkDialog.title')}</h3>
          <div className="space-y-1">
            <label htmlFor="link-contract" className="text-sm font-medium">
              {t('contracts.documentsTab.linkDialog.contractLabel')}
            </label>
            {contractsLoading ? (
              <div className="flex items-center justify-center py-3">
                <div className="h-5 w-5 animate-spin rounded-full border-4 border-primary border-t-transparent" />
              </div>
            ) : orgContracts.length === 0 ? (
              // Suppress the "no contracts" copy when the fetch actually failed —
              // the error is surfaced by the linkError block below instead.
              linkError ? null : <p className="text-sm text-muted-foreground">{t('contracts.documentsTab.linkDialog.noContracts')}</p>
            ) : (
              <select
                id="link-contract"
                value={selectedContractId}
                onChange={(e) => setSelectedContractId(e.target.value)}
                data-testid="contract-document-link-select"
                className="h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
              >
                <option value="">{t('contracts.documentsTab.linkDialog.selectContract')}</option>
                {orgContracts.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
              </select>
            )}
          </div>
          {linkError && (
            <p className="text-sm text-destructive" data-testid="contract-document-link-error">
              {linkError}
            </p>
          )}
          <div className="flex justify-end gap-2 pt-1">
            <button
              type="button"
              onClick={() => setLinkingDoc(null)}
              disabled={linking}
              className="h-9 rounded-md border px-4 text-sm font-medium hover:bg-muted"
            >
              {t('contracts.documentsTab.linkDialog.cancel')}
            </button>
            <button
              type="button"
              onClick={() => void confirmLink()}
              disabled={linking || orgContracts.length === 0}
              data-testid="contract-document-link-confirm"
              className="h-9 rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground hover:opacity-90 disabled:opacity-60"
            >
              {linking ? t('contracts.documentsTab.linkDialog.linking') : t('contracts.documentsTab.linkDialog.confirm')}
            </button>
          </div>
        </div>
      </Dialog>
    </div>
  );
}
