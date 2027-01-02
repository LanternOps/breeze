import { useRecordPageContext } from '@/hooks/useRecordPageContext';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import '../../lib/i18n';
import { fetchWithAuth } from '../../stores/auth';
import { navigateTo } from '@/lib/navigation';
import { EntityLink } from '../shared/EntityLink';
import { RecordPage, type RecordStatus } from '../shared/record';
import ReadFailed from '../shared/ReadFailed';
import { MarginToggle, useShowMargin } from './billingUi';
import InvoiceEditor from './InvoiceEditor';
import InvoiceDetail from './InvoiceDetail';
import InvoiceDocumentPreview from './InvoiceDocument';
import InvoiceActions from './InvoiceActions';
import { useStaleRead } from './shared/useStaleRead';
import type { DropRemovals, SendRemovals } from './shared/pendingRemovals';
import { type InvoiceDetail as InvoiceDetailData, type InvoiceReload, STATUS_ROLES } from './invoiceTypes';
import { useStableT } from '@/lib/i18n/useStableT';
import { UnsavedDraft, type DraftState } from './shared/draftWork';
import { loadErrorFromStatus, loadErrorFromThrown } from '../shared/states/loadError';
import { useHashState } from '@/lib/useHashState';
import WispTalkButton from '@/components/wisp/WispTalkButton';

const UNAUTHORIZED = () => void navigateTo('/login', { replace: true });

type Tab = 'editor' | 'preview' | 'detail';

const TAB_LABELS: { value: Tab; labelKey: string }[] = [
  { value: 'editor', labelKey: 'invoiceWorkspace.tabs.editor' },
  { value: 'preview', labelKey: 'invoiceWorkspace.tabs.preview' },
  { value: 'detail', labelKey: 'invoiceWorkspace.tabs.detail' },
];

interface Props {
  id?: string;
}

// The hash can be a bare tab value (`#detail`) or a composed one where other
// components append their own `&`-separated segments (InvoiceLineDevices'
// `devices=<ids>` toggle state — see InvoiceLineDevices.tsx). The tab is NOT
// reliably the first segment: InvoiceLineDevices' own writer (writeOpenIds)
// composes its `devices=<ids>` segment onto whatever hash already exists, and
// on an issued invoice opened at the default tab the hash starts empty, so it
// produces `#devices=<id>` with no tab segment at all — first-segment parsing
// would misread `devices=<id>` as the tab and fall through to the default.
// Parse segment-AWARE instead of position-aware: the tab is whichever segment
// (in any position) matches a known tab value.
function tabInHash(hash: string): Tab | null {
  const match = hash.split('&').find((s) => TAB_LABELS.some((t) => t.value === s));
  return (match as Tab | undefined) ?? null;
}

/** Another id is another page: nothing typed, open or still under way passes to it. */
export default function InvoiceWorkspace({ id }: Props) {
  const { t } = useTranslation('billing');
  return (
    <UnsavedDraft key={id} question={t('invoiceWorkspace.unsavedConfirm')}>
      {(draft) => <InvoiceRecord id={id} draft={draft} />}
    </UnsavedDraft>
  );
}

