import { useRecordPageContext } from '@/hooks/useRecordPageContext';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import '../../../lib/i18n';
import { fetchWithAuth } from '../../../stores/auth';
import { navigateTo } from '@/lib/navigation';
import ReadFailed from '../../shared/ReadFailed';
import { DocumentWorkspace, type DocumentTab } from '../shared/DocumentWorkspace';
import { StatusPill } from '../shared/StatusPill';
import QuoteEditor from './QuoteEditor';
import QuoteDetail from './QuoteDetail';
import QuoteDocumentPreview from './QuoteDocument';
import QuoteActions, { QuoteSendOutcomeBanners } from './QuoteActions';
import { QuoteCustomerSwitcher, QuoteHeaderMeta } from './QuoteHeaderMeta';
import { MarginToggle } from '../billingUi';
import { useShowInternalMargin } from './quoteEditorShared';
import { useOrgStore } from '../../../stores/orgStore';
import { STATUS_ROLES, type QuoteDetail as QuoteDetailData, resolveQuoteOrgName } from './quoteTypes';
import { useStableT } from '@/lib/i18n/useStableT';
import { usePageItemName } from '../../layout/usePageItemName';
import WispTalkButton from '@/components/wisp/WispTalkButton';

const UNAUTHORIZED = () => void navigateTo('/login', { replace: true });

type Tab = 'editor' | 'preview' | 'detail';

const TAB_LABELS: { value: Tab; labelKey: string }[] = [
  { value: 'editor', labelKey: 'quotes.workspace.tabs.editor' },
  { value: 'preview', labelKey: 'quotes.workspace.tabs.preview' },
  { value: 'detail', labelKey: 'quotes.workspace.tabs.detail' },
];

interface Props {
  id?: string;
}

