import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { FileText } from 'lucide-react';
import { QUOTE_ACCEPT_ON_BEHALF_METHODS } from '@breeze/shared';
import '@/lib/i18n';
import { navigateTo } from '@/lib/navigation';
import { useWholeList } from '@/hooks/useWholeList';
import { runAction } from '../../lib/runAction';
import { reportActionError } from '../../lib/reportActionError';
import { isUnknownOutcome, requireApiAnswer } from '../../lib/unknownOutcome';
import { listAllContracts } from '../../lib/listAllContracts';
import { usePermissions } from '../../lib/permissions';
import { listContractDocuments, contractDocumentPdfPath, linkContractDocument, signedAgreementFilename, type ContractDocument, type SignedAgreementCopy } from '../../lib/api/contractDocuments';
import type { ContractSummary } from '../../lib/api/contracts';
import { downloadPdf } from '../billing/shared/usePdfDownload';
import { formatDate } from '../billing/invoiceTypes';
import { OrgName } from '../scripts/ScriptScope';
import { Dialog } from '../shared/Dialog';
import { EntityLink } from '../shared/EntityLink';
import { SearchBox } from '../shared/filter/SearchBox';
import { ObjectList, type ListColumn, type ListQueryState, type ObjectAction } from '../shared/list';
import { EmptyState, loadErrorFromStatus, MissingValue } from '../shared/states';
import { showToast } from '../shared/Toast';

const UNAUTHORIZED = () => void navigateTo('/login', { replace: true });
const COLUMNS = ['template', 'organization', 'signer', 'signedAt', 'quote', 'contract'];
/** A list inside another page leaves its address alone until the person changes something. */
export const EMBEDDED_PAGE_SIZES = [50] as const;

export interface SignedAgreementsListProps {
  unlinkedOnly: boolean;
  lockedOrgId?: string;
  lockedContractId?: string;
  /** org id -> name, from the page's org lookup (cosmetic). */
  orgNames: Record<string, string>;
  /** Bump to read again, keeping what is shown until the answer. */
  reloadKey?: number;
}

