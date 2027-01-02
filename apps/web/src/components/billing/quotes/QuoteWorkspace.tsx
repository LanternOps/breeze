import { useRecordPageContext } from '@/hooks/useRecordPageContext';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import '../../../lib/i18n';
import { fetchWithAuth } from '../../../stores/auth';
import { navigateTo } from '@/lib/navigation';
import ReadFailed from '../../shared/ReadFailed';
import { RecordPage, type RecordStatus } from '../../shared/record';
import { loadErrorFromStatus, loadErrorFromThrown } from '../../shared/states/loadError';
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
import { usePermissions } from '@/lib/permissions';
import { UnsavedDraft, type DraftState } from '../shared/draftWork';
import { betterAhead, serverAhead, type ServerAhead } from '../shared/serverAhead';
import { useStaleRead } from '../shared/useStaleRead';
import type { DropRemovals, SendRemovals } from '../shared/pendingRemovals';
import { useHashState } from '@/lib/useHashState';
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

const tabInHash = (hash: string): Tab | null => TAB_LABELS.find(({ value }) => value === hash)?.value ?? null;

/** Another id is another page: nothing typed, open or still under way passes to it. */
export default function QuoteWorkspace({ id }: Props) {
  const { t } = useTranslation('billing');
  return (
    <UnsavedDraft key={id} question={t('quotes.workspace.unsavedConfirm')}>
      {(draft) => <QuoteRecord id={id} draft={draft} />}
    </UnsavedDraft>
  );
}

