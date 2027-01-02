import { hasAtMostTwoDecimals } from '@/lib/twoDecimals';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { formatPercent } from '@/lib/i18n/format';
import { useTranslation } from 'react-i18next';
import { Trash2 } from 'lucide-react';
import '../../lib/i18n';
import { fetchWithAuth } from '../../stores/auth';
import { navigateTo } from '@/lib/navigation';
import { runAction, handleActionError } from '../../lib/runAction';
import { usePermissions } from '../../lib/permissions';
import { formatTime } from '../../lib/dateTimeFormat';
import { showToast } from '../shared/Toast';
import { UnsavedBadge, MarginPanel, useShowMargin } from './billingUi';
import { useSavedFlash, SrSaved, fieldRing, unsavedHintId, UnsavedFieldHint } from './shared/saveCues';
import type { DropRemovals, SendRemovals } from './shared/pendingRemovals';
import { useServerSyncedDraft } from './shared/useServerSyncedDraft';
import { useBarScrollPadding } from './shared/useBarScrollPadding';
import { useHeldEdits } from './shared/useHeldEdits';
import { measureTogether } from './shared/measureTogether';
import { hasText, isTyped, useUnsavedForm } from './shared/draftWork';
import {
  type InvoiceDetail,
  type InvoiceLine,
  type TimeLineRefreshResult,
  formatMoney,
  quantityText,
  lineTitle,
  lineWorkedVsBilledNote,
  computeInvoiceProfit,
} from './invoiceTypes';
import { invoiceTotalsAtRate } from './invoiceTotals';
import CatalogItemPicker, { type CatalogItemPickerHandle } from '../catalog/CatalogItemPicker';
import PolishButton from '../catalog/PolishButton';
import { listCatalog, type CatalogItem } from '../../lib/api/catalog';
import { useStableT } from '@/lib/i18n/useStableT';
import { startUndoClock, UNDO_MS, type UndoClock } from '@/lib/undoClock';
import { registerSignOutPressedHook } from '../../stores/logoutHooks';
import { useRegisterDirtyForm } from '@/lib/keyboard/useRegisterDirtyForm';
import { EntityLink } from '@/components/shared/EntityLink';

const UNAUTHORIZED = () => void navigateTo('/login', { replace: true });

interface Props {
  detail: InvoiceDetail;
  onChanged: () => void;
  /** Reports "is work actually IN FLIGHT?" — an open mutation or a deferred
   *  deletion whose DELETE hasn't fired yet. The header's Issue buttons wait on
   *  this, because it is the only state that resolves on its own. Deliberately
   *  NOT true for a merely-dirty field: the field says that itself (useUnsavedForm). */
  onPendingEditsChange?: (hasPendingEdits: boolean) => void;
  /** Reports every save FAILURE. Quiescence alone is not a safe Issue signal:
   *  a failed delete-flush restores its rows and a failed line blur-save
   *  clears its in-flight key, both of which read as "quiet" — the workspace
   *  forwards this to InvoiceActions so a queued Issue is canceled instead. */
  onSaveFailure?: () => void;
  /** Registers a "flush deferred deletions NOW" hook with the workspace, so a
   *  held Issue fires as soon as the deferred DELETE lands instead of waiting
   *  out the undo grace window (mirrors the quote editor's Send bridge). */
  onRegisterPendingDeleteFlush?: (flush: SendRemovals | null, drop?: DropRemovals) => void;
  /** True while the stored invoice, as far as this page has read it, still has a line that was removed here. */
  onRemovalsWaitingChange?: (waiting: boolean) => void;
  /** Controlled cost/margin visibility from the workspace's header toggle;
   *  standalone mounts (tests) fall back to the shared persisted hook. */
  showMargin?: boolean;
}

type AddMode = 'catalog' | 'manual';

// Grace window for undo-able line deletion: the line leaves the UI instantly,
// but the DELETE fires only after this window (or on Issue/unmount/page-hide),
// so a fat-fingered Remove on a money document is recoverable. The clock is the
// undo toast's too: a flush takes the toast away with it.

/** One deferred line deletion awaiting its grace window. `memberIds` includes
 *  bundle children — the server FK-cascades them, so they hide and restore as
 *  one unit with their parent. Keyed by the parent line id in
 *  `pendingDeleteEntries`; the id is NOT repeated here, so an entry can't be
 *  filed under a key that disagrees with it. */
type PendingDelete = { memberIds: string[]; clock: UndoClock };

