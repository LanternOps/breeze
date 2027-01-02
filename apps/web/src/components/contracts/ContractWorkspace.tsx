import { useRecordPageContext } from '@/hooks/useRecordPageContext';
import { useCallback, useContext, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { navigateTo } from '@/lib/navigation';
import { useHashState } from '@/lib/useHashState';
import { setHashParams } from '@/lib/useHashParam';
import { parseHashGrammar } from '@/lib/hashParams';
import { writeHashFlag } from '@/lib/hashFlag';
import '@/lib/i18n';
import ContractEditor from './ContractEditor';
import ContractDetail from './ContractDetail';
import { UnsavedDraft } from '../billing/shared/draftWork';
import { UnsavedFormsContext, useUnsavedForms } from '../settings/unsavedForms';
import { usePermissions } from '../../lib/permissions';
import type { StatusView } from '../agreements/SignedAgreementsPage';
import { isSignedAgreementsAnchor } from '../agreements/signedAgreementsAnchor';
import RecordSignedAgreementDialog from '../agreements/RecordSignedAgreementDialog';
import SendAgreementDialog from '../agreements/SendAgreementDialog';
import {
  getContract,
  CONTRACT_STATUS_ROLES,
  type ContractDetail as ContractDetailData,
} from '../../lib/api/contracts';
import { listContractDocuments, type ContractDocument } from '../../lib/api/contractDocuments';
import { RecordPage, type RecordAction, type RecordStatus } from '../shared/record';
import { loadErrorFromStatus, loadErrorFromThrown } from '../shared/states/loadError';
import { scrollWithinNearest } from '@/lib/scrollWithin';
import { useStableT } from '@/lib/i18n/useStableT';
import { PageHeader } from '../shared/PageHeader';
import HashLink from '@/components/shared/HashLink';
import { useOrgStore } from '../../stores/orgStore';
import WispTalkButton from '@/components/wisp/WispTalkButton';
import { showToast } from '../shared/Toast';
import { readJsonBody } from '@/lib/readJsonBody';
import { friendlyFetchError } from '@/lib/utils';

const UNAUTHORIZED = () => void navigateTo('/login', { replace: true });

interface Props {
  /** Route param: a contract id, or the literal `'new'` for the create form. */
  contractId?: string;
}

interface PageProps extends Props {
  /** The contract was created or deleted: what was typed on this page needs no question any more. */
  onDone: () => void;
}

export default function ContractWorkspace({ contractId }: Props) {
  const { t } = useTranslation('billing');
  // Another id is another page: nothing typed, open or still under way passes to it.
  return (
    <UnsavedDraft key={contractId} question={t('contracts.contractWorkspace.unsavedConfirm')}>
      {({ documentDone }) => (contractId === 'new'
        ? <NewContract onDone={documentDone} />
        : <ContractRecord contractId={contractId} onDone={documentDone} />)}
    </UnsavedDraft>
  );
}

/** The create form: there is no record yet, so none of the record's page either. */
function NewContract({ onDone }: PageProps) {
  const { t } = useTranslation('billing');
  // Deep-linked org (e.g. `/contracts/new#orgId=…`), adopted post-mount to avoid
  // SSR hydration mismatches (#2421).
  const [presetOrgId] = useHashState<string | undefined>(
    undefined,
    (h) => new URLSearchParams(h).get('orgId') ?? undefined,
  );
  // A new contract starts with the organization chosen at the top of the page.
  const currentOrgId = useOrgStore((s) => s.currentOrgId);
  return (
    <div className="space-y-4" data-testid="contract-workspace">
      <div>
        <a href="/contracts" className="text-xs text-muted-foreground hover:underline">{t('contracts.contractWorkspace.backToContracts')}</a>
        <PageHeader title={t('contracts.contractWorkspace.newContract')} headingTestId="contract-workspace-title" />
      </div>
      <ContractEditor presetOrgId={presetOrgId ?? currentOrgId ?? undefined} onDone={onDone} />
    </div>
  );
}

function ContractRecord({ contractId, onDone }: PageProps) {
  const { t } = useTranslation('billing');
  const stableT = useStableT(t); // #3632: effect-safe translator; JSX keeps `t`
  const { can } = usePermissions();
  const canWrite = can('contracts', 'write');
  const canSendAgreement = can('agreements', 'send') && can('agreements', 'write');

  const [detail, setDetail] = useState<ContractDetailData | null>(null);
  useRecordPageContext(detail ? { kind: 'contract', id: detail.contract.id, orgId: detail.contract.orgId, label: detail.contract.name } : null);
  const [status, setStatus] = useState<RecordStatus>('loading');
  const [refreshFailed, setRefreshFailed] = useState(false);
  // Active contracts are read-mostly; an explicit toggle reveals the editor.
  // `#edit=1`, so a reload and a link keep it. An anchor of this page
  // (`#signed-agreements`, with or without the keys of a list) is no change of state: the editor stays as it is.
  const editingRef = useRef(false);
  const editingIn = (hash: string) => (
    isSignedAgreementsAnchor(hash) ? editingRef.current : parseHashGrammar(hash, []).params.edit?.[0] === '1'
  );
  const [editing, setEditing] = useHashState(false, editingIn);
  editingRef.current = editing;
  // The editor of an active contract closes with Done editing or with the
  // address, and what is typed in it goes: asked first. A draft's stays open.
  const draftForms = useContext(UnsavedFormsContext);
  const { register: activeForms, leaveView, leaveViewDialog } = useUnsavedForms({
    view: String(editing),
    viewOf: (hash) => String(editingIn(hash)),
  });
  const toggleEditing = () => leaveView(() => {
    setEditing(!editing);
    writeHashFlag('edit', !editing);
  });
  // Done editing while a field is being saved: it may be refused, so the editor
  // stays until the answer is there.
  const [editorSaving, setEditorSaving] = useState(false);
  const [doneAsked, setDoneAsked] = useState(false);
  useEffect(() => {
    if (!doneAsked || editorSaving) return;
    setDoneAsked(false);
    if (editing) toggleEditing();
  }, [doneAsked, editorSaving]);

  // Mirrors `detail` for `load()` without making it a dependency: a background
  // refresh (editor autosave -> onChanged) must not change `load`'s identity and
  // retrigger the mount effect.
  const shownRef = useRef(false);
  shownRef.current = detail !== null;
  // Sequence guard: overlapping refreshes (two quick autosaves) must not let a
  // slower, older response overwrite a newer one.
  const loadSeqRef = useRef(0);
  const latestRead = useRef<Promise<boolean> | null>(null);

  // First load shows the loading / failed state. Once a detail is on screen, a
  // refetch is a background refresh (#9305): keep the tree mounted (focus, the
  // editor's per-field "Saved" cue), swap in the new detail on arrival, and let the
  // page say that a refresh failed rather than replacing it.
  const readContract = useCallback(async (): Promise<boolean> => {
    if (!contractId) {
      setStatus({ kind: 'error', message: stableT('contracts.contractWorkspace.errors.missingContractId'), retryable: false });
      return false;
    }
    const background = shownRef.current;
    const seq = ++loadSeqRef.current;
    // Overtaken by a later read: what that one finds is the answer.
    const overtaken = () => seq !== loadSeqRef.current && latestRead.current;
    const failed = (failure: RecordStatus | null, message = stableT('contracts.contractWorkspace.errors.loadContract')): Promise<boolean> | false => {
      const later = overtaken();
      if (later || !failure) return later || false;
      if (!background) { setStatus(failure); return false; }
      // The notice stands above the record; someone at work further down sees the toast.
      setRefreshFailed(true);
      showToast({ type: 'error', message });
      return false;
    };
    try {
      if (!background) setStatus('loading');
      const res = await getContract(contractId);
      const later = overtaken();
      if (later) return await later;
      if (res.status === 401) { UNAUTHORIZED(); return false; }
      if (!res.ok) {
        const gone = res.status === 404 ? stableT('contracts.contractWorkspace.errors.notFound') : undefined;
        return await failed(loadErrorFromStatus(res.status, await res.json().catch(() => null)), gone);
      }
      const body = (await res.json().catch(() => null)) as { data?: ContractDetailData } | null;
      if (!body?.data?.contract) return await failed({ kind: 'error', retryable: true });
      const laterStill = overtaken();
      if (laterStill) return await laterStill;
      setDetail(body.data);
      setStatus('ready');
      setRefreshFailed(false);
      return true;
    } catch (err) {
      return await failed(loadErrorFromThrown(err), friendlyFetchError(err, stableT('contracts.contractWorkspace.errors.loadContract')));
    }
  }, [contractId, stableT]);
  /** Whether the contract was read. */
  const load = useCallback(() => {
    const read = readContract();
    latestRead.current = read;
    return read;
  }, [readContract]);
  const reload = useCallback(async () => { await load(); }, [load]);

  useEffect(() => { void load(); }, [load]);

  // A reload or a sent link: the browser looks for the section while the contract is
  // still being read, and does not try again. On the open page it finds it itself.
  useEffect(() => {
    if (status !== 'ready' || !isSignedAgreementsAnchor(window.location.hash)) return;
    const section = document.getElementById('signed-agreements');
    if (!section) return;
    scrollWithinNearest(section, { block: 'start' });
    section.focus({ preventScroll: true });
  }, [status]);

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
    if (!contractId) return;
    let cancelled = false;
    // try/catch around the WHOLE body, not `.catch()` on the call: the client
    // can throw synchronously (or, under a stubbed transport, return nothing at
    // all), and an unhandled rejection out of a decorative effect would take the
    // page down with it.
    void (async () => {
      try {
        const res = await listContractDocuments({ contractId });
        if (!res?.ok) return;               // decoration; a failure is silent
        const docs = (await readJsonBody<{ data?: ContractDocument[] }>(res)).data ?? [];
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
  }, [contractId, recordedTick]);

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
    // The list opens anew; what the one before was narrowed to would hide the new row.
    setHashParams({ 'agreements.q': '', 'agreements.page': '', 'agreements.sort': '' });
    setRecordedTick((n) => n + 1);
    void load();
  };
  const pill = 'inline-flex items-center rounded-full bg-muted px-2 py-0.5 text-xs text-muted-foreground hover:bg-muted/70';
  const facts = (d: ContractDetailData) => {
    // #10361: a quote with no agreement block files no executed document, so the
    // agreement-derived link above is absent; fall back to the contract's own
    // source_quote_id link (named by GET /contracts/:id). Same pill, same rule:
    // a quote that was never numbered has nothing to name.
    const fromQuote = sourceQuote ?? (d.sourceQuote?.quoteNumber ? { id: d.sourceQuote.id, number: d.sourceQuote.quoteNumber } : null);
    return [
      firstAgreement && (
        <HashLink hash="signed-agreements" onClick={showSignedAgain} data-testid="contract-under-agreement-pill" className={pill}>
          {t('agreements.contractPill.under', { template: firstAgreement.templateName, n: firstAgreement.templateVersionNumber })}
        </HashLink>
      ),
      fromQuote && (
        <a href={`/billing/quotes/${fromQuote.id}`} data-testid="contract-from-quote-pill" className={`${pill} shrink-0`}>
          {t('agreements.contractPill.fromQuote', { number: fromQuote.number })}
        </a>
      ),
    ].filter(Boolean);
  };

  const actions = ({ contract }: ContractDetailData): RecordAction<ContractDetailData>[] => {
    const shared = { appliesTo: () => true as const, primary: true, surfaces: ['record' as const] };
    const send = canSendAgreement && {
      ...shared,
      id: 'send-agreement',
      label: t('agreements.signedPage.sendForSignature'),
      testId: 'contract-send-agreement-open',
      run: async () => setSendOpen(true),
    };
    const record = can('agreements', 'send') && {
      ...shared,
      id: 'record-signed',
      label: t('agreements.signedPage.recordSigned'),
      testId: 'contract-record-signed-open',
      run: async () => setRecordOpen(true),
    };
    const edit = contract.status === 'active' && canWrite && {
      ...shared,
      id: 'edit',
      label: editing ? t('contracts.contractWorkspace.doneEditing') : t('common:actions.edit'),
      testId: 'contract-edit-toggle',
      run: async () => (editing ? setDoneAsked(true) : toggleEditing()),
    };
    // The first one is the button in front, the others stand under More: the way
    // out of an open editor always is in front.
    return (editing ? [edit, send, record] : [send, edit, record]).filter((a) => a !== false);
  };

  return (
    <div data-testid={status === 'ready' ? 'contract-workspace' : undefined}>
      {leaveViewDialog}
      <RecordPage<ContractDetailData>
        kind="contract"
        id={contractId ?? ''}
        object={t('contracts.contractWorkspace.object')}
        home={{ href: '/contracts', label: t('contracts.contractWorkspace.backToContractsText') }}
        copy={{ errorTitle: t('contracts.contractWorkspace.errors.loadContract') }}
        testId="contract-workspace"
        record={detail}
        status={status}
        refreshFailed={refreshFailed}
        reload={reload}
        breadcrumbs={({ contract }) => [{ label: t('contracts.contractsList.title'), href: '/contracts' }, { label: contract.name }]}
        header={(d) => ({
          title: d.contract.name,
          status: { ...CONTRACT_STATUS_ROLES[d.contract.status], label: t(/* i18n-dynamic */ `contracts.shared.status.${d.contract.status}`) },
          scope: { orgId: d.contract.orgId, orgName: d.organization?.name },
          facts: facts(d),
          testIds: { scope: 'contract-workspace-org' },
          actions: actions(d),
          aside: <WispTalkButton kind="contract" id={d.contract.id} orgId={d.contract.orgId} label={d.contract.name} />,
        })}
        body={(d) => {
          // Drafts always edit; active contracts read-mostly with an Edit toggle.
          // A read-only viewer (no contracts:write) never sees the editor, even for a
          // draft — the server enforces it too, this just hides the write affordance.
          const showEditor = canWrite && (d.contract.status === 'draft' || (d.contract.status === 'active' && editing));
          const shared = { detail: d, agreementsVersion: recordedTick, agreementsView, onChanged: load };
          return (
            <>
              {can('agreements', 'send') && (
                <RecordSignedAgreementDialog
                  open={recordOpen}
                  onClose={() => setRecordOpen(false)}
                  lockedOrgId={d.contract.orgId}
                  lockedContractId={d.contract.id}
                  onRecorded={() => readAgreementsAgain('signed')}
                  onResultUnknown={() => readAgreementsAgain('signed')}
                />
              )}
              {canSendAgreement && (
                <SendAgreementDialog
                  open={sendOpen}
                  onClose={() => setSendOpen(false)}
                  lockedOrgId={d.contract.orgId}
                  lockedContractId={d.contract.id}
                  onSent={(view = 'pending') => readAgreementsAgain(view)}
                />
              )}
              {showEditor ? (
                <UnsavedFormsContext.Provider value={d.contract.status === 'active' ? activeForms : draftForms}>
                  <ContractEditor {...shared} autopayEnabled={d.autopayEnabled} onDone={onDone} onSaving={setEditorSaving} />
                </UnsavedFormsContext.Provider>
              ) : <ContractDetail {...shared} />}
            </>
          );
        }}
      />
    </div>
  );
}