/** The signed view of the agreements: every executed agreement with its two copies and the contract it is filed against. */
export default function SignedAgreementsList({ unlinkedOnly, lockedOrgId, lockedContractId, orgNames, reloadKey = 0 }: SignedAgreementsListProps) {
  const { t } = useTranslation('billing');
  const { can } = usePermissions();
  // The dialog offers the contracts of the organization, which is a read of its own.
  const canReadContracts = can('contracts', 'read');

  const list = useWholeList<ContractDocument>(JSON.stringify([unlinkedOnly, lockedOrgId, lockedContractId]), async () => {
    // `linked` MUST be sent explicitly — an omitted param means 'unlinked'
    // server-side (W03 Task 1), so the inventory would silently look empty.
    const res = await listContractDocuments(
      lockedContractId
        ? { contractId: lockedContractId }
        : { orgId: lockedOrgId, linked: unlinkedOnly ? 'unlinked' : 'all' },
    );
    if (res.status === 401) UNAUTHORIZED();
    const body = (await res.json().catch(() => null)) as { data?: ContractDocument[] } | null;
    if (!res.ok) throw loadErrorFromStatus(res.status, body);
    if (!body) throw new Error('the signed agreements came without a body');
    return body.data ?? [];
  }, 'contract-documents');
  const { reload } = list.read;
  const seenReload = useRef(reloadKey);
  useEffect(() => {
    if (seenReload.current === reloadKey) return;
    seenReload.current = reloadKey;
    reload();
  }, [reloadKey, reload]);

  // Link dialog state.
  const [linkingDoc, setLinkingDoc] = useState<ContractDocument | null>(null);
  const [orgContracts, setOrgContracts] = useState<ContractSummary[]>([]);
  const [contractsLoading, setContractsLoading] = useState(false);
  const [selectedContractId, setSelectedContractId] = useState('');
  const [linkError, setLinkError] = useState<string>();
  const [linking, setLinking] = useState(false);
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
        const contracts = await listAllContracts(doc.orgId);
        if (current()) setOrgContracts(contracts);
      } catch (err) {
        if ((err as { status?: number }).status === 401) return UNAUTHORIZED();
        // An error is shown as one, never as an (empty) "no contracts" list.
        if (current()) setLinkError(t('contracts.documentsTab.linkDialog.loadContractsError'));
      } finally {
        if (current()) setContractsLoading(false);
      }
    })();
  };
  const confirmLink = () => {
    if (!linkingDoc || !selectedContractId) {
      setLinkError(t('contracts.documentsTab.linkDialog.selectContract'));
      return;
    }
    setLinkError(undefined);
    void list.once(linkingDoc.id, async () => {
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
        return true;
      } catch (err) {
        if (!reportActionError(err, t('contracts.documentsTab.linkError'))) return false;
        setLinkingDoc(null);
        return true;
      } finally {
        setLinking(false);
      }
    });
  };

  const templateLabel = useCallback((doc: ContractDocument) => (
    t('contracts.contractDetail.documents.templateVersion', { name: doc.templateName, number: doc.templateVersionNumber })
  ), [t]);

  const columns = useMemo<ListColumn<ContractDocument>[]>(() => {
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
    const subtitle = (doc: ContractDocument): string => {
      if (doc.evidenceAvailable === false) return t('agreements.signedPage.evidenceUnavailable');
      if (doc.acceptanceOrigin === 'on_behalf') return onBehalfSubtitle(doc);
      const signed = { signer: doc.signerName ?? '—', date: doc.signedAt ? formatDate(doc.signedAt) : '—' };
      // The no-quote variant exists because quoteId/quoteNumber are
      // left-joined and genuinely null for a deleted quote.
      return doc.quoteNumber
        ? t('agreements.signedPage.rowSubtitle', { quoteNumber: doc.quoteNumber, ...signed })
        : t('agreements.signedPage.rowSubtitleNoQuote', signed);
    };
    const contractText = (doc: ContractDocument) => (
      doc.contractId ? doc.contractName || t('agreements.signedPage.linked') : t('agreements.signedPage.notLinked')
    );
    return [
      {
        id: 'template', label: t('contracts.documentsTab.columns.template'), locked: true, card: 'title',
        sortKey: 'template', exportValue: templateLabel,
        cell: (doc) => (
          <div className="min-w-44 max-w-80" data-testid="contract-document-row" data-document-id={doc.id}>
            <EntityLink kind="agreementTemplate" id={doc.templateId} name={templateLabel(doc)} className="[&>span]:whitespace-normal [&>span]:break-words" />
            <div className="text-xs text-muted-foreground" data-testid="signed-agreement-subtitle">{subtitle(doc)}</div>
          </div>
        ),
      },
      {
        id: 'organization', label: t('contracts.documentsTab.columns.organization'),
        available: (ctx) => !lockedOrgId && !lockedContractId && ctx.scope === 'all',
        sortKey: 'organization', exportValue: (doc) => orgNames[doc.orgId] ?? null,
        cell: (doc) => (orgNames[doc.orgId]
          ? <OrgName orgId={doc.orgId} name={orgNames[doc.orgId]!} />
          : <MissingValue reason="notReported" />),
      },
      {
        // Evidence snapshot (#8865 W1b): NULL only on a legacy quote row
        // whose acceptance was deleted before the back-fill.
        id: 'signer', label: t('contracts.documentsTab.columns.signer'), sortKey: 'signer', exportValue: (doc) => doc.signerName,
        cell: (doc) => <span data-testid="signed-agreement-signer">{doc.signerName ?? t('agreements.signedPage.evidenceUnavailable')}</span>,
      },
      {
        id: 'signedAt', label: t('contracts.documentsTab.columns.signedAt'), sortKey: 'signedAt', exportValue: (doc) => doc.signedAt,
        cell: (doc) => (doc.signedAt ? formatDate(doc.signedAt) : <MissingValue reason="notReported" />),
      },
      {
        id: 'quote', label: t('contracts.documentsTab.columns.quote'), sortKey: 'quote', exportValue: (doc) => doc.quoteNumber,
        cell: (doc) => (doc.quoteId ? (
          <EntityLink
            kind="quote"
            id={doc.quoteId}
            name={doc.quoteNumber ?? t('contracts.documentsTab.viewQuote')}
            tone="muted"
            testId={`contract-document-quote-link-${doc.id}`}
          />
        ) : <MissingValue reason="notApplicable" />),
      },
      {
        id: 'contract', label: t('agreements.signedPage.columns.contract'), available: () => !lockedContractId,
        sortKey: 'contract', exportValue: contractText,
        cell: (doc) => (
          <div className="max-w-48">
            {/* The name is sent only to a reader who may open the contract. */}
            {doc.contractId && doc.contractName
              ? <EntityLink kind="contract" id={doc.contractId} name={doc.contractName} testId="signed-agreement-contract-link" />
              : <span className="text-muted-foreground">{contractText(doc)}</span>}
          </div>
        ),
      },
    ];
  }, [t, templateLabel, orgNames, lockedOrgId, lockedContractId]);

  const docOf = (targets: { mode: string; ids?: string[] }) => list.source.rows.find((row) => row.id === targets.ids?.[0]);
  /** The certified copy is always a PDF (agreement + signature certificate); the
   *  original streams the stored bytes, which for an externally signed scan is a
   *  PNG/JPEG. Either is asked for at the press, never before. */
  const download = (id: string, copy: SignedAgreementCopy, label: string): ObjectAction<ContractDocument, never> => ({
    id,
    label,
    surfaces: ['row'],
    primary: copy === 'certified',
    appliesTo: (doc) => (list.isBusy(`${doc.id} ${copy}`) ? { reason: t('contracts.documentsTab.preparing') } : true),
    run: async (targets) => {
      const doc = docOf(targets);
      if (!doc) return;
      await list.once(`${doc.id} ${copy}`, async () => {
        await downloadPdf({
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
        return false;
      });
    },
  });
  const actions: ObjectAction<ContractDocument, never>[] = [
    download('download', 'certified', t('contracts.documentsTab.download')),
    download('original', 'original', t('agreements.signedPage.downloadOriginal')),
    {
      id: 'link',
      label: t('contracts.documentsTab.linkAction'),
      permission: 'agreements:write',
      surfaces: ['row'],
      visibleFor: (doc) => !doc.contractId && !lockedContractId && canReadContracts,
      appliesTo: (doc) => (list.isBusy(doc.id) ? { reason: t('common:states.loading') } : true),
      run: async (targets) => {
        const doc = docOf(targets);
        if (doc) openLinkDialog(doc);
      },
    },
  ];
  // Names that the rows link to, not the people who signed: what is searched for
  // stands in the address.
  const matches = useCallback((doc: ContractDocument, { search }: ListQueryState) => {
    const needle = search.trim().toLowerCase();
    return needle === '' || [templateLabel(doc), orgNames[doc.orgId], doc.quoteNumber, doc.contractName]
      .some((text) => text?.toLowerCase().includes(needle));
  }, [templateLabel, orgNames]);

  return (
    <>
      {list.staleNotice}
      <ObjectList<ContractDocument, never>
        listId={lockedContractId ? 'signed-agreements-contract' : lockedOrgId ? 'signed-agreements-org' : 'signed-agreements'}
        hashPrefix={lockedOrgId || lockedContractId ? 'agreements' : undefined}
        label={t('agreements.signedPage.title')}
        object={t('agreements.signedPage.object')}
        columns={columns}
        defaultColumns={COLUMNS}
        source={{ ...list.source, matches }}
        sortAllowed={(key) => COLUMNS.includes(key)}
        pageSizes={lockedContractId ? EMBEDDED_PAGE_SIZES : undefined}
        getRowId={(doc) => doc.id}
        getRowLabel={templateLabel}
        rowSelection={false}
        actions={actions}
        toolbar={(bar) => (
          <div className="flex min-w-0 grow basis-64 items-center rounded-lg max-sm:flex-col max-sm:items-stretch sm:max-w-md border bg-background px-2 py-1.5 focus-within:ring-2 focus-within:ring-ring">
            <SearchBox value={bar.search} onChange={bar.setSearch} scope={t('agreements.signedPage.search')} wait={false} testId="contract-documents-filter-search" />
          </div>
        )}
        states={{
          empty: (
            <EmptyState
              icon={<FileText className="h-7 w-7" aria-hidden="true" />}
              // "No signed agreements yet" under an active filter is a lie.
              title={unlinkedOnly ? t('agreements.signedPage.emptyUnlinked.title') : t('agreements.signedPage.empty.title')}
              description={unlinkedOnly ? t('agreements.signedPage.emptyUnlinked.description') : t('agreements.signedPage.empty.description')}
              testId="contract-documents-empty"
            />
          ),
        }}
        testId="contract-documents"
      />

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
          {linkingDoc && (
            <p className="text-sm text-muted-foreground" data-testid="contract-document-link-name">
              {[templateLabel(linkingDoc), orgNames[linkingDoc.orgId]].filter(Boolean).join(' · ')}
            </p>
          )}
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
                disabled={linking}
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
              onClick={confirmLink}
              disabled={linking || orgContracts.length === 0}
              data-testid="contract-document-link-confirm"
              className="h-9 rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground hover:opacity-90 disabled:opacity-60"
            >
              {linking ? t('contracts.documentsTab.linkDialog.linking') : t('contracts.documentsTab.linkDialog.confirm')}
            </button>
          </div>
        </div>
      </Dialog>
    </>
  );
}
