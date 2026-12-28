import { useRecordPageContext } from '@/hooks/useRecordPageContext';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import '../../lib/i18n';
import { fetchWithAuth } from '../../stores/auth';
import { navigateTo } from '@/lib/navigation';
import { DocumentWorkspace, type DocumentTab } from './shared/DocumentWorkspace';
import { StatusPill } from './shared/StatusPill';
import { EntityLink } from '../shared/EntityLink';
import AccessDenied from '../shared/AccessDenied';
import ReadFailed from '../shared/ReadFailed';
import { MarginToggle, useShowMargin } from './billingUi';
import InvoiceEditor from './InvoiceEditor';
import InvoiceDetail from './InvoiceDetail';
import InvoiceDocumentPreview from './InvoiceDocument';
import InvoiceActions from './InvoiceActions';
import { useStaleRead } from './shared/useStaleRead';
import { type InvoiceDetail as InvoiceDetailData, type InvoiceReload, STATUS_ROLES } from './invoiceTypes';
import { useStableT } from '@/lib/i18n/useStableT';
import { usePageItemName } from '../layout/usePageItemName';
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
function readTab(isDraft: boolean): Tab {
  if (typeof window === 'undefined') return isDraft ? 'editor' : 'detail';
  const segments = window.location.hash.replace(/^#/, '').split('&');
  const match = segments.find((s) => TAB_LABELS.some((t) => t.value === s));
  if (match) return match as Tab;
  return isDraft ? 'editor' : 'detail';
}

export default function InvoiceWorkspace({ id }: Props) {
  const { t } = useTranslation('billing');
  const stableT = useStableT(t); // #3632: effect-safe translator; JSX keeps `t`
  const [detail, setDetail] = useState<InvoiceDetailData | null>(null);
  usePageItemName(detail?.invoice.invoiceNumber);
  useRecordPageContext(detail ? { kind: 'invoice', id: detail.invoice.id, orgId: detail.invoice.orgId, label: detail.invoice.invoiceNumber ?? t('invoiceWorkspace.draftTitle') } : null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string>();
  const [tab, setTab] = useState<Tab>('editor');
  // True while the editor has work genuinely in flight — the header Issue
  // buttons wait for quiescence so they can't race a blur-save.
  const [editorSavePending, setEditorSavePending] = useState(false);
  // Label of a field left dirty with nothing in flight (its save failed, or
  // never fired). Kept separate from editorSavePending because the two need
  // opposite handling: one is worth waiting for, the other never resolves.
  const [editorUnsavedField, setEditorUnsavedField] = useState<string | null>(null);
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
  const pendingDeleteFlushRef = useRef<(() => void) | null>(null);
  const registerPendingDeleteFlush = useCallback((flush: (() => void) | null) => {
    pendingDeleteFlushRef.current = flush;
  }, []);
  const flushEditorPendingDeletes = useCallback(() => {
    pendingDeleteFlushRef.current?.();
  }, []);

  const [denied, setDenied] = useState(false);
  // Set when the invoice on screen could not be read again.
  const { stale, reads } = useStaleRead();
  const [retrying, setRetrying] = useState(false);
  // A `quiet` reload (after an inline edit) refetches without flipping `loading`,
  // so the editor stays mounted — a full-page spinner would remount the form and
  // discard the user's in-progress local state and cursor position. Only the
  // initial load shows the spinner / replaces the view on error.
  const fetchDetail = useCallback(async (quiet = false, done = false) => {
    if (!id) { setError(stableT('invoiceWorkspace.errors.missingId')); setLoading(false); return; }
    const seq = reads.begin(done);
    const notRead = () => { if (quiet) reads.fail(seq); };
    try {
      if (!quiet) setLoading(true);
      setError(undefined);
      setDenied(false);
      const res = await fetchWithAuth(`/invoices/${id}`);
      if (res.status === 401) return UNAUTHORIZED();
      if (res.status === 403) { if (!quiet) setDenied(true); notRead(); return; }
      if (res.status === 404) { if (!quiet) setError(stableT('invoiceWorkspace.errors.notFound')); notRead(); return; }
      if (!res.ok) throw new Error(stableT('invoiceWorkspace.errors.loadFailed'));
      const body = (await res.json()) as { data?: InvoiceDetailData } | null;
      if (!body?.data?.invoice) throw new Error(stableT('invoiceWorkspace.errors.loadFailed'));
      if (!reads.accept(seq)) return;
      setDetail(body.data);
    } catch (err) {
      // A failed quiet reload leaves the page intact and says that it may be old.
      notRead();
      if (!quiet) setError(err instanceof Error ? err.message : stableT('invoiceWorkspace.errors.loadFailed'));
    } finally {
      if (!quiet) setLoading(false);
    }
  }, [id, stableT, reads]);

  const load = useCallback(() => fetchDetail(false), [fetchDetail]);
  const reload = useCallback<InvoiceReload>((outcome) => fetchDetail(true, outcome === 'done'), [fetchDetail]);
  const retryReload = useCallback(async () => {
    setRetrying(true);
    try { await fetchDetail(true); } finally { setRetrying(false); }
  }, [fetchDetail]);

  useEffect(() => { void load(); }, [load]);

  // Initialise the active tab from the hash once we know whether it's a draft.
  const isDraft = detail?.invoice.status === 'draft';
  useEffect(() => {
    if (!detail) return;
    setTab(readTab(detail.invoice.status === 'draft'));
  }, [detail]);

  // React to back/forward hash changes.
  useEffect(() => {
    const onHash = () => setTab(readTab(detail?.invoice.status === 'draft'));
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, [detail]);

  const selectTab = useCallback((next: string) => {
    setTab(next as Tab);
    if (typeof window === 'undefined') return;
    // Mirror InvoiceLineDevices' own writer (writeOpenIds): keep every segment
    // that ISN'T a known tab value (e.g. `devices=<ids>`) regardless of where
    // it sits — the tab segment may be absent entirely (see readTab above) —
    // and write the new tab first. Only replacing the whole hash, or assuming
    // the tab is positionally first, is what produced the composed-hash bugs
    // this guards against.
    const otherSegments = window.location.hash
      .replace(/^#/, '')
      .split('&')
      .filter((s) => s && !TAB_LABELS.some((t) => t.value === s));
    window.location.hash = [next, ...otherSegments].join('&');
  }, []);

  if (loading) {
    return (
      <div className="flex items-center justify-center py-16" data-testid="invoice-workspace-loading">
        <div className="h-8 w-8 animate-spin rounded-full border-4 border-primary border-t-transparent" />
      </div>
    );
  }

  // A 403 is a permission state, not a transient failure — no error card / retry.
  if (denied) return <AccessDenied testId="invoice-workspace-denied" />;

  if (error || !detail) {
    return (
      <div className="rounded-lg border border-destructive/40 bg-destructive/10 p-6 text-center text-sm text-destructive" data-testid="invoice-workspace-error">
        {error ?? t('invoiceWorkspace.errors.unavailable')}
        <div>
          <a href="/billing/invoices" className="mt-3 inline-block rounded-md border px-3 py-1.5 text-xs font-medium hover:bg-muted">
            {t('invoiceWorkspace.backToInvoices')}
          </a>
        </div>
      </div>
    );
  }

  // The Editor only applies to drafts, so it's hidden once an invoice is issued —
  // no dead-end tab that just shows a "can't edit" message. A stale #editor hash
  // on a non-draft falls back to Detail.
  const tabs: DocumentTab[] = TAB_LABELS.map((tabDef) => ({
    id: tabDef.value,
    label: t(/* i18n-dynamic */ tabDef.labelKey),
    hidden: tabDef.value === 'editor' && !isDraft,
  }));
  const activeTab: Tab = tabs.some((t) => t.id === tab && !t.hidden) ? tab : 'detail';

  const roles = STATUS_ROLES[detail.invoice.status];
  const invoiceStatusLabel = detail.invoice.status === 'sent' && !detail.invoice.sentAt
    ? t('invoice.status.issued')
    : t(/* i18n-dynamic */ `invoice.status.${detail.invoice.status}`);
  const statusPill = (
    <StatusPill
      role={roles.role}
      label={invoiceStatusLabel}
      className={roles.className ? `${roles.className} shrink-0` : 'shrink-0'}
      testId="invoice-workspace-status"
    />
  );

  const showCustomer = !isDraft && !!detail.invoice.billToName;
  const { source } = detail;
  const hasSource = !!source && (source.contracts.length > 0 || !!source.quote?.quoteNumber);

  return (
    <DocumentWorkspace
      idPrefix="invoice"
      backHref="/billing/invoices"
      backLabel={t('invoiceWorkspace.backLabel')}
      title={detail.invoice.invoiceNumber ?? t('invoiceWorkspace.draftTitle')}
      statusPill={statusPill}
      // A draft names its customer in the editor; an issued invoice names it here.
      metaSlot={showCustomer || hasSource ? (
        <>
          {showCustomer && (
            <p className="min-w-0 max-w-full text-sm text-muted-foreground" data-testid="invoice-workspace-customer">
              <EntityLink kind="org" id={detail.invoice.orgId} name={detail.invoice.billToName!} tone="muted" />
            </p>
          )}
          {hasSource && (
            <p className="flex min-w-0 max-w-full flex-wrap gap-x-3 text-sm text-muted-foreground" data-testid="invoice-workspace-source">
              {source?.contracts.map((c) => (
                <EntityLink key={c.id} kind="contract" id={c.id} name={t('invoiceWorkspace.fromContract', { name: c.name })} tone="muted" />
              ))}
              {source?.quote?.quoteNumber && (
                <EntityLink kind="quote" id={source.quote.id} name={t('agreements.contractPill.fromQuote', { number: source.quote.quoteNumber })} tone="muted" />
              )}
            </p>
          )}
        </>
      ) : undefined}
      // Primary actions live in the header so Issue / Issue & Send (the
      // money-moment) and Download are reachable from any tab, not buried inside
      // the Editor tab. The Detail tab suppresses its rail copy (actionsInHeader)
      // so the two never render at once.
      // The cost/margin toggle joins the header actions while the Editor tab is
      // up, so the "no margin on screen" control is available without scrolling
      // (same placement + testid grammar as QuoteWorkspace).
      actions={
        <>
          {isDraft && activeTab === 'editor' && (
            <MarginToggle show={showMargin} onToggle={toggleShowMargin} testId="invoice-editor-toggle-internal" size="md" />
          )}
          <WispTalkButton kind="invoice" id={detail.invoice.id} orgId={detail.invoice.orgId} label={detail.invoice.invoiceNumber ?? t('invoiceWorkspace.draftTitle')} />
          <InvoiceActions
            detail={detail}
            onChanged={reload}
            variant="header"
            savePending={editorSavePending}
            unsavedFieldLabel={editorUnsavedField}
            saveFailureNonce={saveFailureNonce}
            onIssueWhilePending={flushEditorPendingDeletes}
            stale={stale !== null}
          />
        </>
      }
      tabs={tabs}
      activeTab={activeTab}
      onTabChange={selectTab}
    >
      {stale && (
        <ReadFailed
          variant="warning"
          testId="invoice-stale"
          message={stale === 'done' ? t('invoiceWorkspace.stale.done') : t('invoiceWorkspace.stale.unknown')}
          onRetry={() => retryReload()}
          retrying={retrying}
        />
      )}
      {(detail.unappliedCount ?? 0) > 0 && <div role="status" data-testid="autopay-unapplied-banner" className="rounded-lg border border-amber-400 bg-amber-50 p-4 text-amber-950">{t('autopay.unapplied', { count: detail.unappliedCount })}</div>}
      {/* The editor stays MOUNTED across tab switches (hidden, not unmounted):
          unmounting discarded any half-typed add-line input the moment a tech
          flipped to Preview "just to check" — brutal mid-flow data loss.
          Hidden-but-mounted also keeps the savePending gate live while
          previewing (mirrors QuoteWorkspace). */}
      {isDraft && (
        <div className={activeTab === 'editor' ? '' : 'hidden'}>
          <InvoiceEditor
            detail={detail}
            onChanged={() => void reload()}
            onPendingEditsChange={setEditorSavePending}
            onUnsavedEditsChange={setEditorUnsavedField}
            onSaveFailure={reportSaveFailure}
            onRegisterPendingDeleteFlush={registerPendingDeleteFlush}
            showMargin={showMargin}
          />
        </div>
      )}
      {activeTab === 'preview' && (
        <InvoiceDocumentPreview detail={detail} />
      )}
      {/* `reload` is passed through unwrapped (not `() => void reload()`) so
          the accounting-sync watch can await the refetch it triggers and never
          overlap two polls — see AccountingSyncCard. */}
      {activeTab === 'detail' && (
        <InvoiceDetail detail={detail} onChanged={reload} actionsInHeader stale={stale !== null} />
      )}
    </DocumentWorkspace>
  );
}