export default function InvoiceEditor({ detail, onChanged, onPendingEditsChange, onSaveFailure, onRegisterPendingDeleteFlush, onRemovalsWaitingChange, showMargin }: Props) {
  const { t } = useTranslation('billing');
  const stableT = useStableT(t); // #3632: effect-safe translator; JSX keeps `t`
  const { can } = usePermissions();
  const canWrite = can('invoices', 'write');
  // Cost/margin is a read affordance (mirrors InvoiceDetail + the quote rails'
  // `quotes:read` gate) — anyone who can read the invoice sees it, but ONLY
  // while the persisted "show cost & margin" preference is on: the margin panel
  // must honor "no margin on screen" here exactly as it does on every quote
  // surface (a screen-sharing tech who hid margin on a quote must not have it
  // reappear the moment a draft invoice opens).
  const canSeeMargin = can('invoices', 'read');
  const [fallbackShowMargin] = useShowMargin();
  const effectiveShowMargin = showMargin ?? fallbackShowMargin;
  const { invoice, lines: serverLines, billToEmail, effectiveTaxRate } = detail;
  const currency = invoice.currencyCode;

  // ---- undo-able deletion (deferred DELETE + grace window) -----------------
  // Confirming a line removal hides it here and starts a grace timer; the real
  // DELETE fires when the timer lapses, on Issue (via the workspace flush
  // bridge), on unmount, or on page-hide — never lost, always undoable inside
  // the window. Mirrors the quote editor's model.
  const pendingDeleteEntries = useRef<Map<string, PendingDelete>>(new Map());
  // Two hidden-row sets with different contracts: `pending` rows await their
  // DELETE (they block Issue via hasPendingEdits and can still be undone);
  // `flushed` rows' DELETE already SUCCEEDED, so they stay hidden but must NOT
  // hold Issue — coupling their clearance to the refetch would let one failed
  // quiet reload brick the Issue buttons over a deletion that actually landed.
  const [pendingDeletedLineIds, setPendingDeletedLineIds] = useState<ReadonlySet<string>>(() => new Set());
  const [flushedDeletedLineIds, setFlushedDeletedLineIds] = useState<ReadonlySet<string>>(() => new Set());
  const lines = useMemo(
    () => serverLines.filter((l) => !pendingDeletedLineIds.has(l.id) && !flushedDeletedLineIds.has(l.id)),
    [serverLines, pendingDeletedLineIds, flushedDeletedLineIds],
  );
  // Retire hidden ids once the refetch actually drops the rows, so the sets
  // can't grow stale entries across reloads.
  useEffect(() => {
    const present = new Set(serverLines.map((l) => l.id));
    const trim = (s: ReadonlySet<string>): ReadonlySet<string> => {
      if (s.size === 0) return s;
      const n = new Set([...s].filter((id) => present.has(id)));
      return n.size === s.size ? s : n;
    };
    setPendingDeletedLineIds(trim);
    setFlushedDeletedLineIds(trim);
  }, [serverLines]);
  const removalsWaiting = pendingDeletedLineIds.size > 0 || flushedDeletedLineIds.size > 0;
  useEffect(() => { onRemovalsWaitingChange?.(removalsWaiting); }, [removalsWaiting, onRemovalsWaitingChange]);
  useEffect(() => () => onRemovalsWaitingChange?.(false), [onRemovalsWaitingChange]);

  const profit = useMemo(() => computeInvoiceProfit(lines), [lines]);

  // The figures the summary rail + sticky bar render: optimistic recompute
  // while any deletion is hidden client-side (sitting in its undo window, or
  // flushed but not yet dropped by the refetch) — the server totals still
  // include those lines, so for that window Subtotal/Tax/Total would
  // contradict the table the user is looking at (the quote editor's
  // optimisticTotals pattern). Same function as the coming total below, at the
  // invoice's committed rate, so the figures settle to exactly the next GET.
  const optimisticTotals = useMemo(() => {
    if (!removalsWaiting) return null;
    return invoiceTotalsAtRate(lines, invoice.taxRate, currency);
  }, [removalsWaiting, lines, invoice.taxRate, currency]);
  const railSubtotal = optimisticTotals?.subtotal ?? invoice.subtotal;
  const railTax = optimisticTotals?.taxTotal ?? invoice.taxTotal;
  const railTotal = optimisticTotals?.total ?? invoice.total;

  // Per-item "saving" state, keyed so one in-flight mutation never freezes the
  // rest of the editor. Keys: 'notes', 'terms', 'addLine', `qty-<lineId>`,
  // `price-<lineId>`, `name-<lineId>`, `desc-<lineId>`, `taxable-<lineId>`,
  // `visible-<lineId>`, `remove-<lineId>`. `pending` drives disabled styling;
  // `inFlight` is the synchronous double-submit guard (state updates are async).
  const inFlight = useRef<Set<string>>(new Set());
  const [pending, setPending] = useState<ReadonlySet<string>>(() => new Set());
  const isPending = useCallback((key: string) => pending.has(key), [pending]);
  // Timestamp of the last successful mutation, for the quiet "Saved 2:41 PM"
  // indicator near the autosave hint — null until this session's first save
  // (nothing to report before that; the indicator itself stays unrendered).
  const [lastSavedAt, setLastSavedAt] = useState<number | null>(null);
  // Keys whose most recent save attempt FAILED, cleared when one succeeds.
  // Dirty-ness alone cannot be the "you have unsaved work" signal: after a
  // SUCCESSFUL save the local value legitimately differs from the server copy
  // until the refetch lands, so "dirty with nothing in flight" is also the
  // normal happy path for one round-trip. Failure is unambiguous.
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

  const serverNotes = invoice.notes ?? '';
  const serverTerms = invoice.termsAndConditions ?? '';
  const [notesSaved, flashNotesSaved] = useSavedFlash();
  const [termsSaved, flashTermsSaved] = useSavedFlash();

  // Re-sync the free-text fields when the SERVER value changes — a refetch
  // brought different notes/terms, so the local draft is stale and must be
  // replaced, UNLESS the new value is the echo of our own save and the user has
  // typed since (#4296 — see useServerSyncedDraft). Derived DURING RENDER
  // (React's documented "adjusting state when a prop changes" pattern) rather
  // than from a `useEffect`, and that distinction is the entire fix for #3277.
  //
  // The previous shape was:
  //   useEffect(() => { setNotes(invoice.notes ?? ''); setNotesDirty(false); }, [invoice.notes]);
  // which ALSO ran once on mount, where it is normally a redundant no-op — the
  // useState initialisers already hold the server value. But a passive effect is
  // deferred: React commits the editor, and only schedules the effect flush for a
  // later task. Anything that lands in between — a keystroke in the real app, a
  // `fireEvent.change` in a test that awaited the commit — is applied FIRST, and
  // then the stale mount effect flushes and overwrites it with the pre-edit
  // server value, silently clearing `notesDirty` with it. Because `saveNotes()`
  // short-circuits on `!notesDirty`, the following blur then dispatches NO PATCH
  // at all: the edit is discarded with no request, no error and no "unsaved" cue.
  //
  // That is what made the InvoiceWorkspace queued-Issue tests flaky, filed five
  // times from 2026-07-29 on (#2925 → #3219 → #3277 → #3980 → #4033). Under load
  // the passive-effect flush slipped past the commit that Testing Library was
  // waiting on, the PATCH was never sent, so `savePending` never went true and
  // `invoice-issue-saving-hint` never rendered — a condition that could never
  // become true, which is why both attempts to fix it by enlarging the timeout
  // budget (#3284, #3956) could not hold.
  //
  // Evaluating the same condition during render removes the window entirely:
  // there is no deferred write that can land after a local edit, and the mount
  // pass is a genuine no-op because the synced value starts equal to the server
  // value. Comparing the NORMALISED strings additionally stops a null → ''
  // round-trip from spuriously clobbering a draft, which the raw-prop dependency
  // did not.
  const { draft: notes, dirty: notesDirty, edit: editNotes, markSaved: markNotesSaved } = useServerSyncedDraft(serverNotes);
  const { draft: terms, dirty: termsDirty, edit: editTerms, markSaved: markTermsSaved } = useServerSyncedDraft(serverTerms);

  // Per-line dirty fields, reported up from each LineRow. This MUST be lifted:
  // a line field whose save failed keeps its local value (nothing reverts it)
  // while runScoped's `finally` clears its in-flight key — so `pending` alone
  // reads as perfectly quiet while an amber "unsaved" border sits on a quantity.
  // Leaving it unlifted let Issue number an invoice at the pre-edit money.
  const [dirtyLineKeys, setDirtyLineKeys] = useState<ReadonlySet<string>>(() => new Set());
  const reportLineDirty = useCallback((key: string, dirty: boolean) => {
    setDirtyLineKeys((s) => {
      if (dirty === s.has(key)) return s; // no-op keeps the reference stable
      const n = new Set(s);
      if (dirty) n.add(key); else n.delete(key);
      return n;
    });
  }, []);

  // Two DIFFERENT questions, deliberately kept apart — conflating them is what
  // produced both a false "Saving changes…" and an Issue that skipped a failed
  // edit:
  //
  // - hasPendingEdits: work is genuinely IN FLIGHT (an open mutation, or a
  //   deferred deletion whose DELETE hasn't fired). This resolves on its own,
  //   so a queued Issue may legitimately wait for it. Deferred deletions count:
  //   Issue must not snapshot an invoice the user has visibly already trimmed
  //   (clicking Issue also flushes them — see onRegisterPendingDeleteFlush).
  // - a refused field (useUnsavedForm): its save FAILED and it is still dirty.
  //   Waiting will never clear it, so the header refuses the Issue and names
  //   the field.
  //
  // The second signal is the intersection of "last attempt failed" and "still
  // differs from the server", and it needs both halves. Failure alone would
  // keep blocking after the user reverts the field by hand (the commit path
  // short-circuits on an unchanged value, so no fresh attempt ever clears the
  // flag). Dirty alone would fire during the one round-trip between a
  // successful save and its refetch, refusing an Issue that is perfectly valid.
  //
  // A field that is mid-save is dirty AND in flight; `pending.size > 0` is
  // checked first so that reads as "saving", not as "stuck".
  const hasPendingEdits = pending.size > 0 || pendingDeletedLineIds.size > 0;
  // Unsaved input blocks the g/c chords and queue keys (see useRegisterDirtyForm).
  useRegisterDirtyForm(hasPendingEdits || notesDirty || termsDirty || dirtyLineKeys.size > 0);
  // What gets the focus stays clear of the bar at the lower edge.
  const barRef = useRef<HTMLDivElement>(null);
  useBarScrollPadding(barRef);
  useEffect(() => { onPendingEditsChange?.(hasPendingEdits); }, [hasPendingEdits, onPendingEditsChange]);
  // Clear BOTH on unmount so a stale signal can't lock Issue after the editor is
  // gone (e.g. the invoice was just issued and the tab switched).
  useEffect(() => () => { onPendingEditsChange?.(false); }, [onPendingEditsChange]);

  // Add-line form
  const [addMode, setAddMode] = useState<AddMode>('catalog');
  const [manualName, setManualName] = useState('');
  const [manualDesc, setManualDesc] = useState('');
  const [manualQty, setManualQty] = useState('1');
  const [manualPrice, setManualPrice] = useState('0.00');
  const [manualTaxable, setManualTaxable] = useState(false);
  const [catalog, setCatalog] = useState<CatalogItem[]>([]);
  const [catalogFailed, setCatalogFailed] = useState(false);
  // An empty list is an answer only once the catalog was read.
  const [catalogRead, setCatalogRead] = useState(false);
  const [picked, setPicked] = useState<CatalogItem | null>(null);
  const [pickQty, setPickQty] = useState('1');
  const adding = isPending('addLine');
  // The first field of the add form is always the one to go on with: the search, the
  // quantity of the picked product, or the name of a line written by hand.
  const addFormRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<CatalogItemPickerHandle>(null);
  const focusAddForm = useCallback(() => {
    if (searchRef.current) { searchRef.current.focus(); return; }
    const field = addFormRef.current?.querySelector<HTMLInputElement>('input');
    (field ?? addFormRef.current?.querySelector<HTMLElement>('[aria-pressed="true"]'))?.focus();
  }, []);
  /** The focus is still where the work is, or went to the body with a control that is gone. */
  const focusIsHere = () => {
    const at = document.activeElement;
    return !at || at === document.body || addFormRef.current?.contains(at) === true;
  };
  // Picking and dropping a product swap the search and its quantity, so the focus follows.
  const followPick = useRef(false);
  const choose = useCallback((item: CatalogItem | null) => {
    followPick.current = item !== null || focusIsHere();
    setPicked(item);
  }, []);
  useEffect(() => {
    if (!followPick.current) return;
    followPick.current = false;
    focusAddForm();
    if (picked) addFormRef.current?.querySelector('input')?.select();
  }, [picked, focusAddForm]);
  // What the page would lose if it were left now (each line says it for itself). A field
  // whose save is on its way is not lost, and neither is a deletion in its undo time.
  const typed = (key: string, dirty: boolean, draft: string, stored: string) => dirty && !isPending(key) && draft !== stored;
  useUnsavedForm(typed('notes', notesDirty, notes, serverNotes),
    failedKeys.has('notes') && { name: t('invoiceEditor.notes.title'), fieldId: 'invoice-notes' });
  useUnsavedForm(typed('terms', termsDirty, terms, serverTerms),
    failedKeys.has('terms') && { name: t('invoiceEditor.terms.title'), fieldId: 'invoice-terms' });
  // A new line counts from its first typed character; a picked item or "Taxable" alone does not.
  useUnsavedForm(!isPending('addLine') && (
    hasText(manualName, manualDesc) || isTyped(manualQty, 1) || isTyped(manualPrice, 0) || (picked !== null && isTyped(pickQty, 1))
  ));

  // (notes/terms re-sync is derived during render — see the block by their
  // useState declarations above. It must NOT move back into a useEffect: #3277.)

  // An empty catalog and a BROKEN catalog need different copy: rendering "No
  // catalog items — add in catalog" because the response failed to parse sends
  // the user off to create items that already exist. Everything that can throw
  // is inside the try, including the JSON parse (a 200 with a truncated body
  // rejects there), and the rejection is surfaced rather than voided away.
  const loadCatalog = useCallback(async () => {
    try {
      const res = await listCatalog({ isActive: true, limit: 200 });
      if (res.status === 401) return UNAUTHORIZED();
      if (!res.ok) throw new Error(res.statusText);
      const body = (await res.json().catch(() => null)) as { data?: CatalogItem[] } | null;
      if (!body || !Array.isArray(body.data)) throw new Error('malformed catalog response');
      setCatalog(body.data);
      setCatalogFailed(false);
      setCatalogRead(true);
    } catch (err) {
      handleActionError(err, stableT('invoiceEditor.errors.loadCatalog'));
      setCatalogFailed(true);
    }
  }, [stableT]);

  useEffect(() => { void loadCatalog(); }, [loadCatalog]);

  const unapprovedCount = useMemo(
    () => lines.filter((l) => l.isUnapprovedTime).length,
    [lines],
  );

  // Only top-level (non-child) lines render as editable rows; bundle children are
  // shown read-only nested under their parent.
  const parentLines = useMemo(() => lines.filter((l) => l.parentLineId === null), [lines]);
  const childrenOf = useCallback(
    (parentId: string) => lines.filter((l) => l.parentLineId === parentId),
    [lines],
  );

  const refresh = useCallback(() => onChanged(), [onChanged]);

  // The button goes with its line, so the focus goes on to the next line, else to the add form.
  const removeLine = (lineId: string) => {
    const next = parentLines[parentLines.findIndex((l) => l.id === lineId) + 1];
    startLineDelete(lineId);
    const row = next && document.getElementById(`invoice-line-row-${next.id}`);
    const target = row?.querySelector<HTMLElement>('input:enabled, button:enabled');
    if (target) target.focus(); else focusAddForm();
  };

  // Validation runs OUTSIDE runScoped. Inside it, a plain `return` is
  // indistinguishable from a completed save, so runScoped would stamp the
  // "Saved <time>" indicator on an entry it had just rejected — a success cue on
  // a money document at the exact moment of a failure.
  const addLine = useCallback(async () => {
    if (addMode === 'manual') {
      // A line needs at least a title (name) or a description (mirrors the API refine).
      if (!manualName.trim() && !manualDesc.trim()) return;
      // Guard qty/price with the same rules as the inline commit path so a bad
      // manual entry is explained, not silently coerced (Number('abc') → NaN).
      const q = Number(manualQty);
      const p = Number(manualPrice);
      if (!Number.isFinite(q) || q <= 0) {
        handleActionError(new Error('invalid quantity'), t('invoiceEditor.errors.quantityGreaterThanZero'));
        return;
      }
      if (!Number.isFinite(p) || p < 0) {
        handleActionError(new Error('invalid price'), t('invoiceEditor.errors.nonNegativeUnitPrice'));
        return;
      }
      if (!hasAtMostTwoDecimals(q) || !hasAtMostTwoDecimals(p)) {
        handleActionError(new Error('too many decimals'), t('invoiceEditor.errors.atMostTwoDecimals'));
        return;
      }
      await runScoped('addLine', async () => {
        await runAction({
          request: () => fetchWithAuth(`/invoices/${invoice.id}/lines`, {
            method: 'POST',
            body: JSON.stringify({
              name: manualName.trim() || null,
              description: manualDesc.trim() || null,
              quantity: q,
              unitPrice: p,
              taxable: manualTaxable,
            }),
          }),
          errorFallback: t('invoiceEditor.errors.addLine'),
          successMessage: t('invoiceEditor.success.lineAdded'),
          onUnauthorized: UNAUTHORIZED,
        });
        setManualName(''); setManualDesc(''); setManualQty('1'); setManualPrice('0.00'); setManualTaxable(false);
        if (focusIsHere()) focusAddForm();
        refresh();
      }, t('invoiceEditor.errors.addLine'));
      return;
    }
    if (!picked) return;
    const pq = Number(pickQty);
    if (!Number.isFinite(pq) || pq <= 0) {
      handleActionError(new Error('invalid quantity'), t('invoiceEditor.errors.quantityGreaterThanZero'));
      return;
    }
    if (!hasAtMostTwoDecimals(pq)) {
      handleActionError(new Error('too many decimals'), t('invoiceEditor.errors.atMostTwoDecimals'));
      return;
    }
    const path = picked.isBundle
      ? `/invoices/${invoice.id}/lines/bundle`
      : `/invoices/${invoice.id}/lines/catalog`;
    const body = picked.isBundle
      ? { bundleId: picked.id, quantity: pq }
      : { catalogItemId: picked.id, quantity: pq };
    await runScoped('addLine', async () => {
      await runAction({
        request: () => fetchWithAuth(path, { method: 'POST', body: JSON.stringify(body) }),
        errorFallback: t('invoiceEditor.errors.addLine'),
        // Price-book gap (#3775): no row in the invoice's currency → the server
        // refuses with NO_PRICE_FOR_CURRENCY (bundles: PRICE_BOOK_INCOMPLETE)
        // rather than converting. Name the currency the tech needs to add.
        friendly: (code) => (code === 'NO_PRICE_FOR_CURRENCY' || code === 'PRICE_BOOK_INCOMPLETE'
          ? t('invoiceEditor.errors.noPriceForCurrency', { currency: invoice.currencyCode })
          : undefined),
        successMessage: t('invoiceEditor.success.lineAdded'),
        onUnauthorized: UNAUTHORIZED,
      });
      choose(null); setPickQty('1');
      refresh();
    }, t('invoiceEditor.errors.addLine'));
  },
  [runScoped, addMode, manualName, manualDesc, manualQty, manualPrice, manualTaxable, picked, pickQty, invoice.id, invoice.currencyCode, refresh, choose, focusAddForm, t]);

  // Inline edit of an existing line. `scopeKey` is per-field so one in-flight
  // save (e.g. qty) never disables the sibling controls. Returns whether it
  // succeeded so the row can flash a quiet "Saved" cue.
  const patchLine = useCallback((lineId: string, patch: Record<string, unknown>, scopeKey: string) =>
    runScoped(scopeKey, async () => {
      await runAction({
        request: () => fetchWithAuth(`/invoices/${invoice.id}/lines/${lineId}`, {
          method: 'PATCH', body: JSON.stringify(patch),
        }),
        errorFallback: t('invoiceEditor.errors.updateLine'),
        onUnauthorized: UNAUTHORIZED,
      });
      refresh();
    }, t('invoiceEditor.errors.updateLine')),
  [runScoped, invoice.id, refresh, t]);

  // The real DELETE — only ever reached through the deferred-deletion lifecycle
  // below. No success toast: the undo toast at removal time already told the
  // user. keepalive so a flush fired from pagehide survives the page teardown.
  const deleteLine = useCallback((lineId: string) =>
    runScoped(`remove-${lineId}`, async () => {
      await runAction({
        request: () => fetchWithAuth(`/invoices/${invoice.id}/lines/${lineId}`, { method: 'DELETE', keepalive: true }),
        errorFallback: stableT('invoiceEditor.errors.removeLine'),
        onUnauthorized: UNAUTHORIZED,
      });
      refresh();
    }, stableT('invoiceEditor.errors.removeLine')),
  [runScoped, invoice.id, refresh, stableT]);

  // undo → stop the clock, unhide (nothing was ever sent).
  const undoLineDelete = useCallback((lineId: string) => {
    const entry = pendingDeleteEntries.current.get(lineId);
    if (!entry) {
      // Already flushed (e.g. an Issue click landed the DELETE before the undo
      // toast expired) — the deletion is real now. Say so: a silently dead
      // Undo click reads as "the app ate my line back... or did it?"
      showToast({ type: 'warning', message: t('invoiceEditor.undo.tooLate') });
      return;
    }
    pendingDeleteEntries.current.delete(lineId);
    entry.clock.cancel();
    setPendingDeletedLineIds((s) => {
      const n = new Set(s);
      for (const id of entry.memberIds) n.delete(id);
      return n;
    });
  }, [t]);

  // flush → fire the real DELETE; on failure the line is honestly restored (it
  // IS still there) on top of the delete path's own error toast.
  // The DELETEs on their way: who waits for the removals waits for these too.
  const sentDeletes = useRef<Set<Promise<boolean>>>(new Set());
  const flushLineDelete = useCallback(async (lineId: string): Promise<boolean> => {
    const entry = pendingDeleteEntries.current.get(lineId);
    if (!entry) return true; // undone, or another flush already owns it — not a failure
    pendingDeleteEntries.current.delete(lineId);
    entry.clock.finish(); // takes the toast away; its own flush finds no entry
    const request = deleteLine(lineId);
    sentDeletes.current.add(request);
    const ok = await request;
    sentDeletes.current.delete(request);
    // Success or failure, the ids leave the PENDING set (they no longer hold
    // Issue): success promotes them to the flushed set so they stay hidden
    // until the refetch drops the rows; failure just unhides them.
    setPendingDeletedLineIds((s) => {
      const n = new Set(s);
      for (const id of entry.memberIds) n.delete(id);
      return n;
    });
    if (ok) {
      setFlushedDeletedLineIds((s) => {
        const n = new Set(s);
        for (const id of entry.memberIds) n.add(id);
        return n;
      });
    }
    return ok;
  }, [deleteLine]);

  const startLineDelete = useCallback((lineId: string) => {
    if (pendingDeleteEntries.current.has(lineId)) return;
    // Bundle children ride with their parent (the server cascade deletes them),
    // so they hide — and restore — as one unit.
    const memberIds = [lineId, ...serverLines.filter((l) => l.parentLineId === lineId).map((l) => l.id)];
    const clock = startUndoClock(UNDO_MS);
    clock.onEnd((undone) => { if (!undone) void flushLineDelete(lineId); });
    pendingDeleteEntries.current.set(lineId, { memberIds, clock });
    setPendingDeletedLineIds((s) => {
      const n = new Set(s);
      for (const id of memberIds) n.add(id);
      return n;
    });
    showToast({
      type: 'undo',
      message: t('invoiceEditor.undo.lineDeleted'),
      clock,
      onUndo: () => undoLineDelete(lineId),
    });
  }, [serverLines, flushLineDelete, undoLineDelete, t]);

  // Flush every deferred deletion immediately. Issue (via the workspace),
  // unmount and page-hide all route through here — the grace window is a UI
  // nicety, never a way for a confirmed deletion to be lost or to outlive the
  // editor.
  const flushAllPendingDeletes = useCallback<SendRemovals>(async () => {
    const underWay = [...sentDeletes.current];
    const ids = [...pendingDeleteEntries.current.keys()];
    const results = await Promise.all(ids.map((id) => flushLineDelete(id)));
    const failed = results.filter((ok) => !ok).length;
    // A PARTIAL flush is the case that silently misleads: the deletions that
    // landed are permanent (their undo toasts are spent, and deleteLine has no
    // success toast of its own), the failed one's row is back, and the only
    // other thing the user sees is a generic "Issue was canceled". Read
    // together those say "nothing happened", which is wrong in both
    // directions. An all-or-nothing outcome needs no extra narration.
    if (failed > 0 && failed < results.length) {
      showToast({
        type: 'warning',
        message: stableT('invoiceEditor.undo.partialFlush', { applied: results.length - failed, failed }),
      });
    }
    return failed === 0 && (await Promise.all(underWay)).every(Boolean);
  }, [flushLineDelete, stableT]);
  const dropPendingDeletes = useCallback<DropRemovals>(() => {
    const waiting = [...pendingDeleteEntries.current.values()];
    pendingDeleteEntries.current.clear();
    for (const entry of waiting) entry.clock.cancel();
    setPendingDeletedLineIds(new Set());
  }, []);
  const flushAllRef = useRef(flushAllPendingDeletes);
  useEffect(() => { flushAllRef.current = flushAllPendingDeletes; }, [flushAllPendingDeletes]);
  useEffect(() => {
    // Two teardown signals, deliberately layered:
    // - visibilitychange→hidden fires while the page is still alive, so the
    //   full request path (including a token refresh, which is NOT keepalive)
    //   can complete and failures restore + toast normally. This is the
    //   primary flush for tab switches and most navigations.
    // - pagehide (not beforeunload: pagehide also fires on bfcache
    //   navigations) is the last resort for hard teardowns; the DELETE goes
    //   out with keepalive so it survives the page being torn down.
    const onVisibilityHidden = () => { if (document.visibilityState === 'hidden') void flushAllRef.current(); };
    const onPageHide = () => { void flushAllRef.current(); };
    document.addEventListener('visibilitychange', onVisibilityHidden);
    window.addEventListener('pagehide', onPageHide);
    // After the sign-out the server refuses it.
    const unregisterSignOut = registerSignOutPressedHook(onPageHide);
    return () => {
      unregisterSignOut();
      document.removeEventListener('visibilitychange', onVisibilityHidden);
      window.removeEventListener('pagehide', onPageHide);
      void flushAllRef.current();
    };
  }, []);
  useEffect(() => {
    onRegisterPendingDeleteFlush?.(flushAllPendingDeletes, dropPendingDeletes);
    return () => onRegisterPendingDeleteFlush?.(null);
  }, [onRegisterPendingDeleteFlush, flushAllPendingDeletes, dropPendingDeletes]);

  const saveNotes = useCallback(async () => {
    if (!notesDirty) return;
    const ok = await runScoped('notes', async () => {
      await runAction({
        request: () => fetchWithAuth(`/invoices/${invoice.id}`, {
          method: 'PATCH', body: JSON.stringify({ notes }),
        }),
        errorFallback: t('invoiceEditor.errors.saveNotes'),
        successMessage: t('invoiceEditor.success.notesSaved'),
        onUnauthorized: UNAUTHORIZED,
      });
      markNotesSaved(notes);
      refresh();
    }, t('invoiceEditor.errors.saveNotes'));
    if (ok) flashNotesSaved();
  }, [notesDirty, notes, invoice.id, refresh, runScoped, flashNotesSaved, markNotesSaved, t]);

  // #8604: per-invoice time-entry itemization override (drafts only). Each
  // change PATCHes just its own field; null = inherit the billing default.
  const saveLineDetail = useCallback(async (
    field: 'lineGrouping' | 'lineShowDate' | 'lineShowNote' | 'lineShowWorkedTime',
    value: 'entry' | 'day' | boolean | null,
  ) => {
    await runScoped(`lineDetail-${field}`, async () => {
      await runAction({
        request: () => fetchWithAuth(`/invoices/${invoice.id}`, {
          method: 'PATCH', body: JSON.stringify({ [field]: value }),
        }),
        errorFallback: t('invoiceEditor.errors.saveLineDetail'),
        onUnauthorized: UNAUTHORIZED,
      });
      refresh();
    }, t('invoiceEditor.errors.saveLineDetail'));
  }, [invoice.id, refresh, runScoped, t]);

  // #8606: re-read each time-entry line's source entry (note, date worked,
  // worked minutes, approval). The server never changes amounts or a
  // hand-edited description; the summary says what it did and did not touch.
  const hasTimeLines = lines.some((l) => l.sourceType === 'time_entry');
  const [refreshResult, setRefreshResult] = useState<TimeLineRefreshResult | null>(null);
  const refreshSummary = refreshResult?.summary ?? null;
  // Lines the operator must act on, named (not just counted): a line whose
  // entry was billed on another invoice will fail Issue (SOURCE_ALREADY_BILLED),
  // and a drifted line kept its old quantity.
  const refreshNamed = useMemo(() => {
    const titleOf = (id: string) => {
      const l = lines.find((x) => x.id === id);
      return l ? lineTitle(l) : id;
    };
    const outcomes = refreshResult?.lines ?? [];
    const billedElsewhere = outcomes.filter((o) => o.status === 'skipped' && o.reason === 'billed_elsewhere').map((o) => titleOf(o.lineId));
    const drifted = outcomes.filter((o) => o.status === 'quantityDrifted').map((o) => titleOf(o.lineId));
    return { billedElsewhere, drifted, otherSkipped: (refreshSummary?.skipped ?? 0) - billedElsewhere.length };
  }, [refreshResult, refreshSummary, lines]);
  const refreshTimeLines = useCallback(async () => {
    setRefreshResult(null);
    await runScoped('refreshTimeLines', async () => {
      const result = await runAction<TimeLineRefreshResult>({
        request: () => fetchWithAuth(`/invoices/${invoice.id}/refresh-time-lines`, { method: 'POST' }),
        errorFallback: t('invoiceEditor.refreshTimeLines.error'),
        parseSuccess: (body) => (body as { data: TimeLineRefreshResult }).data,
        onUnauthorized: UNAUTHORIZED,
      });
      setRefreshResult(result);
      refresh();
    }, t('invoiceEditor.refreshTimeLines.error'));
  }, [invoice.id, refresh, runScoped, t]);

  const saveTerms = useCallback(async () => {
    if (!termsDirty) return;
    const ok = await runScoped('terms', async () => {
      await runAction({
        request: () => fetchWithAuth(`/invoices/${invoice.id}`, {
          method: 'PATCH', body: JSON.stringify({ termsAndConditions: terms }),
        }),
        errorFallback: t('invoiceEditor.errors.saveTerms'),
        successMessage: t('invoiceEditor.success.termsSaved'),
        onUnauthorized: UNAUTHORIZED,
      });
      markTermsSaved(terms);
      refresh();
    }, t('invoiceEditor.errors.saveTerms'));
    if (ok) flashTermsSaved();
  }, [termsDirty, terms, invoice.id, refresh, runScoped, flashTermsSaved, markTermsSaved, t]);

  // Tax rate is inherited from partner Billing settings, not set per invoice. When
  // a line is marked taxable but no rate is configured, the Tax row reads $0.00
  // with no obvious cause — point the operator at where the rate actually lives.
  const hasTaxableLine = lines.some((l) => l.taxable);
  const noTaxRate = !invoice.taxRate || Number(invoice.taxRate) <= 0;
  // #6338: "no tax rate is set" was a lie whenever the partner default was
  // waiting to be applied at issue — the draft's own rate is org-level only,
  // so a blank org rate read as $0.00 tax and the $200.00 total the tech
  // approved issued at $215.00. When the API tells us a rate WILL apply,
  // preview it here instead of warning. The Subtotal/Tax/Total rows keep
  // showing what is actually committed on the draft; only the hint looks ahead.
  const inheritedTaxPreview = useMemo(() => {
    const rate = effectiveTaxRate ? Number(effectiveTaxRate) : 0;
    if (!(rate > 0) || !noTaxRate || !hasTaxableLine) return null;
    const { taxTotal, total } = invoiceTotalsAtRate(lines, effectiveTaxRate, currency);
    return { rate, tax: taxTotal, total };
  }, [effectiveTaxRate, noTaxRate, hasTaxableLine, lines, currency]);

  return (
    <div className="space-y-6" data-testid="invoice-editor">
      {/* Autosave hint + quiet sync indicator — same save-language strip as the
          quote editor, so "how do I save?" has one answer across billing. */}
      {canWrite && (
        <div className="flex flex-wrap items-center gap-2">
          <p className="text-xs text-muted-foreground" data-testid="invoice-editor-autosave-hint">
            {t('invoiceEditor.autosaveHint')}
          </p>
          {/* "Saving…" while any mutation is in flight, else "Saved 2:41 PM" once
              this session has saved at least once. Purely informational — never
              disables Issue or any other control. */}
          {/* Its line is there before the first save: nothing below moves when the words come. */}
          <div className="grid text-xs text-muted-foreground *:col-start-1 *:row-start-1">
            <span aria-hidden="true" className="invisible" data-testid="invoice-editor-last-saved-room">
              {t('invoiceEditor.lastSaved.saved', { time: formatTime(0, { hour: '2-digit', minute: '2-digit' }) })}
            </span>
            {(pending.size > 0 || lastSavedAt !== null) && (
              <p data-testid="invoice-editor-last-saved">
                {pending.size > 0
                  ? t('invoiceEditor.lastSaved.saving')
                  : t('invoiceEditor.lastSaved.saved', { time: formatTime(lastSavedAt as number, { hour: '2-digit', minute: '2-digit' }) })}
              </p>
            )}
          </div>
        </div>
      )}
      {unapprovedCount > 0 && (
        <div
          className="rounded-md border border-warning/40 bg-warning/15 px-4 py-3 text-sm text-[hsl(36_92%_28%)] dark:text-warning"
          data-testid="invoice-unapproved-warning"
        >
          {t('invoiceEditor.unapprovedTime', { count: unapprovedCount })}
        </div>
      )}

      {/* xl (not lg): matches the quote editor — below xl the rail stacks under
          the content so the lines table isn't starved into sideways scrolling.
          min-w-0 lets the 1fr track shrink below the table's content width. */}
      <div className="grid gap-6 xl:grid-cols-[1fr_300px]">
        {/* Lines */}
        <div className="min-w-0 space-y-4">
          <div className="rounded-lg border bg-card shadow-xs">
            {/* Labeled, keyboard-reachable scroll region: the row's fixed-width
                inputs set a min-content width beyond phone viewports, so the
                table scrolls inside the card instead of bleeding past its
                rounded edge (same pattern as QuoteDetail's LineTable). The name of
                a line stays in view beside them; the scroll padding keeps a field
                that gets the focus from under it. */}
            <div className="overflow-x-auto scroll-pl-48" role="region" aria-label={t('invoiceEditor.linesScrollAria')} tabIndex={0}>
            <table className="w-full min-w-[40rem] text-sm" data-testid="invoice-editor-lines">
              <thead>
                <tr className="border-b text-left text-xs uppercase tracking-wide text-muted-foreground">
                  <th className="sticky left-0 z-[1] min-w-[11rem] bg-card px-3 py-2 font-medium">{t('invoiceEditor.table.item')}</th>
                  <th className="px-1 py-2 text-right font-medium">{t('invoiceEditor.table.qty')}</th>
                  <th className="px-1 py-2 text-right font-medium">{t('invoiceEditor.table.price')}</th>
                  <th className="px-1 py-2 text-center font-medium">{t('invoiceEditor.table.tax')}</th>
                  <th className="px-1 py-2 text-center font-medium" title={t('invoiceEditor.table.customerVisibleTitle')}>{t('invoiceEditor.table.customerVisible')}</th>
                  <th className="px-2 py-2 text-right font-medium">{t('invoiceEditor.table.total')}</th>
                  <th className="px-1 py-2" />
                </tr>
              </thead>
              <tbody>
                {parentLines.length === 0 ? (
                  <tr>
                    <td colSpan={7} className="px-3 py-8 text-center text-sm text-muted-foreground">
                      {t('invoiceEditor.table.empty')}
                    </td>
                  </tr>
                ) : (
                  parentLines.map((l) => (
                    <LineRow
                      key={l.id}
                      line={l}
                      children={childrenOf(l.id)}
                      currency={currency}
                      isPending={isPending}
                      onPatch={patchLine}
                      onRemove={removeLine}
                      onDirtyChange={reportLineDirty}
                    />
                  ))
                )}
              </tbody>
            </table>
            </div>
          </div>

          {/* Add line */}
          {canWrite && (
          <div ref={addFormRef} className="rounded-lg border bg-card p-4 shadow-xs" data-testid="invoice-add-line">
            {/* Segmented control — same vocabulary as the New-invoice source toggle
                so "pick one mode" looks identical everywhere in the invoice flow. */}
            <div className="mb-3 inline-flex gap-1 rounded-md border bg-muted/40 p-1" role="group" aria-label={t('invoiceEditor.addLine.sourceAria')}>
              {(['catalog', 'manual'] as AddMode[]).map((m) => (
                <button
                  key={m}
                  type="button"
                  onClick={() => setAddMode(m)}
                  aria-pressed={addMode === m}
                  data-testid={`invoice-add-mode-${m}`}
                  className={`rounded px-3 py-1.5 text-xs font-medium transition ${
                    addMode === m ? 'bg-card text-foreground shadow-xs' : 'text-muted-foreground hover:text-foreground'
                  }`}
                >
                  {m === 'catalog' ? t('invoiceEditor.addLine.catalogItem') : t('invoiceEditor.addLine.manualLine')}
                </button>
              ))}
            </div>
            {addMode === 'manual' ? (
              <div className="space-y-2">
              {(manualName.trim() || manualDesc.trim()) && (
                <PolishButton
                  idSuffix="invoice-manual"
                  getText={() => ({ name: manualName, description: manualDesc })}
                  onApply={(r) => {
                    if (r.name !== null) setManualName(r.name);
                    if (r.description !== null) setManualDesc(r.description);
                  }}
                />
              )}
              <input
                type="text" placeholder={t('invoiceEditor.fields.name')} aria-label={t('invoiceEditor.fields.lineName')} value={manualName}
                onChange={(e) => setManualName(e.target.value)}
                readOnly={adding}
                data-testid="invoice-manual-name"
                className="h-9 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
              />
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-[1fr_80px_100px_auto_auto]">
                <input
                  type="text" placeholder={t('invoiceEditor.fields.descriptionOptional')} aria-label={t('invoiceEditor.fields.lineDescription')} value={manualDesc}
                  onChange={(e) => setManualDesc(e.target.value)}
                  readOnly={adding}
                  data-testid="invoice-manual-desc"
                  className="h-9 rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                />
                <input
                  type="number" min="0" step="0.01" placeholder={t('invoiceEditor.table.qty')} aria-label={t('invoiceEditor.fields.quantityNewLine')} value={manualQty}
                  onChange={(e) => setManualQty(e.target.value)}
                  readOnly={adding}
                  data-testid="invoice-manual-qty"
                  className="h-9 rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                />
                <input
                  type="number" min="0" step="0.01" placeholder={t('invoiceEditor.table.price')} aria-label={t('invoiceEditor.fields.unitPriceNewLine')} value={manualPrice}
                  onChange={(e) => setManualPrice(e.target.value)}
                  readOnly={adding}
                  data-testid="invoice-manual-price"
                  className="h-9 rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                />
                <label className="flex items-center gap-1 text-xs">
                  <input type="checkbox" checked={manualTaxable} aria-disabled={adding} onChange={(e) => { if (!adding) setManualTaxable(e.target.checked); }} data-testid="invoice-manual-taxable" />
                  {t('invoiceEditor.fields.taxable')}
                </label>
                <button
                  type="button" onClick={() => void addLine()} aria-disabled={adding}
                  disabled={!manualName.trim() && !manualDesc.trim()}
                  data-testid="invoice-add-line-submit"
                  className="inline-flex h-9 items-center justify-center rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground hover:opacity-90 disabled:opacity-50 aria-disabled:opacity-50"
                >
                  {t('invoiceEditor.addLine.add')}
                </button>
              </div>
              </div>
            ) : picked ? (
              <div className="flex flex-wrap items-center gap-2" data-testid="invoice-catalog-picked">
                <span className="inline-flex items-center gap-1.5 rounded-md border bg-muted/40 px-2.5 py-1.5 text-sm">
                  <span className="font-medium">{picked.name}</span>
                  {picked.isBundle && (
                    <span className="rounded border border-border bg-background px-1 py-0.5 text-[10px] font-medium uppercase tracking-wide text-muted-foreground">{t('invoiceEditor.addLine.bundle')}</span>
                  )}
                  <button type="button" onClick={() => { if (!adding) choose(null); }} aria-disabled={adding} aria-label={t('invoiceEditor.addLine.clearSelection')} className="ml-1 text-muted-foreground hover:text-foreground aria-disabled:opacity-50">×</button>
                </span>
                <input
                  type="number" min="0" step="0.01" value={pickQty}
                  onChange={(e) => setPickQty(e.target.value)} aria-label={t('invoiceEditor.fields.quantityFor', { item: picked.name })}
                  readOnly={adding}
                  data-testid="invoice-pick-qty"
                  className="h-9 w-20 rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                />
                <button
                  type="button" onClick={() => void addLine()} aria-disabled={adding}
                  aria-label={t('invoiceEditor.addLine.addNamed', { item: picked.name })}
                  data-testid="invoice-catalog-add"
                  className="inline-flex h-9 items-center justify-center rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground hover:opacity-90 disabled:opacity-50 aria-disabled:opacity-50"
                >
                  {t('invoiceEditor.addLine.add')}
                </button>
              </div>
            ) : catalogFailed ? (
              <p className="text-sm text-muted-foreground" data-testid="invoice-catalog-error">
                {t('invoiceEditor.addLine.catalogLoadFailed')}{' '}
                <button
                  type="button"
                  onClick={() => void loadCatalog()}
                  className="underline hover:text-foreground"
                  data-testid="invoice-catalog-retry"
                >
                  {t('invoiceEditor.addLine.retry')}
                </button>
              </p>
            ) : catalogRead && catalog.length === 0 ? (
              <p className="text-sm text-muted-foreground" data-testid="invoice-catalog-empty">
                {t('invoiceEditor.addLine.noCatalogItems')}{' '}
                <a href="/settings/catalog" className="underline hover:text-foreground">{t('invoiceEditor.addLine.addInCatalog')}</a>.
              </p>
            ) : (
              <CatalogItemPicker
                ref={searchRef}
                items={catalog}
                currencyCode={currency}
                onSelect={(it) => { choose(it); setPickQty('1'); }}
                testId="invoice-catalog-picker"
                placeholder={t('invoiceEditor.addLine.searchCatalog')}
              />
            )}
          </div>
          )}
        </div>

        {/* Summary + bill-to + notes + actions. Sticky on xl so the totals you're
            building against stay visible while scrolling the lines; below xl this
            column stacks under the table. */}
        <div className="space-y-4 xl:sticky xl:top-4 xl:self-start">
          <div className="rounded-lg border bg-card p-4 shadow-xs" data-testid="invoice-summary">
            <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground">{t('invoiceEditor.summary.title')}</h3>
            <dl className="space-y-1 text-sm">
              <div className="flex justify-between"><dt className="text-muted-foreground">{t('invoiceEditor.summary.subtotal')}</dt><dd data-testid="invoice-subtotal">{formatMoney(railSubtotal, currency)}</dd></div>
              <div className="flex justify-between"><dt className="text-muted-foreground">{t('invoiceEditor.summary.tax')}{!noTaxRate ? ` (${formatPercent(Number(invoice.taxRate), { maximumFractionDigits: 3 })})` : ''}</dt><dd data-testid="invoice-tax">{formatMoney(railTax, currency)}</dd></div>
              <div className="flex justify-between border-t pt-1 font-semibold"><dt>{t('invoiceEditor.summary.total')}</dt><dd data-testid="invoice-total">{formatMoney(railTotal, currency)}</dd></div>
            </dl>
            {inheritedTaxPreview && (
              <p className="mt-3 text-xs text-muted-foreground" data-testid="invoice-tax-inherited-hint">
                {t('invoiceEditor.summary.inheritedTaxRate', {
                  rate: formatPercent(Number(inheritedTaxPreview.rate), { maximumFractionDigits: 3 }),
                  tax: formatMoney(inheritedTaxPreview.tax, currency),
                  total: formatMoney(inheritedTaxPreview.total, currency),
                })}
              </p>
            )}
            {hasTaxableLine && noTaxRate && !inheritedTaxPreview && (
              <p className="mt-3 text-xs text-muted-foreground" data-testid="invoice-tax-rate-hint">
                {t('invoiceEditor.summary.noTaxRate')}{' '}
                <a href="/settings/billing" className="underline hover:text-foreground">{t('invoiceEditor.summary.setTaxRate')}</a>.
              </p>
            )}
            {/* Internal margin summary — at-a-glance profitability while building
                the invoice. Gated on the SAME persisted "show cost & margin"
                preference as every quote surface, so "no margin on screen" holds
                across the whole billing area. Never customer-facing. */}
            {canSeeMargin && effectiveShowMargin && <MarginPanel profit={profit} currency={currency} idPrefix="invoice" />}
          </div>

          <div className="rounded-lg border bg-card p-4 shadow-xs" data-testid="invoice-bill-to">
            <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground">{t('invoiceEditor.billTo.title')}</h3>
            {invoice.billToName ? (
              <>
                <p className="text-sm">
                  <EntityLink kind="org" id={invoice.orgId} name={invoice.billToName} />
                </p>
                {/* Draft-only fallback (sweep paper cut #16): set by the API
                    ONLY alongside a fallen-back billToName — see invoiceTypes.
                    InvoiceDetail.billToEmail. */}
                {billToEmail && (
                  <p className="text-sm text-muted-foreground" data-testid="invoice-bill-to-email">{billToEmail}</p>
                )}
              </>
            ) : (
              <p className="text-sm text-muted-foreground">
                {t('invoiceEditor.billTo.noContact')}{' '}
                <a href="/organizations" className="underline hover:text-foreground">{t('invoiceEditor.billTo.addInSettings')}</a>.
              </p>
            )}
          </div>

          <div className="rounded-lg border bg-card p-4 shadow-xs">
            <div className="mb-2 flex items-center justify-between gap-2">
              <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">{t('invoiceEditor.notes.title')}</h3>
              <UnsavedBadge show={notesDirty} />
            </div>
            <textarea
              id="invoice-notes"
              value={notes}
              onChange={(e) => editNotes(e.target.value)}
              // Gate ENTRY, not save (disabled, like the qty/price inputs) — a
              // readOnly field is still focusable, so if canWrite flipped false
              // mid-edit the onBlur guard would silently drop the typed note.
              onBlur={() => { if (canWrite) void saveNotes(); }}
              // Also disable while the field's own save is in flight (matches the
              // quote editor's terms field) — a visual busy-cue; the inFlight guard
              // in runScoped already prevents a double-PATCH.
              disabled={!canWrite || isPending('notes')}
              data-testid="invoice-notes"
              rows={3}
              className={`w-full rounded-md border bg-background px-3 py-2 text-sm transition-colors focus:outline-hidden focus:ring-2 focus:ring-ring disabled:opacity-60 ${fieldRing(notesDirty, notesSaved)}`}
              placeholder={t('invoiceEditor.notes.placeholder')}
            />
          </div>

          {invoice.status === 'draft' && (
            <div className="rounded-lg border bg-card p-4 shadow-xs" data-testid="invoice-line-detail">
              <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">{t('invoiceEditor.lineDetail.title')}</h3>
              <p className="mt-1 text-xs text-muted-foreground">{t('invoiceEditor.lineDetail.help')}</p>
              {/* Beside the lines the panel is too narrow for two: each select cut its own value. */}
              <div className="mt-3 grid gap-3 sm:grid-cols-2 xl:grid-cols-1">
                {([
                  ['lineShowDate', 'invoice-line-detail-show-date', 'showDate'],
                  ['lineShowNote', 'invoice-line-detail-show-note', 'showNote'],
                  ['lineShowWorkedTime', 'invoice-line-detail-show-worked-time', 'showWorkedTime'],
                ] as const).map(([field, testId, labelKey]) => {
                  const stored = invoice[field];
                  const id = `${testId}-select`;
                  return (
                    <div key={field}>
                      <label className="text-xs font-medium" htmlFor={id}>{t(/* i18n-dynamic */ `invoiceEditor.lineDetail.${labelKey}`)}</label>
                      <select
                        id={id}
                        value={stored == null ? '' : stored ? 'show' : 'hide'}
                        disabled={!canWrite || isPending(`lineDetail-${field}`)}
                        onChange={(e) => void saveLineDetail(field, e.target.value === '' ? null : e.target.value === 'show')}
                        data-testid={testId}
                        className="mt-1 w-full rounded-md border bg-background px-2 py-1.5 text-sm disabled:opacity-60"
                      >
                        <option value="">{t('invoiceEditor.lineDetail.default')}</option>
                        <option value="show">{t('invoiceEditor.lineDetail.show')}</option>
                        <option value="hide">{t('invoiceEditor.lineDetail.hide')}</option>
                      </select>
                    </div>
                  );
                })}
                <div>
                  <label className="text-xs font-medium" htmlFor="invoice-line-detail-grouping-select">{t('invoiceEditor.lineDetail.grouping')}</label>
                  <select
                    id="invoice-line-detail-grouping-select"
                    value={invoice.lineGrouping ?? ''}
                    disabled={!canWrite || isPending('lineDetail-lineGrouping')}
                    onChange={(e) => void saveLineDetail('lineGrouping', e.target.value === 'day' ? 'day' : e.target.value === 'entry' ? 'entry' : null)}
                    data-testid="invoice-line-detail-grouping"
                    className="mt-1 w-full rounded-md border bg-background px-2 py-1.5 text-sm disabled:opacity-60"
                  >
                    <option value="">{t('invoiceEditor.lineDetail.default')}</option>
                    <option value="entry">{t('invoiceEditor.lineDetail.groupingEntry')}</option>
                    <option value="day">{t('invoiceEditor.lineDetail.groupingDay')}</option>
                  </select>
                </div>
              </div>
              {canWrite && hasTimeLines && (
                <div className="mt-4 border-t pt-3">
                  <button
                    type="button"
                    onClick={() => void refreshTimeLines()}
                    disabled={isPending('refreshTimeLines')}
                    data-testid="invoice-refresh-time-lines"
                    className="inline-flex h-8 items-center justify-center rounded-md border px-3 text-xs font-medium hover:bg-muted disabled:opacity-50"
                  >
                    {isPending('refreshTimeLines') ? t('invoiceEditor.refreshTimeLines.running') : t('invoiceEditor.refreshTimeLines.button')}
                  </button>
                  <p className="mt-1 text-xs text-muted-foreground">{t('invoiceEditor.refreshTimeLines.help')}</p>
                  {refreshSummary && (
                    <div role="status" className="mt-2 space-y-1 text-xs" data-testid="invoice-refresh-time-lines-summary">
                      <p>{t('invoiceEditor.refreshTimeLines.summary', { refreshed: refreshSummary.refreshed, unchanged: refreshSummary.unchanged })}</p>
                      {refreshNamed.billedElsewhere.length > 0 && (
                        <div className="text-destructive" data-testid="invoice-refresh-time-lines-billed-elsewhere">
                          <p>{t('invoiceEditor.refreshTimeLines.billedElsewhere', { count: refreshNamed.billedElsewhere.length })}</p>
                          <ul className="ml-4 list-disc">{refreshNamed.billedElsewhere.map((title, i) => <li key={i}>{title}</li>)}</ul>
                        </div>
                      )}
                      {refreshSummary.quantityDrifted > 0 && (
                        <div className="text-[hsl(36_92%_28%)] dark:text-warning" data-testid="invoice-refresh-time-lines-drifted">
                          <p>{t('invoiceEditor.refreshTimeLines.drifted', { count: refreshSummary.quantityDrifted })}</p>
                          <ul className="ml-4 list-disc">{refreshNamed.drifted.map((title, i) => <li key={i}>{title}</li>)}</ul>
                        </div>
                      )}
                      {refreshNamed.otherSkipped > 0 && (
                        <p className="text-muted-foreground" data-testid="invoice-refresh-time-lines-skipped">
                          {t('invoiceEditor.refreshTimeLines.skipped', { count: refreshNamed.otherSkipped })}
                        </p>
                      )}
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          <div className="rounded-lg border bg-card p-4 shadow-xs">
            <div className="mb-2 flex items-center justify-between gap-2">
              <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">{t('invoiceEditor.terms.title')}</h3>
              <UnsavedBadge show={termsDirty} />
            </div>
            <textarea
              id="invoice-terms"
              value={terms}
              onChange={(e) => editTerms(e.target.value)}
              onBlur={() => { if (canWrite) void saveTerms(); }}
              disabled={!canWrite || isPending('terms')}
              data-testid="invoice-terms"
              rows={3}
              className={`w-full rounded-md border bg-background px-3 py-2 text-sm transition-colors focus:outline-hidden focus:ring-2 focus:ring-ring disabled:opacity-60 ${fieldRing(termsDirty, termsSaved)}`}
              placeholder={t('invoiceEditor.terms.placeholder')}
            />
          </div>

          {/* Issue / Issue & Send / Download PDF / Delete draft live in the
              workspace header (InvoiceActions) so they're reachable from any tab
              — mirrors the quote editor, which carries no Send button of its own. */}
        </div>
      </div>

      {/* Below xl the summary rail stacks under the lines table, which would
          break the edit→see-total loop mid-task — so a slim summary stays pinned
          to the viewport bottom (sticky bottom releases once you scroll down to
          the real rail). aria-hidden: purely a visual affordance; the rail's
          figures are the canonical ones (mirrors the quote editor's sticky bar). */}
      <div
        ref={barRef}
        aria-hidden="true"
        data-testid="invoice-totals-sticky"
        className="sticky bottom-2 z-10 flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 rounded-lg border bg-card px-4 py-2 text-sm shadow-md xl:hidden"
      >
        <span className="flex items-baseline gap-2">
          <span className="text-xs font-medium uppercase tracking-wide text-muted-foreground">{t('invoiceEditor.summary.total')}</span>
          <span className="text-base font-semibold tabular-nums" data-testid="invoice-totals-sticky-total">{formatMoney(railTotal, currency)}</span>
        </span>
        {Number(railTax) > 0 && (
          <span className="flex items-baseline gap-1 text-muted-foreground">
            <span className="text-xs">{t('invoiceEditor.summary.tax')}</span>
            <span className="font-medium tabular-nums">{formatMoney(railTax, currency)}</span>
          </span>
        )}
      </div>
    </div>
  );
}

/** The arrows of a number field take the room of two digits. */
const NO_SPINNER = '[appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none';

function LineRow({
  line, children, currency, isPending, onPatch, onRemove, onDirtyChange,
}: {
  line: InvoiceLine;
  children: InvoiceLine[];
  currency: string;
  isPending: (key: string) => boolean;
  onPatch: (lineId: string, patch: Record<string, unknown>, scopeKey: string) => Promise<boolean>;
  onRemove: (lineId: string) => void;
  /** Reports this row's per-field dirty state to the editor, which folds it into
   *  the Issue gate. Without it a line edit whose PATCH failed is invisible to
   *  the header — see the hasPendingEdits comment. */
  onDirtyChange: (key: string, dirty: boolean) => void;
}) {
  const { t } = useTranslation('billing');
  const { can } = usePermissions();
  const canWrite = can('invoices', 'write');
  // Per-field pending: only the in-flight control disables, so a slow qty save
  // never freezes price/name/desc or a sibling line (scoped-pending backport).
  const nameKey = `name-${line.id}`;
  const descKey = `desc-${line.id}`;
  const qtyKey = `qty-${line.id}`;
  const priceKey = `price-${line.id}`;
  const taxableKey = `taxable-${line.id}`;
  const visibleKey = `visible-${line.id}`;
  const removeKey = `remove-${line.id}`;
  // Accessible names for this row's numeric fields. Every row (and the two
  // add-line rows) previously labelled its qty/price inputs "Quantity"/"Unit
  // price", so a screen reader's form-controls list was N indistinguishable
  // pairs (#2151). Scoping the name to the line's item makes each addressable.
  // Deliberately the PERSISTED name, not the live draft — an accessible name
  // that changes on every keystroke is itself SR churn.
  const rowLabelItem = (line.name ?? '').trim() || (line.description ?? '').trim() || t('invoiceEditor.fields.untitledLine');
  // #6467: worked-vs-billed disclosure, read-only here — it is structured
  // data (`workedMinutes`), not part of the description below, so editing
  // that text can never erase it.
  const workedVsBilledNote = lineWorkedVsBilledNote(line, t);
  const [name, setName] = useState(line.name ?? '');
  const [desc, setDesc] = useState(line.description ?? '');
  const [qty, setQty] = useState(line.quantity);
  const [price, setPrice] = useState(line.unitPrice);
  // Guard an in-progress edit from being clobbered by a server resync mid-type:
  // the flag is set on keystroke and cleared when a commit is initiated (on
  // blur), so a background refresh landing mid-edit keeps the user's keystrokes
  // while a settled field re-adopts the server's canonical value (mirrors the
  // quote editor's EditableLineRow pattern).
  const nameEdited = useRef(false);
  const descEdited = useRef(false);
  const qtyEdited = useRef(false);
  const priceEdited = useRef(false);
  // Auto-grow the (full-width) description textarea to fit its content, while
  // still letting the user drag the resize handle for a bigger/smaller box.
  const descRef = useRef<HTMLTextAreaElement>(null);
  useEffect(() => { if (!nameEdited.current) setName(line.name ?? ''); }, [line.name]);
  useEffect(() => { if (!descEdited.current) setDesc(line.description ?? ''); }, [line.description]);
  useEffect(() => {
    const el = descRef.current;
    return el ? measureTogether(el, (full) => { el.style.height = `${full}px`; }) : undefined;
  }, [desc]);
  useEffect(() => { if (!qtyEdited.current) setQty(line.quantity); }, [line.quantity]);
  useEffect(() => { if (!priceEdited.current) setPrice(line.unitPrice); }, [line.unitPrice]);

  // Quiet row-level "Saved" flash in place of a per-field success toast:
  // committing any one field briefly pulses the green ring across the row.
  const [saved, setSaved] = useState(false);
  const savedTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (savedTimer.current) clearTimeout(savedTimer.current); }, []);
  const flashSaved = useCallback(() => {
    setSaved(true);
    if (savedTimer.current) clearTimeout(savedTimer.current);
    savedTimer.current = setTimeout(() => setSaved(false), 1500);
  }, []);
  const edit = useCallback(async (patch: Record<string, unknown>, key: string): Promise<boolean> => {
    const ok = await onPatch(line.id, patch, key);
    if (ok) flashSaved();
    return ok;
  }, [onPatch, line.id, flashSaved]);
  // The same for what was typed: until it is saved, leaving the page would lose it.
  const { refuse, hold, release, isHeld, isRefused } = useHeldEdits();
  const editTyped = async (patch: Record<string, unknown>, key: string) => {
    release(key);
    if (!(await edit(patch, key))) refuse(key);
  };

  // Per-field dirty cue (numeric compare for qty/price so re-typing "3.00" over
  // "3" reads as clean, not dirty).
  const nameDirty = name.trim() !== (line.name ?? '');
  const descDirty = desc.trim() !== (line.description ?? '');
  const qtyDirty = Number(qty) !== Number(line.quantity);
  const priceDirty = Number(price) !== Number(line.unitPrice);
  const unsaved = ([
    [nameKey, nameDirty, 'name'], [descKey, descDirty, 'lineDescription'], [qtyKey, qtyDirty, 'quantity'], [priceKey, priceDirty, 'unitPrice'],
  ] as const).filter(([key, dirty]) => dirty && isHeld(key));
  const refusedField = unsaved.find(([key]) => isRefused(key));
  const refusedLine = name.trim() || (line.name ?? '').trim() || (line.description ?? '').trim();
  useUnsavedForm(unsaved.length > 0, refusedField && {
    name: refusedLine
      ? t('invoiceEditor.unsavedField.line', { line: refusedLine, field: t(/* i18n-dynamic */ `invoiceEditor.fields.${refusedField[2]}`) })
      : t('invoiceEditor.unsavedField.lines'),
    fieldId: `invoice-line-${refusedField[0]}`,
  });

  // Report each field's dirty state up so the header's Issue gate can see it.
  // The unmount cleanup is load-bearing: a row that disappears (deleted, or
  // dropped by a refetch) while dirty would otherwise pin the invoice's
  // "unsaved" state to a field that no longer exists, blocking Issue forever.
  useEffect(() => { onDirtyChange(nameKey, nameDirty); }, [onDirtyChange, nameKey, nameDirty]);
  useEffect(() => { onDirtyChange(descKey, descDirty); }, [onDirtyChange, descKey, descDirty]);
  useEffect(() => { onDirtyChange(qtyKey, qtyDirty); }, [onDirtyChange, qtyKey, qtyDirty]);
  useEffect(() => { onDirtyChange(priceKey, priceDirty); }, [onDirtyChange, priceKey, priceDirty]);
  useEffect(() => () => {
    onDirtyChange(nameKey, false);
    onDirtyChange(descKey, false);
    onDirtyChange(qtyKey, false);
    onDirtyChange(priceKey, false);
  }, [onDirtyChange, nameKey, descKey, qtyKey, priceKey]);

  const commitName = () => {
    if (!canWrite) return;
    const next = name.trim();
    nameEdited.current = false; // committing — let the server value re-adopt next
    if (next === (line.name ?? '')) { setName(line.name ?? ''); return; }
    // A line can't have both name and description blank (mirrors the manual-add rule).
    if (!next && !(line.description ?? '').trim()) {
      handleActionError(new Error('empty line'), t('invoiceEditor.errors.nameOrDescription'));
      setName(line.name ?? '');
      return;
    }
    void editTyped({ name: next || null }, nameKey);
  };
  const commitDesc = () => {
    if (!canWrite) return;
    const next = desc.trim();
    descEdited.current = false;
    if (next === (line.description ?? '')) { setDesc(line.description ?? ''); return; }
    if (!next && !(line.name ?? '').trim()) {
      handleActionError(new Error('empty line'), t('invoiceEditor.errors.nameOrDescription'));
      setDesc(line.description ?? '');
      return;
    }
    void editTyped({ description: next || null }, descKey);
  };
  const commitQty = () => {
    if (!canWrite) return;
    const n = Number(qty);
    qtyEdited.current = false;
    if (n === Number(line.quantity)) { setQty(line.quantity); return; } // unchanged — silent (numeric compare)
    // A rejected entry no longer snaps back silently: tell the user why before reverting.
    if (!Number.isFinite(n) || n <= 0) {
      handleActionError(new Error('invalid quantity'), t('invoiceEditor.errors.quantityGreaterThanZero'));
      setQty(line.quantity);
      return;
    }
    if (!hasAtMostTwoDecimals(n)) {
      handleActionError(new Error('too many decimals'), t('invoiceEditor.errors.atMostTwoDecimals'));
      setQty(line.quantity);
      return;
    }
    void editTyped({ quantity: n }, qtyKey);
  };
  const commitPrice = () => {
    if (!canWrite) return;
    const n = Number(price);
    priceEdited.current = false;
    if (n === Number(line.unitPrice)) { setPrice(line.unitPrice); return; } // unchanged — silent (numeric compare)
    if (!Number.isFinite(n) || n < 0) {
      handleActionError(new Error('invalid price'), t('invoiceEditor.errors.nonNegativeUnitPrice'));
      setPrice(line.unitPrice);
      return;
    }
    if (!hasAtMostTwoDecimals(n)) {
      handleActionError(new Error('too many decimals'), t('invoiceEditor.errors.atMostTwoDecimals'));
      setPrice(line.unitPrice);
      return;
    }
    void editTyped({ unitPrice: n }, priceKey);
  };

  return (
    <>
      <tr id={`invoice-line-row-${line.id}`} className="border-t" data-testid={`invoice-line-${line.id}`}>
        <td className="sticky left-0 z-[1] bg-card px-3 py-2">
          {(line.ticketNumber || line.ticketCategory) && (
            <div className="mb-1 flex items-center gap-1.5 text-xs">
              {line.ticketNumber && (
                <a
                  href={`/tickets#${line.ticketNumber}`}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center rounded bg-primary/10 px-1.5 py-0.5 font-medium text-primary hover:bg-primary/20 transition-colors"
                >
                  {line.ticketNumber}
                </a>
              )}
              {line.ticketCategory && (
                <span className="inline-flex items-center rounded bg-muted px-1.5 py-0.5 text-muted-foreground font-medium">
                  {line.ticketCategory}
                </span>
              )}
            </div>
          )}
          <input
            id={`invoice-line-${nameKey}`}
            type="text" value={name} disabled={!canWrite || isPending(nameKey)}
            aria-label={t('invoiceEditor.fields.lineName')} placeholder={t('invoiceEditor.fields.name')}
            aria-describedby={nameDirty ? unsavedHintId('invoice-line', line.id, 'name') : undefined}
            onChange={(e) => { setName(e.target.value); nameEdited.current = true; hold(nameKey); }}
            onBlur={commitName}
            data-testid={`invoice-line-name-${line.id}`}
            className={`h-8 w-full rounded-md border bg-background px-2 text-sm font-medium transition-colors focus:outline-hidden focus:ring-2 focus:ring-ring disabled:opacity-60 ${fieldRing(nameDirty, saved)}`}
          />
          <UnsavedFieldHint id={unsavedHintId('invoice-line', line.id, 'name')} show={nameDirty} />
        </td>
        <td className="px-1 py-2 text-right">
          <input
            id={`invoice-line-${qtyKey}`}
            type="number" min="0" step="0.01" value={qty} disabled={!canWrite || isPending(qtyKey)}
            aria-label={t('invoiceEditor.fields.quantityFor', { item: rowLabelItem })}
            aria-describedby={qtyDirty ? unsavedHintId('invoice-line', line.id, 'qty') : undefined}
            onChange={(e) => { setQty(e.target.value); qtyEdited.current = true; hold(qtyKey); }}
            onBlur={commitQty}
            data-testid={`invoice-line-qty-${line.id}`}
            className={`h-8 w-16 rounded-md border bg-background px-2 text-right text-sm ${NO_SPINNER} transition-colors focus:outline-hidden focus:ring-2 focus:ring-ring disabled:opacity-60 ${fieldRing(qtyDirty, saved)}`}
          />
          <UnsavedFieldHint id={unsavedHintId('invoice-line', line.id, 'qty')} show={qtyDirty} />
        </td>
        <td className="px-1 py-2 text-right">
          <input
            id={`invoice-line-${priceKey}`}
            type="number" min="0" step="0.01" value={price} disabled={!canWrite || isPending(priceKey)}
            aria-label={t('invoiceEditor.fields.unitPriceFor', { item: rowLabelItem })}
            aria-describedby={priceDirty ? unsavedHintId('invoice-line', line.id, 'price') : undefined}
            onChange={(e) => { setPrice(e.target.value); priceEdited.current = true; hold(priceKey); }}
            onBlur={commitPrice}
            data-testid={`invoice-line-price-${line.id}`}
            className={`h-8 w-24 rounded-md border bg-background px-1.5 text-right text-sm ${NO_SPINNER} transition-colors focus:outline-hidden focus:ring-2 focus:ring-ring disabled:opacity-60 ${fieldRing(priceDirty, saved)}`}
          />
          <UnsavedFieldHint id={unsavedHintId('invoice-line', line.id, 'price')} show={priceDirty} />
        </td>
        <td className="px-1 py-2 text-center">
          <input
            type="checkbox" checked={line.taxable} disabled={!canWrite || isPending(taxableKey)}
            // Explicit name: header-cell inference doesn't survive the
            // two-<tr>-per-line table structure for screen readers.
            aria-label={t('invoiceEditor.fields.taxable')}
            onChange={(e) => void edit({ taxable: e.target.checked }, taxableKey)}
            data-testid={`invoice-line-taxable-${line.id}`}
          />
        </td>
        <td className="px-1 py-2 text-center">
          <input
            type="checkbox" checked={line.customerVisible} disabled={!canWrite || isPending(visibleKey)}
            // The abbreviated "Cust" column header only explains itself via a
            // title tooltip — give AT users the full meaning directly.
            aria-label={t('invoiceEditor.table.customerVisibleTitle')}
            onChange={(e) => void edit({ customerVisible: e.target.checked }, visibleKey)}
            data-testid={`invoice-line-visible-${line.id}`}
          />
        </td>
        <td className="px-2 py-2 text-right">
          {formatMoney(line.lineTotal, currency)}
          <SrSaved show={saved} label={t('invoiceEditor.saved')} testId={`invoice-line-saved-${line.id}`} />
        </td>
        <td className="px-1 py-2 text-right">
          {canWrite && (
            <button
              type="button" onClick={() => onRemove(line.id)} disabled={isPending(removeKey)}
              aria-label={t('invoiceEditor.removeNamed', { item: rowLabelItem })}
              data-testid={`invoice-line-remove-${line.id}`}
              title={t('invoiceEditor.remove')}
              className="inline-flex h-8 w-8 items-center justify-center rounded-md border border-destructive/40 text-destructive hover:bg-destructive/10 disabled:opacity-50 pointer-coarse:h-11 pointer-coarse:w-11"
            >
              <Trash2 className="h-4 w-4" aria-hidden="true" />
            </button>
          )}
        </td>
      </tr>
      {/* Full-width description row, so writers get a roomy, expandable box
          instead of a cramped cell — matches the quote editor. */}
      <tr className="border-0" data-testid={`invoice-line-desc-row-${line.id}`}>
        <td colSpan={7} className="px-3 pb-2 pt-0">
          <textarea
            ref={descRef}
            id={`invoice-line-${descKey}`}
            value={desc}
            disabled={!canWrite || isPending(descKey)}
            aria-label={t('invoiceEditor.fields.lineDescription')}
            placeholder={t('invoiceEditor.fields.descriptionOptional')}
            aria-describedby={descDirty ? unsavedHintId('invoice-line', line.id, 'desc') : undefined}
            onChange={(e) => { setDesc(e.target.value); descEdited.current = true; hold(descKey); }}
            onBlur={commitDesc}
            rows={2}
            data-testid={`invoice-line-desc-${line.id}`}
            className={`min-h-8 w-full resize-y overflow-hidden rounded-md border bg-background px-2 py-1 text-sm text-muted-foreground transition-colors focus:outline-hidden focus:ring-2 focus:ring-ring disabled:opacity-60 ${fieldRing(descDirty, saved)}`}
          />
          <UnsavedFieldHint id={unsavedHintId('invoice-line', line.id, 'desc')} show={descDirty} />
          {workedVsBilledNote && (
            <p className="mt-1 text-xs text-muted-foreground" data-testid={`invoice-line-worked-vs-billed-${line.id}`}>
              {workedVsBilledNote}
            </p>
          )}
        </td>
      </tr>
      {children.map((ch) => (
        <tr key={ch.id} className="border-t bg-muted/20 text-xs text-muted-foreground" data-testid={`invoice-line-child-${ch.id}`}>
          {/* In view like the name of its bundle; the tint of the row lies on the card, so nothing shows through. */}
          <td className="sticky left-0 z-[1] bg-card bg-linear-to-r from-muted/20 to-muted/20 px-3 py-1.5 pl-8"><span aria-hidden="true">↳ </span>{lineTitle(ch)}{!ch.customerVisible ? t('invoiceEditor.hiddenSuffix') : ''}</td>
          <td className="px-1 py-1.5 text-right">{quantityText(ch.quantity)}</td>
          <td className="px-1 py-1.5 text-right">{formatMoney(ch.unitPrice, currency)}</td>
          <td colSpan={4} />
        </tr>
      ))}
    </>
  );
}
