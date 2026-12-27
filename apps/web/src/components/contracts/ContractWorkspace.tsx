import { useRecordPageContext } from '@/hooks/useRecordPageContext';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { navigateTo } from '@/lib/navigation';
import { useHashState } from '@/lib/useHashState';
import { parseHashGrammar } from '@/lib/hashParams';
import { writeHashFlag } from '@/lib/hashFlag';
import '@/lib/i18n';
import ContractEditor from './ContractEditor';
import ContractDetail from './ContractDetail';
import { usePermissions } from '../../lib/permissions';
import type { StatusView } from '../agreements/SignedAgreementsPage';
import RecordSignedAgreementDialog from '../agreements/RecordSignedAgreementDialog';
import SendAgreementDialog from '../agreements/SendAgreementDialog';
import {
  getContract,
  CONTRACT_STATUS_ROLES,
  type ContractDetail as ContractDetailData,
} from '../../lib/api/contracts';
import { listContractDocuments, type ContractDocument } from '../../lib/api/contractDocuments';
import { StatusPill } from '../billing/shared/StatusPill';
import { useStableT } from '@/lib/i18n/useStableT';
import { EntityLink } from '@/components/shared/EntityLink';
import { PageHeader } from '../shared/PageHeader';
import HashLink from '@/components/shared/HashLink';
import { useOrgStore } from '../../stores/orgStore';
import WispTalkButton from '@/components/wisp/WispTalkButton';
import { usePageItemName } from '../layout/usePageItemName';
import { showToast } from '../shared/Toast';

const UNAUTHORIZED = () => void navigateTo('/login', { replace: true });

interface Props {
  /** Route param: a contract id, or the literal `'new'` for the create form. */
  contractId?: string;
}

