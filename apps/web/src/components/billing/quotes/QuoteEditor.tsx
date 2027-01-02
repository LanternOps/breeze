import { scrollWithinNearest } from '@/lib/scrollWithin';
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Trans, useTranslation } from 'react-i18next';
import { Eye, EyeOff, GripVertical, MoreHorizontal } from 'lucide-react';
import '../../../lib/i18n';
import { fetchWithAuth } from '../../../stores/auth';
import { runAction, handleActionError, ActionError } from '../../../lib/runAction';
import { isUnknownOutcome, requireApiAnswer } from '../../../lib/unknownOutcome';
import { gotNoAnswer } from '../shared/lostDraft';
import { strippedTagsFrom } from '../../../lib/richTextWarnings';
import { formatTime } from '../../../lib/dateTimeFormat';
import { usePermissions } from '../../../lib/permissions';
import {
  addBlock,
  updateBlock,
  deleteBlock,
  addManualLine,
  addCatalogLine,
  updateLine,
  removeLine,
  moveLine as moveLineApi,
  reorderBlocks as reorderBlocksApi,
  reorderLines as reorderLinesApi,
  uploadQuoteImage,
  addQuoteImageFromUrl,
  updateQuote,
} from '../../../lib/api/quotes';
import {
  listContractTemplates,
  getContractTemplate,
  type ContractTemplateWithLatest,
  type ContractTemplateDetail,
  type TemplateVersionSummary,
} from '../../../lib/api/contractTemplates';
import type { QuoteBlockInput, CoverPage, QuoteDeviceSetType } from '@breeze/shared';
import { computeQuoteTotals, computeQuoteProfit, priceFromMarkup, toQuoteDepositConfig, type QuoteLineForMath, type QuoteProfit, type QuoteTotals, type QuoteDepositType, type QuoteDepositConfig } from '@breeze/shared';
import { listCatalog, createCatalogItem, type CatalogItem } from '../../../lib/api/catalog';
import { usePartnerDefaultMarkup } from '../../../lib/usePartnerDefaultMarkup';
import { ecExpressStatus, ecExpressImport, type EcProduct, type EcStatus, pax8Status, pax8Import, type Pax8Product, type Pax8PriceOption } from '../../../lib/api/distributors';
import { ConfirmDialog } from '../../shared/ConfirmDialog';
import ReadFailed from '../../shared/ReadFailed';
import { showToast } from '../../shared/Toast';
import type { DeviceRole } from '@/lib/deviceRoles';
import { useToastRailOffset } from '../../shared/toastRailOffset';
import RichTextEditor from '../../common/RichTextEditor';
import PolishButton from '../../catalog/PolishButton';
import { BlockCard, QuoteImagePreview } from './QuoteBlockCard';
import { moneyError } from './QuoteLineRows';
import { blockContentLabel, nearestHeadingAbove } from './quoteOutlineLabels';
import { ContractAutoVariableList } from './QuoteContractBlockEditor';
import {
  TableBlockFields,
  CalloutBlockFields,
  freshTableForm,
  freshCalloutForm,
  tableFormToContent,
  calloutFormToContent,
  type TableFormState,
  type CalloutFormState,
} from './QuoteBlockContentForms';
import { QuoteBulkBar } from './QuoteBulkBar';
import { UnassignedLines } from './QuoteUnassignedLines';
import { QuoteIntroFields } from './QuoteIntroFields';
import { UNAUTHORIZED, type LineUpdate, SrSaved, fieldRing, pendingKey, useSavedFlash, useShowInternalMargin } from './quoteEditorShared';
import { useServerSyncedDraft } from '../shared/useServerSyncedDraft';
import { useHeldEdits } from '../shared/useHeldEdits';
import type { DropRemovals, SendRemovals } from '../shared/pendingRemovals';
import { hasText, useShownField, useUnsavedForm, type RefusedField } from '../shared/draftWork';
import { BAR_CONTROLS, useBarScrollPadding } from '../shared/useBarScrollPadding';
import { useMenuKeyboard } from '../shared/menuKeyboard';
import { UnsavedBadge, RecurringBillingNote, MarginPanel } from '../billingUi';
import { feedCurrencyCode } from '../../settings/marginMath';
import {
  type QuoteDetail as QuoteDetailData,
  type QuoteBlock,
  type QuoteLine,
  type QuoteLineRecurrence,
  formatMoney,
  pctFromFraction,
  lineTitle,
} from './quoteTypes';
import { useStableT } from '@/lib/i18n/useStableT';
import { startUndoClock, UNDO_MS, type UndoClock } from '@/lib/undoClock';
import { registerSignOutPressedHook } from '../../../stores/logoutHooks';
import { useRegisterDirtyForm } from '@/lib/keyboard/useRegisterDirtyForm';

// Phase 2: the add-block menu now offers `image` as well. An image block is
// created with its uploaded `imageId` already in `content` — the editor uploads
// the file first (POST /:id/images), then adds the block with `{ imageId }`.
// Heading/rich-text block content is editable in place via PATCH /:id/blocks/:blockId
// (updateBlock); the block type itself is immutable.
// Phase 3: `table` and `callout` add structured JSON blocks (Task 2's
// QuoteTableContent / QuoteCalloutContent) — never HTML-parsed like rich_text,
// so their forms are a grid/select UI rather than a single editor.
type AddableBlockType = 'heading' | 'rich_text' | 'image' | 'line_items' | 'contract' | 'table' | 'callout';
const ADD_BLOCK_OPTIONS: { value: AddableBlockType; labelKey: string }[] = [
  { value: 'heading', labelKey: 'quotes.editor.blockTypes.heading' },
  { value: 'rich_text', labelKey: 'quotes.editor.blockTypes.richText' },
  { value: 'image', labelKey: 'quotes.editor.blockTypes.image' },
  { value: 'line_items', labelKey: 'quotes.editor.blockTypes.pricingTable' },
  { value: 'contract', labelKey: 'quotes.editor.blockTypes.contract' },
  { value: 'table', labelKey: 'quotes.editor.blockTypes.table' },
  { value: 'callout', labelKey: 'quotes.editor.blockTypes.callout' },
];


// Grace window for undo-able line/section deletion: the item leaves the UI
// immediately on confirm, but the real DELETE is deferred this long so Undo
// can restore it with zero API traffic (nothing was sent yet). The clock is the
// toast's too (`UndoClock`): it stands still while the focus or the mouse is on
// the toast, and a flush takes the toast away with it.

/** One deferred deletion awaiting its grace window. `rows` lists every hidden
 *  line row — a bundle parent carries its children (the server FK-cascades
 *  them on delete) — each with its position at delete time, so reorder
 *  PATCHes can splice the hidden ids back into the full-permutation id lists
 *  the server validates against ALL its rows (hidden ones included). */
type PendingDeleteEntry =
  | { kind: 'line'; id: string; blockId: string | null; rows: { id: string; index: number }[]; clock: UndoClock }
  | { kind: 'block'; id: string; index: number; clock: UndoClock };

/** Latest PUBLISHED version of a template (design: attach pins the latest
 *  published version, never a newer draft). Returns null when the template has
 *  no published version yet — the picker blocks the attach in that case. */
function latestPublishedVersion(detail: ContractTemplateDetail): TemplateVersionSummary | null {
  // versions arrive newest-first (desc versionNumber), so the first published
  // one is the latest published.
  return detail.versions.find((v) => v.status === 'published') ?? null;
}

/** Parse the variable names out of a send-time 422 CONTRACT_VARIABLES_UNRESOLVED
 *  message ("Contract variables unresolved: a, b") by substring-matching the
 *  known names, so a wording change never silently drops the inline errors. */
function unresolvedNamesFromMessage(message: string, knownNames: string[]): string[] {
  return knownNames.filter((name) => message.includes(name));
}

/** The PDF footer is a single ellipsized line on every page; longer text prints
 *  truncated and can spill a near-empty last page (#6648). */
const QUOTE_FOOTER_MAX = 160;
/** What the server answers for a line that is no longer on the quote. */
const LINE_GONE = 'LINE_NOT_FOUND';

interface Props {
  detail: QuoteDetailData;
  /** Ask the parent to refetch the quote. May report whether the refetch
   *  actually landed: `false` means the canvas is still showing pre-mutation
   *  data. Mounts that can't tell (standalone renders, tests) return void, and
   *  the editor treats that as "caught up" so it never cries wolf. The editor
   *  needs the answer because several mutations have no toast of their own —
   *  their success signal is the result APPEARING, which a failed refetch turns
   *  into silence (#3519). */
  onChanged: () => void | Promise<boolean | void>;
  /** Fires whenever the editor's save state changes: true while any mutation is
   *  in flight or the terms field sits dirty. The workspace uses it to hold
   *  Send until the quote is quiescent, so the irreversible money-moment
   *  can't race a blur-save. */
  onPendingEditsChange?: (hasPendingEdits: boolean) => void;
  /** Reports every save FAILURE. Quiescence alone is not a safe Send signal: a
   *  failed blur-save clears its in-flight key and a failed delete-flush
   *  restores its rows, both of which read as "quiet" — QuoteActions cancels a
   *  queued Send on this rather than opening a composer for a stale total. */
  onSaveFailure?: () => void;
  /** Hands the workspace an imperative "flush deferred deletions now" hook
   *  (called with null on unmount). QuoteActions invokes it when Send is
   *  clicked during the undo grace window, so the held Send fires as soon as
   *  the DELETE lands instead of waiting out the rest of the window. */
  onRegisterPendingDeleteFlush?: (flush: SendRemovals | null, drop?: DropRemovals) => void;
  /** True while the stored quote still has something that was removed here. */
  onRemovalsWaitingChange?: (waiting: boolean) => void;
  /** Controlled cost/margin visibility: when provided (the workspace renders
   *  the toggle in the pinned header, next to Send), the editor consumes the
   *  value and drops its own toolbar toggle. When absent the editor
   *  self-manages via useShowInternalMargin (standalone mounts / tests). */
  showInternal?: boolean;
  onToggleInternal?: () => void;
}

/** The two ways a pricing section (QuoteBlockCard) opens its catalog field: the button below its lines, and the tab in the open form. */
const OPENS_CATALOG = '[data-testid^="quote-block-add-catalog-"], [data-testid^="quote-line-mode-"][data-testid$="-catalog"]';