function InvoiceRecord({ id, draft }: Props & { draft: DraftState }) {
  const { t } = useTranslation('billing');
  const stableT = useStableT(t); // #3632: effect-safe translator; JSX keeps `t`
  const [detail, setDetail] = useState<InvoiceDetailData | null>(null);
  useRecordPageContext(detail ? { kind: 'invoice', id: detail.invoice.id, orgId: detail.invoice.orgId, label: detail.invoice.invoiceNumber ?? t('invoiceWorkspace.draftTitle') } : null);
  const [status, setStatus] = useState<RecordStatus>('loading');
  // Null: the address names no tab, and the invoice's own state decides.
  const [hashTab, setHashTab] = useHashState<Tab | null>(null, tabInHash);
  // True while the editor has work genuinely in flight — the header Issue
  // buttons wait for quiescence so they can't race a blur-save.
  const [editorSavePending, setEditorSavePending] = useState(false);
  // Label of a field left dirty with nothing in flight (its save failed, or
  // never fired). Kept separate from editorSavePending because the two need
  // opposite handling: one is worth waiting for, the other never resolves.
  // Monotonic count of editor save FAILURES. A failed save can still produce
  // "quiescence" (a failed delete-flush restores its rows; a failed line
  // blur-save clears its in-flight key), so InvoiceActions must cancel a
  // queued Issue on failure — waiting for quiet alone would issue an invoice
  // that contradicts what the user last saw.
  const [saveFailureNonce, setSaveFailureNonce] = useState(0);
  const reportSaveFailure = useCallback(() => setSaveFailureNonce((n) => n + 1), []);
  // Cost/margin visibility is workspace state so the toggle can live in the
  // pinned header while the editor's margin panel consumes it (mirrors
  // QuoteWorkspace; the shared hook keeps the Detail tab's pill in sync).
  const [showMargin, toggleShowMargin] = useShowMargin();
  // Bridge between the editor's deferred deletions (undo grace window) and the
  // header's Issue: the editor registers a "flush now" hook, and InvoiceActions
  // calls it when Issue is clicked while edits are pending — so a held Issue
  // fires as soon as the deferred DELETE lands instead of waiting out the
  // remainder of the undo window (mirrors QuoteWorkspace's Send bridge).
  const pendingDeleteFlushRef = useRef<SendRemovals | null>(null);
  const pendingDeleteDropRef = useRef<DropRemovals | null>(null);
  const registerPendingDeleteFlush = useCallback((flush: SendRemovals | null, drop?: DropRemovals) => {
    pendingDeleteFlushRef.current = flush;
    pendingDeleteDropRef.current = drop ?? null;
  }, []);
  const flushEditorPendingDeletes = useCallback<SendRemovals>(async () => (await pendingDeleteFlushRef.current?.()) ?? true, []);
  const [removalsWaiting, setRemovalsWaiting] = useState(false);
  // A removal that still waits would be sent when the page closes, for a document that is gone.
  const documentDone = () => {
    pendingDeleteDropRef.current?.();
    draft.documentDone();
  };

  // Set when the invoice on screen could not be read again.
  const { stale, readingSaved, reads } = useStaleRead();
  const [retrying, setRetrying] = useState(false);
  // A `quiet` reload (after an inline edit) refetches without leaving the page,
  // so the editor stays mounted — a loading state would remount the form and
  // discard the user's in-progress local state and cursor position. Only the
  // initial load and its Retry replace the view.
  const fetchDetail = useCallback(async (quiet = false, done = false, afterSave = false) => {
    if (!id) { setStatus({ kind: 'error', message: stableT('invoiceWorkspace.errors.missingId'), retryable: false }); return; }
    const seq = reads.begin(done, afterSave);
    // A failed quiet reload leaves the page intact and says that it may be old.
    const failed = (failure: RecordStatus | null) => {
      if (quiet) reads.fail(seq);
      else if (failure) setStatus(failure);
    };
    try {
      if (!quiet) setStatus('loading');
      const res = await fetchWithAuth(`/invoices/${id}`);
      if (res.status === 401) return UNAUTHORIZED();
      if (!res.ok) { failed(loadErrorFromStatus(res.status, await res.json().catch(() => null))); return; }
      const body = (await res.json()) as { data?: InvoiceDetailData } | null;
      if (!body?.data?.invoice) { failed({ kind: 'error', retryable: true }); return; }
      // Of another invoice, or older than what is on the page.
      if (!reads.accept(seq)) return;
      setDetail(body.data);
      setStatus('ready');
    } catch (err) {
      failed(loadErrorFromThrown(err));
    }
  }, [id, stableT, reads]);

  const load = useCallback(() => fetchDetail(false), [fetchDetail]);
  const reload = useCallback<InvoiceReload>((outcome) => fetchDetail(true, outcome === 'done'), [fetchDetail]);
  // After an edit: Issue waits until its result is on the page, not only until it is saved.
  const reloadSaved = useCallback<InvoiceReload>((outcome) => fetchDetail(true, outcome === 'done', true), [fetchDetail]);
  // The Detail tab also reads without a change (the accounting sync): only 'done' is one.
  const reloadFromDetail = useCallback<InvoiceReload>((outcome) => (outcome === 'done' ? reloadSaved(outcome) : reload()), [reload, reloadSaved]);
  const retryReload = useCallback(async () => {
    setRetrying(true);
    try { await fetchDetail(true); } finally { setRetrying(false); }
  }, [fetchDetail]);

  useEffect(() => { void load(); }, [load]);

  // A removal that goes through reads the page again by itself. Where that read had failed
  // before, nothing is left to send, and this is the read.
  const showWithoutRemoved = async () => {
    if (await flushEditorPendingDeletes() && stale) await retryReload();
  };

  const isDraft = detail?.invoice.status === 'draft';

  const selectTab = useCallback((next: string) => {
    setHashTab(next as Tab);
    // Mirror InvoiceLineDevices' own writer (writeOpenIds): keep every segment
    // that ISN'T a known tab value (e.g. `devices=<ids>`) regardless of where
    // it sits — the tab segment may be absent entirely (see tabInHash above) —
    // and write the new tab first. Only replacing the whole hash, or assuming
    // the tab is positionally first, is what produced the composed-hash bugs
    // this guards against.
    const otherSegments = window.location.hash
      .replace(/^#/, '')
      .split('&')
      .filter((s) => s && !TAB_LABELS.some((t) => t.value === s));
    window.location.hash = [next, ...otherSegments].join('&');
  }, [setHashTab]);

  // The Editor only applies to drafts: no dead-end tab that just shows a "can't
  // edit" message. A stale #editor hash on an issued invoice falls back to Detail.
  const activeTab: Tab = hashTab === 'editor' && !isDraft ? 'detail' : hashTab ?? (isDraft ? 'editor' : 'detail');

  // Every field of an invoice stands on the Editor tab.
  const showRefused = () => {
    if (activeTab !== 'editor') selectTab('editor');
    draft.showRefused();
  };

  const titleOf = ({ invoice }: InvoiceDetailData) => invoice.invoiceNumber ?? t('invoiceWorkspace.draftTitle');
  const notices = (detail?.unappliedCount ?? 0) > 0 || stale ? (
    // In the panel, not in the pinned block: read once, they may scroll away.
    <div className="mb-4 space-y-3">
      {stale && (
        <ReadFailed
          variant="warning"
          testId="invoice-stale"
          message={stale === 'done' ? t('invoiceWorkspace.stale.done') : t('invoiceWorkspace.stale.unknown')}
          onRetry={() => retryReload()}
          retrying={retrying}
        />
      )}
      {(detail?.unappliedCount ?? 0) > 0 && (
        <div role="status" data-testid="autopay-unapplied-banner" className="rounded-lg border border-warning/40 bg-warning/10 p-4 text-warning-foreground dark:text-warning">
          {t('autopay.unapplied', { count: detail?.unappliedCount })}
        </div>
      )}
    </div>
  ) : null;

  return (
    <div data-testid={status === 'ready' ? 'invoice-workspace' : undefined}>
      <RecordPage<InvoiceDetailData>
        kind="invoice"
        id={id ?? ''}
        object={t('invoiceWorkspace.object')}
        home={{ href: '/billing/invoices', label: t('invoiceWorkspace.backToInvoices') }}
        copy={{ errorTitle: t('invoiceWorkspace.errors.loadFailed') }}
        testId="invoice-workspace"
        // Issue (the money-moment) and the tabs never need a scroll hunt.
        pinned
        record={detail}
        status={status}
        reload={(opts) => fetchDetail(opts?.silent)}
        breadcrumbs={(d) => [{ label: t('invoiceWorkspace.backLabel'), href: '/billing/invoices' }, { label: titleOf(d) }]}
        header={(d) => {
          const { invoice, source } = d;
          const issuedOnly = invoice.status === 'sent' && !invoice.sentAt;
          const hasSource = !!source && (source.contracts.length > 0 || !!source.quote?.quoteNumber);
          return {
            title: titleOf(d),
            heading: { compact: true },
            status: {
              ...STATUS_ROLES[invoice.status],
              label: issuedOnly ? t('invoice.status.issued') : t(/* i18n-dynamic */ `invoice.status.${invoice.status}`),
            },
            // An issued invoice says who it was billed to; a draft names that in the editor.
            scope: { orgId: isDraft ? null : invoice.orgId, orgName: invoice.billToName || undefined },
            facts: hasSource
              ? [
                  <p className="flex min-w-0 max-w-full flex-wrap gap-x-3 text-sm text-muted-foreground" data-testid="invoice-workspace-source">
                    {source?.contracts.map((c) => (
                      <EntityLink key={c.id} kind="contract" id={c.id} name={t('invoiceWorkspace.fromContract', { name: c.name })} tone="muted" />
                    ))}
                    {source?.quote?.quoteNumber && (
                      <EntityLink kind="quote" id={source.quote.id} name={t('agreements.contractPill.fromQuote', { number: source.quote.quoteNumber })} tone="muted" />
                    )}
                  </p>,
                ]
              : [],
            testIds: { scope: 'invoice-workspace-customer' },
            // `InvoiceActions` stays one piece: it holds an Issue back until the
            // editor's saves have landed, and draws why under its buttons. It is
            // here on every tab; the Detail tab leaves its copy out (actionsInHeader).
            actions: [],
            aside: (
              <>
                {isDraft && activeTab === 'editor' && (
                  <MarginToggle show={showMargin} onToggle={toggleShowMargin} testId="invoice-editor-toggle-internal" size="md" />
                )}
                <WispTalkButton kind="invoice" id={invoice.id} orgId={invoice.orgId} label={titleOf(d)} />
                <InvoiceActions
                  detail={d}
                  onChanged={reload}
                  onDocumentDone={documentDone}
                  variant="header"
                  savePending={editorSavePending || readingSaved}
                  unsavedFieldLabel={draft.refused?.name ?? null}
                  onShowUnsaved={showRefused}
                  saveFailureNonce={saveFailureNonce}
                  sendRemovals={flushEditorPendingDeletes}
                  stale={stale !== null}
                />
              </>
            ),
          };
        }}
        activeTab={activeTab}
        onTabChange={selectTab}
        tabIdPrefix="invoice-tab-"
        tabStripTestId="invoice-workspace-tabs"
        tabs={() => TAB_LABELS.filter(({ value }) => value !== 'editor' || isDraft).map(({ value, labelKey }) => ({
          id: value,
          label: t(/* i18n-dynamic */ labelKey),
          icon: null,
          // Unmounting it discarded a half-typed line the moment a tech flipped to
          // Preview "just to check", and would end the wait for its saves (savePending).
          keepMounted: value === 'editor',
          render: (d) => (
            <>
              {value === activeTab && notices}
              {value === 'editor' && (
                <InvoiceEditor
                  detail={d}
                  onChanged={() => void reloadSaved()}
                  onPendingEditsChange={setEditorSavePending}
                  onSaveFailure={reportSaveFailure}
                  onRegisterPendingDeleteFlush={registerPendingDeleteFlush}
                  onRemovalsWaitingChange={setRemovalsWaiting}
                  showMargin={showMargin}
                />
              )}
              {value === 'preview' && <InvoiceDocumentPreview detail={d} removalsWaiting={removalsWaiting} sendRemovals={flushEditorPendingDeletes} onShowWithoutRemoved={showWithoutRemoved} />}
              {/* Passed through so that its promise is the read's:
                  the accounting-sync watch can await the refetch it triggers and never
                  overlap two polls — see AccountingSyncCard. */}
              {value === 'detail' && <InvoiceDetail detail={d} onChanged={reloadFromDetail} actionsInHeader stale={stale !== null} />}
            </>
          ),
        }))}
      />
    </div>
  );
}