export default function ContractWorkspace({ contractId }: Props) {
  const { t } = useTranslation('billing');
  const stableT = useStableT(t); // #3632: effect-safe translator; JSX keeps `t`
  const isNew = contractId === 'new';
  const { can } = usePermissions();
  const canWrite = can('contracts', 'write');
  const canSendAgreement = can('agreements', 'send') && can('agreements', 'write');

  // Deep-linked org for the create form (e.g. `/contracts/new#orgId=…`), adopted
  // post-mount to avoid SSR hydration mismatches (#2421). Only meaningful when
  // `isNew`; harmless otherwise.
  const [presetOrgId] = useHashState<string | undefined>(
    undefined,
    (h) => new URLSearchParams(h).get('orgId') ?? undefined,
  );

  // A new contract starts with the organization chosen at the top of the page.
  const currentOrgId = useOrgStore((s) => s.currentOrgId);

  const [detail, setDetail] = useState<ContractDetailData | null>(null);
  usePageItemName(detail?.contract.name);
  useRecordPageContext(detail ? { kind: 'contract', id: detail.contract.id, orgId: detail.contract.orgId, label: detail.contract.name } : null);
  const [loading, setLoading] = useState(!isNew);
  const [error, setError] = useState<string>();
  // Active contracts are read-mostly; an explicit toggle reveals the editor.
  // `#edit=1`, so a reload, a link and Back keep it. An anchor of this page
  // (`#signed-agreements`) is no change of state: the editor stays as it is.
  const editingRef = useRef(false);
  const [editing, setEditing] = useHashState(false, (hash) => (
    hash === 'signed-agreements' ? editingRef.current : parseHashGrammar(hash, []).params.edit?.[0] === '1'
  ));
  editingRef.current = editing;
  const toggleEditing = () => {
    setEditing(!editing);
    writeHashFlag('edit', !editing);
  };

  // Mirrors `detail` for `load()` without making it a dependency: a background
  // refresh (editor autosave -> onChanged) must not change `load`'s identity and
  // retrigger the mount effect.
  // Holds the id of the contract currently on screen, so a `contractId` prop
  // change is treated as a fresh first load rather than a background refresh.
  const shownIdRef = useRef<string | null>(null);
  shownIdRef.current = detail?.contract.id ?? null;
  // Sequence guard: overlapping refreshes (two quick autosaves) must not let a
  // slower, older response overwrite a newer one.
  const loadSeqRef = useRef(0);

  // First load shows the full-page spinner / error state. Once a detail is on
  // screen, a refetch is a background refresh (#9305): keep the tree mounted
  // (focus, the editor's per-field "Saved" cue), swap in the new detail on
  // arrival, and report a failure as a toast rather than replacing the page.
  const load = useCallback(async () => {
    if (isNew) { setLoading(false); return; }
    if (!contractId) { setError(stableT('contracts.contractWorkspace.errors.missingContractId')); setLoading(false); return; }
    const background = shownIdRef.current === contractId;
    const seq = ++loadSeqRef.current;
    const fail = (message: string) => {
      if (background) showToast({ type: 'error', message });
      else setError(message);
    };
    try {
      if (!background) { setLoading(true); setError(undefined); }
      const res = await getContract(contractId);
      if (seq !== loadSeqRef.current) return;
      if (res.status === 401) return UNAUTHORIZED();
      if (res.status === 404) { fail(stableT('contracts.contractWorkspace.errors.notFound')); return; }
      if (!res.ok) throw new Error(stableT('contracts.contractWorkspace.errors.loadContract'));
      const body = (await res.json().catch(() => null)) as { data: ContractDetailData } | null;
      if (!body) throw new Error(stableT('contracts.contractWorkspace.errors.loadContract'));
      if (seq !== loadSeqRef.current) return;
      setDetail(body.data);
      setError(undefined);
    } catch (err) {
      if (seq !== loadSeqRef.current) return;
      fail(err instanceof Error ? err.message : stableT('contracts.contractWorkspace.errors.loadContract'));
    } finally {
      if (seq === loadSeqRef.current) setLoading(false);
    }
  }, [isNew, contractId, stableT]);

  useEffect(() => { void load(); }, [load]);

  // Spec §6 reciprocal link: name the agreement this contract sits under.
  //
  // Fetched HERE rather than bubbled out of the embedded SignedAgreementsPage
  // on ContractDetail, on purpose: a DRAFT contract renders ContractEditor, not
  // ContractDetail, so that list never mounts — and a draft auto-created from an
  // accepted quote is exactly when this pill matters most. The cost is one
  // duplicate contractId-scoped list GET; the projection carries no PDF bytes,
  // so it is cheap.
  //
  // "First by created_at" (spec §6) = the LAST element: the service orders
  // desc(createdAt).
  const [firstAgreement, setFirstAgreement] = useState<ContractDocument | null>(null);
  // #9304: "created from quote" provenance. It used to be written into the
  // contract's Notes, which print on every generated invoice; now it is derived
  // from the executed agreement the accept flow files against this contract.
  // Only a quote-sourced document whose quote still exists qualifies.
  const [sourceQuote, setSourceQuote] = useState<{ id: string; number: string } | null>(null);
  const [recordOpen, setRecordOpen] = useState(false);
  const [sendOpen, setSendOpen] = useState(false);
  // Bumped after a recording or a sending, so that the pill and the section read again.
  const [recordedTick, setRecordedTick] = useState(0);
  // A request that was just sent stands under "Awaiting signature", a recorded one under "Signed".
  const [agreementsView, setAgreementsView] = useState<StatusView>('signed');
  useEffect(() => {
    if (isNew || !contractId) return;
    let cancelled = false;
    // try/catch around the WHOLE body, not `.catch()` on the call: the client
    // can throw synchronously (or, under a stubbed transport, return nothing at
    // all), and an unhandled rejection out of a decorative effect would take the
    // page down with it.
    void (async () => {
      try {
        const res = await listContractDocuments({ contractId });
        if (!res?.ok) return;               // decoration; a failure is silent
        const body = (await res.json().catch(() => null)) as { data?: ContractDocument[] } | null;
        const docs = body?.data ?? [];
        if (cancelled) return;
        if (docs.length) setFirstAgreement(docs[docs.length - 1]!);
        // Oldest first, matching the agreement pill above.
        const fromQuote = [...docs].reverse().find((d) => d.sourceKind === 'quote' && d.quoteId && d.quoteNumber);
        setSourceQuote(fromQuote ? { id: fromQuote.quoteId!, number: fromQuote.quoteNumber! } : null);
      } catch {
        // no pill; never a page-level error
      }
    })();
    return () => { cancelled = true; };
  }, [isNew, contractId, recordedTick]);

  if (isNew) {
    return (
      <div className="space-y-4" data-testid="contract-workspace">
        <div>
          <a href="/contracts" className="text-xs text-muted-foreground hover:underline">{t('contracts.contractWorkspace.backToContracts')}</a>
          <PageHeader title={t('contracts.contractWorkspace.newContract')} headingTestId="contract-workspace-title" />
        </div>
        <ContractEditor presetOrgId={presetOrgId ?? currentOrgId ?? undefined} />
      </div>
    );
  }

  if (loading) {
    return (
      <div className="flex items-center justify-center py-16" data-testid="contract-workspace-loading">
        <div className="h-8 w-8 animate-spin rounded-full border-4 border-primary border-t-transparent" />
      </div>
    );
  }

  if (!detail) {
    return (
      <div className="rounded-lg border border-destructive/40 bg-destructive/10 p-6 text-center text-sm text-destructive" data-testid="contract-workspace-error">
        {error ?? t('contracts.contractWorkspace.errors.unavailable')}
        <div>
          <a href="/contracts" className="mt-3 inline-block rounded-md border px-3 py-1.5 text-xs font-medium hover:bg-muted">
            {t('contracts.contractWorkspace.backToContractsText')}
          </a>
        </div>
      </div>
    );
  }

  const { contract } = detail;
  // The mark's link opens the signed view (SignedAgreementsPage follows the hash), but
  // a browser reports no change when the page's address already ends in it.
  const showSignedAgain = () => {
    if (window.location.hash === '#signed-agreements') window.dispatchEvent(new HashChangeEvent('hashchange'));
  };
  // An agreement was recorded or sent, or no answer came: both dialogs close, and the
  // contract and its agreements are read again, so the page shows what is true.
  const readAgreementsAgain = (view: StatusView) => {
    setAgreementsView(view);
    setRecordOpen(false);
    setSendOpen(false);
    setRecordedTick((n) => n + 1);
    void load();
  };
  // #10361: a quote with no agreement block files no executed document, so the
  // agreement-derived link above is absent; fall back to the contract's own
  // source_quote_id link (named by GET /contracts/:id). Same pill, same rule:
  // a quote that was never numbered has nothing to name.
  const fromQuote = sourceQuote
    ?? (detail.sourceQuote?.quoteNumber ? { id: detail.sourceQuote.id, number: detail.sourceQuote.quoteNumber } : null);
  // Drafts always edit; active contracts read-mostly with an Edit toggle.
  // A read-only viewer (no contracts:write) never sees the editor, even for a
  // draft — the server enforces it too, this just hides the write affordance.
  const showEditor = canWrite && (contract.status === 'draft' || (contract.status === 'active' && editing));

  return (
    <div className="space-y-4" data-testid="contract-workspace">
      <div>
        <a href="/contracts" className="text-xs text-muted-foreground hover:underline">{t('contracts.contractWorkspace.backToContracts')}</a>
        <PageHeader
          title={contract.name}
          headingTestId="contract-workspace-title"
          badge={
            <StatusPill
              role={CONTRACT_STATUS_ROLES[contract.status].role}
              label={t(/* i18n-dynamic */ `contracts.shared.status.${contract.status}`)}
              className={CONTRACT_STATUS_ROLES[contract.status].className}
            />
          }
          description={(detail.organization || firstAgreement || fromQuote) && (
            <span className="flex min-w-0 flex-wrap items-center gap-2 text-sm">
              {detail.organization && (
                <span data-testid="contract-workspace-org">
                  <EntityLink kind="org" id={detail.organization.id} name={detail.organization.name} tone="muted" />
                </span>
              )}
              {firstAgreement && (
                <HashLink hash="signed-agreements" onClick={showSignedAgain} data-testid="contract-under-agreement-pill"
                   className="inline-flex items-center rounded-full bg-muted px-2 py-0.5 text-xs text-muted-foreground hover:bg-muted/70">
                  {t('agreements.contractPill.under', {
                    template: firstAgreement.templateName,
                    n: firstAgreement.templateVersionNumber,
                  })}
                </HashLink>
              )}
              {fromQuote && (
                <a href={`/billing/quotes/${fromQuote.id}`} data-testid="contract-from-quote-pill"
                   className="inline-flex shrink-0 items-center rounded-full bg-muted px-2 py-0.5 text-xs text-muted-foreground hover:bg-muted/70">
                  {t('agreements.contractPill.fromQuote', { number: fromQuote.number })}
                </a>
              )}
            </span>
          )}
          actions={<>
            <WispTalkButton kind="contract" id={contract.id} orgId={contract.orgId} label={contract.name} size="sm" />
            {canSendAgreement && (
              <button
                type="button"
                onClick={() => setSendOpen(true)}
                data-testid="contract-send-agreement-open"
                className="rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground hover:opacity-90"
              >
                {t('agreements.signedPage.sendForSignature')}
              </button>
            )}
            {can('agreements', 'send') && (
              <button
                type="button"
                onClick={() => setRecordOpen(true)}
                data-testid="contract-record-signed-open"
                className="rounded-md border px-3 py-1.5 text-sm font-medium hover:bg-muted"
              >
                {t('agreements.signedPage.recordSigned')}
              </button>
            )}
            {contract.status === 'active' && canWrite && (
              <button
                type="button"
                onClick={toggleEditing}
                data-testid="contract-edit-toggle"
                className="rounded-md border px-3 py-1.5 text-sm font-medium hover:bg-muted"
              >
                {editing ? t('contracts.contractWorkspace.doneEditing') : t('common:actions.edit')}
              </button>
            )}
          </>}
        />
      </div>
      {can('agreements', 'send') && (
        <RecordSignedAgreementDialog
          open={recordOpen}
          onClose={() => setRecordOpen(false)}
          lockedOrgId={contract.orgId}
          lockedContractId={contract.id}
          onRecorded={() => readAgreementsAgain('signed')}
          onResultUnknown={() => readAgreementsAgain('signed')}
        />
      )}
      {canSendAgreement && (
        <SendAgreementDialog
          open={sendOpen}
          onClose={() => setSendOpen(false)}
          lockedOrgId={contract.orgId}
          lockedContractId={contract.id}
          onSent={(view = 'pending') => readAgreementsAgain(view)}
        />
      )}
      {showEditor ? (
        <ContractEditor detail={detail} agreementsVersion={recordedTick} agreementsView={agreementsView} autopayEnabled={detail.autopayEnabled} onChanged={() => void load()} />
      ) : (
        <ContractDetail detail={detail} agreementsVersion={recordedTick} agreementsView={agreementsView} onChanged={() => void load()} />
      )}
    </div>
  );
}