export default function QuoteEditor({ detail, onChanged, onPendingEditsChange, onSaveFailure, onRegisterPendingDeleteFlush, onRemovalsWaitingChange, showInternal: showInternalProp, onToggleInternal }: Props) {
  const { t } = useTranslation('billing');
  const stableT = useStableT(t); // #3632: effect-safe translator; JSX keeps `t`
  const { can } = usePermissions();
  const canWrite = can('quotes', 'write');
  // Block writes answer with a `warnings` array when the rich-text subset had to
  // discard markup (a pasted <table>, <blockquote>, <h1>, …). Without this the
  // save reads as a clean success and the author only finds the loss later —
  // issue #3520. Warning-level, non-blocking: the block itself DID save.
  const notifyStrippedMarkup = useCallback((body: unknown) => {
    const tags = strippedTagsFrom(body);
    if (tags.length === 0) return;
    showToast({
      type: 'warning',
      message: t('quotes.editor.warnings.markupRemoved', { tags: tags.join(', ') }),
    });
  }, [t]);
  // This editor is the page with the sticky bottom-anchored right rail (Live
  // totals + Terms), so it — not the shared container — owns the toast lift.
  useToastRailOffset();
  // Cost/margin is a read affordance, not a write one: read-only users already see
  // the per-line internal cost bands (ReadonlyLineRow) + the toggle, so the rail
  // Margin summary is gated the same way QuoteDetail gates it — on quotes:read —
  // rather than on write, which would hide the aggregate while showing the parts.
  const canSeeMargin = can('quotes', 'read');
  // Cost/margin visibility: controlled by the workspace when the props are
  // supplied (toggle lives in the pinned header), self-managed otherwise. See
  // useShowInternalMargin for what the flag governs and why it persists.
  const [fallbackShowInternal, toggleFallbackShowInternal] = useShowInternalMargin();
  const internalControlled = showInternalProp !== undefined;
  const showInternal = showInternalProp ?? fallbackShowInternal;
  const toggleShowInternal = onToggleInternal ?? toggleFallbackShowInternal;
  const { quote, blocks: serverBlocks, lines: serverLines } = detail;
  const inheritedFooter = detail.branding?.inheritedFooter ?? null;
  const currency = quote.currencyCode;
  useEffect(() => {
    const onDeviceCountsRefreshed = (event: Event) => {
      if ((event as CustomEvent<string>).detail === quote.id) onChanged?.();
    };
    window.addEventListener('breeze:quote-device-counts-refreshed', onDeviceCountsRefreshed);
    return () => window.removeEventListener('breeze:quote-device-counts-refreshed', onDeviceCountsRefreshed);
  }, [quote.id, onChanged]);

  // ---- undo-able deletion (deferred DELETE + grace window) -----------------
  // Confirming a line/section removal hides it here and starts a grace timer;
  // the real DELETE fires only when the window expires — or at an earlier
  // flush point (Send, unmount, page-hide, a section delete swallowing a
  // pending line delete). Undo cancels the timer and clears the id: nothing
  // was sent, so restoration is exact and free. The entries ref carries what
  // flushing and reorder-splicing need; the id sets drive rendering. All the
  // derived state below consumes the FILTERED `blocks`/`lines`, so totals,
  // profit, bulk selection, missing-cost ids, reveal targeting and reorder
  // commits all treat a pending-deleted item as already gone.
  const pendingDeleteEntries = useRef<Map<string, PendingDeleteEntry>>(new Map());
  const [pendingDeletedLineIds, setPendingDeletedLineIds] = useState<ReadonlySet<string>>(() => new Set());
  const [pendingDeletedBlockIds, setPendingDeletedBlockIds] = useState<ReadonlySet<string>>(() => new Set());
  // Those of them that the server has deleted: hidden until a read drops them, and
  // no longer "being saved". That read may have failed.
  const [deletedIds, setDeletedIds] = useState<ReadonlySet<string>>(() => new Set());
  const blocks = useMemo(
    () => serverBlocks.filter((b) => !pendingDeletedBlockIds.has(b.id)),
    [serverBlocks, pendingDeletedBlockIds],
  );
  // A line hides when it (or the bundle parent it rides with) is
  // pending-deleted, or when its whole section is — the server cascades a
  // block delete to its lines, so the UI mirrors that immediately.
  const lines = useMemo(
    () => serverLines.filter((l) =>
      !pendingDeletedLineIds.has(l.id) && (l.blockId === null || !pendingDeletedBlockIds.has(l.blockId))),
    [serverLines, pendingDeletedLineIds, pendingDeletedBlockIds],
  );
  // Retire an id only once the post-flush refetch has dropped the row
  // server-side — clearing on DELETE success would flash the row back for the
  // refetch round-trip.
  useEffect(() => {
    setPendingDeletedLineIds((prev) => {
      if (prev.size === 0) return prev;
      const live = new Set(serverLines.map((l) => l.id));
      const next = new Set([...prev].filter((id) => live.has(id)));
      return next.size === prev.size ? prev : next;
    });
  }, [serverLines]);
  useEffect(() => {
    setPendingDeletedBlockIds((prev) => {
      if (prev.size === 0) return prev;
      const live = new Set(serverBlocks.map((b) => b.id));
      const next = new Set([...prev].filter((id) => live.has(id)));
      return next.size === prev.size ? prev : next;
    });
  }, [serverBlocks]);
  // Reorder PATCHes send full-permutation id lists the server validates
  // against ALL its rows — including ones only hidden here (their DELETE
  // hasn't fired yet). These splice the hidden ids back in at (about) their
  // original slots, so a reorder during a grace window neither 400s
  // (REORDER_IDS_MISMATCH) nor teleports the hidden item if it's undone.
  const withPendingDeletedLineIds = useCallback((blockId: string, ids: string[]): string[] => {
    const hidden = [...pendingDeleteEntries.current.values()]
      .flatMap((e) => (e.kind === 'line' && e.blockId === blockId ? e.rows : []))
      .filter((r) => !ids.includes(r.id))
      .sort((a, b) => a.index - b.index);
    if (hidden.length === 0) return ids;
    const full = [...ids];
    for (const r of hidden) full.splice(Math.min(r.index, full.length), 0, r.id);
    return full;
  }, []);
  const withPendingDeletedBlockIds = useCallback((ids: string[]): string[] => {
    const hidden = [...pendingDeleteEntries.current.values()]
      .filter((e): e is Extract<PendingDeleteEntry, { kind: 'block' }> => e.kind === 'block')
      .filter((e) => !ids.includes(e.id))
      .sort((a, b) => a.index - b.index);
    if (hidden.length === 0) return ids;
    const full = [...ids];
    for (const e of hidden) full.splice(Math.min(e.index, full.length), 0, e.id);
    return full;
  }, []);

  // Rows only repeat the '/mo' | '/yr' cadence suffix when the quote actually
  // mixes cadences — on a uniform quote the suffix is per-line noise (the rail
  // totals and each editable row's recurrence select still carry the cadence).
  const mixedCadence = useMemo(() => new Set(lines.map((l) => l.recurrence)).size > 1, [lines]);
  // Focus anchor: after a confirmed block/line removal the triggering button is
  // gone, so we move focus here instead of letting it fall to <body> (which dumps
  // a keyboard user to the top of the page).
  const blocksColRef = useRef<HTMLDivElement>(null);

  // Per-item "saving" state, keyed so one in-flight mutation never freezes the
  // rest of the editor. Scoped keys come from `pendingKey` (quoteEditorShared)
  // plus a few editor-local literals ('terms', 'expiry', 'intro', 'deposit', 'add-block',
  // 'cover-page', 'cover-image'). `pending` drives disabled styling;
  // `inFlight` is the synchronous double-submit guard (state updates are async).
  const inFlight = useRef<Set<string>>(new Set());
  const [pending, setPending] = useState<ReadonlySet<string>>(() => new Set());
  const isPending = useCallback((key: string) => pending.has(key), [pending]);
  // Timestamp of the last successful mutation, for the quiet "Saved 2:41 PM"
  // indicator near the autosave hint — null until this session's first save
  // (nothing to report before that; the indicator itself stays unrendered).
  const [lastSavedAt, setLastSavedAt] = useState<number | null>(null);
  // Keys whose most recent save attempt FAILED, cleared when one succeeds. Used
  // with a still-dirty check to tell "this never saved" apart from the normal
  // gap between a successful save and its refetch.
  const [failedKeys, setFailedKeys] = useState<ReadonlySet<string>>(() => new Set());

  // Run a scoped mutation: mark the key pending, run, surface failures via the
  // standard handleActionError path, and always clear the key. Returns whether
  // the mutation succeeded so callers can flash a quiet "Saved" cue.
  const runScoped = useCallback(
    async (key: string, fn: () => Promise<void>, errMsg: string): Promise<boolean> => {
      if (inFlight.current.has(key)) return false;
      inFlight.current.add(key);
      setPending((s) => { const n = new Set(s); n.add(key); return n; });
      try {
        await fn();
        setLastSavedAt(Date.now());
        setFailedKeys((s) => { if (!s.has(key)) return s; const n = new Set(s); n.delete(key); return n; });
        return true;
      } catch (err) {
        handleActionError(err, errMsg);
        setFailedKeys((s) => { if (s.has(key)) return s; const n = new Set(s); n.add(key); return n; });
        onSaveFailure?.();
        return false;
      } finally {
        inFlight.current.delete(key);
        setPending((s) => { const n = new Set(s); n.delete(key); return n; });
      }
    },
    [onSaveFailure],
  );

  const [catalog, setCatalog] = useState<CatalogItem[]>([]);
  // Distinguishes "catalog genuinely empty" from "catalog failed to load" so the
  // picker's empty state never tells a tech to re-create items they already have.
  const [catalogStatus, setCatalogStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  // Nothing is read until a section opens its catalog field.
  const [catalogOpenedIn, setCatalogOpenedIn] = useState<string | null>(null);
  const catalogReads = useRef(0);
  /** The section whose catalog field had the keyboard when its read ended. */
  const leftCatalogField = useRef<string | null>(null);
  const [ecActive, setEcActive] = useState(false);
  const [pax8Active, setPax8Active] = useState(false);
  // Drafts re-seed from the server during render and keep text typed while a
  // save's refetch is in flight — see useServerSyncedDraft (#4807, #4296).
  const { draft: terms, dirty: termsDirty, edit: editTerms, markSaved: markTermsSaved } =
    useServerSyncedDraft(quote.termsAndConditions ?? '');
  // Per-quote footer line (`quotes.terms`) — distinct from Terms & Conditions
  // above (#6648). Blank = inherit the partner/brand footer.
  const { draft: footer, dirty: footerDirty, edit: editFooter, markSaved: markFooterSaved } =
    useServerSyncedDraft(quote.terms ?? '');
  const [footerSaved, flashFooterSaved] = useSavedFlash();
  // Quiet "Saved" cue for the blur-to-save terms field (title moved to the
  // workspace header — see QuoteHeaderMeta).
  const [termsSaved, flashTermsSaved] = useSavedFlash();
  // "Valid until" + intro notes (#9859): both print on the proposal. The date
  // column is date-only (YYYY-MM-DD); '' in the draft means no expiry.
  const { draft: expiry, dirty: expiryDirty, edit: editExpiry, markSaved: markExpirySaved } =
    useServerSyncedDraft((quote.expiryDate ?? '').slice(0, 10));
  const [expirySaved, flashExpirySaved] = useSavedFlash();
  const { draft: introNotes, dirty: introDirty, edit: editIntro, markSaved: markIntroSaved } =
    useServerSyncedDraft(quote.introNotes ?? '');
  const [introSaved, flashIntroSaved] = useSavedFlash();
  const canCatalogWrite = can('catalog', 'write');

  // Two separate questions, mirroring the invoice editor (see the long note
  // there). hasPendingEdits = work genuinely IN FLIGHT, which resolves on its
  // own and which a queued Send may wait for. Deferred deletions count: their
  // DELETE hasn't fired yet, so a Send must not snapshot a quote the user has
  // visibly already trimmed (clicking Send also flushes them immediately — see
  // onRegisterPendingDeleteFlush). A merely-dirty field is NOT in flight: on
  // failure it stays dirty forever, and reporting it here is what used to pin
  // "Saving changes…" up over a save that had already given up.
  const hasPendingEdits = pending.size > 0
    || [...pendingDeletedLineIds, ...pendingDeletedBlockIds].some((id) => !deletedIds.has(id));
  // A read that `refresh` has put off: the edit is saved, and the totals on the
  // page do not have it yet. Only Send waits for it; no field is held by it.
  const [readDue, setReadDue] = useState(false);
  // Unsaved input blocks the g/c chords and queue keys (see useRegisterDirtyForm).
  useRegisterDirtyForm(hasPendingEdits || termsDirty || footerDirty || expiryDirty || introDirty);
  // What gets the focus stays clear of the bar at the lower edge.
  const barRef = useRef<HTMLDivElement>(null);
  useBarScrollPadding(barRef);
  useEffect(() => { onPendingEditsChange?.(hasPendingEdits || readDue); }, [hasPendingEdits, readDue, onPendingEditsChange]);
  // Clear on unmount so a stale `true` can't lock Send after the editor is gone
  // (e.g. the quote was just issued and the tab switched).
  useEffect(() => () => onPendingEditsChange?.(false), [onPendingEditsChange]);

  // ---- add-block form ------------------------------------------------------
  // Where the add-section form renders: a gap index inserts between blocks
  // (the created block is reordered into place after the POST); null renders
  // the form at the canvas foot, as before.
  const [insertAt, setInsertAt] = useState<number | null>(null);
  const [addType, setAddType] = useState<AddableBlockType>('heading');

  // Per-block arrangement menu (grip + kebab live in the canvas margin, not in
  // a per-block header bar). One open menu at a time; same keyboard grammar as
  // every other menu (useMenuKeyboard).
  const [blockMenu, setBlockMenu] = useState<{ id: string; top: number; left: number; flip?: boolean } | null>(null);
  const blockMenuWrapRef = useRef<HTMLDivElement>(null);
  const blockMenuTriggerRef = useRef<HTMLButtonElement>(null);
  const { listRef: blockMenuListRef, onKeyDown: onBlockMenuKeyDown } = useMenuKeyboard(blockMenu !== null, () => setBlockMenu(null));
  useEffect(() => {
    if (!blockMenu) return;
    const onDown = (e: MouseEvent) => {
      if (blockMenuWrapRef.current && !blockMenuWrapRef.current.contains(e.target as Node)) setBlockMenu(null);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { setBlockMenu(null); blockMenuTriggerRef.current?.focus(); }
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('mousedown', onDown); document.removeEventListener('keydown', onKey); };
  }, [blockMenu]);

  // "Tidy all descriptions" (block kebab menu, pricing blocks only): queues the
  // SAME per-line PolishButton preview+fact-guard flow across every line with a
  // description, one dialog at a time — never applies without the user
  // approving each preview. `tidyQueue` holds the remaining line ids for
  // `tidyBlockId`; the invisible driver below (autoRun + hideTrigger, remounted
  // per line via `key`) fires the next preview and `onSettled` advances the
  // queue once the user approves or cancels.
  const [tidyBlockId, setTidyBlockId] = useState<string | null>(null);
  const [tidyQueue, setTidyQueue] = useState<string[]>([]);

  const [headingText, setHeadingText] = useState('');
  const [richText, setRichText] = useState('');
  const [tableLabel, setTableLabel] = useState('');
  const [imageFile, setImageFile] = useState<File | null>(null);
  // The file input is uncontrolled (a File can't round-trip through `value`),
  // so the post-submit reset has to clear the element itself — otherwise the
  // filename stays on screen after a successful add. See finishBlockCreate.
  const imageFileInputRef = useRef<HTMLInputElement>(null);
  const [imageCaption, setImageCaption] = useState('');
  const [imageSource, setImageSource] = useState<'file' | 'url'>('file');
  const [imageUrl, setImageUrl] = useState('');

  // ---- add table block ------------------------------------------------------
  // The grid fields (and the "every row has exactly columns.length cells"
  // invariant quoteTableContentSchema enforces server-side) live in
  // QuoteBlockContentForms, shared with the edit-in-place affordance on a
  // persisted block — so the two surfaces can never drift.
  const [tableFormState, setTableFormState] = useState<TableFormState>(freshTableForm);
  const resetTableForm = useCallback(() => setTableFormState(freshTableForm()), []);

  // ---- add callout block -----------------------------------------------------
  const [calloutFormState, setCalloutFormState] = useState<CalloutFormState>(freshCalloutForm);
  const resetCalloutForm = useCallback(() => setCalloutFormState(freshCalloutForm()), []);

  // ---- add contract block --------------------------------------------------
  // The template library for the picker, loaded lazily the first time the
  // "Contract" add type is opened. `contractTemplateId` is the picked template;
  // `contractVersion` is its pinned latest-published version (id + declared
  // variables). Manual variable inputs write into `contractVarValues`;
  // `contractVarErrors` holds inline "required"/send-blocked errors keyed by
  // variable name.
  const [contractTemplates, setContractTemplates] = useState<ContractTemplateWithLatest[]>([]);
  const [contractTemplatesStatus, setContractTemplatesStatus] = useState<'idle' | 'loading' | 'ready' | 'error'>('idle');
  const [contractTemplateId, setContractTemplateId] = useState('');
  const [contractVersion, setContractVersion] = useState<TemplateVersionSummary | null>(null);
  const [contractNoPublished, setContractNoPublished] = useState(false);
  const [contractVarValues, setContractVarValues] = useState<Record<string, string>>({});
  const [contractVarErrors, setContractVarErrors] = useState<Record<string, string>>({});
  const [contractLabel, setContractLabel] = useState('');

  // Fields that compare with the server's value: the cover page and the deposit percent.
  const { hold, refuse, release, isHeld, isRefused } = useHeldEdits();

  // ---- deposit controls ----------------------------------------------------
  // Local mirrors of the persisted deposit config so the type select + percent
  // input update instantly and the rail's live deposit figure recomputes
  // mid-edit; both resync from the server after each blur-save's refresh().
  const [depositType, setDepositType] = useState<QuoteDepositType>(quote.depositType ?? 'none');
  const [depositPercentDraft, setDepositPercentDraft] = useState<string>(quote.depositPercent ?? '');
  // Inline error for an out-of-range/non-numeric percent — the same error
  // contract the line qty/price/cost fields follow (aria-invalid + message +
  // input preserved), instead of a corner toast while the field silently
  // reverts itself. Cleared on the next keystroke. Server-side DEPOSIT_*
  // rejections (business rules the client can't know) still toast + resync.
  const [depositPctError, setDepositPctError] = useState<string | null>(null);
  const [depositSaved, flashDepositSaved] = useSavedFlash();
  // Declared here (before the resync effect below) — see the staged
  // selected_lines block further down for the rationale.
  const stagedSelectedLines = useRef(false);
  useEffect(() => { if (!stagedSelectedLines.current) setDepositType(quote.depositType ?? 'none'); }, [quote.depositType]);
  // Same render-phase reseed as `terms` above (#4807) — the percent field is a
  // live-typed draft, so a passive effect here is the identical clobber
  // window. Resetting the inline range error too: it described the draft this
  // reseed just replaced.
  const depositPercentSeed = quote.depositPercent ?? '';
  const [depositPercentSeededFrom, setDepositPercentSeededFrom] = useState(depositPercentSeed);
  if (depositPercentSeededFrom !== depositPercentSeed) {
    setDepositPercentSeededFrom(depositPercentSeed);
    setDepositPercentDraft(depositPercentSeed);
    setDepositPctError(null);
  }

  // Coalesce re-pulls: each mutation calls refresh(), but tab-through editing
  // would otherwise fire one full GET /quotes/:id per field. This is a LEADING +
  // trailing throttle, not a pure trailing debounce: the first edit of a burst
  // refetches immediately (so the server-recomputed rail totals update at once),
  // then further edits within the window collapse into a single trailing refetch
  // that captures the final state. This caps requests at ~1 / window (guarding
  // the documented US DB connection pressure) while never leaving the "Live
  // totals" frozen mid-burst — a pure trailing debounce did exactly that.
  const refreshTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const refreshTrailing = useRef(false);
  useEffect(() => () => { if (refreshTimer.current) clearTimeout(refreshTimer.current); }, []);
  // One un-throttled refetch, reporting whether the canvas actually caught up.
  // A parent that returns void can't tell us, and "can't tell" must read as
  // caught-up: warning on every legacy mount would train users to ignore the
  // one warning that matters. Never throws — a rejected refetch is simply a
  // canvas that did not catch up.
  const resync = useCallback(async (): Promise<boolean> => {
    try {
      return (await onChanged()) !== false;
    } catch (err) {
      // Today's only production parent (QuoteWorkspace.fetchDetail) catches
      // internally and resolves false, so this branch is unreachable from the
      // app. Keep the breadcrumb anyway: the moment some future parent throws
      // instead, a bare `return false` would erase the reason, which is the
      // failure mode this whole change exists to stop.
      console.error('[QuoteEditor] refetch threw while resyncing the canvas', err);
      return false;
    }
  }, [onChanged]);
  const refresh = useCallback(() => {
    if (refreshTimer.current) {
      // Inside the cooldown window — remember to fire once more when it closes.
      refreshTrailing.current = true;
      setReadDue(true);
      return;
    }
    void resync(); // leading edge: refetch now
    const openWindow = () => {
      refreshTimer.current = setTimeout(function close() {
        refreshTimer.current = null;
        if (refreshTrailing.current) {
          refreshTrailing.current = false;
          void resync(); // the parent counts it from here on
          setReadDue(false);
          openWindow(); // reopen so a fresh burst keeps coalescing
        }
      }, 300);
    };
    openWindow();
  }, [resync]);

  /** Terms sent without an answer, until the page has read the quote. `before`: what was stored then. `said`: that they are not saved. */
  const lostTerms = useRef<{ sent: string; before: string; typed: string; said?: boolean } | null>(null);
  /** The stored terms are someone else's, and leaving the field saves over them: said at the field. */
  const [termsReplace, setTermsReplace] = useState(false);
  const saveTerms = useCallback(async () => {
    if (!termsDirty) return;
    lostTerms.current = null;
    const before = quote.termsAndConditions ?? '';
    const ok = await runScoped('terms', async () => {
      try {
        await runAction({
          request: () => fetchWithAuth(`/quotes/${quote.id}`, {
            method: 'PATCH', body: JSON.stringify({ termsAndConditions: terms }),
          }),
          errorFallback: t('quotes.editor.errors.saveTerms'),
          suppressErrorToast: isUnknownOutcome,
          parseSuccess: requireApiAnswer,
          onUnauthorized: UNAUTHORIZED,
        });
      } catch (err) {
        if (!gotNoAnswer(err)) throw err;
        // No answer: what the quote holds now says whether they were saved.
        const held = await fetchWithAuth(`/quotes/${quote.id}`)
          .then(async (res) => (res.ok ? ((await res.json())?.data?.quote as { termsAndConditions?: string | null } | undefined) : undefined))
          .catch(() => undefined);
        if (!held) {
          showToast({ type: 'warning', message: t('quotes.editor.errors.termsNotKnown') });
          // The page says that it may be old and reads again. Ours when it comes: not someone else's change.
          lostTerms.current = { sent: terms, before, typed: terms };
          markTermsSaved(terms);
          editTerms(terms);
          refresh();
          throw err;
        }
        if ((held.termsAndConditions ?? '') !== terms) {
          showToast({ type: 'warning', message: t('quotes.editor.errors.termsNotSaved') });
          // Someone else's terms may be there: the page's next read must not put them over the typed text.
          // Ours may still arrive late, and then it is no one else's either.
          lostTerms.current = { sent: terms, before, typed: terms, said: true };
          setTermsReplace((was) => was || (held.termsAndConditions ?? '') !== before);
          markTermsSaved(terms);
          editTerms(terms);
          refresh();
          throw err;
        }
      }
      markTermsSaved(terms);
      refresh();
    }, t('quotes.editor.errors.saveTerms'));
    if (ok) { setTermsReplace(false); flashTermsSaved(); }
  }, [termsDirty, terms, quote.id, quote.termsAndConditions, refresh, runScoped, flashTermsSaved, markTermsSaved, editTerms, t]);
  // The quote was read at last: say what is true of the terms that had no answer.
  useEffect(() => {
    if (!lostTerms.current) return;
    const { sent, before, typed, said } = lostTerms.current;
    lostTerms.current = null;
    const stored = quote.termsAndConditions ?? '';
    // Once someone else's, it is so until ours are saved: a second lost save changes nothing.
    setTermsReplace((was) => stored !== sent && (was || stored !== before));
    if (stored !== sent) {
      // Someone else's terms may have come with that read: the typed text stays, as the message says.
      editTerms(typed);
      if (!said) showToast({ type: 'warning', message: stableT('quotes.editor.errors.termsNotSaved') });
    } else if (terms === sent) {
      markTermsSaved(sent);
      setFailedKeys((s) => { const n = new Set(s); n.delete('terms'); return n; });
      flashTermsSaved();
    }
    // Only a new read of the quote answers this, not a keystroke.
  }, [quote]);

  // Blank → null, not '': the resolver uses `??`, so an empty string would WIN
  // over the partner/brand footer and print a blank footer instead of inheriting.
  const saveFooter = useCallback(async () => {
    if (!footerDirty) return;
    const value = footer.trim() === '' ? null : footer.trim();
    const ok = await runScoped('footer', async () => {
      await runAction({
        request: () => fetchWithAuth(`/quotes/${quote.id}`, {
          method: 'PATCH', body: JSON.stringify({ terms: value }),
        }),
        errorFallback: t('quotes.editor.errors.saveFooter'),
        onUnauthorized: UNAUTHORIZED,
      });
      markFooterSaved(value ?? '');
      refresh();
    }, t('quotes.editor.errors.saveFooter'));
    if (ok) flashFooterSaved();
  }, [footerDirty, footer, quote.id, refresh, runScoped, flashFooterSaved, markFooterSaved, t]);

  // Blank → null (no expiry), never '' — the API's date validator rejects it.
  const saveExpiry = useCallback(async () => {
    if (!expiryDirty) return;
    const value = expiry === '' ? null : expiry;
    const ok = await runScoped('expiry', async () => {
      await runAction({
        request: () => fetchWithAuth(`/quotes/${quote.id}`, {
          method: 'PATCH', body: JSON.stringify({ expiryDate: value }),
        }),
        errorFallback: t('quotes.editor.errors.saveExpiry'),
        onUnauthorized: UNAUTHORIZED,
      });
      markExpirySaved(value ?? '');
      refresh();
    }, t('quotes.editor.errors.saveExpiry'));
    if (ok) flashExpirySaved();
  }, [expiryDirty, expiry, quote.id, refresh, runScoped, flashExpirySaved, markExpirySaved, t]);

  // Blank → null so the document prints no intro paragraph at all.
  const saveIntro = useCallback(async () => {
    if (!introDirty) return;
    const value = introNotes.trim() === '' ? null : introNotes.trim();
    const ok = await runScoped('intro', async () => {
      await runAction({
        request: () => fetchWithAuth(`/quotes/${quote.id}`, {
          method: 'PATCH', body: JSON.stringify({ introNotes: value }),
        }),
        errorFallback: t('quotes.editor.errors.saveIntroNotes'),
        onUnauthorized: UNAUTHORIZED,
      });
      markIntroSaved(value ?? '');
      refresh();
    }, t('quotes.editor.errors.saveIntroNotes'));
    if (ok) flashIntroSaved();
  }, [introDirty, introNotes, quote.id, refresh, runScoped, flashIntroSaved, markIntroSaved, t]);

  // Persist a deposit-config change via the quote-header PATCH. runAction surfaces
  // the API's 400 DEPOSIT_* validation message (e.g. "Deposit must be less than the
  // amount due on acceptance") as the standard failure toast; runScoped clears the
  // pending key. refresh() re-pulls so the server-recomputed deposit_amount and the
  // authoritative depositDueTotal land in the rail.
  const saveDeposit = useCallback((patch: { depositType?: QuoteDepositType; depositPercent?: number | null }) =>
    runScoped('deposit', async () => {
      await runAction({
        request: () => fetchWithAuth(`/quotes/${quote.id}`, {
          method: 'PATCH', body: JSON.stringify(patch),
        }),
        errorFallback: t('quotes.editor.errors.updateDeposit'),
        onUnauthorized: UNAUTHORIZED,
      });
      refresh();
    }, t('quotes.editor.errors.updateDeposit')),
  [quote.id, refresh, runScoped, t]);

  // Snap the local mirrors back to the server-persisted deposit config. Used when
  // a deposit PATCH is rejected (e.g. 400 DEPOSIT_NOT_BELOW_TOTAL or
  // DEPOSIT_NO_ELIGIBLE_LINES): runAction already toasts the API's reason, but the
  // optimistic type select / percent draft would otherwise keep showing a mode that
  // never saved — a dropdown that lies about persisted state until the next reload.
  const revertDepositMirrors = useCallback(() => {
    setDepositType(quote.depositType ?? 'none');
    setDepositPercentDraft(quote.depositPercent ?? '');
  }, [quote.depositType, quote.depositPercent]);

  // Client-side range gate (mirrors the API's 0.01–99.99 constraint) so an
  // out-of-range entry gets an inline error with the input preserved instead of
  // a doomed PATCH. Returns null for "no percent entered yet".
  const parseDepositPercent = useCallback((raw: string): { pct: number | null; error: string | null } => {
    if (raw.trim() === '') return { pct: null, error: null };
    const pct = Number(raw);
    if (!Number.isFinite(pct) || pct < 0.01 || pct > 99.99) {
      return { pct: null, error: t('quotes.editor.errors.depositPercentRange') };
    }
    return { pct, error: null };
  }, [t]);

  // 'selected_lines' with no eligible lines yet is a STAGED state, not an
  // error: PATCHing immediately made the server reject, the select snap back,
  // and the eligibility checkboxes (which only render in this mode) unmount —
  // the error instructed an action the UI had just made impossible. Instead the
  // mode holds locally (checkboxes + inline hint visible) and persists itself
  // the moment the first line is flagged. The ref guards the server-resync
  // effect from clobbering the staged mode on unrelated refreshes.
  const hasEligibleLines = lines.some((l) => l.depositEligible);
  useEffect(() => {
    if (!stagedSelectedLines.current) return;
    if (!hasEligibleLines) return;
    stagedSelectedLines.current = false;
    void saveDeposit({ depositType: 'selected_lines' }).then((ok) => { if (!ok) revertDepositMirrors(); });
    // saveDeposit/revertDepositMirrors are stable useCallbacks from above.
  }, [hasEligibleLines]);

  const onDepositTypeChange = useCallback((next: QuoteDepositType) => {
    setDepositType(next);
    stagedSelectedLines.current = false;
    if (next !== 'percent') setDepositPctError(null);
    if (next === 'selected_lines' && !lines.some((l) => l.depositEligible)) {
      // Stage: show the per-line checkboxes + hint; persist on first flag.
      stagedSelectedLines.current = true;
      return;
    }
    if (next === 'percent') {
      // Saving type='percent' with a null percent would 400 DEPOSIT_PERCENT_INVALID,
      // so defer the PATCH until a valid percent exists — persist immediately only
      // when one is already entered (the percent input's onBlur handles the first
      // entry; an out-of-range leftover surfaces its inline error instead).
      const { pct, error } = parseDepositPercent(depositPercentDraft);
      setDepositPctError(error);
      if (error) refuse('deposit-percent');
      if (pct != null) {
        release('deposit-percent');
        void saveDeposit({ depositType: 'percent', depositPercent: pct }).then((ok) => { if (!ok) revertDepositMirrors(); });
      }
    } else {
      void saveDeposit({ depositType: next }).then((ok) => { if (!ok) revertDepositMirrors(); });
    }
  }, [depositPercentDraft, parseDepositPercent, saveDeposit, refuse, release, revertDepositMirrors]);

  const isHeldPercent = isHeld('deposit-percent');
  const onDepositPercentBlur = useCallback(() => {
    if (depositType !== 'percent') return;
    const { pct, error } = parseDepositPercent(depositPercentDraft);
    setDepositPctError(error);
    if (pct == null) { // empty (defer) or invalid (inline error shown, input kept)
      if (isHeldPercent) refuse('deposit-percent');
      return;
    }
    // Only fire when it actually differs from the persisted value (avoids a
    // redundant PATCH on a focus-through).
    if (quote.depositType === 'percent' && quote.depositPercent != null && Number(quote.depositPercent) === pct) return;
    // Refused, the typed percent stays, marked as unsaved: leaving the field again sends it again.
    release('deposit-percent');
    void saveDeposit({ depositType: 'percent', depositPercent: pct }).then((ok) => { if (ok) flashDepositSaved(); else refuse('deposit-percent'); });
  }, [depositType, depositPercentDraft, parseDepositPercent, quote.depositType, quote.depositPercent, saveDeposit, isHeldPercent, refuse, release, flashDepositSaved]);
  // Only the percent field says so; out of range it has its own message.
  const depositPercentUnsaved = depositType === 'percent' && isHeld('deposit-percent')
    && (quote.depositType === 'percent'
      ? depositPercentDraft.trim() === '' || Number(depositPercentDraft) !== Number(quote.depositPercent)
      : depositPercentDraft.trim() !== '');

  const loadCatalog = useCallback(async () => {
    const mine = (catalogReads.current += 1);
    const noteField = () => {
      const field = document.activeElement?.closest<HTMLElement>('[data-testid^="quote-catalog-picker-"]');
      leftCatalogField.current = field?.closest<HTMLElement>('[data-outline-block-id]')?.dataset.outlineBlockId ?? null;
    };
    try {
      const res = await listCatalog({ isActive: true, isBundle: false, limit: 200 });
      if (res.status === 401) return UNAUTHORIZED();
      const body = res.ok ? ((await res.json()) as { data?: CatalogItem[] } | null) : null;
      if (!Array.isArray(body?.data)) throw new Error('catalog read failed');
      if (mine !== catalogReads.current) return;
      noteField();
      setCatalog(body.data.filter((i) => !i.isBundle));
      setCatalogStatus('ready');
    } catch {
      if (mine !== catalogReads.current) return;
      noteField();
      setCatalogStatus('error'); // don't block the editor, but remember it failed
    }
  }, []);
  const openCatalog = useCallback((blockId: string) => {
    setCatalogOpenedIn(blockId);
    if (catalogReads.current === 0) void loadCatalog();
  }, [loadCatalog]);
  /** After a new item. A list that nobody has opened yet will have it anyway. */
  const refreshCatalog = useCallback(() => { if (catalogReads.current > 0) void loadCatalog(); }, [loadCatalog]);
  // "No items" and "could not be read" take the place of the field: the keyboard goes with it.
  useEffect(() => {
    const blockId = leftCatalogField.current;
    leftCatalogField.current = null;
    if (!blockId || (document.activeElement && document.activeElement !== document.body)) return;
    document.querySelector<HTMLElement>(`[data-testid="quote-catalog-error-${blockId}"] button, [data-testid="quote-catalog-empty-${blockId}"] a`)?.focus();
  }, [catalogStatus, catalog]);

  // Partner default markup % (billing settings) — lets "Auto-fill from web"
  // pre-price a manual line, and the distributor lookups their results, at
  // cost × (1 + default markup). Without it auto-fill leaves the price to the
  // user, and the lookups start from the list price and say so if it failed.
  const { markupPct: defaultMarkupPct, failed: markupFailed } = usePartnerDefaultMarkup(true);

  const loadEcStatus = useCallback(async () => {
    if (!canCatalogWrite) { setEcActive(false); return; }
    const res = await ecExpressStatus();
    if (!res.ok) return; // optional context; never block the editor
    const body = (await res.json().catch(() => null)) as { data?: EcStatus } | null;
    setEcActive(Boolean(body?.data?.configured && body?.data?.enabled));
  }, [canCatalogWrite]);

  useEffect(() => { void loadEcStatus(); }, [loadEcStatus]);

  const loadPax8Status = useCallback(async () => {
    if (!canCatalogWrite) { setPax8Active(false); return; }
    try {
      const res = await pax8Status();
      if (!res.ok) return;
      const body = (await res.json().catch(() => null)) as { data?: { configured?: boolean; enabled?: boolean } } | null;
      setPax8Active(Boolean(body?.data?.configured && body?.data?.enabled));
    } catch { /* leave hidden */ }
  }, [canCatalogWrite]);

  useEffect(() => { void loadPax8Status(); }, [loadPax8Status]);

  // Optimistic order overrides so a reorder reflects instantly instead of waiting
  // for the round-trip + (coalesced) refetch. Each is cleared the moment fresh
  // server data arrives (the prop array identity changes on refresh), so the
  // server order always wins once it lands; a failed reorder reverts immediately.
  const [blockOrder, setBlockOrder] = useState<string[] | null>(null);
  const [lineOrder, setLineOrder] = useState<Record<string, string[]>>({});
  // Cross-panel move override: lineId → target blockId. Layered UNDER lineOrder
  // (the override changes which panel a line filters into; lineOrder then fixes
  // its position within that panel). Cleared when fresh server data lands, same
  // as lineOrder.
  const [lineBlockOverride, setLineBlockOverride] = useState<Record<string, string>>({});
  // Debounced reorder commit: repeat chevron clicks accumulate into the optimistic
  // order instantly (no click is dropped while a PATCH is "in flight"); a single
  // trailing PATCH per axis sends the final full id list. The server renumbers
  // 0..n-1 from that list, so a coalesced final order is always correct. The
  // `*Base` refs hold the latest optimistic id order so successive clicks within
  // one tick stack on each other rather than re-reading a stale render.
  const blockReorderTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const blockReorderBase = useRef<string[] | null>(null);
  const lineReorderTimers = useRef<Record<string, ReturnType<typeof setTimeout>>>({});
  const lineReorderBase = useRef<Record<string, string[]>>({});
  // Keyed to the SERVER arrays (not the pending-delete-filtered views): these
  // overrides must clear when fresh server data lands, not when a deletion is
  // merely hidden/undone client-side.
  useEffect(() => { setBlockOrder(null); blockReorderBase.current = null; }, [serverBlocks]);
  useEffect(() => { setLineOrder({}); lineReorderBase.current = {}; setLineBlockOverride({}); }, [serverLines]);
  useEffect(() => () => {
    if (blockReorderTimer.current) clearTimeout(blockReorderTimer.current);
    Object.values(lineReorderTimers.current).forEach(clearTimeout);
  }, []);

  // Optimistic line drafts so the right-rail "Live totals" can recompute from
  // in-progress edits instead of lagging behind the per-row optimistic totals.
  // Each EditableLineRow reports its effective values while they diverge from the
  // persisted line (and null once settled); the rail recomputes via the SAME
  // computeQuoteTotals the server uses, so it can never settle to a different
  // figure than the next GET returns.
  const [lineDrafts, setLineDrafts] = useState<Record<string, QuoteLineForMath>>({});
  const setLineDraft = useCallback((id: string, draft: QuoteLineForMath | null) => {
    setLineDrafts((m) => {
      if (!draft) {
        if (!(id in m)) return m;
        const n = { ...m }; delete n[id]; return n;
      }
      const prev = m[id];
      if (prev && prev.quantity === draft.quantity && prev.unitPrice === draft.unitPrice
        && (prev.unitCost ?? null) === (draft.unitCost ?? null)
        && prev.taxable === draft.taxable && prev.recurrence === draft.recurrence
        && (prev.depositEligible ?? false) === (draft.depositEligible ?? false)) return m;
      return { ...m, [id]: draft };
    });
  }, []);
  // Drop drafts for lines that no longer exist (removed) so a stale draft can't
  // skew the rail after a delete.
  useEffect(() => {
    setLineDrafts((m) => {
      const live = new Set(lines.map((l) => l.id));
      const stale = Object.keys(m).filter((id) => !live.has(id));
      if (stale.length === 0) return m;
      const n = { ...m }; stale.forEach((id) => delete n[id]); return n;
    });
  }, [lines]);

  // The tax rate is read-only in the editor: the server re-resolves it (org tax
  // settings → partner default) on every draft change and on open, and freezes
  // it at send (#7507), so the rail always computes with the committed rate.
  const effectiveRate = quote.taxRate ? parseFloat(quote.taxRate) : null;

  // The figures the rail renders: optimistic recompute when any line is
  // mid-edit OR a deletion sits in its undo grace window (the server totals
  // still include the hidden line until the deferred DELETE lands), otherwise
  // the authoritative server values.
  const hasPendingDeletes = pendingDeletedLineIds.size > 0 || pendingDeletedBlockIds.size > 0;
  useEffect(() => { onRemovalsWaitingChange?.(hasPendingDeletes); }, [hasPendingDeletes, onRemovalsWaitingChange]);
  useEffect(() => () => onRemovalsWaitingChange?.(false), [onRemovalsWaitingChange]);
  const optimisticTotals = useMemo<QuoteTotals | null>(() => {
    if (Object.keys(lineDrafts).length === 0 && !hasPendingDeletes) return null;
    const merged: QuoteLineForMath[] = lines.map((l) => {
      const d = lineDrafts[l.id];
      return d ?? {
        quantity: l.quantity, unitPrice: l.unitPrice, taxable: l.taxable,
        customerVisible: l.customerVisible, recurrence: l.recurrence,
      };
    });
    return computeQuoteTotals(merged, effectiveRate, undefined, quote.currencyCode);
  }, [lineDrafts, lines, effectiveRate, hasPendingDeletes, quote.currencyCode]);
  const railOneTime = optimisticTotals?.oneTimeTotal ?? quote.oneTimeTotal;
  const railMonthly = optimisticTotals?.monthlyRecurringTotal ?? quote.monthlyRecurringTotal;
  const railAnnual = optimisticTotals?.annualRecurringTotal ?? quote.annualRecurringTotal;
  const railSubtotal = optimisticTotals?.subtotal ?? quote.subtotal;
  const railTax = optimisticTotals?.taxTotal ?? quote.taxTotal;
  const railTotal = optimisticTotals?.total ?? quote.total;
  const railDue = optimisticTotals?.dueOnAcceptanceTotal ?? quote.dueOnAcceptanceTotal ?? quote.oneTimeTotal;

  // Live deposit + category breakdown. Unlike the figures above (which fall back
  // to the server values at rest), these ALWAYS recompute from the current lines
  // (persisted + in-progress drafts) and the current deposit-control state, so the
  // "Deposit due" figure tracks a percent edit or a deposit-eligible toggle before
  // the blur-save round-trips. It uses the SAME shared computeQuoteTotals the server
  // recomputes with, so it can never settle to a different figure than the next GET
  // returns. Deposit-eligibility/itemType come from the persisted line unless a row
  // reported them in its draft (a deposit-eligibility toggle).
  const mergedLines = useMemo<QuoteLineForMath[]>(
    () => lines.map((l) => {
      const d = lineDrafts[l.id];
      return {
        quantity: d?.quantity ?? l.quantity,
        unitPrice: d?.unitPrice ?? l.unitPrice,
        unitCost: d?.unitCost ?? l.unitCost,
        taxable: d?.taxable ?? l.taxable,
        customerVisible: l.customerVisible,
        recurrence: d?.recurrence ?? l.recurrence,
        depositEligible: d?.depositEligible ?? l.depositEligible ?? false,
        itemType: d?.itemType ?? l.itemType ?? null,
      };
    }),
    [lines, lineDrafts],
  );
  // Out of range or empty it is no deposit at all, and has its own message.
  const depositRefused = depositPercentUnsaved && isRefused('deposit-percent') && parseDepositPercent(depositPercentDraft).pct != null;
  const depositConfig = useMemo<QuoteDepositConfig>(
    // A blank percent draft normalizes to NaN, which computeQuoteTotals treats
    // as "no deposit" — the live rail simply shows no deposit row mid-edit.
    // An OUT-OF-RANGE draft (kept in the field with its inline error) is fed
    // through as blank too, so the rail never computes a deposit from a value
    // that can't be saved (e.g. 150% showing 1.5× the due figure).
    // A REFUSED percent stays in its field, marked as unsaved; the customer would get the
    // stored deposit, so that is the one the totals show.
    () => (depositRefused
      ? toQuoteDepositConfig(quote.depositType ?? 'none', quote.depositPercent ?? '')
      : toQuoteDepositConfig(depositType, parseDepositPercent(depositPercentDraft).pct != null ? depositPercentDraft.trim() : '')),
    [depositRefused, quote.depositType, quote.depositPercent, depositType, depositPercentDraft, parseDepositPercent],
  );
  const liveDepositTotals = useMemo(
    () => computeQuoteTotals(mergedLines, effectiveRate, depositConfig, quote.currencyCode),
    [mergedLines, effectiveRate, depositConfig, quote.currencyCode],
  );
  const railDeposit = liveDepositTotals.depositDueTotal;
  const railBreakdown = liveDepositTotals.categoryBreakdown;
  const depositSelectMode = depositType === 'selected_lines';

  // The full "Live totals" sentence a screen reader would announce. The visible
  // figures above update live (per keystroke), but re-announcing this whole
  // sentence on every keypress is SR chatter, so the announcement is DEBOUNCED to
  // settle-time (below) — only the debounced copy feeds the role="status" node.
  const srSentence = useMemo(
    () => {
      const values = {
        oneTime: formatMoney(railOneTime, currency),
        monthly: formatMoney(railMonthly, currency),
        annual: formatMoney(railAnnual, currency),
        due: formatMoney(railDue, currency),
      };
      return Number(railTax) > 0
        ? t('quotes.editor.liveTotals.srUpdatedWithTax', { ...values, tax: formatMoney(railTax, currency) })
        : t('quotes.editor.liveTotals.srUpdated', values);
    },
    [railOneTime, railMonthly, railAnnual, railTax, railDue, currency, t],
  );

  // Debounced announcement: the status node's text only updates ~800ms after the
  // last change, so a screen reader announces the settled totals once per edit
  // burst instead of re-reading the sentence on every keystroke. The VISIBLE
  // numbers are unaffected — they still track `rail*` live. Starts empty so the
  // very first settle is the first announcement (a status node ignores its
  // initial content anyway).
  const SR_SETTLE_MS = 800;
  const [srAnnouncement, setSrAnnouncement] = useState('');
  const srTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // What the announcement is ABOUT: the figures themselves, independent of the
  // sentence that wraps them. Gating on this rather than on `srSentence` is the
  // #2151 fix — the sentence also changes when nothing about the quote does.
  // i18n resources arriving after the first paint rewrite the sentence TEXT
  // (raw key → real copy) on a quote nobody has touched, which refires an effect
  // keyed on the sentence. A skip-the-first-render guard can't help: that is the
  // SECOND run, so it sailed through and announced the untouched totals ~800ms
  // after load. Keying on the figures makes any copy-only change a no-op.
  const srTotalsKey = useMemo(
    () => [railOneTime, railMonthly, railAnnual, railTax, railDue, currency].join('|'),
    [railOneTime, railMonthly, railAnnual, railTax, railDue, currency],
  );
  // The sentence is read at FIRE time, not scheduled with the timer, so a burst
  // that settles after the i18n resources land still announces real copy.
  const srSentenceRef = useRef(srSentence);
  useEffect(() => { srSentenceRef.current = srSentence; }, [srSentence]);
  // The first run only records the mount-time figures as the baseline: they are
  // what the visible rail already shows, so they are never announced. Only a
  // CHANGE from them (an edit) reaches the debounce below.
  const srFirstKey = useRef(true);
  useEffect(() => {
    if (srFirstKey.current) { srFirstKey.current = false; return; }
    srTimer.current = setTimeout(() => setSrAnnouncement(srSentenceRef.current), SR_SETTLE_MS);
    // Cleanup runs on unmount AND before the next key change, which is exactly
    // the debounce reset: a second edit inside the settle window replaces the
    // pending announcement rather than queuing another one.
    return () => { if (srTimer.current) clearTimeout(srTimer.current); };
  }, [srTotalsKey]);

  // Internal net-profit summary for the rail's "Margin (internal)" block. Built
  // over the SAME merged line set as the totals: draft-or-persisted values plus
  // each line's cost (draft cost from a cost-only edit, else the persisted cost).
  // computeQuoteProfit does the cents math — pass it the raw read-model strings.
  const profit = useMemo<QuoteProfit>(
    () => computeQuoteProfit(lines.map((l) => {
      const d = lineDrafts[l.id];
      return {
        quantity: d?.quantity ?? l.quantity,
        unitPrice: d?.unitPrice ?? l.unitPrice,
        taxable: d?.taxable ?? l.taxable,
        customerVisible: l.customerVisible,
        recurrence: d?.recurrence ?? l.recurrence,
        unitCost: d?.unitCost ?? l.unitCost,
      };
    })),
    [lines, lineDrafts],
  );

  // Apply an optimistic id ordering over a base list, but only if it's a clean
  // permutation (same membership) — otherwise fall back to the server order.
  const applyOrder = <T extends { id: string }>(base: T[], order: string[] | undefined): T[] => {
    if (!order) return base;
    const byId = new Map(base.map((x) => [x.id, x]));
    const ordered = order.map((id) => byId.get(id)).filter((x): x is T => x !== undefined);
    return ordered.length === base.length ? ordered : base;
  };

  const sortedBlocks = useMemo(
    () => applyOrder([...blocks].sort((a, b) => a.sortOrder - b.sortOrder), blockOrder ?? undefined),
    [blocks, blockOrder],
  );

  // The quote's pricing panels, in document order — the "Move to…" menu offers
  // every panel except the line's own. Label precedence mirrors the BlockCard
  // header: the author's table label, else "Pricing table N" by position.
  const pricingBlocks = useMemo(
    () => sortedBlocks.filter((b) => b.blockType === 'line_items'),
    [sortedBlocks],
  );
  const pricingBlockLabel = useCallback((b: QuoteBlock) => {
    const label = ((b.content?.label as string | undefined) ?? '').trim();
    if (label) return label;
    return t('quotes.editor.table.fallbackName', { number: pricingBlocks.findIndex((x) => x.id === b.id) + 1 });
  }, [pricingBlocks, t]);

  const linesForBlock = useCallback(
    (blockId: string) =>
      applyOrder(
        lines
          .filter((l) => (lineBlockOverride[l.id] ?? l.blockId) === blockId)
          .sort((a, b) => a.sortOrder - b.sortOrder),
        lineOrder[blockId],
      ),
    [lines, lineOrder, lineBlockOverride],
  );

  // Kicks off the "Tidy all descriptions" queue for one block. Only lines that
  // currently have a description are queued — an empty description would just
  // hit PolishButton's "enter text first" guard for nothing. `tidyTotalRef`
  // remembers how many were queued so the completion toast can report a count
  // after `tidyQueue` has drained to empty.
  const tidyTotalRef = useRef(0);
  const startTidyAll = useCallback((blockId: string) => {
    const ids = linesForBlock(blockId)
      .filter((l) => (l.description ?? '').trim())
      .map((l) => l.id);
    if (ids.length === 0) {
      showToast({ message: t('quotes.editor.tidyAll.noDescriptions'), type: 'warning' });
      return;
    }
    tidyTotalRef.current = ids.length;
    setTidyBlockId(blockId);
    setTidyQueue(ids);
  }, [linesForBlock, t]);

  // Drop a queued line id that no longer exists (e.g. removed mid-tidy) without
  // opening a preview for it.
  useEffect(() => {
    if (tidyQueue.length === 0) return;
    if (!lines.some((l) => l.id === tidyQueue[0])) setTidyQueue((q) => q.slice(1));
  }, [tidyQueue, lines]);

  // Completion toast once the queue fully drains.
  useEffect(() => {
    if (tidyBlockId !== null && tidyQueue.length === 0) {
      setTidyBlockId(null);
      showToast({ message: t('quotes.editor.tidyAll.complete', { count: tidyTotalRef.current }), type: 'success' });
    }
  }, [tidyBlockId, tidyQueue, t]);

  // ---- document outline (rail "Contents") ---------------------------------
  // A quiet block-level nav for long quotes: each entry jumps to (and focuses)
  // its block. Labels mirror what the canvas shows — the author's own text
  // where one exists (table label, heading text, contract label), else the
  // block's own text, else the block-type name (see outlineLabels below).
  // Only rendered with 2+ blocks: a
  // one-block quote has nothing to navigate.
  const blockContainerRefs = useRef<Map<string, HTMLDivElement>>(new Map());
  const setBlockContainerRef = useCallback((blockId: string, el: HTMLDivElement | null) => {
    if (el) blockContainerRefs.current.set(blockId, el);
    else blockContainerRefs.current.delete(blockId);
  }, []);
  // Unnamed rich text / image / table / callout blocks read from their own
  // words, else "<type> · <nearest heading above>" (#9867) — a long proposal
  // otherwise lists "Rich text" and "Image" several times each.
  const outlineLabels = useMemo(() => {
    const typeName: Partial<Record<QuoteBlock['blockType'], string>> = {
      rich_text: t('quotes.editor.blockTypes.richText'),
      image: t('quotes.editor.blockTypes.image'),
      table: t('quotes.editor.blockTypes.table'),
      callout: t('quotes.editor.blockTypes.callout'),
    };
    const labels = new Map<string, string>();
    sortedBlocks.forEach((b, i) => {
      if (b.blockType === 'line_items') { labels.set(b.id, pricingBlockLabel(b)); return; }
      if (b.blockType === 'heading') {
        const text = ((b.content?.text as string | undefined) ?? '').trim();
        labels.set(b.id, text || t('quotes.editor.blockTypes.heading'));
        return;
      }
      if (b.blockType === 'contract') {
        const label = ((b.content?.label as string | undefined) ?? '').trim();
        labels.set(b.id, label || t('quotes.editor.blockTypes.contract'));
        return;
      }
      const own = blockContentLabel(b);
      if (own) { labels.set(b.id, own); return; }
      const type = typeName[b.blockType] ?? t('quotes.editor.blockTypes.richText');
      const heading = nearestHeadingAbove(sortedBlocks, i);
      labels.set(b.id, heading ? `${type} · ${heading}` : type);
    });
    return labels;
  }, [sortedBlocks, pricingBlockLabel, t]);
  // Scroll-position highlight: the outline marks the topmost block currently in
  // the viewport. IntersectionObserver is feature-detected — in jsdom (and any
  // environment without it) the outline simply renders with no active entry.
  const [activeOutlineId, setActiveOutlineId] = useState<string | null>(null);
  const visibleBlockIds = useRef<Set<string>>(new Set());
  useEffect(() => {
    if (typeof IntersectionObserver === 'undefined') return; // graceful no-op (jsdom)
    const idsInOrder = sortedBlocks.map((b) => b.id);
    const io = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        const id = (entry.target as HTMLElement).dataset.outlineBlockId;
        if (!id) continue;
        if (entry.isIntersecting) visibleBlockIds.current.add(id);
        else visibleBlockIds.current.delete(id);
      }
      setActiveOutlineId(idsInOrder.find((id) => visibleBlockIds.current.has(id)) ?? null);
    });
    for (const id of idsInOrder) {
      const el = blockContainerRefs.current.get(id);
      if (el) io.observe(el);
    }
    return () => { io.disconnect(); visibleBlockIds.current.clear(); };
  }, [sortedBlocks]);
  // Jump: smooth-scroll the block into view (instant under reduced motion) and
  // move focus to the block container (tabIndex=-1) so a keyboard/SR user's
  // reading position follows the visual jump.
  const jumpToBlock = useCallback((blockId: string) => {
    const el = blockContainerRefs.current.get(blockId);
    if (!el) return;
    scrollWithinNearest(el, { block: 'start', behavior: 'smooth' });
    el.focus({ preventScroll: true });
  }, []);

  // Keyboard shortcut: Alt+ArrowDown / Alt+ArrowUp jumps to the next/previous
  // block, reusing the outline's own jumpToBlock (same scroll + focus contract).
  // Scoped to a keydown handler on the blocks column (not document-level) and
  // gated on the Alt modifier specifically so it can never fire while a writer
  // is just typing into a name/description field — a bare arrow key inside an
  // input is left completely alone. "Current" block is whichever container the
  // focused element lives inside, falling back to the outline's scroll-position
  // highlight, then the first block.
  const jumpRelativeBlock = useCallback((direction: 1 | -1) => {
    const ids = sortedBlocks.map((b) => b.id);
    if (ids.length === 0) return;
    const activeEl = typeof document !== 'undefined' ? (document.activeElement as HTMLElement | null) : null;
    const containerEl = activeEl?.closest<HTMLElement>('[data-outline-block-id]');
    const currentId = containerEl?.dataset.outlineBlockId ?? activeOutlineId ?? ids[0];
    const idx = ids.indexOf(currentId);
    const nextIdx = idx === -1 ? (direction === 1 ? 0 : ids.length - 1) : Math.min(ids.length - 1, Math.max(0, idx + direction));
    jumpToBlock(ids[nextIdx]);
  }, [sortedBlocks, activeOutlineId, jumpToBlock]);
  const onBlocksColumnKeyDown = useCallback((e: React.KeyboardEvent) => {
    if (!e.altKey || (e.key !== 'ArrowDown' && e.key !== 'ArrowUp')) return;
    e.preventDefault();
    jumpRelativeBlock(e.key === 'ArrowDown' ? 1 : -1);
  }, [jumpRelativeBlock]);

  // Orphan lines: `block_id` is nullable, and `linesForBlock` can never surface
  // them (a null blockId matches no block id, ever). They are NOT invisible to
  // the customer — the PDF, the portal and the Preview all render them, and
  // quoteMath counts them in every total — so the editor renders them in a
  // dedicated bucket below the document (see UnassignedLines). An optimistic
  // move writes a real block id into lineBlockOverride, which drops the line
  // out of this list on the same tick it lands in its target panel.
  const orphanLines = useMemo(
    () =>
      lines
        .filter((l) => (lineBlockOverride[l.id] ?? l.blockId) === null)
        .sort((a, b) => a.sortOrder - b.sortOrder),
    [lines, lineBlockOverride],
  );

  // Reveal-on-demand plumbing for the rail's actionable "missing cost" notice
  // (MarginPanel → here → QuoteLineRows): line ids missing a cost, filtered to
  // customerVisible (mirroring computeQuoteProfit's own inclusion rule, so the
  // reveal target is always one of the lines the count actually describes) and
  // walked in the SAME document order the canvas renders — each pricing block
  // in sortOrder, then that block's own line order. Orphan lines (rendered by
  // UnassignedLines, a separate surface) are deliberately excluded: there is no
  // reveal target there, so a click that lands on one just no-ops rather than
  // throwing.
  const missingCostLineIds = useMemo(() => {
    const ids: string[] = [];
    for (const block of pricingBlocks) {
      for (const l of linesForBlock(block.id)) {
        if (!l.customerVisible) continue;
        const cost = lineDrafts[l.id]?.unitCost ?? l.unitCost;
        if (cost === null || cost === undefined || cost === '') ids.push(l.id);
      }
    }
    return ids;
  }, [pricingBlocks, linesForBlock, lineDrafts]);
  // Bumps on every click so the SAME first offender can be re-revealed (e.g.
  // the user scrolled away) — a repeated lineId alone wouldn't re-trigger the
  // row's reveal effect.
  const revealNonceRef = useRef(0);
  const [revealRequest, setRevealRequest] = useState<{ lineId: string; nonce: number } | null>(null);
  const revealFirstMissingCost = useCallback(() => {
    const id = missingCostLineIds[0];
    if (!id) return;
    revealNonceRef.current += 1;
    setRevealRequest({ lineId: id, nonce: revealNonceRef.current });
  }, [missingCostLineIds]);

  // ---- add contract block --------------------------------------------------
  // Lazy-load the template library the first time the Contract add type opens,
  // so the picker never fires a request for quotes the tech never attaches a
  // contract to. A failed read is said at the picker, with Retry, and opening the
  // type again reads again; it never counts as "no templates".
  const loadContractTemplates = useCallback(() => {
    setContractTemplatesStatus('loading');
    void runAction<ContractTemplateWithLatest[]>({
      request: () => listContractTemplates(),
      errorFallback: stableT('quotes.editor.errors.loadContractTemplates'),
      onUnauthorized: UNAUTHORIZED,
      parseSuccess: (d) => (d as { data: ContractTemplateWithLatest[] }).data,
    })
      .then((list) => {
        if (!Array.isArray(list)) throw new Error('malformed contract template response');
        setContractTemplates(list);
        setContractTemplatesStatus('ready');
      })
      .catch(() => setContractTemplatesStatus('error'));
  }, [stableT]);
  useEffect(() => {
    if (addType !== 'contract') return;
    setContractTemplatesStatus((cur) => (cur === 'error' ? 'idle' : cur));
  }, [addType]);
  useEffect(() => {
    if (addType === 'contract' && contractTemplatesStatus === 'idle') loadContractTemplates();
  }, [addType, contractTemplatesStatus, loadContractTemplates]);

  // Pick a template → resolve its latest PUBLISHED version (fetch the detail so a
  // newer unpublished draft never gets pinned) and seed the manual variable form.
  const pickContractTemplate = useCallback((templateId: string) => {
    setContractTemplateId(templateId);
    setContractVersion(null);
    setContractNoPublished(false);
    setContractVarValues({});
    setContractVarErrors({});
    if (!templateId) return;
    void runAction<ContractTemplateDetail>({
      request: () => getContractTemplate(templateId),
      errorFallback: t('quotes.editor.errors.loadContractTemplates'),
      onUnauthorized: UNAUTHORIZED,
      parseSuccess: (d) => (d as { data: ContractTemplateDetail }).data,
    })
      .then((tplDetail) => {
        const version = latestPublishedVersion(tplDetail);
        if (!version) { setContractNoPublished(true); return; }
        setContractVersion(version);
        // Seed manual variables to '' so the form is controlled from the start.
        const seed: Record<string, string> = {};
        for (const v of version.declaredVariables) {
          if (v.kind === 'manual') seed[v.name] = '';
        }
        setContractVarValues(seed);
      })
      .catch(() => { /* toast already shown */ });
  }, [t]);

  const resetContractForm = useCallback(() => {
    setContractTemplateId('');
    setContractVersion(null);
    setContractNoPublished(false);
    setContractVarValues({});
    setContractVarErrors({});
    setContractLabel('');
  }, []);

  // ---- cover page ----------------------------------------------------------
  // Local mirror of the persisted cover page, so the toggle/title/prepared-for
  // update instantly; resynced from the server after each save's refresh().
  const coverFromQuote = useCallback((cp: typeof quote.coverPage): CoverPage => ({
    enabled: cp?.enabled ?? false,
    showPreparedBy: cp?.showPreparedBy ?? true,
    ...(cp?.title != null ? { title: cp.title } : {}),
    ...(cp?.coverImageId != null ? { coverImageId: cp.coverImageId } : {}),
    ...(cp?.preparedForName != null ? { preparedForName: cp.preparedForName } : {}),
    // Only carried when on, so existing cover saves keep their exact payload.
    ...(cp?.showContents ? { showContents: true } : {}),
  }), []);
  const [coverSaved, flashCoverSaved] = useSavedFlash();
  const [cover, setCover] = useState<CoverPage>(() => coverFromQuote(quote.coverPage));
  // Guard the resync exactly like the ContractBlockEditor / heading / rich-text
  // mirrors: only overwrite the local draft from the server when the user hasn't
  // diverged (local === last-synced). Otherwise an unrelated save's refresh()
  // would clobber un-blurred title/prepared-for keystrokes mid-edit.
  const lastSyncedCover = useRef(JSON.stringify(coverFromQuote(quote.coverPage)));
  useEffect(() => {
    const next = coverFromQuote(quote.coverPage);
    const nextStr = JSON.stringify(next);
    // Capture the previously-synced value before mutating the ref so the
    // comparison is deterministic regardless of when React runs the updater.
    const previous = lastSyncedCover.current;
    lastSyncedCover.current = nextStr;
    setCover((cur) => (JSON.stringify(cur) === previous ? next : cur));
  }, [quote.coverPage, coverFromQuote]);
  // Always-current cover snapshot for async callbacks that must not capture a
  // stale `cover` closure (uploadCoverImage's post-upload saveCover).
  const coverRef = useRef(cover);
  useEffect(() => { coverRef.current = cover; }, [cover]);

  // Persist a cover-page change. Drops empty title/preparedForName so a cleared
  // field round-trips as "unset" rather than an empty string, and always carries
  // enabled + showPreparedBy forward (updateQuote replaces cover_page wholesale).
  const saveCover = useCallback((next: CoverPage) => {
    setCover(next);
    const body: CoverPage = { enabled: next.enabled, showPreparedBy: next.showPreparedBy };
    if (next.title?.trim()) body.title = next.title.trim();
    if (next.coverImageId) body.coverImageId = next.coverImageId;
    if (next.preparedForName?.trim()) body.preparedForName = next.preparedForName.trim();
    // Carried on every cover save (the row is replaced wholesale), so editing
    // the cover title can't silently switch the contents list off.
    if (next.showContents) body.showContents = true;
    release('cover');
    // Leaving a field saves the page also when nothing changed: nothing to say then.
    const changed = JSON.stringify(next) !== lastSyncedCover.current;
    void runScoped('cover-page', async () => {
      await runAction({
        request: () => updateQuote(quote.id, { coverPage: body }),
        errorFallback: t('quotes.editor.errors.saveCoverPage'),
        onUnauthorized: UNAUTHORIZED,
      });
      refresh();
    }, t('quotes.editor.errors.saveCoverPage')).then((ok) => { if (!ok) refuse('cover'); else if (changed) flashCoverSaved(); });
  }, [quote.id, refresh, runScoped, refuse, release, flashCoverSaved, t]);
  const coverUnsaved = (key: 'title' | 'preparedForName') => isHeld('cover') && (cover[key]?.trim() ?? '') !== (quote.coverPage?.[key]?.trim() ?? '');
  const coverTitleUnsaved = coverUnsaved('title');
  const coverForUnsaved = coverUnsaved('preparedForName');
  // A refused switch or picture: shown as chosen, and the quote still has the other one.
  const stored = coverFromQuote(quote.coverPage);
  const coverChoice: RefusedField | null = !isHeld('cover') || isPending('cover-page') ? null
    : cover.enabled !== stored.enabled ? { name: t('quotes.editor.coverPage.enable'), fieldId: 'quote-cover-page-enabled' }
      : cover.showContents !== stored.showContents ? { name: t('quotes.editor.coverPage.showContents'), fieldId: 'quote-contents-enabled' }
        : cover.showPreparedBy !== stored.showPreparedBy ? { name: t('quotes.editor.coverPage.showPreparedBy'), fieldId: 'quote-cover-page-show-prepared-by' }
          : (cover.coverImageId ?? null) !== (stored.coverImageId ?? null) ? { name: t('quotes.editor.coverPage.imageLabel'), fieldId: 'quote-cover-page-image' }
            : null;
  const coverChoiceUnsaved = coverChoice !== null;

  // What the page would lose if it were left now (the header's title, each section and
  // each line say it for themselves). A field whose save is on its way is not lost, and
  // neither is a deletion in its undo time: `pagehide` sends that one.
  //
  // Refused AND still different: that holds Send too. Both halves are required. Failure
  // alone keeps blocking after the person types the old value back in, and a difference
  // alone fires between a save that went well and the read after it.
  const typed = (key: string, dirty: boolean, draft: string, stored: string) => dirty && !isPending(key) && draft !== stored;
  useUnsavedForm(typed('expiry', expiryDirty, expiry, (quote.expiryDate ?? '').slice(0, 10)),
    failedKeys.has('expiry') && { name: t('quotes.editor.intro.expiryLabel'), fieldId: 'quote-expiry-date' });
  useUnsavedForm(typed('intro', introDirty, introNotes, quote.introNotes ?? ''),
    failedKeys.has('intro') && { name: t('quotes.editor.intro.notesLabel'), fieldId: 'quote-intro-notes' });
  useUnsavedForm(typed('terms', termsDirty, terms, quote.termsAndConditions ?? ''),
    failedKeys.has('terms') && { name: t('quotes.editor.terms.title'), fieldId: 'quote-terms' });
  useUnsavedForm(typed('footer', footerDirty, footer, quote.terms ?? ''),
    failedKeys.has('footer') && { name: t('quotes.editor.footer.title'), fieldId: 'quote-footer' });
  useUnsavedForm(coverTitleUnsaved || coverForUnsaved || coverChoiceUnsaved, isRefused('cover') && (coverChoice
    ?? (coverTitleUnsaved ? { name: t('quotes.editor.coverPage.titleLabel'), fieldId: 'quote-cover-page-title' }
      : { name: t('quotes.editor.coverPage.preparedForLabel'), fieldId: 'quote-cover-page-prepared-for' })));
  // A refused cost, SKU or part number while the costs are hidden.
  useShownField((fieldId) => {
    if (!showInternal && document.getElementById(fieldId)?.closest('[data-testid^="quote-line-internal-"]')) toggleShowInternal();
  });
  useUnsavedForm(depositPercentUnsaved,
    isRefused('deposit-percent') && { name: t('quotes.editor.deposit.percent'), fieldId: 'quote-deposit-percent' });
  // A new section counts from its first typed character or chosen picture, whichever kind
  // is shown: the other kinds keep what was typed. A kind, a place or a style alone does not.
  useUnsavedForm(!isPending('add-block') && (imageFile !== null || hasText(
    headingText, richText, tableLabel, imageCaption, imageUrl, contractLabel, ...Object.values(contractVarValues),
    calloutFormState.title, calloutFormState.html, tableFormState.caption,
    ...tableFormState.columns.map((column) => column.label), ...tableFormState.rows.flatMap((row) => row.cells),
  )));

  const uploadCoverImage = useCallback((file: File) => {
    if (file.size > 5 * 1024 * 1024) {
      handleActionError(new Error('image too large'), t('quotes.editor.errors.imageTooLarge'));
      return;
    }
    void runScoped('cover-image', async () => {
      const uploaded = await runAction<{ imageId: string }>({
        request: () => uploadQuoteImage(quote.id, file),
        errorFallback: t('quotes.editor.errors.uploadImage'),
        onUnauthorized: UNAUTHORIZED,
        parseSuccess: (d) => (d as { data: { imageId: string } }).data,
      });
      // Read the LATEST cover (ref, not the closure's `cover`) so a title typed
      // during a slow upload isn't dropped by this post-upload save.
      saveCover({ ...coverRef.current, coverImageId: uploaded.imageId });
    }, t('quotes.editor.errors.uploadImage'));
  }, [quote.id, saveCover, runScoped, t]);

  // ---- add block -----------------------------------------------------------
  // Reorder a just-created block into the gap the user picked (insertAt).
  // Best-effort: a failed reorder toasts and the block stays at the end.
  const positionNewBlock = useCallback(async (created: { id?: string } | undefined) => {
    if (insertAt == null || !created?.id) return;
    const ids = sortedBlocks.map((b) => b.id);
    ids.splice(Math.min(insertAt, ids.length), 0, created.id);
    try {
      await runAction({
        request: () => reorderBlocksApi(quote.id, { blockIds: withPendingDeletedBlockIds(ids) }),
        errorFallback: t('quotes.editor.errors.reorderSections'),
        onUnauthorized: UNAUTHORIZED,
      });
    } catch { /* toasted; the new section simply lands at the end */ }
  }, [insertAt, sortedBlocks, quote.id, withPendingDeletedBlockIds, t]);

  /**
   * The tail every add-block branch runs AFTER the POST has already created the
   * block server-side: reposition it, clear the form, resync the canvas. Two
   * rules close #3519 for every branch that routes through here — which is the
   * catch: nothing enforces that routing, so a NEW block type must call this
   * helper rather than re-inlining `positionNewBlock` + reset + `refresh()`,
   * or it reopens the bug. (Line creation had the unfixed twin of this problem;
   * it now runs the same one-shot resync-and-warn tail via `finishLineCreate`,
   * see below — #4286.)
   *
   * 1. It never throws. A throw would escape into `runScoped`'s catch and toast
   *    "Could not add the section" over a block that DOES exist — the copy that
   *    invites a re-submit, which is how four uploads became ~10 duplicate
   *    image blocks in production.
   * 2. If the canvas does not catch up, it says so. Add-block deliberately has
   *    no success toast because "the new section visibly appears" IS the
   *    signal; when the refetch fails that signal degrades to silence, and
   *    silence is what the user reads as "nothing happened".
   *
   * The form reset sits in a `finally` so a failed reposition can't leave the
   * picked file and the open insert-gap sitting there looking like work still
   * in flight.
   *
   * The resync deliberately goes through `resync()` rather than the coalescing
   * `refresh()`: adding a section is a one-shot action, not the tab-through
   * burst the throttle exists to cap, and its outcome report must not sit
   * behind a cooldown window. Worst case this costs one extra GET per add,
   * when an unrelated edit already has the window open.
   */
  const finishBlockCreate = useCallback(async (
    created: { id?: string } | undefined,
    resetForm: () => void,
  ): Promise<void> => {
    let resynced = false;
    try {
      try {
        // Best-effort and self-toasting — see `positionNewBlock`.
        await positionNewBlock(created);
      } finally {
        resetForm();
        setInsertAt(null);
      }
      resynced = await resync();
    } catch (err) {
      // Rule 1 above. Keep the breadcrumb — the honest toast below is what the
      // user gets, but a silent catch would hide why the tail broke.
      console.error('[QuoteEditor] post-create tail failed after the block was created', err);
    }
    if (!resynced) {
      showToast({ message: t('quotes.editor.errors.sectionAddedListStale'), type: 'warning' });
    }
  }, [positionNewBlock, resync, t]);

  const submitBlock = useCallback(async () => {
    // Image blocks have no block-update endpoint, so the file must exist before
    // the block: upload it (POST /:id/images → { data: { imageId } }), then add
    // an image block with that imageId already in its content. Both steps go
    // through runAction so success/failure is always surfaced.
    if (addType === 'image') {
      // Resolve an imageId from EITHER an uploaded file or a pasted URL (the
      // server copies the bytes in — not a hotlink), then attach an image block.
      const source = imageSource;
      if (source === 'file' && !imageFile) return;
      if (source === 'url' && !imageUrl.trim()) return;
      // File path keeps the immediate client-side 5 MB check; for URLs the server
      // is the size authority (the fetched bytes aren't known here).
      if (source === 'file' && imageFile && imageFile.size > 5 * 1024 * 1024) {
        handleActionError(new Error('image too large'), t('quotes.editor.errors.imageTooLarge'));
        return;
      }
      await runScoped('add-block', async () => {
        const uploaded = await runAction<{ imageId: string }>({
          request: () => source === 'file'
            ? uploadQuoteImage(quote.id, imageFile!)
            : addQuoteImageFromUrl(quote.id, imageUrl.trim()),
          errorFallback: source === 'file'
            ? t('quotes.editor.errors.uploadImage')
            : t('quotes.editor.errors.fetchImageFromUrl'),
          // No success toast: the upload is an internal step of "add image block",
          // and the block itself appearing is the success signal (web-2).
          onUnauthorized: UNAUTHORIZED,
          parseSuccess: (d) => (d as { data: { imageId: string } }).data,
        });
        const createdImg = await runAction<{ id?: string }>({
          request: () => addBlock(quote.id, {
            blockType: 'image' as const,
            content: imageCaption.trim()
              ? { imageId: uploaded.imageId, caption: imageCaption.trim() }
              : { imageId: uploaded.imageId },
          }),
          errorFallback: t('quotes.editor.errors.imageAddedSectionFailed'),
          // No success toast — the image block visibly appears.
          onUnauthorized: UNAUTHORIZED,
          parseSuccess: (d) => { notifyStrippedMarkup(d); return (d as { data: { id?: string } }).data; },
        });
        await finishBlockCreate(createdImg, () => {
          setImageFile(null); setImageCaption(''); setImageUrl('');
          // The file input is uncontrolled, so clearing React state alone
          // leaves the chosen filename on screen beside a button that has gone
          // disabled ("no file picked") — visually identical to a submit still
          // in flight, which is half of what #3519 felt like from the outside.
          if (imageFileInputRef.current) imageFileInputRef.current.value = '';
        });
      }, t('quotes.editor.errors.addImageSection'));
      return;
    }

    if (addType === 'contract') {
      const version = contractVersion;
      if (!contractTemplateId || !version) return;
      const manualNames = version.declaredVariables.filter((v) => v.kind === 'manual').map((v) => v.name);
      // Client-side gate: a blank manual variable would fail the send-time
      // CONTRACT_VARIABLES_UNRESOLVED check, so catch it here with an inline error
      // on the offending input rather than letting the doomed send happen later.
      const missing = manualNames.filter((name) => !(contractVarValues[name] ?? '').trim());
      if (missing.length > 0) {
        setContractVarErrors(Object.fromEntries(missing.map((name) => [name, t('quotes.editor.contract.variableRequired')])));
        return;
      }
      const variableValues: Record<string, string> = {};
      for (const name of manualNames) variableValues[name] = (contractVarValues[name] ?? '').trim();
      setContractVarErrors({});
      await runScoped('add-block', async () => {
        let createdContract: { id?: string } | undefined;
        try {
          createdContract = await runAction<{ id?: string }>({
            request: () => addBlock(quote.id, {
              blockType: 'contract' as const,
              content: {
                templateId: contractTemplateId,
                templateVersionId: version.id,
                variableValues,
                ...(contractLabel.trim() ? { label: contractLabel.trim() } : {}),
              },
            } as QuoteBlockInput),
            errorFallback: t('quotes.editor.errors.addContractSection'),
            // No success toast — the contract block visibly appears.
            onUnauthorized: UNAUTHORIZED,
            parseSuccess: (d) => { notifyStrippedMarkup(d); return (d as { data: { id?: string } }).data; },
          });
        } catch (err) {
          // The attach route itself only rejects with INVALID_CONTRACT_TEMPLATE —
          // the unresolved-variables gate (CONTRACT_VARIABLES_UNRESOLVED) fires at
          // SEND, not here (the client-side gate above already blocks blank manual
          // vars pre-attach). Kept defensively: if a future server change ever
          // surfaces that code at attach, map the names back to inline input errors.
          if (err instanceof ActionError && err.code === 'CONTRACT_VARIABLES_UNRESOLVED') {
            const named = unresolvedNamesFromMessage(err.message, manualNames);
            const targets = named.length > 0 ? named : manualNames;
            setContractVarErrors(Object.fromEntries(targets.map((name) => [name, t('quotes.editor.contract.variableUnresolved')])));
          }
          throw err;
        }
        await finishBlockCreate(createdContract, resetContractForm);
      }, t('quotes.editor.errors.addContractSection'));
      return;
    }

    if (addType === 'table') {
      await runScoped('add-block', async () => {
        const created = await runAction<{ id?: string }>({
          request: () => addBlock(quote.id, {
            blockType: 'table' as const,
            content: tableFormToContent(tableFormState),
          } as QuoteBlockInput),
          errorFallback: t('quotes.editor.errors.addSection'),
          // No success toast — the new table visibly appears in the block list.
          onUnauthorized: UNAUTHORIZED,
          parseSuccess: (d) => { notifyStrippedMarkup(d); return (d as { data: { id?: string } }).data; },
        });
        await finishBlockCreate(created, resetTableForm);
      }, t('quotes.editor.errors.addSection'));
      return;
    }

    if (addType === 'callout') {
      if (!calloutFormState.html.trim()) return;
      await runScoped('add-block', async () => {
        const created = await runAction<{ id?: string }>({
          request: () => addBlock(quote.id, {
            blockType: 'callout' as const,
            content: calloutFormToContent(calloutFormState),
          } as QuoteBlockInput),
          errorFallback: t('quotes.editor.errors.addSection'),
          // No success toast — the new callout visibly appears in the block list.
          onUnauthorized: UNAUTHORIZED,
          parseSuccess: (d) => { notifyStrippedMarkup(d); return (d as { data: { id?: string } }).data; },
        });
        await finishBlockCreate(created, resetCalloutForm);
      }, t('quotes.editor.errors.addSection'));
      return;
    }

    let body;
    if (addType === 'heading') {
      if (!headingText.trim()) return;
      body = { blockType: 'heading' as const, content: { text: headingText.trim(), level: 2 } };
    } else if (addType === 'rich_text') {
      if (!richText.trim()) return;
      body = { blockType: 'rich_text' as const, content: { html: richText } };
    } else {
      body = {
        blockType: 'line_items' as const,
        content: tableLabel.trim() ? { label: tableLabel.trim() } : {},
      };
    }
    await runScoped('add-block', async () => {
      const created = await runAction<{ id?: string }>({
        request: () => addBlock(quote.id, body),
        errorFallback: t('quotes.editor.errors.addSection'),
        // No success toast — the new section visibly appears in the block list.
        onUnauthorized: UNAUTHORIZED,
        parseSuccess: (d) => { notifyStrippedMarkup(d); return (d as { data: { id?: string } }).data; },
      });
      await finishBlockCreate(created, () => {
        setHeadingText(''); setRichText(''); setTableLabel('');
      });
    }, t('quotes.editor.errors.addSection'));
  }, [addType, headingText, richText, tableLabel, imageFile, imageCaption, imageSource, imageUrl, contractTemplateId, contractVersion, contractVarValues, contractLabel, resetContractForm, tableFormState, resetTableForm, calloutFormState, resetCalloutForm, finishBlockCreate, quote.id, runScoped, t]);


  // Removing a line_items block cascades to every line under it (server-side), so
  // the section-actions menu's Remove opens a confirm step instead of deleting outright.
  const [pendingRemove, setPendingRemove] = useState<QuoteBlock | null>(null);
  // Line removal is equally irreversible, so it gets the same confirm step the
  // block remove has (rather than deleting on a single click).
  const [pendingLineRemove, setPendingLineRemove] = useState<QuoteLine | null>(null);

  // Real block delete: removes the block and (server-side) any lines attached to
  // it. Works for every block type — heading, rich_text, and line_items — so the
  // "Remove" button is no longer a silent no-op for heading/rich_text blocks.
  // This is the deferred-flush executor (see startBlockDelete): the undo toast
  // at delete time is the user-facing feedback, so no success toast here — a
  // "Section removed" popping up seconds after the fact read as a second event.
  const removeBlock = useCallback((blockId: string) =>
    runScoped(pendingKey.block(blockId), async () => {
      await runAction({
        request: () => deleteBlock(quote.id, blockId),
        errorFallback: stableT('quotes.editor.errors.removeSection'),
        onUnauthorized: UNAUTHORIZED,
      });
      refresh();
    }, stableT('quotes.editor.errors.removeSection')),
  [quote.id, refresh, runScoped, stableT]);

  // ---- line mutations (scoped to a line_items block) ----------------------
  /**
   * Tail for every line-creation path below, once the POST has already
   * succeeded server-side. Same shape as `finishBlockCreate` and closes the
   * same defect (#3519) for line creation (#4286): these mutations
   * deliberately have no success toast of their own — the appended row and
   * the moving totals ARE the feedback — so a quiet refetch that fails after
   * a successful write must say so honestly, or the technician reads silence
   * as "nothing happened" and re-adds the same line, duplicating a billable
   * charge.
   *
   * Never throws (see `resync`), and goes through the one-shot `resync()`
   * rather than the coalescing `refresh()` for the same reason `finishBlockCreate`
   * does: adding a line is a one-shot action, not the tab-through burst the
   * throttle exists to cap, and its outcome report must not sit behind a
   * cooldown window.
   */
  const finishLineCreate = useCallback(async (): Promise<void> => {
    const resynced = await resync();
    if (!resynced) {
      showToast({ message: t('quotes.editor.errors.lineAddedListStale'), type: 'warning' });
    }
  }, [resync, t]);

  const doAddCatalog = useCallback(async (blockId: string, item: CatalogItem) => {
    await runAction({
      request: () => addCatalogLine(quote.id, { catalogItemId: item.id, quantity: 1, blockId }),
      errorFallback: t('quotes.editor.errors.addCatalogItem'),
      // Price-book gap (#3775): the server never converts, so an item with no
      // row in the quote's currency is refused with NO_PRICE_FOR_CURRENCY.
      // Name the currency so the tech knows what to add in the catalog.
      friendly: (code) => (code === 'NO_PRICE_FOR_CURRENCY'
        ? t('quotes.editor.errors.noPriceForCurrency', { currency: quote.currencyCode })
        : undefined),
      // No success toast: the new row visibly appears and the totals move —
      // toasting on top of that was noise that covered the rail's deposit
      // control. Failures still toast.
      onUnauthorized: UNAUTHORIZED,
    });
    await finishLineCreate();
  }, [quote.id, quote.currencyCode, finishLineCreate, t]);

  const addCatalog = useCallback((blockId: string, item: CatalogItem) =>
    runScoped(pendingKey.addLine(blockId), () => doAddCatalog(blockId, item), t('quotes.editor.errors.addCatalogItem')),
  [doAddCatalog, runScoped, t]);

  const resolveCatalogBySku = useCallback(async (sku: string): Promise<CatalogItem | null> => {
    const fromState = catalog.find((i) => i.sku === sku);
    if (fromState) return fromState;
    const res = await listCatalog({ search: sku, order: 'relevance', isActive: true, limit: 200 });
    // A failed lookup must NOT be treated as "not in catalog" — that would
    // re-import and could strand the line. Throw a plain Error so the caller's
    // handleActionError surfaces it (a manual ActionError would be assumed
    // already-toasted and swallowed).
    if (!res.ok) throw new Error('catalog lookup failed');
    const body = (await res.json().catch(() => null)) as { data?: CatalogItem[] } | null;
    return (body?.data ?? []).find((i) => i.sku === sku) ?? null;
  }, [catalog]);

  const importAndAddPax8 = useCallback((blockId: string, product: Pax8Product, term: Pax8PriceOption, sellPrice: number) =>
    runScoped(pendingKey.addLine(blockId), async () => {
      let item = product.vendorSku ? await resolveCatalogBySku(product.vendorSku) : null;
      if (!item) {
        item = await runAction<CatalogItem>({
          request: () => pax8Import({
            product: {
              source: 'pax8', pax8ProductId: product.pax8ProductId, name: product.name,
              vendorName: product.vendorName, vendorSku: product.vendorSku,
              commitmentTerm: term.commitmentTerm, billingTerm: term.billingTerm,
              // Trimmed uppercase ISO or explicit null — never coerced to USD.
              partnerBuyRate: term.partnerBuyRate, currency: feedCurrencyCode(term.currencyCode), raw: product.raw,
            },
            item: {
              name: product.name.slice(0, 255), sku: product.vendorSku, description: product.shortDescription,
              // The sell price was typed in the QUOTE's currency — store it in that
              // price-book row, never as the partner-currency legacy unitPrice.
              unitPrice: sellPrice, sellCurrency: quote.currencyCode,
              costBasis: term.partnerBuyRate != null ? Number(term.partnerBuyRate) : null,
            },
            // Match the EC Express add-line and the settings drawers: web-enrich
            // the raw vendor listing on import (best-effort; falls back to raw).
            aiCleanup: true,
          }),
          errorFallback: t('quotes.editor.errors.importPax8Product'),
          onUnauthorized: UNAUTHORIZED,
          parseSuccess: (d) => (d as { data: CatalogItem }).data,
        });
      }
      await doAddCatalog(blockId, item);
      refreshCatalog();
    }, t('quotes.editor.errors.addPax8Product')),
  [doAddCatalog, resolveCatalogBySku, refreshCatalog, runScoped, t, quote.currencyCode]);

  const importAndAddDistributor = useCallback((blockId: string, product: EcProduct, sellPrice: number) =>
    runScoped(pendingKey.addLine(blockId), async () => {
      // Check the catalog first: if this SKU is already imported, add the existing
      // item directly. This avoids the duplicate-SKU error toast (runAction toasts
      // the failure before throwing) firing on the common "already in catalog" path,
      // which otherwise produced a red error flash immediately followed by green
      // "Item added".
      let item = await resolveCatalogBySku(product.synnexSku);
      if (!item) {
        item = await runAction<CatalogItem>({
          request: () => ecExpressImport({
            // Trimmed uppercase ISO or explicit null — never coerced to USD.
            product: { ...product, currency: feedCurrencyCode(product.currency) },
            item: {
              name: product.name,
              sku: product.synnexSku || product.mfgPartNo || null,
              description: product.description ?? null,
              unitPrice: sellPrice,
              sellCurrency: quote.currencyCode,
              costBasis: product.cost != null && Number.isFinite(product.cost) ? Number(product.cost.toFixed(2)) : null,
            },
            // Tidy the raw distributor title into a readable name + description
            // server-side (best-effort; falls back to the raw values).
            aiCleanup: true,
          }),
          errorFallback: t('quotes.editor.errors.importDistributorItem'),
          // no success toast here — doAddCatalog's new row visibly appearing is the success signal
          onUnauthorized: UNAUTHORIZED,
          parseSuccess: (d) => (d as { data: CatalogItem }).data,
        });
      }
      await doAddCatalog(blockId, item);
      refreshCatalog(); // surface a newly-imported item in the catalog picker too
    }, t('quotes.editor.errors.addDistributorItem')),
  [doAddCatalog, resolveCatalogBySku, refreshCatalog, runScoped, t, quote.currencyCode]);

  const addManual = useCallback((
    blockId: string,
    form: {
      name: string; description: string; quantity?: string; unitPrice: string; cost: string; sku: string; partNumber: string;
      taxable: boolean; recurrence: QuoteLineRecurrence; saveToCatalog: boolean; contractLineType?: QuoteDeviceSetType;
      deviceRoles?: Exclude<DeviceRole, 'unknown'>[]; deviceGroupId?: string; siteId?: string; includedQuantity?: number;
      overageMode?: 'bill' | 'flag'; overageUnitPrice?: number;
    },
  ) => {
    // A line needs at least a title (name) or a description (mirrors the API refine).
    if (!form.name.trim() && !form.description.trim()) return Promise.resolve(false);
    // Guard qty 0 / non-numeric here too — the inline edit path already does, and
    // a silent $0-quantity line is a real footgun on the add path.
    const qtyNum = Number(form.quantity);
    if (!form.contractLineType && (!Number.isFinite(qtyNum) || qtyNum <= 0 || !Number.isInteger(qtyNum))) {
      handleActionError(new Error('invalid quantity'), t('quotes.editor.errors.quantityWholeGreaterThanZero'));
      return Promise.resolve(false);
    }
    // Guard the unit price too (parity with the inline edit path's commitPrice):
    // a negative/NaN price shouldn't depend on the server to reject it.
    const priceNum = Number(form.unitPrice);
    const tooManyDecimals = t('quotes.editor.errors.atMostTwoDecimals');
    const priceProblem = moneyError(form.unitPrice, t('quotes.editor.errors.unitPriceZeroOrMore'), tooManyDecimals);
    if (priceProblem) {
      handleActionError(new Error('invalid price'), priceProblem);
      return Promise.resolve(false);
    }
    // Cost is optional, but a non-empty entry must be valid — reject it the same way
    // commitCost does inline, rather than silently coercing bad input to null (which
    // would drop the user's cost and understate the margin with no feedback).
    const costEmpty = form.cost.trim() === '';
    const costNum = Number(form.cost);
    const costProblem = moneyError(form.cost, t('quotes.editor.errors.costZeroOrMore'), tooManyDecimals);
    if (costProblem) {
      handleActionError(new Error('invalid cost'), costProblem);
      return Promise.resolve(false);
    }
    return runScoped(pendingKey.addLine(blockId), async () => {
      await runAction({
        request: () => addManualLine(quote.id, {
          sourceType: 'manual',
          blockId,
          name: form.name.trim() || null,
          description: form.description.trim() || null,
          ...(form.contractLineType ? {} : { quantity: qtyNum }),
          unitPrice: priceNum,
          unitCost: costEmpty ? null : costNum,
          sku: form.sku.trim() || null,
          partNumber: form.partNumber.trim() || null,
          taxable: form.taxable,
          customerVisible: true,
          recurrence: form.recurrence,
          // Manual lines are never deposit-eligible by default (no catalog itemType
          // to infer hardware from); the user flags it later in the line editor.
          depositEligible: false,
          ...(form.contractLineType ? {
            contractLineType: form.contractLineType,
            deviceRoles: form.deviceRoles,
            deviceGroupId: form.deviceGroupId,
            siteId: form.siteId,
            includedQuantity: form.includedQuantity,
            overageMode: form.overageMode,
            overageUnitPrice: form.overageUnitPrice,
          } : {}),
        }),
        errorFallback: t('quotes.editor.errors.addLine'),
        // No success toast — the appended row is the feedback (see addCatalog).
        onUnauthorized: UNAUTHORIZED,
      });
      // Optionally persist the manual line to the product catalog for reuse.
      // This sits in a `finally` around `finishLineCreate()`: the manual LINE
      // already exists server-side by this point (the addManualLine call above
      // succeeded), so a failed catalog-save must not skip the resync — that
      // would reopen #4286 for this one branch, stranding the line with no
      // list refresh and no stale-list warning even though runAction's own
      // "saving it to the catalog failed" toast already fired.
      try {
        if (form.saveToCatalog) {
          await runAction({
            request: () => createCatalogItem({
              itemType: 'service',
              name: form.name.trim() || form.description.trim(),
              description: form.description.trim() || null,
              billingType: form.recurrence === 'one_time' ? 'one_time' : 'recurring',
              billingFrequency: form.recurrence === 'monthly'
                ? 'monthly'
                : form.recurrence === 'annual'
                  ? 'annual'
                  : null,
              // Price-book row in the quote's currency (the legacy unitPrice would be
              // stored as the PARTNER currency — wrong for a foreign-currency quote).
              prices: [{ currencyCode: quote.currencyCode, unitPrice: priceNum }],
              taxable: form.taxable,
            }),
            errorFallback: t('quotes.editor.errors.lineAddedCatalogSaveFailed'),
            successMessage: t('quotes.editor.success.savedToCatalog'),
            onUnauthorized: UNAUTHORIZED,
          });
          refreshCatalog();
        }
      } finally {
        await finishLineCreate();
      }
    }, t('quotes.editor.errors.addLine'));
  }, [quote.id, quote.currencyCode, finishLineCreate, refreshCatalog, runScoped, t]);

  // Deferred-flush executor for a line delete (see startLineDelete). No
  // success toast — the undo toast at delete time already told the user.
  const deleteLine = useCallback((lineId: string) =>
    runScoped(pendingKey.line(lineId), async () => {
      await runAction({
        request: () => removeLine(quote.id, lineId),
        errorFallback: stableT('quotes.editor.errors.removeLine'),
        onUnauthorized: UNAUTHORIZED,
      });
      refresh();
    }, stableT('quotes.editor.errors.removeLine')),
  [quote.id, refresh, runScoped, stableT]);

  // ---- deferred-deletion lifecycle (undo grace window) --------------------
  // undo → stop the clock, unhide (nothing was ever sent).
  // flush → fire the real DELETE through the existing delete path; on failure
  //         the item is honestly restored (it IS still there) on top of the
  //         path's own error toast.
  const undoLineDelete = useCallback((lineId: string) => {
    const key = pendingKey.line(lineId);
    const entry = pendingDeleteEntries.current.get(key);
    if (!entry || entry.kind !== 'line') return; // already flushed — the deletion is real now
    pendingDeleteEntries.current.delete(key);
    entry.clock.cancel();
    setPendingDeletedLineIds((s) => {
      const n = new Set(s);
      for (const r of entry.rows) n.delete(r.id);
      return n;
    });
  }, []);

  // The DELETEs on their way: who waits for the removals waits for these too.
  const sentDeletes = useRef<Set<Promise<boolean>>>(new Set());
  const sendDelete = useCallback((request: Promise<boolean>) => {
    sentDeletes.current.add(request);
    void request.finally(() => sentDeletes.current.delete(request));
    return request;
  }, []);

  const flushLineDelete = useCallback(async (lineId: string) => {
    const key = pendingKey.line(lineId);
    const entry = pendingDeleteEntries.current.get(key);
    if (!entry || entry.kind !== 'line') return; // undone, or another flush already owns it
    pendingDeleteEntries.current.delete(key);
    entry.clock.finish(); // takes the toast away; its own flush finds no entry
    // One DELETE for the parent row — the server FK-cascades bundle children.
    const ok = await sendDelete(deleteLine(lineId));
    if (!ok) {
      // Honest failure: the DELETE didn't land (already toasted by the delete
      // path), so the line is actually still there — put it back on screen.
      setPendingDeletedLineIds((s) => {
        const n = new Set(s);
        for (const r of entry.rows) n.delete(r.id);
        return n;
      });
    } else setDeletedIds((s) => new Set([...s, ...entry.rows.map((r) => r.id)]));
    // On success the ids stay hidden until the refetch drops the rows (the
    // retire effect near the top).
  }, [deleteLine, sendDelete]);

  const startLineDelete = useCallback((line: QuoteLine) => {
    const key = pendingKey.line(line.id);
    if (pendingDeleteEntries.current.has(key)) return;
    const blockId = lineBlockOverride[line.id] ?? line.blockId;
    const blockLines = blockId ? linesForBlock(blockId) : [];
    // Bundle children ride with their parent (the server cascade deletes
    // them), so they hide — and restore — as one unit.
    const memberIds = [line.id, ...lines.filter((l) => l.parentLineId === line.id).map((l) => l.id)];
    const rows = memberIds.map((id) => ({ id, index: Math.max(blockLines.findIndex((l) => l.id === id), 0) }));
    const clock = startUndoClock(UNDO_MS);
    clock.onEnd((undone) => { if (!undone) void flushLineDelete(line.id); });
    pendingDeleteEntries.current.set(key, { kind: 'line', id: line.id, blockId, rows, clock });
    setPendingDeletedLineIds((s) => {
      const n = new Set(s);
      for (const id of memberIds) n.add(id);
      return n;
    });
    showToast({
      type: 'undo',
      message: t('quotes.editor.undo.lineDeleted'),
      clock,
      onUndo: () => undoLineDelete(line.id),
    });
  }, [lines, lineBlockOverride, linesForBlock, flushLineDelete, undoLineDelete, t]);

  const undoBlockDelete = useCallback((blockId: string) => {
    const key = pendingKey.block(blockId);
    const entry = pendingDeleteEntries.current.get(key);
    if (!entry) return;
    pendingDeleteEntries.current.delete(key);
    entry.clock.cancel();
    setPendingDeletedBlockIds((s) => { const n = new Set(s); n.delete(blockId); return n; });
  }, []);

  const flushBlockDelete = useCallback(async (blockId: string) => {
    const key = pendingKey.block(blockId);
    const entry = pendingDeleteEntries.current.get(key);
    if (!entry) return;
    pendingDeleteEntries.current.delete(key);
    entry.clock.finish();
    const ok = await sendDelete(removeBlock(blockId));
    if (!ok) {
      setPendingDeletedBlockIds((s) => { const n = new Set(s); n.delete(blockId); return n; });
    } else setDeletedIds((s) => new Set(s).add(blockId));
  }, [removeBlock, sendDelete]);

  const startBlockDelete = useCallback((block: QuoteBlock) => {
    const key = pendingKey.block(block.id);
    if (pendingDeleteEntries.current.has(key)) return;
    // A pending line-deletion inside this section flushes NOW rather than
    // merging into the section's window: the user deleted that line as its own
    // action, so undoing the SECTION must not resurrect it — and its DELETE
    // must land before the section's cascade would have raced it.
    for (const e of [...pendingDeleteEntries.current.values()]) {
      if (e.kind === 'line' && e.blockId === block.id) void flushLineDelete(e.id);
    }
    const index = Math.max(sortedBlocks.findIndex((b) => b.id === block.id), 0);
    const clock = startUndoClock(UNDO_MS);
    clock.onEnd((undone) => { if (!undone) void flushBlockDelete(block.id); });
    pendingDeleteEntries.current.set(key, { kind: 'block', id: block.id, index, clock });
    setPendingDeletedBlockIds((s) => { const n = new Set(s); n.add(block.id); return n; });
    showToast({
      type: 'undo',
      message: t('quotes.editor.undo.sectionDeleted'),
      clock,
      onUndo: () => undoBlockDelete(block.id),
    });
  }, [sortedBlocks, flushLineDelete, flushBlockDelete, undoBlockDelete, t]);

  // Flush every deferred deletion immediately. Send (via the workspace),
  // unmount, page-hide and a pressed sign-out (after it the server refuses the
  // DELETE) all route through here — the grace window is a UI
  // nicety, never a way for a confirmed deletion to be lost or to outlive the
  // editor.
  const flushAllPendingDeletes = useCallback<SendRemovals>(async () => {
    for (const e of [...pendingDeleteEntries.current.values()]) {
      if (e.kind === 'line') void flushLineDelete(e.id);
      else void flushBlockDelete(e.id);
    }
    return (await Promise.all(sentDeletes.current)).every(Boolean);
  }, [flushLineDelete, flushBlockDelete]);
  const dropPendingDeletes = useCallback<DropRemovals>(() => {
    const waiting = [...pendingDeleteEntries.current.values()];
    pendingDeleteEntries.current.clear();
    for (const entry of waiting) entry.clock.cancel();
    setPendingDeletedLineIds(new Set());
    setPendingDeletedBlockIds(new Set());
  }, []);
  const flushAllRef = useRef(flushAllPendingDeletes);
  useEffect(() => { flushAllRef.current = flushAllPendingDeletes; }, [flushAllPendingDeletes]);
  useEffect(() => {
    // pagehide (not beforeunload): it also fires on bfcache navigations, and
    // the DELETEs go out with keepalive (see lib/api/quotes) so they survive
    // the page teardown. Unmount gets the same treatment via the cleanup.
    const onPageHide = () => { void flushAllRef.current(); };
    window.addEventListener('pagehide', onPageHide);
    const unregisterSignOut = registerSignOutPressedHook(onPageHide);
    return () => {
      unregisterSignOut();
      window.removeEventListener('pagehide', onPageHide);
      void flushAllRef.current();
    };
  }, []);
  useEffect(() => {
    onRegisterPendingDeleteFlush?.(flushAllPendingDeletes, dropPendingDeletes);
    return () => onRegisterPendingDeleteFlush?.(null);
  }, [onRegisterPendingDeleteFlush, flushAllPendingDeletes, dropPendingDeletes]);

  const lineGone = useCallback((code: string) => (code === LINE_GONE ? t('quotes.editor.errors.lineGone') : undefined), [t]);

  // Inline edit of an existing line. `body` carries only the changed fields
  // (matches updateQuoteLineSchema). Routed through runAction so failures are
  // surfaced, then refresh() re-pulls the quote so totals recompute. Returns
  // whether it succeeded so the row can flash a quiet "Saved" cue — routine
  // inline edits no longer fire a success toast (that was per-field spam).
  // `scopeKey` narrows the pending key to one field (`line:<id>:<field>`) so a
  // slow qty save never disables the price input mid-tab (the scoped-pending
  // backport from InvoiceEditor); omitting it falls back to the whole row.
  // A line that somebody else deleted answers "not found" each time: read the quote
  // again, so that it goes and no longer holds back Send with what was refused in it.
  const editLine = useCallback((lineId: string, body: LineUpdate, scopeKey?: string) =>
    runScoped(scopeKey ?? pendingKey.line(lineId), async () => {
      try {
        await runAction({
          request: () => updateLine(quote.id, lineId, body),
          errorFallback: t('quotes.editor.errors.updateLine'),
          friendly: lineGone,
          onUnauthorized: UNAUTHORIZED,
        });
      } catch (err) {
        if (err instanceof ActionError && err.code === LINE_GONE) refresh();
        throw err;
      }
      refresh();
    }, t('quotes.editor.errors.updateLine')),
  [quote.id, refresh, runScoped, lineGone, t]);

  // ---- bulk edit (Task D) --------------------------------------------------
  // Multi-select lines → set markup / cost / taxable across the selection.
  // Selection lives here (rows stay mounted through internal-band and block
  // collapse, so the set survives both); it's pruned when a selected line
  // disappears from the server data and never persisted across reloads.
  const [selectedLineIds, setSelectedLineIds] = useState<ReadonlySet<string>>(() => new Set());
  const selectionActive = selectedLineIds.size > 0;
  useEffect(() => {
    setSelectedLineIds((prev) => {
      if (prev.size === 0) return prev;
      const live = new Set(lines.map((l) => l.id));
      const next = new Set([...prev].filter((id) => live.has(id)));
      return next.size === prev.size ? prev : next;
    });
  }, [lines]);
  const isLineSelected = useCallback((id: string) => selectedLineIds.has(id), [selectedLineIds]);
  const toggleLineSelected = useCallback((id: string) => {
    setSelectedLineIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  }, []);
  const setBlockSelection = useCallback((ids: string[], selected: boolean) => {
    setSelectedLineIds((prev) => {
      const next = new Set(prev);
      for (const id of ids) { if (selected) next.add(id); else next.delete(id); }
      return next;
    });
  }, []);
  const clearSelection = useCallback(() => {
    setSelectedLineIds(new Set());
    // The bar unmounts with the selection — park focus on the editor's stable
    // anchor rather than letting it drop to <body>.
    blocksColRef.current?.focus();
  }, []);

  // Apply one PATCH per selected line through the SAME editLine path the
  // inline inputs use, so dirty rings, SrSaved, lastSavedAt and the
  // pending-edits Send-hold all behave exactly as if each field were edited by
  // hand. Sequential on purpose (each runs under its own scoped pending key):
  // no request flood, and a failure never aborts the rest. One aggregate toast
  // reports the honest outcome — per-line failures already toasted by runAction,
  // the summary says how many.
  const [bulkBusy, setBulkBusy] = useState(false);
  const applyBulk = useCallback(async (
    targets: QuoteLine[],
    body: (line: QuoteLine) => LineUpdate,
    field: string,
    skippedNoCost = 0,
  ) => {
    setBulkBusy(true);
    let failed = 0;
    try {
      for (const l of targets) {
        if (!(await editLine(l.id, body(l), pendingKey.lineField(l.id, field)))) failed += 1;
      }
    } finally {
      setBulkBusy(false);
    }
    if (failed > 0) {
      showToast({ type: 'error', message: t('quotes.editor.bulk.partialFailure', { failed, total: targets.length }) });
    } else if (targets.length > 0) {
      showToast({ type: 'success', message: t('quotes.editor.bulk.applied', { count: targets.length }) });
    }
    if (skippedNoCost > 0) {
      showToast({ type: 'warning', message: t('quotes.editor.bulk.skippedNoCost', { count: skippedNoCost }) });
    }
  }, [editLine, t]);
  const selectedLines = useMemo(
    () => lines.filter((l) => selectedLineIds.has(l.id)),
    [lines, selectedLineIds],
  );
  const bulkSetTaxable = useCallback((taxable: boolean) =>
    void applyBulk(selectedLines, () => ({ taxable }), 'taxable'),
  [applyBulk, selectedLines]);
  const bulkSetCost = useCallback((cost: number) =>
    void applyBulk(selectedLines, () => ({ unitCost: cost }), 'cost'),
  [applyBulk, selectedLines]);
  // Markup rewrites unitPrice from each line's OWN cost (price = cost·(1+m)) —
  // the same derivation the per-row markup input commits. Lines with no cost
  // (never entered — null) AND lines with an explicit cost of 0 (Task B1's
  // deliberate "no cost" designation) both have no usable markup base — cost·
  // (1+m) on a $0 base is $0 regardless of markup%, mirroring markupPct's own
  // null-on-zero-or-less-cost rule — so both are skipped and counted together
  // in the honest "skipped N" toast.
  const bulkSetMarkup = useCallback((pct: number) => {
    const withCost = selectedLines.filter((l) => l.unitCost !== null && Number(l.unitCost) > 0);
    void applyBulk(
      withCost,
      (l) => ({ unitPrice: Number(priceFromMarkup(l.unitCost as string, pct, quote.currencyCode)) }),
      'price',
      selectedLines.length - withCost.length,
    );
  }, [applyBulk, selectedLines, quote.currencyCode]);

  // Inline edit of a block's content (heading text/level, rich-text html). The
  // block type is restated so the server validates the content shape; it is
  // immutable and never changes here. Like editLine, success is quiet (the row
  // flashes "Saved"); only failures toast.
  const editBlock = useCallback((block: QuoteBlock, content: Record<string, unknown>) =>
    runScoped(pendingKey.block(block.id), async () => {
      await runAction({
        request: () => updateBlock(quote.id, block.id, { blockType: block.blockType, content } as QuoteBlockInput),
        errorFallback: t('quotes.editor.errors.updateSection'),
        onUnauthorized: UNAUTHORIZED,
        parseSuccess: (d) => { notifyStrippedMarkup(d); return d; },
      });
      refresh();
    }, t('quotes.editor.errors.updateBlock')),
  [notifyStrippedMarkup, quote.id, refresh, runScoped, t]);

  // Reorder a block one slot up/down. The optimistic order updates instantly on
  // every click (clicks accumulate — none are dropped while a PATCH is pending),
  // and a single trailing PATCH per burst sends the final full id list, which the
  // server renumbers 0..n-1. Each click stacks on `blockReorderBase` so a flurry
  // of clicks moves an item several slots before one request goes out. A failed
  // reorder clears the override and re-pulls the authoritative server order.
  const moveBlock = useCallback((block: QuoteBlock, direction: 'up' | 'down') => {
    const currentIds = blockReorderBase.current ?? sortedBlocks.map((b) => b.id);
    const idx = currentIds.indexOf(block.id);
    const swapIdx = direction === 'up' ? idx - 1 : idx + 1;
    if (idx < 0 || swapIdx < 0 || swapIdx >= currentIds.length) return;
    const ids = [...currentIds];
    [ids[idx], ids[swapIdx]] = [ids[swapIdx], ids[idx]];
    blockReorderBase.current = ids;
    setBlockOrder(ids); // optimistic, instant
    // Debounce the PATCH (not runScoped — its shared key would drop a second
    // reorder that fires while the first is still in flight; the debounce already
    // coalesces a burst). runAction surfaces failures; on failure we drop the
    // override and re-pull the authoritative order.
    if (blockReorderTimer.current) clearTimeout(blockReorderTimer.current);
    blockReorderTimer.current = setTimeout(() => {
      blockReorderTimer.current = null;
      void (async () => {
        try {
          await runAction({
            request: () => reorderBlocksApi(quote.id, { blockIds: withPendingDeletedBlockIds(ids) }),
            errorFallback: t('quotes.editor.errors.reorderSections'),
            onUnauthorized: UNAUTHORIZED,
          });
          refresh();
        } catch (err) {
          handleActionError(err, t('quotes.editor.errors.reorderBlocks'));
          setBlockOrder(null);
          blockReorderBase.current = null;
          refresh();
        }
      })();
    }, 250);
  }, [sortedBlocks, quote.id, refresh, withPendingDeletedBlockIds, t]);

  // Drag-to-reorder for blocks (HTML5 DnD on the grip). Drop commits the full
  // reordered id list through the same optimistic + PATCH path the menu moves
  // use, so a failed drop reverts identically.
  const [dragBlockId, setDragBlockId] = useState<string | null>(null);
  const [dropIndex, setDropIndex] = useState<number | null>(null);
  const commitBlockDrop = useCallback((targetIdx: number) => {
    if (!dragBlockId) return;
    const ids = sortedBlocks.map((b) => b.id);
    const from = ids.indexOf(dragBlockId);
    if (from < 0) return;
    ids.splice(from, 1);
    const to = targetIdx > from ? targetIdx - 1 : targetIdx;
    ids.splice(Math.min(to, ids.length), 0, dragBlockId);
    setDragBlockId(null); setDropIndex(null);
    if (ids.join() === sortedBlocks.map((b) => b.id).join()) return;
    blockReorderBase.current = ids;
    setBlockOrder(ids);
    void (async () => {
      try {
        await runAction({
          request: () => reorderBlocksApi(quote.id, { blockIds: withPendingDeletedBlockIds(ids) }),
          errorFallback: t('quotes.editor.errors.reorderSections'),
          onUnauthorized: UNAUTHORIZED,
        });
        refresh();
      } catch (err) {
        handleActionError(err, t('quotes.editor.errors.reorderSections'));
        setBlockOrder(null);
        blockReorderBase.current = null;
        refresh();
      }
    })();
  }, [dragBlockId, sortedBlocks, quote.id, refresh, withPendingDeletedBlockIds, t]);


  // The ONE line-reorder persistence path: optimistic order + a debounced
  // trailing PATCH per block (the server renumbers 0..n-1 from the full id
  // list). Both the ⋯ menu's Move up/down (single-slot swap) and the row drag
  // handle's drop (arbitrary splice) commit through here, so a failed reorder
  // reverts identically regardless of which affordance drove it.
  const commitLineOrder = useCallback((blockId: string, ids: string[]) => {
    lineReorderBase.current = { ...lineReorderBase.current, [blockId]: ids };
    setLineOrder((m) => ({ ...m, [blockId]: ids })); // optimistic, instant
    const existing = lineReorderTimers.current[blockId];
    if (existing) clearTimeout(existing);
    lineReorderTimers.current[blockId] = setTimeout(() => {
      delete lineReorderTimers.current[blockId];
      void (async () => {
        try {
          await runAction({
            request: () => reorderLinesApi(quote.id, blockId, { lineIds: withPendingDeletedLineIds(blockId, ids) }),
            errorFallback: t('quotes.editor.errors.reorderLines'),
            onUnauthorized: UNAUTHORIZED,
          });
          refresh();
        } catch (err) {
          handleActionError(err, t('quotes.editor.errors.reorderLines'));
          setLineOrder((m) => { const n = { ...m }; delete n[blockId]; return n; });
          delete lineReorderBase.current[blockId];
          refresh();
        }
      })();
    }, 250);
  }, [quote.id, refresh, withPendingDeletedLineIds, t]);

  const moveLine = useCallback((blockId: string, line: QuoteLine, direction: 'up' | 'down') => {
    const currentIds = lineReorderBase.current[blockId] ?? linesForBlock(blockId).map((l) => l.id);
    const idx = currentIds.indexOf(line.id);
    const swapIdx = direction === 'up' ? idx - 1 : idx + 1;
    if (idx < 0 || swapIdx < 0 || swapIdx >= currentIds.length) return;
    const ids = [...currentIds];
    [ids[idx], ids[swapIdx]] = [ids[swapIdx], ids[idx]];
    commitLineOrder(blockId, ids);
  }, [linesForBlock, commitLineOrder]);

  // Drag-to-reorder within one pricing table (HTML5 DnD on the row grip).
  // `targetIdx` is the gap index the row was dropped into (0..n). Same splice
  // arithmetic as commitBlockDrop; a no-op drop (same slot) sends nothing.
  const dropLineInBlock = useCallback((blockId: string, dragLineId: string, targetIdx: number) => {
    const currentIds = lineReorderBase.current[blockId] ?? linesForBlock(blockId).map((l) => l.id);
    const from = currentIds.indexOf(dragLineId);
    if (from < 0) return;
    const ids = [...currentIds];
    ids.splice(from, 1);
    const to = targetIdx > from ? targetIdx - 1 : targetIdx;
    ids.splice(Math.min(to, ids.length), 0, dragLineId);
    if (ids.join() === currentIds.join()) return;
    commitLineOrder(blockId, ids);
  }, [linesForBlock, commitLineOrder]);

  // Cross-panel move: optimistic on both panels at once (the line leaves its
  // source table and appends to the target, bundle children in tow), committed
  // via the dedicated move endpoint. No debounce — unlike the chevrons, a move
  // is one discrete action. Failure reverts both panels and re-pulls the
  // authoritative server order (same recovery shape as moveBlock/moveLine).
  const moveLineTo = useCallback((line: QuoteLine, targetBlockId: string) => {
    // Null source = an ORPHAN line (block_id NULL) being adopted out of the
    // Unassigned bucket. It has no source panel to re-order, so every
    // source-side step below is skipped — but the target-side optimism, the
    // PATCH and the revert path are identical, which is why this is the same
    // handler rather than a parallel one that could drift from it.
    const sourceBlockId = lineBlockOverride[line.id] ?? line.blockId;
    if (sourceBlockId === targetBlockId) return;
    // A pending chevron-reorder PATCH for either panel would fire with a stale
    // id list that still contains the moved line — the server rejects it
    // (REORDER_IDS_MISMATCH) and its catch handler would then wipe this move's
    // optimistic order. Cancel those timers; the move's refresh() re-syncs
    // order from the server anyway.
    for (const bid of [sourceBlockId, targetBlockId]) {
      if (!bid) continue;
      const t = lineReorderTimers.current[bid];
      if (t) { clearTimeout(t); delete lineReorderTimers.current[bid]; }
    }
    const movedIds = [line.id, ...lines.filter((l) => l.parentLineId === line.id).map((l) => l.id)];
    const sourceIds = sourceBlockId
      ? (lineReorderBase.current[sourceBlockId] ?? linesForBlock(sourceBlockId).map((l) => l.id))
        .filter((id) => !movedIds.includes(id))
      : null;
    const targetIds = [
      ...(lineReorderBase.current[targetBlockId] ?? linesForBlock(targetBlockId).map((l) => l.id))
        .filter((id) => !movedIds.includes(id)),
      ...movedIds,
    ];
    lineReorderBase.current = {
      ...lineReorderBase.current,
      ...(sourceBlockId && sourceIds ? { [sourceBlockId]: sourceIds } : {}),
      [targetBlockId]: targetIds,
    };
    setLineBlockOverride((m) => {
      const n = { ...m };
      for (const id of movedIds) n[id] = targetBlockId;
      return n;
    });
    setLineOrder((m) => ({
      ...m,
      ...(sourceBlockId && sourceIds ? { [sourceBlockId]: sourceIds } : {}),
      [targetBlockId]: targetIds,
    }));
    void (async () => {
      try {
        await runAction({
          request: () => moveLineApi(quote.id, line.id, { blockId: targetBlockId }),
          errorFallback: t('quotes.editor.errors.moveLine'),
          friendly: lineGone,
          // No success toast — the line visibly lands in the target table.
          onUnauthorized: UNAUTHORIZED,
        });
        refresh();
      } catch (err) {
        handleActionError(err, t('quotes.editor.errors.moveLine'));
        setLineBlockOverride((m) => {
          const n = { ...m };
          for (const id of movedIds) delete n[id];
          return n;
        });
        setLineOrder((m) => {
          const n = { ...m };
          if (sourceBlockId) delete n[sourceBlockId];
          delete n[targetBlockId];
          return n;
        });
        if (sourceBlockId) delete lineReorderBase.current[sourceBlockId];
        delete lineReorderBase.current[targetBlockId];
        refresh();
      }
    })();
  }, [lines, lineBlockOverride, linesForBlock, quote.id, refresh, lineGone, t]);

  const hasRecurring = Number(railMonthly) > 0 || Number(railAnnual) > 0;

  // The add-section form is a single instance rendered either at a chosen
  // insertion gap (insertAt) or at the canvas foot (default) — same testids,
  // same state, one form.
  const addSectionForm = (
          <div className="rounded-lg border bg-card p-4 shadow-xs" data-testid="quote-add-block">
            <h2 className="mb-3 text-xs font-semibold uppercase tracking-wide text-muted-foreground">{t('quotes.editor.addSection.title')}</h2>
            <div className="mb-3 flex flex-wrap gap-2">
              {ADD_BLOCK_OPTIONS.map((o) => (
                <button
                  key={o.value}
                  type="button"
                  aria-pressed={addType === o.value}
                  onClick={() => setAddType(o.value)}
                  data-testid={`quote-add-block-type-${o.value}`}
                  className={`rounded-md border px-3 py-1.5 text-xs font-medium ${
                    addType === o.value ? 'border-primary bg-primary/10 text-primary' : 'hover:bg-muted'
                  }`}
                >
                  {t(/* i18n-dynamic */ o.labelKey)}
                </button>
              ))}
            </div>

            {addType === 'heading' && (
              <input
                type="text"
                value={headingText}
                onChange={(e) => setHeadingText(e.target.value)}
                placeholder={t('quotes.editor.addSection.headingPlaceholder')}
                data-testid="quote-block-heading-text"
                className="mb-3 h-9 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
              />
            )}
            {addType === 'rich_text' && (
              <div className="mb-3" data-testid="quote-block-rich-text">
                <RichTextEditor
                  value={richText}
                  onChange={setRichText}
                  ariaLabel={t('quotes.editor.addSection.richTextPlaceholder')}
                  testId="quote-block-rich-text-editor"
                />
              </div>
            )}
            {addType === 'image' && (
              <div className="mb-3 space-y-2">
                {/* Same aria-pressed segmented-control vocabulary as the add-block
                    chips above — NOT a tablist (tab semantics promise arrow-key
                    behavior these two buttons don't have). */}
                <div className="inline-flex rounded-md border p-0.5 text-xs">
                  <button
                    type="button"
                    aria-pressed={imageSource === 'file'}
                    onClick={() => { setImageSource('file'); setImageUrl(''); }}
                    data-testid="quote-block-image-source-file"
                    className={`rounded px-3 py-1 font-medium ${imageSource === 'file' ? 'bg-primary text-primary-foreground' : 'text-muted-foreground'}`}
                  >
                    {t('quotes.editor.addSection.uploadFile')}
                  </button>
                  <button
                    type="button"
                    aria-pressed={imageSource === 'url'}
                    onClick={() => { setImageSource('url'); setImageFile(null); }}
                    data-testid="quote-block-image-source-url"
                    className={`rounded px-3 py-1 font-medium ${imageSource === 'url' ? 'bg-primary text-primary-foreground' : 'text-muted-foreground'}`}
                  >
                    {t('quotes.editor.actions.fromUrl')}
                  </button>
                </div>
                {imageSource === 'file' ? (
                  <input
                    ref={imageFileInputRef}
                    type="file"
                    accept="image/png,image/jpeg"
                    onChange={(e) => setImageFile(e.target.files?.[0] ?? null)}
                    aria-label={t('quotes.editor.addSection.imageFileLabel')}
                    data-testid="quote-block-image-file"
                    className="block w-full text-sm text-muted-foreground file:mr-3 file:rounded-md file:border file:bg-muted file:px-3 file:py-1.5 file:text-xs file:font-medium"
                  />
                ) : (
                  <input
                    type="url"
                    value={imageUrl}
                    onChange={(e) => setImageUrl(e.target.value)}
                    placeholder={t('quotes.editor.addSection.imageUrlPlaceholder')}
                    data-testid="quote-block-image-url"
                    className="h-9 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                  />
                )}
                <input
                  type="text"
                  value={imageCaption}
                  onChange={(e) => setImageCaption(e.target.value)}
                    placeholder={t('quotes.editor.addSection.captionPlaceholder')}
                  data-testid="quote-block-image-caption"
                  className="h-9 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                />
                <p className="text-xs text-muted-foreground">{t('quotes.editor.addSection.imageHelp')}</p>
              </div>
            )}
            {addType === 'line_items' && (
              <input
                type="text"
                value={tableLabel}
                onChange={(e) => setTableLabel(e.target.value)}
                placeholder={t('quotes.editor.table.labelPlaceholder')}
                data-testid="quote-block-table-label"
                className="mb-3 h-9 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
              />
            )}
            {addType === 'contract' && (
              <div className="mb-3 space-y-3" data-testid="quote-block-contract">
                <div>
                  <label htmlFor="quote-block-contract-template" className="mb-1 block text-xs text-muted-foreground">
                    {t('quotes.editor.contract.templateLabel')}
                  </label>
                  <select
                    id="quote-block-contract-template"
                    value={contractTemplateId}
                    onChange={(e) => pickContractTemplate(e.target.value)}
                    disabled={contractTemplatesStatus !== 'ready'}
                    data-testid="quote-block-contract-template"
                    className="h-9 w-full rounded-md border bg-background px-2 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                  >
                    <option value="">{t('quotes.editor.contract.templatePlaceholder')}</option>
                    {contractTemplates.map((tpl) => (
                      <option key={tpl.id} value={tpl.id}>{tpl.name}</option>
                    ))}
                  </select>
                  {contractTemplatesStatus === 'error' && (
                    <ReadFailed
                      testId="quote-block-contract-templates-error"
                      message={t('quotes.editor.contract.templatesUnread')}
                      onRetry={loadContractTemplates}
                    />
                  )}
                  {contractTemplatesStatus === 'ready' && contractTemplates.length === 0 && (
                    <p className="mt-1 text-xs text-muted-foreground" data-testid="quote-block-contract-no-templates">
                      {/* The href is a literal, never a locale value: a translated
                          route breaks the feature in one language only, at runtime,
                          with no test or type error (#3426, localeParity's
                          routePathValueErrors). Retargeted to /agreements/templates
                          by W03's IA split. */}
                      <Trans
                        i18nKey="quotes.editor.contract.noTemplates"
                        t={t}
                        components={{
                          templatesLink: (
                            <a
                              href="/agreements/templates"
                              className="font-medium underline hover:text-foreground"
                            />
                          ),
                        }}
                      />
                    </p>
                  )}
                </div>

                {contractNoPublished && (
                  <p className="rounded-md border border-warning/40 bg-warning/10 px-2 py-1 text-xs text-warning-foreground dark:text-warning" data-testid="quote-block-contract-no-version">
                    {t('quotes.editor.contract.noPublishedVersion')}
                  </p>
                )}

                {contractVersion && (
                  <>
                    <p className="text-xs text-muted-foreground" data-testid="quote-block-contract-version">
                      {t('quotes.editor.contract.pinnedVersion', { version: contractVersion.versionNumber })}
                    </p>

                    {contractVersion.declaredVariables.some((v) => v.kind === 'auto') && (
                      <div>
                        <p className="mb-1 text-xs font-medium text-muted-foreground">{t('quotes.editor.contract.autoVariablesTitle')}</p>
                        <ContractAutoVariableList
                          variables={contractVersion.declaredVariables.filter((v) => v.kind === 'auto')}
                          values={detail.contractAutoValues}
                          testIdPrefix="quote-block-contract-auto-"
                        />
                        <p className="mt-1 text-xs text-muted-foreground">{t('quotes.editor.contract.autoHint')}</p>
                      </div>
                    )}

                    {contractVersion.declaredVariables.some((v) => v.kind === 'manual') && (
                      <div className="space-y-2">
                        <p className="text-xs font-medium text-muted-foreground">{t('quotes.editor.contract.manualVariablesTitle')}</p>
                        {contractVersion.declaredVariables.filter((v) => v.kind === 'manual').map((v) => (
                          <div key={v.name}>
                            <label htmlFor={`quote-block-contract-var-${v.name}`} className="mb-0.5 block text-xs text-muted-foreground">
                              {v.label ?? v.name}
                            </label>
                            <input
                              id={`quote-block-contract-var-${v.name}`}
                              type="text"
                              value={contractVarValues[v.name] ?? ''}
                              onChange={(e) => {
                                setContractVarValues((cur) => ({ ...cur, [v.name]: e.target.value }));
                                setContractVarErrors((cur) => {
                                  if (!cur[v.name]) return cur;
                                  const next = { ...cur }; delete next[v.name]; return next;
                                });
                              }}
                              data-testid={`quote-block-contract-var-${v.name}`}
                              aria-invalid={contractVarErrors[v.name] ? true : undefined}
                              className={`h-9 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring ${contractVarErrors[v.name] ? 'border-destructive' : ''}`}
                            />
                            {contractVarErrors[v.name] && (
                              <p className="mt-0.5 text-xs text-destructive" data-testid={`quote-block-contract-var-error-${v.name}`}>
                                {contractVarErrors[v.name]}
                              </p>
                            )}
                          </div>
                        ))}
                      </div>
                    )}

                    <div>
                      <label htmlFor="quote-block-contract-label" className="mb-0.5 block text-xs text-muted-foreground">
                        {t('quotes.editor.contract.labelFieldLabel')}
                      </label>
                      <input
                        id="quote-block-contract-label"
                        type="text"
                        value={contractLabel}
                        maxLength={200}
                        onChange={(e) => setContractLabel(e.target.value)}
                        placeholder={t('quotes.editor.contract.labelPlaceholder')}
                        data-testid="quote-block-contract-label"
                        className="h-9 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                      />
                    </div>
                  </>
                )}
              </div>
            )}

            {addType === 'table' && (
              <TableBlockFields value={tableFormState} onChange={setTableFormState} />
            )}

            {addType === 'callout' && (
              <CalloutBlockFields value={calloutFormState} onChange={setCalloutFormState} />
            )}

            <div className="flex justify-end">
              <button
                type="button"
                onClick={() => void submitBlock()}
                disabled={
                  isPending('add-block') ||
                  (addType === 'heading' && !headingText.trim()) ||
                  (addType === 'rich_text' && !richText.trim()) ||
                  (addType === 'image' && imageSource === 'file' && !imageFile) ||
                  (addType === 'image' && imageSource === 'url' && !imageUrl.trim()) ||
                  (addType === 'contract' && !contractVersion) ||
                  (addType === 'callout' && !calloutFormState.html.trim())
                }
                data-testid="quote-add-block-submit"
                className="inline-flex h-9 items-center justify-center rounded-md border px-4 text-sm font-medium hover:bg-muted disabled:opacity-50"
              >
                {addType === 'image'
                  ? (imageSource === 'url' ? t('quotes.editor.actions.fetchAddImage') : t('quotes.editor.actions.uploadAddImage'))
                  : t('quotes.editor.actions.addSection')}
              </button>
            </div>
          </div>
  );

  return (
    <div className="space-y-6" data-testid="quote-editor">
      {/* The cost/margin toggle renders here only when the editor self-manages it
          (standalone mounts / tests) — in the workspace the toggle sits in the
          pinned header instead, so the toolbar row collapses entirely for a
          read-only user there. ml-auto keeps the toggle right-aligned whether or
          not the writer-only hint renders. */}
      {(canWrite || !internalControlled) && (
      <div className="flex flex-wrap items-center gap-2">
        {canWrite && (
          <p className="text-xs text-muted-foreground" data-testid="quote-editor-autosave-hint">
            {t('quotes.editor.autosaveHint')}
          </p>
        )}
        {/* Quiet sync indicator: "Saving…" while any mutation is in flight, else
            "Saved 2:41 PM" once this session has saved at least once. Purely
            informational — never disables Send or any other control. */}
        {canWrite && (pending.size > 0 || lastSavedAt !== null) && (
          <p className="text-xs text-muted-foreground" data-testid="quote-editor-last-saved">
            {pending.size > 0
              ? t('quotes.editor.lastSaved.saving')
              : t('quotes.editor.lastSaved.saved', { time: formatTime(lastSavedAt as number, { hour: '2-digit', minute: '2-digit' }) })}
          </p>
        )}
        {canWrite && (
          <label className="inline-flex cursor-pointer items-center gap-1.5 text-xs text-muted-foreground" data-testid="quote-cover-page">
            <input
              id="quote-cover-page-enabled"
              type="checkbox"
              checked={cover.enabled}
              onChange={(e) => saveCover({ ...cover, enabled: e.target.checked })}
              disabled={isPending('cover-page')}
              data-testid="quote-cover-page-enabled"
              className="h-3.5 w-3.5"
            />
            {t('quotes.editor.coverPage.enable')}
          </label>
        )}
        {canWrite && <UnsavedBadge show={coverChoiceUnsaved} testId="quote-cover-page-unsaved" />}
        {canWrite && (
          <label className="inline-flex cursor-pointer items-center gap-1.5 text-xs text-muted-foreground" data-testid="quote-contents">
            <input
              id="quote-contents-enabled"
              type="checkbox"
              checked={cover.showContents === true}
              onChange={(e) => {
                const { showContents: _drop, ...rest } = cover;
                saveCover(e.target.checked ? { ...rest, showContents: true } : rest);
              }}
              disabled={isPending('cover-page')}
              data-testid="quote-contents-enabled"
              className="h-3.5 w-3.5"
            />
            {t('quotes.editor.coverPage.showContents')}
          </label>
        )}
        {!internalControlled && (
          <button
            type="button"
            onClick={toggleShowInternal}
            aria-pressed={showInternal}
            data-testid="quote-editor-toggle-internal"
            className={`ml-auto inline-flex shrink-0 items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs font-medium transition-colors hover:bg-muted ${showInternal ? 'border-primary/40 bg-primary/10 text-primary' : ''}`}
          >
            {showInternal ? <EyeOff className="h-3.5 w-3.5" aria-hidden="true" /> : <Eye className="h-3.5 w-3.5" aria-hidden="true" />}
            {showInternal ? t('quotes.editor.actions.hideCostMargin') : t('quotes.editor.actions.showCostMargin')}
          </button>
        )}
      </div>
      )}
      {/* Cover page: a toolbar toggle, not a permanent card — the once-per-quote
          setup stays out of the daily compose path. Fields appear only while
          enabled. */}
      {canWrite && cover.enabled && (
        <div className="max-w-3xl rounded-lg border bg-card p-4 shadow-xs" data-testid="quote-cover-page-fields">
          {cover.enabled && (
            <div className="mt-3 grid gap-3 sm:grid-cols-2">
              <SrSaved show={coverSaved} testId="quote-cover-page-saved" />
              <div className="sm:col-span-2">
                <div className="mb-1 flex items-center justify-between gap-2">
                  <label htmlFor="quote-cover-page-title" className="text-xs text-muted-foreground">{t('quotes.editor.coverPage.titleLabel')}</label>
                  <span id="quote-cover-page-title-unsaved"><UnsavedBadge show={coverTitleUnsaved} testId="quote-cover-page-title-unsaved" /></span>
                </div>
                <input
                  id="quote-cover-page-title"
                  type="text"
                  value={cover.title ?? ''}
                  maxLength={200}
                  placeholder={t('quotes.editor.coverPage.titlePlaceholder')}
                  onChange={(e) => { setCover((c) => ({ ...c, title: e.target.value })); hold('cover'); }}
                  onBlur={() => saveCover(cover)}
                  disabled={isPending('cover-page')}
                  aria-describedby={coverTitleUnsaved ? 'quote-cover-page-title-unsaved' : undefined}
                  data-testid="quote-cover-page-title"
                  className={`h-9 w-full rounded-md border bg-background px-3 text-sm transition-colors focus:outline-hidden focus:ring-2 focus:ring-ring disabled:opacity-60 ${fieldRing(coverTitleUnsaved, coverSaved)}`}
                />
              </div>
              <div>
                <div className="mb-1 flex items-center justify-between gap-2">
                  <label htmlFor="quote-cover-page-prepared-for" className="text-xs text-muted-foreground">{t('quotes.editor.coverPage.preparedForLabel')}</label>
                  <span id="quote-cover-page-prepared-for-unsaved"><UnsavedBadge show={coverForUnsaved} testId="quote-cover-page-prepared-for-unsaved" /></span>
                </div>
                <input
                  id="quote-cover-page-prepared-for"
                  type="text"
                  value={cover.preparedForName ?? ''}
                  maxLength={255}
                  placeholder={t('quotes.editor.coverPage.preparedForPlaceholder')}
                  onChange={(e) => { setCover((c) => ({ ...c, preparedForName: e.target.value })); hold('cover'); }}
                  onBlur={() => saveCover(cover)}
                  disabled={isPending('cover-page')}
                  aria-describedby={coverForUnsaved ? 'quote-cover-page-prepared-for-unsaved' : undefined}
                  data-testid="quote-cover-page-prepared-for"
                  className={`h-9 w-full rounded-md border bg-background px-3 text-sm transition-colors focus:outline-hidden focus:ring-2 focus:ring-ring disabled:opacity-60 ${fieldRing(coverForUnsaved, coverSaved)}`}
                />
              </div>
              <div className="flex items-end">
                <label className="inline-flex cursor-pointer items-center gap-2 text-sm">
                  <input
                    id="quote-cover-page-show-prepared-by"
                    type="checkbox"
                    checked={cover.showPreparedBy}
                    onChange={(e) => saveCover({ ...cover, showPreparedBy: e.target.checked })}
                    disabled={isPending('cover-page')}
                    data-testid="quote-cover-page-show-prepared-by"
                    className="h-4 w-4"
                  />
                  {t('quotes.editor.coverPage.showPreparedBy')}
                </label>
              </div>
              <div id="quote-cover-page-image" className="sm:col-span-2">
                <span className="mb-1 block text-xs text-muted-foreground">{t('quotes.editor.coverPage.imageLabel')}</span>
                {cover.coverImageId ? (
                  <div className="flex items-center gap-3">
                    <QuoteImagePreview quoteId={quote.id} imageId={cover.coverImageId} caption={cover.title ?? ''} crop={detail.presentation?.pageSize ?? 'a4'} />
                    <button
                      type="button"
                      onClick={() => saveCover({ ...cover, coverImageId: null })}
                      disabled={isPending('cover-page') || isPending('cover-image')}
                      data-testid="quote-cover-page-image-remove"
                      className="rounded-md border border-destructive/40 px-2 py-0.5 text-xs font-medium text-destructive hover:bg-destructive/10 disabled:opacity-50"
                    >
                      {t('quotes.editor.coverPage.removeImage')}
                    </button>
                  </div>
                ) : (
                  <>
                    <input
                      type="file"
                      accept="image/png,image/jpeg"
                      onChange={(e) => { const f = e.target.files?.[0]; if (f) uploadCoverImage(f); }}
                      disabled={isPending('cover-image')}
                      aria-label={t('quotes.editor.coverPage.imageLabel')}
                      data-testid="quote-cover-page-image-file"
                      className="block w-full text-sm text-muted-foreground file:mr-3 file:rounded-md file:border file:bg-muted file:px-3 file:py-1.5 file:text-xs file:font-medium"
                    />
                    <p className="mt-1 text-xs text-muted-foreground">{t('quotes.editor.coverPage.imageHelp')}</p>
                  </>
                )}
              </div>
            </div>
          )}
        </div>
      )}

      {/* The rail joins as a second column only at xl (1280px): below that the
          two-column split starves the pricing table and forces sideways
          scrolling on the most-checked figures. Stacked, the table gets the
          full content width. Even at xl, this breakpoint tracks VIEWPORT
          width, not the width actually left for the blocks column — with the
          left nav sidebar expanded (256px) the table's real budget is closer
          to ~576px at exactly 1280px (#4668), which is why the table's own
          min-width floor (QuoteBlockCard.tsx) has to stay well under that,
          not just under the full 650px this column could theoretically
          offer. */}
      {/* Proposal opening (#9859): above the canvas, in document order — the
          date prints in the header, the notes above the first section. */}
      <QuoteIntroFields
        canWrite={canWrite}
        expiry={{
          value: expiry, dirty: expiryDirty, saved: expirySaved, busy: isPending('expiry'),
          onChange: editExpiry, onBlur: () => void saveExpiry(),
        }}
        intro={{
          value: introNotes, dirty: introDirty, saved: introSaved, busy: isPending('intro'),
          onChange: editIntro, onBlur: () => void saveIntro(),
        }}
      />

      <div className="grid gap-6 xl:grid-cols-[1fr_300px]">
        {/* ── blocks ─────────────────────────────────────────────────── */}
        {/* min-w-0: this 1fr grid track holds a pricing table with a min-width
            (see BlockCard) inside an overflow-x-auto wrapper. Without min-w-0 the
            track refuses to shrink below the table's min-content and the editor
            blows out past the viewport on a phone (page-level horizontal scroll). */}
        <div
          className="min-w-0 space-y-4 rounded-md focus:outline-hidden focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
          ref={blocksColRef}
          tabIndex={-1}
          onKeyDown={onBlocksColumnKeyDown}
          aria-keyshortcuts="Alt+ArrowDown Alt+ArrowUp"
        >
          {/* The paper: one continuous document-shaped surface. Blocks render in
              document typography inside it; the per-block card chrome is gone.
              Arrangement controls (grip + kebab) live in the left gutter and
              appear on hover/focus so the content stays document-clean. */}
          <div className="rounded-xl border bg-card shadow-xs" data-testid="quote-canvas">
            <div className="space-y-5 py-5 pl-10 pr-4 sm:py-6 sm:pl-12 sm:pr-7">
              {sortedBlocks.length === 0 && (
                <div className="rounded-lg border border-dashed px-6 py-10 text-center text-sm text-muted-foreground" data-testid="quote-blocks-empty">
                  {t('quotes.editor.emptyBlocks')}
                </div>
              )}
              {sortedBlocks.map((block, idx) => (
                <Fragment key={block.id}>
                  {canWrite && (
                    <InsertGap
                      index={idx}
                      active={insertAt === idx}
                      onToggle={() => setInsertAt((cur) => (cur === idx ? null : idx))}
                      label={t('quotes.editor.addSection.insertHere')}
                      dropActive={dragBlockId !== null && dropIndex === idx}
                      onDragOver={dragBlockId ? (e) => { e.preventDefault(); setDropIndex(idx); } : undefined}
                      onDrop={dragBlockId ? (e) => { e.preventDefault(); commitBlockDrop(idx); } : undefined}
                    />
                  )}
                  {canWrite && insertAt === idx && addSectionForm}
                  {/* tabIndex=-1 + ref: the rail outline's jump target — focus
                      lands here so keyboard/SR reading position follows the
                      scroll. data-outline-block-id feeds the outline's
                      IntersectionObserver highlight. */}
                  <div
                    ref={(el) => setBlockContainerRef(block.id, el)}
                    tabIndex={-1}
                    data-outline-block-id={block.id}
                    onClick={(e) => { if ((e.target as Element).closest(OPENS_CATALOG)) openCatalog(block.id); }}
                    data-testid={`quote-block-container-${block.id}`}
                    className={`group/block relative rounded-md focus:outline-hidden focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 ${dragBlockId === block.id ? 'opacity-40' : ''}`}
                  >
                    {canWrite && (
                      <div className="absolute -left-7 top-0.5 flex flex-col items-center gap-0.5 opacity-0 transition-opacity focus-within:opacity-100 group-hover/block:opacity-100 [@media(hover:none)]:opacity-100">
                        <button
                          type="button"
                          draggable
                          onDragStart={(e) => { e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', block.id); setDragBlockId(block.id); }}
                          onDragEnd={() => { setDragBlockId(null); setDropIndex(null); }}
                          aria-label={t('quotes.editor.actions.dragSection')}
                          title={t('quotes.editor.actions.dragSection')}
                          data-testid={`quote-block-drag-${block.id}`}
                          className="inline-flex h-6 w-6 cursor-grab items-center justify-center rounded text-muted-foreground hover:bg-muted focus:outline-hidden focus-visible:ring-2 focus-visible:ring-ring active:cursor-grabbing"
                        >
                          <GripVertical className="h-4 w-4" aria-hidden />
                        </button>
                        <button
                          type="button"
                          ref={blockMenu?.id === block.id ? blockMenuTriggerRef : undefined}
                          onClick={(e) => {
                            if (blockMenu?.id === block.id) { setBlockMenu(null); return; }
                            const r = e.currentTarget.getBoundingClientRect();
                            const flip = r.bottom + 160 > window.innerHeight;
                            setBlockMenu({ id: block.id, top: flip ? r.top - 4 : r.bottom + 4, left: r.left, flip });
                          }}
                          aria-haspopup="menu"
                          aria-expanded={blockMenu?.id === block.id}
                          aria-label={t('quotes.editor.actions.sectionActions')}
                          data-testid={`quote-block-actions-${block.id}`}
                          className="inline-flex h-6 w-6 items-center justify-center rounded text-muted-foreground hover:bg-muted focus:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
                        >
                          <MoreHorizontal className="h-4 w-4" aria-hidden />
                        </button>
                      </div>
                    )}
                    {canWrite && blockMenu?.id === block.id && (
                      <div ref={blockMenuWrapRef}>
                        <div
                          role="menu"
                          ref={blockMenuListRef}
                          onKeyDown={onBlockMenuKeyDown}
                          aria-label={t('quotes.editor.actions.sectionActions')}
                          style={{ position: 'fixed', top: blockMenu.top, left: blockMenu.left, transform: blockMenu.flip ? 'translateY(-100%)' : undefined }}
                          className="z-50 w-max min-w-40 rounded-md border bg-card py-1 shadow-md"
                          data-testid={`quote-block-actions-menu-${block.id}`}
                        >
                          <button
                            type="button" role="menuitem" tabIndex={-1} disabled={idx === 0}
                            onClick={() => { setBlockMenu(null); blockMenuTriggerRef.current?.focus(); moveBlock(block, 'up'); }}
                            data-testid={`quote-block-move-up-${block.id}`}
                            className="block w-full px-3 py-1.5 text-left text-sm hover:bg-muted focus:bg-muted focus:outline-hidden disabled:opacity-40"
                          >
                            {t('quotes.editor.actions.moveSectionUp')}
                          </button>
                          <button
                            type="button" role="menuitem" tabIndex={-1} disabled={idx === sortedBlocks.length - 1}
                            onClick={() => { setBlockMenu(null); blockMenuTriggerRef.current?.focus(); moveBlock(block, 'down'); }}
                            data-testid={`quote-block-move-down-${block.id}`}
                            className="block w-full px-3 py-1.5 text-left text-sm hover:bg-muted focus:bg-muted focus:outline-hidden disabled:opacity-40"
                          >
                            {t('quotes.editor.actions.moveSectionDown')}
                          </button>
                          {block.blockType === 'line_items' && (
                            <div className="mt-1 border-t pt-1">
                              <button
                                type="button" role="menuitem" tabIndex={-1}
                                disabled={tidyQueue.length > 0}
                                onClick={() => { setBlockMenu(null); blockMenuTriggerRef.current?.focus(); startTidyAll(block.id); }}
                                data-testid={`quote-block-tidy-all-${block.id}`}
                                className="block w-full px-3 py-1.5 text-left text-sm hover:bg-muted focus:bg-muted focus:outline-hidden disabled:opacity-40"
                              >
                                {t('quotes.editor.actions.tidyAllDescriptions')}
                              </button>
                            </div>
                          )}
                          <div className="mt-1 border-t pt-1">
                            <button
                              type="button" role="menuitem" tabIndex={-1}
                              onClick={() => { setBlockMenu(null); setPendingRemove(block); }}
                              data-testid={`quote-block-remove-${block.id}`}
                              className="block w-full px-3 py-1.5 text-left text-sm text-destructive hover:bg-destructive/10 focus:bg-destructive/10 focus:outline-hidden"
                            >
                              {t('quotes.editor.actions.removeSection')}
                            </button>
                          </div>
                        </div>
                      </div>
                    )}
                    <BlockCard
                key={block.id}
                block={block}
                quoteId={quote.id}
                orgId={quote.orgId}
                lines={linesForBlock(block.id)}
                currency={currency}
                taxRate={quote.taxRate}
                catalog={catalog}
                catalogStatus={catalogStatus}
                onRetryCatalog={loadCatalog}
                isPending={isPending}
                canWrite={canWrite}
                canCatalogWrite={canCatalogWrite}
                showInternal={showInternal}
                mixedCadence={mixedCadence}
                depositSelectMode={depositSelectMode}
                ecActive={ecActive}
                pax8Active={pax8Active}
                defaultMarkupPct={defaultMarkupPct}
                markupFailed={markupFailed}
                onAddCatalog={addCatalog}
                onImportAddDistributor={importAndAddDistributor}
                onImportAddPax8={importAndAddPax8}
                onAddManual={addManual}
                onEditLine={editLine}
                onEditBlock={editBlock}
                contractAutoValues={detail.contractAutoValues}
                onMoveLine={(line, dir) => moveLine(block.id, line, dir)}
                onMoveLineToBlock={moveLineTo}
                moveTargets={
                  block.blockType === 'line_items'
                    ? pricingBlocks.filter((b) => b.id !== block.id).map((b) => ({ id: b.id, label: pricingBlockLabel(b) }))
                    : []
                }
                onRemoveLine={setPendingLineRemove}
                onLineDraft={setLineDraft}
                revealRequest={revealRequest}
                hasDirtyLines={block.blockType === 'line_items' && linesForBlock(block.id).some((l) => l.id in lineDrafts)}
                onDropLine={(dragLineId, targetIdx) => dropLineInBlock(block.id, dragLineId, targetIdx)}
                selectionActive={selectionActive}
                isLineSelected={isLineSelected}
                onToggleLineSelected={toggleLineSelected}
                onSetBlockSelection={setBlockSelection}
              />
                    {/* Mounted before it has words, so that they are announced. */}
                    {canWrite && block.blockType === 'line_items' && (
                      <p
                        role="status"
                        className={catalogOpenedIn === block.id && catalogStatus === 'loading' ? 'px-4 pt-1 text-xs text-muted-foreground' : 'sr-only'}
                        data-testid={`quote-catalog-reading-${block.id}`}
                      >
                        {catalogOpenedIn === block.id && catalogStatus === 'loading' ? t('common:states.loading') : null}
                      </p>
                    )}
                  </div>
                </Fragment>
              ))}
              {canWrite && sortedBlocks.length > 0 && dragBlockId !== null && (
                <InsertGap
                  index={sortedBlocks.length}
                  active={false}
                  onToggle={() => {}}
                  label={t('quotes.editor.addSection.insertHere')}
                  dropActive={dropIndex === sortedBlocks.length}
                  onDragOver={(e) => { e.preventDefault(); setDropIndex(sortedBlocks.length); }}
                  onDrop={(e) => { e.preventDefault(); commitBlockDrop(sortedBlocks.length); }}
                />
              )}
              {/* Orphan bucket — lines with no pricing section. Rendered LAST,
                  where the customer's document puts them ("Additional items" in
                  the Preview / portal / PDF), and self-suppressing when empty. */}
              <UnassignedLines
                lines={orphanLines}
                moveTargets={pricingBlocks.map((b) => ({ id: b.id, label: pricingBlockLabel(b) }))}
                currency={currency}
                canWrite={canWrite}
                onMoveLineToBlock={moveLineTo}
              />
            </div>
          </div>

          {/* Add section — canvas foot (default position when no gap is chosen) */}
          {canWrite && insertAt === null && addSectionForm}
        </div>

        {/* ── live totals + terms ────────────────────────────────────── */}
        {/* Sticky on xl so the totals you're building against stay visible while
            scrolling the blocks; below xl this column stacks under the blocks. */}
        <div className="space-y-4 xl:sticky xl:top-4 xl:self-start">
          <div className="rounded-lg border bg-card p-4 shadow-xs" data-testid="quote-live-totals">
            <h2 className="mb-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground">{t('quotes.editor.liveTotals.title')}</h2>
            {/* One concise SR announcement covering every figure, so editing a
                recurring line (which doesn't move "due on acceptance") still tells
                a screen-reader user the totals recomputed. Debounced to settle-time
                (srAnnouncement) so rapid edits don't machine-gun the same sentence
                at the screen reader — the visible figures below stay live. */}
            <p className="sr-only" role="status" data-testid="quote-totals-sr">
              {srAnnouncement}
            </p>
            {/* On a phone the label and a sum in the millions do not fit beside each other: the sum wraps.
                So does the choice of the deposit, whose longest option sets its width. */}
            <dl className="space-y-2 text-sm tabular-nums">
              <div className="flex flex-wrap items-baseline justify-between gap-x-2">
                <dt className="text-muted-foreground">{t('quotes.editor.liveTotals.oneTime')}</dt>
                <dd className="ml-auto text-right" data-testid="quote-total-onetime">{formatMoney(railOneTime, currency)}</dd>
              </div>
              {/* Zero-value cadences stay silent — a permanent "$0.00/yr" row is
                  noise a daily user reads hundreds of times for nothing. */}
              {Number(railMonthly) > 0 && (
                <div className="flex flex-wrap items-baseline justify-between gap-x-2">
                  <dt className="text-muted-foreground">{t('quotes.editor.liveTotals.monthlyRecurring')}</dt>
                  <dd className="ml-auto text-right" data-testid="quote-total-monthly">{formatMoney(railMonthly, currency)}<span className="text-xs text-muted-foreground">{t('quotes.editor.units.perMonth')}</span></dd>
                </div>
              )}
              {Number(railAnnual) > 0 && (
                <div className="flex flex-wrap items-baseline justify-between gap-x-2">
                  <dt className="text-muted-foreground">{t('quotes.editor.liveTotals.annualRecurring')}</dt>
                  <dd className="ml-auto text-right" data-testid="quote-total-annual">{formatMoney(railAnnual, currency)}<span className="text-xs text-muted-foreground">{t('quotes.editor.units.perYear')}</span></dd>
                </div>
              )}
              {/* Grand-total stack: Subtotal → Tax → Total, mirroring the customer
                  document's terminology (bare "Subtotal"/"Total" when the quote is
                  one-time only; "First period …" once a recurring cadence is mixed
                  in, since the subtotal then also rolls in the first monthly/annual
                  period). Total is deliberately the most visually dominant figure in
                  this stack — the one-time row above is money BEFORE tax, so it's
                  labeled as such to prevent it from being misread as the payable
                  total. */}
              <div className="flex flex-wrap items-baseline justify-between gap-x-2 border-t pt-2">
                <dt className="text-muted-foreground">
                  {hasRecurring ? t('quotes.editor.liveTotals.firstPeriodSubtotal') : t('quotes.editor.liveTotals.subtotal')}
                </dt>
                <dd className="ml-auto text-right" data-testid="quote-total-subtotal">{formatMoney(railSubtotal, currency)}</dd>
              </div>
              {Number(railTax) > 0 && (
                <div className="flex flex-wrap items-baseline justify-between gap-x-2">
                  <dt className="text-muted-foreground">{t('quotes.editor.liveTotals.tax')}</dt>
                  <dd className="ml-auto text-right" data-testid="quote-total-tax">{formatMoney(railTax, currency)}</dd>
                </div>
              )}
              <div className="flex flex-wrap items-baseline justify-between gap-x-2 text-base font-semibold">
                <dt>{hasRecurring ? t('quotes.editor.liveTotals.firstPeriodTotal') : t('quotes.editor.liveTotals.total')}</dt>
                <dd className="ml-auto text-right" data-testid="quote-total-grand">{formatMoney(railTotal, currency)}</dd>
              </div>
            </dl>
            {/* Per-category subtotals (hardware / software / service / other) — only
                worth showing once the quote spans more than one category. Mirrors the
                customer document + PDF breakdown so the builder sees what the customer will. */}
            {railBreakdown.length > 1 && (
              <div className="mt-2 space-y-0.5 border-t pt-2 text-sm text-muted-foreground" data-testid="quote-category-breakdown">
                {railBreakdown.map((b) => (
                  <div key={b.category} className="flex flex-wrap justify-between gap-x-2">
                    <span>{t(/* i18n-dynamic */ `quotes.editor.categories.${b.category}`, { defaultValue: b.category })}</span>
                    <span className="ml-auto text-right tabular-nums">
                      {[
                        Number(b.oneTimeTotal) > 0 ? formatMoney(b.oneTimeTotal, currency) : null,
                        Number(b.monthlyTotal) > 0 ? `${formatMoney(b.monthlyTotal, currency)}${t('quotes.editor.units.perMonth')}` : null,
                        Number(b.annualTotal) > 0 ? `${formatMoney(b.annualTotal, currency)}${t('quotes.editor.units.perYear')}` : null,
                      ].filter(Boolean).join(t('quotes.editor.symbols.plusSeparator'))}
                    </span>
                  </div>
                ))}
              </div>
            )}
            {canSeeMargin && showInternal && (
              <MarginPanel
                profit={profit}
                currency={currency}
                onMissingCostClick={missingCostLineIds.length > 0 ? revealFirstMissingCost : undefined}
              />
            )}
            {/* Read-only: the rate is the org's tax settings (falling back to the
                partner default), followed while drafting and fixed at send (#7507);
                it isn't editable per-quote. */}
            <div className="mt-2 border-t pt-2">
              <div className="flex items-center justify-between gap-2">
                <span className="text-sm text-muted-foreground">{t('quotes.editor.liveTotals.taxRate')}</span>
                <span className="text-sm tabular-nums" data-testid="quote-tax-rate">
                  {quote.taxRate ? `${pctFromFraction(quote.taxRate)}%` : t('quotes.editor.symbols.notAvailable')}
                </span>
              </div>
              <p className="mt-1 text-xs text-muted-foreground" data-testid="quote-tax-rate-help">
                {t('quotes.editor.liveTotals.taxRateHelp')}
              </p>
            </div>
            {/* Deposit controls — writer-only. Selecting a type saves it (the server
                surfaces DEPOSIT_* validation as a toast); the percent input blur-saves.
                The live "Deposit due" figure recomputes from the same shared math. */}
            {canWrite && (
              <div className="mt-2 space-y-2 border-t pt-2" data-testid="quote-deposit-controls">
                <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
                  <label htmlFor="quote-deposit-type" className="text-sm text-muted-foreground">{t('quotes.editor.deposit.label')}</label>
                  <select
                    id="quote-deposit-type"
                    value={depositType}
                    onChange={(e) => onDepositTypeChange(e.target.value as QuoteDepositType)}
                    disabled={isPending('deposit')}
                    data-testid="quote-deposit-type"
                    className="ml-auto h-9 min-w-0 max-w-full rounded-md border bg-background px-2 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring disabled:opacity-60"
                  >
                    <option value="none">{t('quotes.editor.deposit.none')}</option>
                    <option value="percent">{t('quotes.editor.deposit.percentOfDue')}</option>
                    <option value="selected_lines">{t('quotes.editor.deposit.selectedLines')}</option>
                  </select>
                </div>
                {depositType === 'percent' && (
                  <>
                    <div className="flex items-center justify-between gap-2">
                      <label htmlFor="quote-deposit-percent" className="text-sm text-muted-foreground">{t('quotes.editor.deposit.percent')}</label>
                      <div className="flex items-center gap-1">
                        <input
                          id="quote-deposit-percent"
                          type="number" min={0.01} max={99.99} step={0.01}
                          value={depositPercentDraft}
                          onChange={(e) => { setDepositPercentDraft(e.target.value); setDepositPctError(null); hold('deposit-percent'); }}
                          onBlur={onDepositPercentBlur}
                          disabled={isPending('deposit')}
                          aria-invalid={depositPctError ? true : undefined}
                          aria-describedby={depositPctError ? 'quote-deposit-percent-error' : depositPercentUnsaved ? 'quote-deposit-percent-unsaved' : undefined}
                          data-testid="deposit-percent-input"
                          className={`h-9 w-24 rounded-md border bg-background px-2 text-right text-sm tabular-nums transition-colors focus:outline-hidden focus:ring-2 focus:ring-ring disabled:opacity-60 ${depositPctError ? 'border-destructive ring-1 ring-destructive' : fieldRing(depositPercentUnsaved, depositSaved)}`}
                        />
                        <span className="text-sm text-muted-foreground">{t('quotes.editor.symbols.percent')}</span>
                      </div>
                    </div>
                    <SrSaved show={depositSaved} testId="quote-deposit-percent-saved" />
                    {depositPercentUnsaved && !depositPctError && (
                      <p id="quote-deposit-percent-unsaved" className="text-right"><UnsavedBadge show testId="quote-deposit-percent-unsaved" /></p>
                    )}
                  </>
                )}
                {/* Always there, so that the text that comes into it is read out; empty it takes no room. */}
                <div role="alert" className={depositPctError ? undefined : 'last:-mt-2'}>
                  {depositPctError && (
                    <p id="quote-deposit-percent-error" className="text-xs text-destructive" data-testid="deposit-percent-error">
                      {depositPctError}
                    </p>
                  )}
                </div>
                {depositType === 'selected_lines' && (
                  <p
                    className={quote.depositType !== 'selected_lines' ? 'text-xs font-medium text-warning-foreground dark:text-warning' : 'text-xs text-muted-foreground'}
                    data-testid="quote-deposit-selected-hint"
                  >
                    {quote.depositType !== 'selected_lines'
                      ? t('quotes.editor.deposit.selectedLinesStagedHint')
                      : t('quotes.editor.deposit.selectedLinesHelp')}
                  </p>
                )}
              </div>
            )}
            <div className="mt-3 border-t pt-3">
              <div className="flex flex-wrap items-end justify-between gap-x-2">
                <span className="shrink-0 text-xs font-medium uppercase tracking-wide text-muted-foreground">{t('quotes.editor.liveTotals.dueOnAcceptance')}</span>
                {/* Visual figure only; the SR-only summary node above announces the
                    full set of totals on any change. */}
                <span
                  className="ml-auto min-w-0 break-words text-right text-2xl font-semibold tabular-nums"
                  data-testid="quote-total-due-on-acceptance"
                >
                  {formatMoney(railDue, currency)}
                </span>
              </div>
              {/* Deposit renders as a child of Due on acceptance (not a free-floating
                  figure) so the relationship between the two amounts is stated, and
                  the same shape repeats on the Detail totals card. */}
              {railDeposit != null && Number(railDeposit) > 0 && (
                <div className="mt-1 flex flex-wrap items-baseline justify-between gap-x-2 pl-3 text-sm" data-testid="deposit-due-figure">
                  <span className="text-muted-foreground">{t('quotes.editor.deposit.dueUpFront')}</span>
                  <span className="ml-auto text-right font-medium tabular-nums">{formatMoney(railDeposit, currency)}</span>
                </div>
              )}
            </div>
            {/* The "First period total" figure itself now lives in the Subtotal →
                Tax → Total stack above (dominant, data-testid="quote-total-grand");
                this note just explains what "first period" means for a recurring
                quote so the two numbers (due on acceptance vs. total) don't read
                as a discrepancy. */}
            {hasRecurring && <RecurringBillingNote className="mt-2" testId="quote-totals-recurring-hint" />}
          </div>

          {/* Contents outline — a quiet nav under the totals (the rail's primary
              content). Only renders once there are 2+ blocks to navigate. */}
          {sortedBlocks.length >= 2 && (
            <nav
              aria-label={t('quotes.editor.outline.aria')}
              aria-keyshortcuts="Alt+ArrowUp Alt+ArrowDown"
              data-testid="quote-outline"
              className="rounded-lg border bg-card p-3 shadow-xs"
            >
              <h2 className="mb-1.5 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                {t('quotes.editor.outline.title')}
              </h2>
              <ul className="space-y-0.5">
                {sortedBlocks.map((b) => (
                  <li key={b.id}>
                    <button
                      type="button"
                      onClick={() => jumpToBlock(b.id)}
                      aria-current={activeOutlineId === b.id ? 'true' : undefined}
                      data-testid={`quote-outline-item-${b.id}`}
                      title={outlineLabels.get(b.id)}
                      className={`line-clamp-1 w-full break-all rounded px-1.5 py-0.5 text-left text-xs transition-colors duration-150 ease-out focus:outline-hidden focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none ${
                        activeOutlineId === b.id
                          ? 'bg-muted font-medium text-foreground'
                          : 'text-muted-foreground hover:bg-muted hover:text-foreground'
                      }`}
                    >
                      {outlineLabels.get(b.id) ?? ''}
                    </button>
                  </li>
                ))}
              </ul>
              {/* Visible, not a hover `title`: a shortcut nobody can discover
                  by keyboard or touch may as well not exist. */}
              <p className="mt-1.5 text-xs text-muted-foreground/80" data-testid="quote-outline-shortcut-hint">
                {t('quotes.editor.outline.shortcutHint')}
              </p>
            </nav>
          )}

          <div className="rounded-lg border bg-card p-4 shadow-xs">
            <div className="mb-2 flex items-center justify-between gap-2">
              <h2 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">{t('quotes.editor.terms.title')}</h2>
              <span className="flex items-center gap-2">
                <UnsavedBadge show={termsDirty} />
              </span>
            </div>
            <p className="mb-2 text-xs text-muted-foreground">
              {t('quotes.editor.terms.helper')}
            </p>
            <textarea
              id="quote-terms"
              value={terms}
              onChange={(e) => {
                if (lostTerms.current) lostTerms.current.typed = e.target.value;
                editTerms(e.target.value);
              }}
              onBlur={() => { if (canWrite) void saveTerms(); }}
              disabled={!canWrite || isPending('terms')}
              aria-describedby={termsReplace && termsDirty ? 'quote-terms-replace' : undefined}
              data-testid="quote-terms"
              rows={3}
              className={`w-full rounded-md border bg-background px-3 py-2 text-sm transition-colors focus:outline-hidden focus:ring-2 focus:ring-ring disabled:opacity-60 ${fieldRing(termsDirty, termsSaved)}`}
              placeholder={t('quotes.editor.terms.placeholder')}
            />
            {termsReplace && termsDirty && (
              <p id="quote-terms-replace" role="alert" data-testid="quote-terms-replace" className="mt-2 text-xs text-warning-foreground dark:text-warning">
                {t('quotes.editor.terms.changedMeanwhile')}
              </p>
            )}
            <SrSaved show={termsSaved} testId="quote-terms-saved" />
          </div>

          <div className="rounded-lg border bg-card p-4 shadow-xs">
            <div className="mb-2 flex items-center justify-between gap-2">
              <label htmlFor="quote-footer" className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">{t('quotes.editor.footer.title')}</label>
              <span className="flex items-center gap-2">
                <UnsavedBadge show={footerDirty} />
              </span>
            </div>
            <p className="mb-2 text-xs text-muted-foreground" data-testid="quote-footer-helper">
              {t('quotes.editor.footer.helper')}
            </p>
            <input
              id="quote-footer"
              type="text"
              value={footer}
              maxLength={QUOTE_FOOTER_MAX}
              onChange={(e) => editFooter(e.target.value)}
              onBlur={() => { if (canWrite) void saveFooter(); }}
              disabled={!canWrite || isPending('footer')}
              data-testid="quote-footer"
              className={`w-full rounded-md border bg-background px-3 py-2 text-sm transition-colors focus:outline-hidden focus:ring-2 focus:ring-ring disabled:opacity-60 ${fieldRing(footerDirty, footerSaved)}`}
              placeholder={t('quotes.editor.footer.placeholder')}
            />
            <div className="mt-1 flex items-start justify-between gap-2 text-xs text-muted-foreground">
              <p data-testid="quote-footer-inherited">
                {footer.trim() !== ''
                  ? null
                  : inheritedFooter && inheritedFooter.text.trim() !== ''
                    ? (inheritedFooter.source === 'partner'
                        ? t('quotes.editor.footer.inheritedPartner', { text: inheritedFooter.text })
                        : t('quotes.editor.footer.inheritedBrand', { text: inheritedFooter.text }))
                    : t('quotes.editor.footer.inheritedNone')}
              </p>
              <span className="shrink-0 tabular-nums">{t('quotes.editor.footer.counter', { count: footer.length, max: QUOTE_FOOTER_MAX })}</span>
            </div>
            <SrSaved show={footerSaved} testId="quote-footer-saved" />
          </div>
        </div>
      </div>

      {/* One sticky viewport-bottom stack for BOTH floating bars — the bulk-edit
          action bar (any width, while a selection is active) above the slim
          totals summary (below xl only). Stacking them in a single sticky
          wrapper is what keeps them from colliding: two independent sticky
          siblings would both pin to the same bottom offset and overlap. */}
      <div ref={barRef} className={`sticky bottom-2 z-10 space-y-2 ${BAR_CONTROLS}`}>
        {canWrite && selectionActive && (
          <QuoteBulkBar
            count={selectedLineIds.size}
            busy={bulkBusy}
            onSetMarkup={bulkSetMarkup}
            onSetCost={bulkSetCost}
            onSetTaxable={bulkSetTaxable}
            onClear={clearSelection}
          />
        )}
      {/* Below xl the full totals rail stacks under all blocks, which would break
          the edit→see-total loop mid-task — so a slim summary stays pinned to the
          viewport bottom while the rail's natural position is below the fold
          (sticky bottom releases once you scroll down to the real rail).
          aria-hidden: purely a visual affordance; the rail's live region is the
          canonical announcement and double-announcing the same figures is noise. */}
      <div
        aria-hidden="true"
        data-testid="quote-totals-sticky"
        className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 rounded-lg border bg-card px-4 py-2 text-sm shadow-md xl:hidden"
      >
        <span className="flex items-baseline gap-2">
          <span className="text-xs font-medium uppercase tracking-wide text-muted-foreground">{t('quotes.editor.liveTotals.dueOnAcceptance')}</span>
          <span className="text-base font-semibold tabular-nums">{formatMoney(railDue, currency)}</span>
        </span>
        {/* Grand total (subtotal + tax across all cadences' first period) mirrors
            the rail's Subtotal → Tax → Total stack; a plain secondary chip here
            since Due on acceptance stays the primary figure at this width. */}
        <span className="flex items-baseline gap-1 text-muted-foreground">
          <span className="text-xs">{t('quotes.editor.liveTotals.total')}</span>
          <span className="font-medium tabular-nums text-foreground" data-testid="quote-totals-sticky-total">{formatMoney(railTotal, currency)}</span>
        </span>
        {Number(railMonthly) > 0 && (
          <span className="text-muted-foreground">
            {formatMoney(railMonthly, currency)}<span className="text-xs">{t('quotes.editor.units.perMonth')}</span>
          </span>
        )}
        {Number(railAnnual) > 0 && (
          <span className="text-muted-foreground">
            {formatMoney(railAnnual, currency)}<span className="text-xs">{t('quotes.editor.units.perYear')}</span>
          </span>
        )}
        {railDeposit != null && Number(railDeposit) > 0 && (
          <span className="text-muted-foreground">
            {t('quotes.editor.deposit.short')} <span className="font-medium tabular-nums text-foreground">{formatMoney(railDeposit, currency)}</span>
          </span>
        )}
      </div>
      </div>

      {/* The "Tidy all descriptions" queue driver: an unattended PolishButton
          instance (no visible trigger of its own) that fires its preview dialog
          for the head of `tidyQueue`. Reusing PolishButton means the SAME
          fact-guard + approve/cancel preview a tech gets from the per-line
          button — nothing here applies AI output without that manual review.
          Keyed by line id so each queue advance is a fresh mount (resets
          PolishButton's internal state) and its mount-effect (`autoRun`) kicks
          off the next request automatically. */}
      {tidyQueue.length > 0 && (() => {
        const tidyLine = lines.find((l) => l.id === tidyQueue[0]);
        if (!tidyLine) return null;
        return (
          <PolishButton
            key={tidyLine.id}
            idSuffix={`quote-tidy-all-${tidyLine.id}`}
            hideTrigger
            autoRun
            getText={() => ({ description: tidyLine.description })}
            onApply={(r) => {
              if (r.description !== null) void editLine(tidyLine.id, { description: r.description || null }, pendingKey.line(tidyLine.id));
            }}
            onSettled={() => setTidyQueue((q) => q.slice(1))}
          />
        );
      })()}

      <ConfirmDialog
        open={pendingRemove !== null}
        onClose={() => setPendingRemove(null)}
        onConfirm={() => {
          const block = pendingRemove;
          if (!block) return;
          // Confirm starts the undo grace window: the section leaves the UI
          // now, the real DELETE fires when the window expires (undo toast
          // shown by startBlockDelete). Focus moves to a stable anchor — the
          // triggering Remove button is gone with the section.
          startBlockDelete(block);
          setPendingRemove(null);
          blocksColRef.current?.focus();
        }}
        title={t('quotes.editor.confirm.removeSectionTitle')}
        message={
          pendingRemove?.blockType === 'line_items' && linesForBlock(pendingRemove.id).length > 0
            ? t('quotes.editor.confirm.removeSectionWithLines', { count: linesForBlock(pendingRemove.id).length })
            : t('quotes.editor.confirm.removeSectionMessage')
        }
        confirmLabel={t('quotes.editor.actions.removeSection')}
        confirmTestId="quote-block-remove-confirm"
      />

      <ConfirmDialog
        open={pendingLineRemove !== null}
        onClose={() => setPendingLineRemove(null)}
        onConfirm={() => {
          const line = pendingLineRemove;
          if (!line) return;
          // Confirm starts the undo grace window (deferred DELETE + undo
          // toast, see startLineDelete); the row disappears immediately.
          startLineDelete(line);
          setPendingLineRemove(null);
          blocksColRef.current?.focus();
        }}
        title={t('quotes.editor.confirm.removeLineTitle')}
        message={
          pendingLineRemove
            ? t('quotes.editor.confirm.removeLineMessage', { name: lineTitle(pendingLineRemove) || t('quotes.editor.confirm.thisLine') })
            : ''
        }
        confirmLabel={t('quotes.editor.actions.removeLine')}
        confirmTestId="quote-line-remove-confirm"
      />
    </div>
  );
}

// A hover/focus-revealed "+ Add section" affordance (always shown where nothing
// can hover) in the gap above each
// block (and, mid-drag, a drop target) — inserting into the middle of a long
// quote no longer means adding at the bottom and walking the section up.
function InsertGap({ index, active, onToggle, label, dropActive, onDragOver, onDrop }: {
  index: number; active: boolean; onToggle: () => void; label: string;
  dropActive?: boolean;
  onDragOver?: (e: React.DragEvent) => void;
  onDrop?: (e: React.DragEvent) => void;
}) {
  return (
    <div
      onDragOver={onDragOver}
      onDrop={onDrop}
      // Shown for good on a touch screen, the button needs a line of its own:
      // pulled into the gap, the section below covers its lower half.
      className={`group/gap relative -my-2 flex h-5 items-center justify-center rounded [@media(hover:none)]:my-0 [@media(hover:none)]:h-6 ${dropActive ? 'bg-primary/15' : ''}`}
    >
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={active}
        data-testid={`quote-insert-section-${index}`}
        className={`inline-flex items-center gap-1 rounded-full border bg-card px-2.5 py-0.5 text-xs font-medium transition-opacity focus:opacity-100 focus:outline-hidden focus-visible:ring-2 focus-visible:ring-ring ${
          active ? 'border-primary/40 text-primary opacity-100' : 'text-muted-foreground opacity-0 hover:text-foreground group-hover/gap:opacity-100 [@media(hover:none)]:opacity-100'
        }`}
      >
        <span aria-hidden="true">+</span> {label}
      </button>
    </div>
  );
}