function readTab(isDraft: boolean): Tab {
  if (typeof window === 'undefined') return isDraft ? 'editor' : 'detail';
  const raw = window.location.hash.replace(/^#/, '');
  if (TAB_LABELS.some((t) => t.value === raw)) return raw as Tab;
  return isDraft ? 'editor' : 'detail';
}

export default function QuoteWorkspace({ id }: Props) {
  const { t } = useTranslation('billing');
  const stableT = useStableT(t); // #3632: effect-safe translator; JSX keeps `t`
  const organizations = useOrgStore((s) => s.organizations);
  const [detail, setDetail] = useState<QuoteDetailData | null>(null);
  usePageItemName(detail ? [detail.quote.quoteNumber, detail.quote.title?.trim()].filter(Boolean).join(' ') : undefined);
  useRecordPageContext(detail ? { kind: 'quote', id: detail.quote.id, orgId: detail.quote.orgId, label: detail.quote.quoteNumber ?? (detail.quote.title?.trim() || t('quotes.workspace.draftTitle')) } : null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string>();
  const [tab, setTab] = useState<Tab>('editor');
  // True while the editor has an in-flight save or a dirty rail field — the
  // header Send button waits for quiescence so it can't race a blur-save.
  const [editorSavePending, setEditorSavePending] = useState(false);
  // The header's editable title and the customer switcher (drafts) each report
  // their own pending state; Send waits for ALL surfaces to be quiescent.
  const [titleSavePending, setTitleSavePending] = useState(false);
  const [customerSavePending, setCustomerSavePending] = useState(false);
  // Monotonic count of editor save FAILURES, and the label of a field left
  // dirty by one. A failed save still produces "quiescence", so Send needs both
  // to tell "on its way" from "gave up" (mirrors InvoiceWorkspace).
  const [saveFailureNonce, setSaveFailureNonce] = useState(0);
  const reportSaveFailure = useCallback(() => setSaveFailureNonce((n) => n + 1), []);
  const [editorUnsavedField, setEditorUnsavedField] = useState<string | null>(null);
  const [titleUnsavedField, setTitleUnsavedField] = useState<string | null>(null);
  // Cost/margin visibility is workspace state so the toggle can live in the
  // pinned header (next to Send) while the editor's internal surfaces consume it.
  const [showInternal, toggleShowInternal] = useShowInternalMargin();
  // Bridge between the editor's deferred deletions (undo grace window) and the
  // header's Send: the editor registers a "flush now" hook, and QuoteActions
  // calls it when Send is clicked while edits are pending — so a held Send
  // fires as soon as the deferred DELETE lands instead of waiting out the
  // remainder of the undo window.
  const pendingDeleteFlushRef = useRef<(() => void) | null>(null);
  const registerPendingDeleteFlush = useCallback((flush: (() => void) | null) => {
    pendingDeleteFlushRef.current = flush;
  }, []);
  const flushEditorPendingDeletes = useCallback(() => {
    pendingDeleteFlushRef.current?.();
  }, []);

  // Monotonic request/apply sequence. Quiet reloads overlap routinely — a slow
  // multi-megabyte image upload finishes while an earlier edit's refetch is
  // still open — and without this the OLDER response can resolve last and
  // re-render the editor from pre-mutation data, hiding a block that was just
  // created (#3519). Only a response at least as new as the last applied one
  // may call setDetail. A failed read older than the applied one says nothing
  // about the page; an answer older than the last failed read cannot declare
  // the page fresh.
  const fetchSeq = useRef(0);
  const appliedSeq = useRef(0);
  const failedSeq = useRef(0);
  // Set when the quote on screen could not be read again. 'done' = an action
  // that succeeded asked for the read, so the notice can say it went through.
  const [stale, setStale] = useState<'done' | 'unknown' | null>(null);
  const [retrying, setRetrying] = useState(false);

  // A `quiet` reload (after an inline edit) refetches without flipping `loading`,
  // so the editor stays mounted — a full-page loading state would remount the
  // form and discard the user's in-progress local state and cursor position.
  // Only the initial load shows the skeleton / replaces the view on error.
  //
  // Returns whether the view now reflects fresh server data — with one
  // deliberate exception, the 401 branch, which reports success because the
  // redirect it fires makes staleness moot (see below). Callers rely on this:
  // an inline mutation whose only success signal is "the result appears"
  // (an added block, a repriced line) has no signal at all when the reload
  // fails, and MUST say so instead of leaving the user staring at a stale
  // canvas. The page itself says that it may be old (`stale`); what was promised
  // about one particular mutation stays the caller's to report.
  const fetchDetail = useCallback(async (quiet = false, done = false): Promise<boolean> => {
    if (!id) { setError(stableT('quotes.workspace.errors.missingId')); setLoading(false); return false; }
    const seq = ++fetchSeq.current;
    const notRead = () => {
      if (!quiet || seq < appliedSeq.current) return;
      failedSeq.current = Math.max(failedSeq.current, seq);
      setStale((cur) => (done || cur === 'done' ? 'done' : 'unknown'));
    };
    try {
      if (!quiet) setLoading(true);
      setError(undefined);
      const res = await fetchWithAuth(`/quotes/${id}`);
      // The redirect to /login IS the feedback for an expired session (same
      // contract runAction follows), so this counts as handled, not as a stale
      // view the caller should warn about on top of a navigation.
      if (res.status === 401) { UNAUTHORIZED(); return true; }
      if (res.status === 404) { if (!quiet) setError(stableT('quotes.workspace.errors.notFound')); notRead(); return false; }
      if (!res.ok) throw new Error(stableT('quotes.workspace.errors.loadFailed'));
      const body = (await res.json()) as { data?: QuoteDetailData } | null;
      if (!body?.data?.quote) throw new Error(stableT('quotes.workspace.errors.loadFailed'));
      // Superseded by a newer refetch that already landed: dropping this stale
      // payload is the correct outcome, and the view IS fresh — the newer
      // response made it so — so report success rather than a false alarm.
      if (seq < appliedSeq.current) return true;
      appliedSeq.current = seq;
      setDetail(body.data);
      if (seq > failedSeq.current) setStale(null);
      return true;
    } catch (err) {
      // A failed quiet reload leaves the editor intact and mounted; the caller
      // decides whether to say more than that the page may be old.
      notRead();
      if (!quiet) setError(err instanceof Error ? err.message : stableT('quotes.workspace.errors.loadFailed'));
      return false;
    } finally {
      if (!quiet) setLoading(false);
    }
  }, [id, stableT]);

  const load = useCallback(() => fetchDetail(false), [fetchDetail]);
  const reload = useCallback((outcome?: 'done') => fetchDetail(true, outcome === 'done'), [fetchDetail]);
  const reloadAfterChange = useCallback(() => { void reload('done'); }, [reload]);
  const retryReload = useCallback(async () => {
    setRetrying(true);
    try { await fetchDetail(true); } finally { setRetrying(false); }
  }, [fetchDetail]);

  useEffect(() => { void load(); }, [load]);

  // Initialise the active tab from the hash once we know whether it's a draft.
  const isDraft = detail?.quote.status === 'draft';
  useEffect(() => {
    if (!detail) return;
    setTab(readTab(detail.quote.status === 'draft'));
  }, [detail]);

  // React to back/forward hash changes.
  useEffect(() => {
    const onHash = () => setTab(readTab(detail?.quote.status === 'draft'));
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, [detail]);

  const selectTab = useCallback((next: string) => {
    setTab(next as Tab);
    if (typeof window !== 'undefined') window.location.hash = `#${next}`;
  }, []);

  if (loading) {
    // Skeleton, not a spinner: sketches the workspace shape (back link, title
    // row + actions, tabs, canvas + rail) so the load reads as the page
    // assembling rather than a blank wait. aria-busy + the sr-only status give
    // AT users the same signal.
    return (
      <div aria-busy="true" data-testid="quote-workspace-loading">
        <span role="status" className="sr-only">{t('quotes.workspace.loading')}</span>
        <div className="animate-pulse" aria-hidden="true">
          <div className="h-3 w-16 rounded bg-muted" />
          <div className="mt-2 flex items-center justify-between gap-3">
            <div className="h-7 w-72 max-w-[50%] rounded bg-muted" />
            <div className="flex gap-2">
              <div className="h-9 w-28 rounded-md bg-muted" />
              <div className="h-9 w-28 rounded-md bg-muted" />
            </div>
          </div>
          <div className="mt-5 flex gap-4 border-b pb-2">
            <div className="h-4 w-14 rounded bg-muted" />
            <div className="h-4 w-14 rounded bg-muted" />
            <div className="h-4 w-14 rounded bg-muted" />
          </div>
          <div className="mt-6 flex gap-6">
            <div className="min-w-0 flex-1 space-y-4">
              <div className="h-40 rounded-lg border bg-muted/40" />
              <div className="h-40 rounded-lg border bg-muted/40" />
            </div>
            <div className="hidden w-72 shrink-0 space-y-4 lg:block">
              <div className="h-56 rounded-lg border bg-muted/40" />
              <div className="h-24 rounded-lg border bg-muted/40" />
            </div>
          </div>
        </div>
      </div>
    );
  }

  if (error || !detail) {
    return (
      <div className="rounded-lg border border-destructive/40 bg-destructive/10 p-6 text-center text-sm text-destructive" data-testid="quote-workspace-error">
        {error ?? t('quotes.workspace.errors.unavailable')}
        <div>
          <a href="/billing/quotes" className="mt-3 inline-block rounded-md border px-3 py-1.5 text-xs font-medium hover:bg-muted">
            {t('quotes.workspace.backToQuotes')}
          </a>
        </div>
      </div>
    );
  }

  // The Editor only applies to drafts, so it's hidden once a quote is issued —
  // no dead-end tab that just shows a "can't edit" message. A stale #editor hash
  // on a non-draft falls back to Detail.
  const tabs: DocumentTab[] = TAB_LABELS.map((tabDef) => ({
    id: tabDef.value,
    label: t(/* i18n-dynamic */ tabDef.labelKey),
    hidden: tabDef.value === 'editor' && !isDraft,
  }));
  const activeTab: Tab = tabs.some((t) => t.id === tab && !t.hidden) ? tab : 'detail';

  // Status was previously visible only on the Preview/Details tabs — a tech
  // sitting in the Editor (the default landing tab for a draft) had no cue at
  // all. Reuses the same StatusPill + STATUS_ROLES vocabulary as
  // QuotesPage/QuoteDetail/QuoteDocument; display only, no new writes.
  const statusRoles = STATUS_ROLES[detail.quote.status];
  const statusPill = (
    <StatusPill
      role={statusRoles.role}
      label={t(/* i18n-dynamic */ `quotes.status.${detail.quote.status}`)}
      className={statusRoles.className ? `${statusRoles.className} shrink-0` : 'shrink-0'}
      testId="quote-workspace-status"
    />
  );

  return (
    <DocumentWorkspace
      idPrefix="quote"
      backHref="/billing/quotes"
      backLabel={t('quotes.workspace.backLabel')}
      title={detail.quote.title?.trim() || detail.quote.quoteNumber || t('quotes.workspace.draftTitle')}
      // Drafts get the editable title in place of the static h1, with the
      // customer switcher on its own meta line below — inline next to the title
      // it squeezed the h1 and floated mis-aligned against the status pill.
      titleSlot={isDraft ? <QuoteHeaderMeta detail={detail} onChanged={reloadAfterChange} onPendingChange={setTitleSavePending} onUnsavedChange={setTitleUnsavedField} onSaveFailure={reportSaveFailure} /> : undefined}
      metaSlot={isDraft ? <QuoteCustomerSwitcher detail={detail} onChanged={(outcome) => void reload(outcome)} onPendingChange={setCustomerSavePending} /> : undefined}
      statusPill={statusPill}
      // Primary actions live in the header so Send (the money-moment) and Download
      // are reachable from any tab, not buried inside the Detail tab. The
      // cost/margin toggle joins them while the Editor tab is up, so the
      // "no margin on screen" control is available without scrolling.
      actions={
        <>
          {isDraft && activeTab === 'editor' && (
            <MarginToggle show={showInternal} onToggle={toggleShowInternal} testId="quote-editor-toggle-internal" size="md" />
          )}
          <WispTalkButton kind="quote" id={detail.quote.id} orgId={detail.quote.orgId} label={detail.quote.quoteNumber ?? (detail.quote.title?.trim() || t('quotes.workspace.draftTitle'))} />
          <QuoteActions detail={detail} onChanged={reload} variant="header" savePending={editorSavePending || titleSavePending || customerSavePending} unsavedFieldLabel={editorUnsavedField ?? titleUnsavedField} saveFailureNonce={saveFailureNonce} onSendWhilePending={flushEditorPendingDeletes} />
        </>
      }
      tabs={tabs}
      activeTab={activeTab}
      onTabChange={selectTab}
    >
      {stale && (
        <div className="mb-4">
          <ReadFailed
            variant="warning"
            testId="quote-stale"
            message={t(stale === 'done' ? 'quotes.workspace.stale.done' : 'quotes.workspace.stale.unknown')}
            onRetry={() => retryReload()}
            retrying={retrying}
          />
        </div>
      )}
      {/* Send-outcome banner on the non-detail tabs: drafts open on the
          Editor tab, so a failed scheduled send surfaced only inside
          QuoteDetail would be invisible on the default path. The detail tab
          renders its own copy (QuoteDetail is also used standalone). */}
      {activeTab !== 'detail' && (
        <div className="mb-4">
          <QuoteSendOutcomeBanners
            quote={detail.quote}
            orgName={resolveQuoteOrgName(detail.quote, organizations)}
          />
        </div>
      )}
      {/* A revision draft looks exactly like any other draft in the editor, and
          the consequence of sending it — the original is retired and the link
          the customer already has stops working — is invisible until the send
          dialog. Drafts open on the Editor tab, so this rides above every tab
          rather than living in QuoteDetail. */}
      {detail.revisionOf && detail.quote.status === 'draft' && (
        <div
          className="mb-4 rounded-md border border-amber-500/40 bg-amber-500/10 p-3 text-sm"
          data-testid="quote-workspace-revision-banner"
        >
          {t('quotes.workspace.revisionBanner', { number: detail.revisionOf.quoteNumber ?? '' })}
        </div>
      )}
      {/* The editor stays MOUNTED across tab switches (hidden, not unmounted):
          unmounting discarded any half-typed add-line/add-section input the
          moment a tech flipped to Preview "just to check" — brutal mid-flow
          data loss. Hidden-but-mounted also keeps the savePending gate live
          while previewing. */}
      {isDraft && (
        <div className={activeTab === 'editor' ? '' : 'hidden'}>
          {/* `reload` is passed unwrapped so the editor can await it and learn
              whether the canvas actually caught up — see QuoteEditorProps.onChanged. */}
          <QuoteEditor detail={detail} onChanged={reload} onPendingEditsChange={setEditorSavePending} onSaveFailure={reportSaveFailure} onUnsavedEditsChange={setEditorUnsavedField} onRegisterPendingDeleteFlush={registerPendingDeleteFlush} showInternal={showInternal} onToggleInternal={toggleShowInternal} />
        </div>
      )}
      {activeTab === 'preview' && (
        <QuoteDocumentPreview detail={detail} />
      )}
      {activeTab === 'detail' && (
        <QuoteDetail detail={detail} onChanged={reloadAfterChange} actionsInHeader />
      )}
    </DocumentWorkspace>
  );
}