function QuoteRecord({ id, draft }: Props & { draft: DraftState }) {
  const { t } = useTranslation('billing');
  const stableT = useStableT(t); // #3632: effect-safe translator; JSX keeps `t`
  const organizations = useOrgStore((s) => s.organizations);
  const { can } = usePermissions();
  const [detail, setDetail] = useState<QuoteDetailData | null>(null);
  useRecordPageContext(detail ? { kind: 'quote', id: detail.quote.id, orgId: detail.quote.orgId, label: detail.quote.quoteNumber ?? (detail.quote.title?.trim() || t('quotes.workspace.draftTitle')) } : null);
  const [status, setStatus] = useState<RecordStatus>('loading');
  // Null: the address names no tab, and the quote's own state decides.
  const [hashTab, setHashTab] = useHashState<Tab | null>(null, tabInHash);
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
  // Cost/margin visibility is workspace state so the toggle can live in the
  // pinned header (next to Send) while the editor's internal surfaces consume it.
  const [showInternal, toggleShowInternal] = useShowInternalMargin();
  // Bridge between the editor's deferred deletions (undo grace window) and the
  // header's Send: the editor registers a "flush now" hook, and QuoteActions
  // calls it when Send is clicked while edits are pending — so a held Send
  // fires as soon as the deferred DELETE lands instead of waiting out the
  // remainder of the undo window.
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

  // Monotonic request/apply sequence. Quiet reloads overlap routinely — a slow
  // multi-megabyte image upload finishes while an earlier edit's refetch is
  // still open — and without this the OLDER response can resolve last and
  // re-render the editor from pre-mutation data, hiding a block that was just
  // created (#3519). Only a response at least as new as the last applied one
  // may call setDetail (see useStaleRead).
  const { stale, readingSaved, reads } = useStaleRead();
  const [retrying, setRetrying] = useState(false);
  // The moment of a scheduled send is the server's; the clock here can be wrong by minutes.
  const [server, setServer] = useState<ServerAhead>({ ahead: null, doubted: null });

  // A `quiet` reload (after an inline edit) refetches without leaving the page,
  // so the editor stays mounted — a loading state would remount the form and
  // discard the user's in-progress local state and cursor position. Only the
  // initial load and its Retry replace the view.
  //
  // Returns whether the view now reflects fresh server data — with one
  // deliberate exception, the 401 branch, which reports success because the
  // redirect it fires makes staleness moot (see below). Callers rely on this:
  // an inline mutation whose only success signal is "the result appears"
  // (an added block, a repriced line) has no signal at all when the reload
  // fails, and MUST say so instead of leaving the user staring at a stale
  // canvas. The page itself says that it may be old (`stale`); what was promised
  // about one particular mutation stays the caller's to report.
  const fetchDetail = useCallback(async (quiet = false, done = false, afterSave = false): Promise<boolean> => {
    if (!id) { setStatus({ kind: 'error', message: stableT('quotes.workspace.errors.missingId'), retryable: false }); return false; }
    const seq = reads.begin(done, afterSave);
    // A failed quiet reload leaves the editor intact and mounted; the caller
    // decides whether to say more than that the page may be old.
    const failed = (failure: RecordStatus | null): false => {
      if (quiet) reads.fail(seq);
      else if (failure) setStatus(failure);
      return false;
    };
    try {
      if (!quiet) setStatus('loading');
      const askedAt = performance.now();
      const res = await fetchWithAuth(`/quotes/${id}`);
      // Now, and not after the body, which has its own way.
      const ahead = serverAhead(res);
      const tookMs = performance.now() - askedAt;
      // The redirect to /login IS the feedback for an expired session (same
      // contract runAction follows), so this counts as handled, not as a stale
      // view the caller should warn about on top of a navigation.
      if (res.status === 401) { UNAUTHORIZED(); return true; }
      if (!res.ok) return failed(loadErrorFromStatus(res.status, await res.json().catch(() => null)));
      const body = (await res.json()) as { data?: QuoteDetailData } | null;
      if (!body?.data?.quote) return failed({ kind: 'error', retryable: true });
      // Superseded by a newer refetch that already landed:
      // dropping this payload is the correct outcome, and the view IS fresh — the
      // newer response made it so — so report success rather than a false alarm.
      if (!reads.accept(seq)) return true;
      setServer((known) => betterAhead(known, ahead, tookMs));
      setDetail(body.data);
      setStatus('ready');
      return true;
    } catch (err) {
      return failed(loadErrorFromThrown(err));
    }
  }, [id, stableT, reads]);

  const load = useCallback(() => fetchDetail(false), [fetchDetail]);
  const reload = useCallback((outcome?: 'done') => fetchDetail(true, outcome === 'done'), [fetchDetail]);
  // After an edit: Send waits until its result is on the page, not only until it is saved.
  const reloadSaved = useCallback(() => fetchDetail(true, false, true), [fetchDetail]);
  const reloadAfterChange = useCallback(() => { void fetchDetail(true, true, true); }, [fetchDetail]);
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

  const isDraft = detail?.quote.status === 'draft';
  // The header's title field and customer switcher; PATCH /quotes/:id asks for the same.
  const canEditHeader = isDraft && can('quotes', 'write');
  const selectTab = useCallback((next: string) => {
    setHashTab(next as Tab);
    window.location.hash = `#${next}`;
  }, [setHashTab]);

  // Every refused field but the title stands on the Editor tab.
  const showRefused = () => {
    if (activeTab !== 'editor' && draft.refused?.fieldId !== 'quote-title') selectTab('editor');
    draft.showRefused();
  };

  // The Editor only applies to drafts: no dead-end tab that just shows a "can't
  // edit" message. A stale #editor hash on a sent quote falls back to Details.
  const activeTab: Tab = hashTab === 'editor' && !isDraft ? 'detail' : hashTab ?? (isDraft ? 'editor' : 'detail');

  const titleOf = ({ quote }: QuoteDetailData) => quote.title?.trim() || quote.quoteNumber || t('quotes.workspace.draftTitle');
  const notices = detail && (
    // In the panel, not in the pinned block: read once, they may scroll away.
    <div className="mb-4 space-y-3 empty:hidden">
      {stale && (
        <ReadFailed
          variant="warning"
          testId="quote-stale"
          message={stale === 'done' ? t('quotes.workspace.stale.done') : t('quotes.workspace.stale.unknown')}
          onRetry={() => retryReload()}
          retrying={retrying}
        />
      )}
      {/* Drafts open on the Editor tab, so a failed scheduled send surfaced only
          inside QuoteDetail would be invisible on the default path. The detail tab
          renders its own copy (QuoteDetail is also used standalone). */}
      {activeTab !== 'detail' && (
        <QuoteSendOutcomeBanners quote={detail.quote} orgName={resolveQuoteOrgName(detail.quote, organizations)} />
      )}
      {/* A revision draft looks exactly like any other draft in the editor, and
          the consequence of sending it — the original is retired and the link
          the customer already has stops working — is invisible until the send
          dialog. Drafts open on the Editor tab, so this rides above every tab
          rather than living in QuoteDetail. */}
      {detail.revisionOf && isDraft && (
        <div className="rounded-md border border-amber-500/40 bg-amber-500/10 p-3 text-sm" data-testid="quote-workspace-revision-banner">
          {t('quotes.workspace.revisionBanner', { number: detail.revisionOf.quoteNumber ?? '' })}
        </div>
      )}
    </div>
  );

  return (
    <div data-testid={status === 'ready' ? 'quote-workspace' : undefined}>
      <RecordPage<QuoteDetailData>
        kind="quote"
        id={id ?? ''}
        object={t('quotes.workspace.object')}
        home={{ href: '/billing/quotes', label: t('quotes.workspace.backToQuotes') }}
        copy={{ errorTitle: t('quotes.workspace.errors.loadFailed') }}
        testId="quote-workspace"
        // Send (the money-moment) and the tabs never need a scroll hunt.
        pinned
        record={detail}
        status={status}
        reload={async (opts) => void (await fetchDetail(opts?.silent))}
        // The browser tab and the recently visited pages name it by number and title.
        context={(d) => ({ orgId: d.quote.orgId, label: [d.quote.quoteNumber, d.quote.title?.trim()].filter(Boolean).join(' ') || titleOf(d) })}
        breadcrumbs={(d) => [{ label: t('quotes.workspace.backLabel'), href: '/billing/quotes' }, { label: d.quote.quoteNumber ?? titleOf(d) }]}
        header={(d) => {
          const { quote } = d;
          return {
            title: titleOf(d),
            heading: {
              compact: true,
              // A draft's title is edited where it stands.
              field: canEditHeader && (
                <QuoteHeaderMeta detail={d} onChanged={reloadAfterChange} onPendingChange={setTitleSavePending} onSaveFailure={reportSaveFailure} />
              ),
            },
            status: { ...STATUS_ROLES[quote.status], label: t(/* i18n-dynamic */ `quotes.status.${quote.status}`) },
            // Named once: in the switcher that can change it, or else as text.
            scope: { orgId: canEditHeader ? null : quote.orgId, orgName: quote.billToName?.trim() || d.billTo?.name?.trim() || undefined },
            facts: canEditHeader ? [<QuoteCustomerSwitcher detail={d} onChanged={reload} onPendingChange={setCustomerSavePending} />] : [],
            // `QuoteActions` stays one piece: it holds a Send back until every save has
            // landed, and draws why under its buttons. It is here on every tab; the
            // Details tab leaves its copy out (actionsInHeader).
            actions: [],
            aside: (
              <>
                {isDraft && activeTab === 'editor' && (
                  <MarginToggle show={showInternal} onToggle={toggleShowInternal} testId="quote-editor-toggle-internal" size="md" />
                )}
                <WispTalkButton kind="quote" id={quote.id} orgId={quote.orgId} label={quote.quoteNumber ?? (quote.title?.trim() || t('quotes.workspace.draftTitle'))} />
                <QuoteActions detail={d} onChanged={reload} onDocumentDone={documentDone} variant="header" savePending={editorSavePending || titleSavePending || customerSavePending || readingSaved} unsavedFieldLabel={draft.refused?.name ?? null} onShowUnsaved={showRefused} saveFailureNonce={saveFailureNonce} sendRemovals={flushEditorPendingDeletes} stale={stale !== null} serverAheadMs={server.ahead ?? 0} />
              </>
            ),
          };
        }}
        activeTab={activeTab}
        onTabChange={selectTab}
        tabIdPrefix="quote-tab-"
        tabStripTestId="quote-workspace-tabs"
        tabs={() => TAB_LABELS.filter(({ value }) => value !== 'editor' || isDraft).map(({ value, labelKey }) => ({
          id: value,
          label: t(/* i18n-dynamic */ labelKey),
          icon: null,
          // Unmounting it discarded a half-typed line or section the moment a tech
          // flipped to Preview "just to check", and would end the wait for its saves.
          keepMounted: value === 'editor',
          render: (d) => (
            <>
              {value === activeTab && notices}
              {/* `reloadSaved` is passed unwrapped so the editor can await it and learn
                  whether the canvas actually caught up — see QuoteEditorProps.onChanged. */}
              {value === 'editor' && (
                <QuoteEditor detail={d} onChanged={reloadSaved} onPendingEditsChange={setEditorSavePending} onSaveFailure={reportSaveFailure} onRegisterPendingDeleteFlush={registerPendingDeleteFlush} onRemovalsWaitingChange={setRemovalsWaiting} showInternal={showInternal} onToggleInternal={toggleShowInternal} />
              )}
              {value === 'preview' && <QuoteDocumentPreview detail={d} removalsWaiting={removalsWaiting} sendRemovals={flushEditorPendingDeletes} onShowWithoutRemoved={showWithoutRemoved} />}
              {value === 'detail' && <QuoteDetail detail={d} onChanged={reloadAfterChange} actionsInHeader />}
            </>
          ),
        }))}
      />
    </div>
  );
}
