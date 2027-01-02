// A single quote block on the editor canvas (heading / rich text / image /
// pricing table / contract): the block chrome, the pricing table shell, and
// the collapsed add-line picker. Row rendering lives in QuoteLineRows.tsx.
// Split from QuoteEditor.tsx — see quoteEditorShared.tsx for the shared
// save-language plumbing.
import { Fragment, useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronRight, Loader2, Package, Sparkles } from 'lucide-react';
import '../../../lib/i18n';
import { fromCents, isUnorderableProductLine, markupPct, priceFromMarkup, toCents, type QuoteLineForMath } from '@breeze/shared';
import { quoteImageUrl } from '../../../lib/api/quotes';
import { fetchWithAuth } from '../../../stores/auth';
import { useDeviceSetOptions } from './useDeviceSetOptions';
import ReadFailed from '../../shared/ReadFailed';
import { type CatalogItem } from '../../../lib/api/catalog';
import { type EcProduct, type Pax8Product, type Pax8PriceOption } from '../../../lib/api/distributors';
import RichTextEditor from '../../common/RichTextEditor';
import CatalogItemPicker from '../../catalog/CatalogItemPicker';
import CatalogEnrichButton from '../../catalog/CatalogEnrichButton';
import PolishButton from '../../catalog/PolishButton';
import { markupApplies } from '../../settings/marginMath';
import DistributorLookup from './DistributorLookup';
import Pax8ProductLookup from './Pax8ProductLookup';
import {
  type QuoteBlock,
  type QuoteLine,
  type QuoteLineRecurrence,
  formatMoney,
} from './quoteTypes';
import { type LineUpdate, SrSaved, UnsavedOnBorder, fieldRing, pendingKey, seamless } from './quoteEditorShared';
import { useHeldEdits } from '../shared/useHeldEdits';
import { hasText, isTyped, useShownField, useUnsavedForm } from '../shared/draftWork';
import { GhostRow, EditableLineRow, ReadonlyLineRow, moneyError, FieldRefusal, type LineRevealRequest } from './QuoteLineRows';
import { ContractBlockEditor } from './QuoteContractBlockEditor';
import { TableBlockEditor, CalloutBlockEditor } from './QuoteStructuredBlockEditor';
import { BILLABLE_DEVICE_ROLES, getDeviceRoleLabel, type DeviceRole } from '@/lib/deviceRoles';
import type { QuoteDeviceSetType } from '@breeze/shared';
import type { DocumentPageSize } from '@breeze/shared/documents';
import { DocumentCoverCrop } from '@breeze/document-ui';

type DeviceSetForm = {
  contractLineType?: QuoteDeviceSetType;
  deviceRoles?: Exclude<DeviceRole, 'unknown'>[];
  deviceGroupId?: string;
  siteId?: string;
  includedQuantity?: number;
  overageMode?: 'bill' | 'flag';
  overageUnitPrice?: number;
};

// ── A single block, with an inline line builder when it is a pricing table ──
export function BlockCard({
  block, quoteId, orgId, lines, currency, taxRate, catalog, catalogStatus, onOpenCatalog, onRetryCatalog, isPending, canWrite, canCatalogWrite, showInternal, mixedCadence, depositSelectMode, ecActive, pax8Active, defaultMarkupPct, markupFailed, onAddCatalog, onImportAddDistributor, onImportAddPax8, onAddManual, onEditLine, onEditBlock, onMoveLine, onRemoveLine, onLineDraft,
  moveTargets, onMoveLineToBlock, revealRequest, hasDirtyLines, onDropLine,
  selectionActive, isLineSelected, onToggleLineSelected, onSetBlockSelection, contractAutoValues,
}: {
  block: QuoteBlock;
  quoteId: string;
  orgId: string;
  lines: QuoteLine[];
  currency: string;
  taxRate: string | null;
  catalog: CatalogItem[];
  /** The items offered before a search. Only `ready` makes an empty list an answer. */
  catalogStatus: 'loading' | 'ready' | 'error';
  /** The catalog field opens: its items are read when the first section does. */
  onOpenCatalog: () => void;
  /** Returns the read, so that Retry waits for it. */
  onRetryCatalog: () => Promise<void>;
  isPending: (key: string) => boolean;
  canWrite: boolean;
  /** `catalog:write`: the AI lookup and "Save to catalog" ask for it, not for the quote's permission. */
  canCatalogWrite: boolean;
  showInternal: boolean;
  /** Set (with a bumped nonce) when the rail's "missing cost" notice targets a
   *  line in this block — forwarded to whichever row matches `lineId`. See
   *  LineRevealRequest (QuoteLineRows) for the full contract. */
  revealRequest?: LineRevealRequest | null;
  /** True when the QUOTE's lines (all blocks, not just this one) span more than
   *  one billing cadence — only then do rows repeat the '/mo' | '/yr' suffix. */
  mixedCadence: boolean;
  /** When true (quote deposit = 'selected_lines'), each editable line row shows a
   *  deposit-eligible checkbox. */
  depositSelectMode: boolean;
  ecActive: boolean;
  pax8Active: boolean;
  /** Partner default markup % for pre-pricing AI auto-filled lines; null = unknown. */
  defaultMarkupPct: number | null;
  /** The default markup could not be read, so the lookups start from the list price. */
  markupFailed: boolean;
  onAddCatalog: (blockId: string, item: CatalogItem) => void;
  onImportAddDistributor: (blockId: string, product: EcProduct, sellPrice: number) => void;
  onImportAddPax8: (blockId: string, product: Pax8Product, term: Pax8PriceOption, sellPrice: number) => void;
  onAddManual: (
    blockId: string,
    form: { name: string; description: string; quantity?: string; unitPrice: string; cost: string; sku: string; partNumber: string; taxable: boolean; recurrence: QuoteLineRecurrence; saveToCatalog: boolean } & DeviceSetForm,
  ) => Promise<boolean>;
  onEditLine: (lineId: string, body: LineUpdate, scopeKey?: string) => Promise<boolean>;
  onEditBlock: (block: QuoteBlock, content: Record<string, unknown>) => Promise<boolean>;
  onMoveLine: (line: QuoteLine, direction: 'up' | 'down') => void;
  onRemoveLine: (line: QuoteLine) => void;
  onLineDraft: (lineId: string, draft: QuoteLineForMath | null) => void;
  /** Other pricing panels this block's lines can move to (empty → control hidden). */
  moveTargets: { id: string; label: string }[];
  onMoveLineToBlock: (line: QuoteLine, targetBlockId: string) => void;
  /** True when any of this block's lines holds an uncommitted edit (parent's
   *  lineDrafts) — pins a pricing block expanded so a collapse can never hide
   *  unsaved work mid-flight (mirrors the internal band's dirty rule). */
  hasDirtyLines: boolean;
  /** Commit a row drag-drop: the dragged line id + the gap index it landed in
   *  (0..n). Routes to the SAME reorder path the ⋯ menu's Move up/down uses. */
  onDropLine: (dragLineId: string, targetIdx: number) => void;
  /** Bulk-edit selection (Task D): true while ANY line on the quote is selected
   *  (pins every row checkbox visible), plus the per-line membership check /
   *  toggle and the block-level select-all setter. */
  selectionActive: boolean;
  isLineSelected: (lineId: string) => boolean;
  onToggleLineSelected: (lineId: string) => void;
  onSetBlockSelection: (lineIds: string[], selected: boolean) => void;
  /** Resolved contract auto-variable values (#9867), forwarded to ContractBlockEditor. */
  contractAutoValues?: Record<string, string> | null;
}) {
  const { t } = useTranslation('billing');
  // Pending state scoped to this block: editing/removing this block, or adding a
  // line to it, never disables anything in a sibling block.
  const blockBusy = isPending(pendingKey.block(block.id));
  const addLineBusy = isPending(pendingKey.addLine(block.id));

  const [pickerOpen, setPickerOpen] = useState(false);
  const [mode, setMode] = useState<'catalog' | 'manual' | 'distributor' | 'pax8'>('catalog');
  const readingCatalog = pickerOpen && mode === 'catalog' && catalogStatus === 'loading';
  const [name, setName] = useState('');
  const [desc, setDesc] = useState('');
  const [qty, setQty] = useState('1');
  const [price, setPrice] = useState('');
  const [cost, setCost] = useState('');
  const [markup, setMarkup] = useState('');
  const [sku, setSku] = useState('');
  const [partNumber, setPartNumber] = useState('');
  const [taxable, setTaxable] = useState(false);
  const [recurrence, setRecurrence] = useState<QuoteLineRecurrence>('one_time');
  const [saveToCatalog, setSaveToCatalog] = useState(false);
  const [deviceSetOn, setDeviceSetOn] = useState(false);
  const [deviceSetType, setDeviceSetType] = useState<QuoteDeviceSetType>('per_device');
  const [deviceRoles, setDeviceRoles] = useState<Exclude<DeviceRole, 'unknown'>[]>([]);
  const [deviceGroupId, setDeviceGroupId] = useState('');
  const [deviceSiteId, setDeviceSiteId] = useState('');
  const [allowanceOn, setAllowanceOn] = useState(false);
  const [includedQuantity, setIncludedQuantity] = useState('');
  const [overageMode, setOverageMode] = useState<'bill' | 'flag'>('bill');
  const [overageUnitPrice, setOverageUnitPrice] = useState('');
  // Sites and groups belong to a customer. Reset DURING RENDER, so that no commit
  // shows "All sites" over a site of the former customer.
  const [deviceSetOrgId, setDeviceSetOrgId] = useState(orgId);
  if (deviceSetOrgId !== orgId) {
    setDeviceSetOrgId(orgId);
    setDeviceGroupId('');
    setDeviceSiteId('');
  }
  const { groups: deviceGroups, sites } = useDeviceSetOptions(orgId);
  // What the last auto-fill touched, for the "Auto-filled: …" summary line.
  // Cleared when the form resets (successful add) or a new query starts.
  const [autoFilled, setAutoFilled] = useState<string[] | null>(null);

  const clearDeviceSet = () => {
    setDeviceSetOn(false); setDeviceSetType('per_device'); setDeviceRoles([]); setDeviceGroupId(''); setDeviceSiteId('');
    setAllowanceOn(false); setIncludedQuantity(''); setOverageMode('bill'); setOverageUnitPrice('');
  };

  // Until the sites were read, "all sites" is not a choice the user made.
  const usesSite = deviceSetType === 'per_device' || deviceSetType === 'per_device_role';
  const descriptorIncomplete = deviceSetOn && (
    (usesSite && sites.status !== 'ready')
    || (deviceSetType === 'per_device_role' && deviceRoles.length === 0)
    || (deviceSetType === 'per_device_group' && !deviceGroupId)
    || (allowanceOn && (!/^[1-9]\d*$/.test(includedQuantity)
      || (overageMode === 'bill' && !/^\d+(\.\d{1,2})?$/.test(overageUnitPrice))))
  );

  // Two-way price ↔ markup% coupling (cost is always an input, never derived).
  // Whichever of price/markup the user set last stays authoritative: editing it
  // recomputes the other, and a later cost edit recomputes the derived one.
  const priceAuthority = useRef<'price' | 'markup'>('price');
  // Live mirrors for the enrich onApply callback: the web lookup takes seconds,
  // so the closure's cost/price are stale by the time the result lands — the
  // pristine-field checks must read the CURRENT values or auto-fill could
  // overwrite a number the user typed mid-search.
  const costRef = useRef(cost); costRef.current = cost;
  const priceRef = useRef(price); priceRef.current = price;
  // Goes up with every line sent: an AI answer asked for before then is for that line, not for the form.
  const lineForm = useRef(0);
  const askedFor = lineForm.current;
  // An auto-fill answer waits for a line that is being added: the form is emptied when it
  // was added, and still there for the answer when it was refused.
  const adding = useRef<Promise<boolean> | null>(null);
  const linesAdded = useRef(0);
  const addedWhenAsked = linesAdded.current;
  const deriveMarkup = (nextPrice: string, nextCost: string) => {
    // A zero/empty price is the form's pristine state, not a -100% pricing
    // decision — show no markup rather than a misleading negative.
    if (nextPrice.trim() === '' || Number(nextPrice) === 0) { setMarkup(''); return; }
    const mk = markupPct(nextPrice, nextCost);
    setMarkup(mk === null ? '' : String(Number(mk.toFixed(2))));
  };
  const derivePrice = (nextMarkup: string, nextCost: string) => {
    const m = Number(nextMarkup);
    if (nextCost.trim() === '' || nextMarkup.trim() === '' || !Number.isFinite(m) || Number(nextCost) <= 0) return;
    setPrice(priceFromMarkup(nextCost, m, currency));
  };
  const onPriceChange = (v: string) => {
    setPrice(v);
    priceAuthority.current = 'price';
    deriveMarkup(v, cost);
  };
  const onMarkupChange = (v: string) => {
    setMarkup(v);
    priceAuthority.current = 'markup';
    derivePrice(v, cost);
  };
  // #8232: a manual line with a cost reads as a product; without a SKU or part
  // number it would never reach the parts order, so say so at the PN field.
  const manualMissingPartNumber = isUnorderableProductLine({ itemType: null, sku, partNumber, unitCost: cost });

  const onCostChange = (v: string) => {
    setCost(v);
    if (priceAuthority.current === 'markup') derivePrice(markup, v);
    else deriveMarkup(price, v);
  };

  const isTable = block.blockType === 'line_items';
  const heading = (block.content?.text as string | undefined) ?? '';
  const html = (block.content?.html as string | undefined) ?? '';
  const tableLabel = (block.content?.label as string | undefined) ?? '';
  const showSubtotal = (block.content?.showSubtotal as boolean | undefined) === true;
  const imageId = (block.content?.imageId as string | undefined) ?? '';
  const imageCaption = (block.content?.caption as string | undefined) ?? '';

  // ---- pricing-block collapse (line_items only) ----------------------------
  // Component-local, default expanded, never persisted. Collapsed shows one
  // compact header row (label + line count + block subtotal); the body stays
  // MOUNTED (inert + aria-hidden, 0fr grid) so row-local field state, draft
  // wiring and testids all survive a collapse — same shell as the per-line
  // internal band. Dirty lines pin the block expanded (a collapse request only
  // lands once the edits do), and a rail "missing cost" reveal that targets a
  // line in this block force-expands it before the row's own reveal effect
  // needs the cost input reachable. Non-pricing blocks (heading / rich text /
  // image / contract) are NOT collapsible: their "header" is the content
  // itself, so there's no uniform header row to collapse to.
  const [blockOpen, setBlockOpen] = useState(true);
  // A name that is not saved keeps the block open too: folded, the strip shows the stored one.
  const [labelDraft, setLabelDraft] = useState(tableLabel);
  const blockExpanded = !isTable || blockOpen || hasDirtyLines || labelDraft.trim() !== tableLabel.trim();
  const sectionRef = useRef<HTMLElement>(null);
  useShownField((fieldId) => {
    if (sectionRef.current?.contains(document.getElementById(fieldId))) setBlockOpen(true);
  });
  useEffect(() => {
    if (!revealRequest) return;
    if (!lines.some((l) => l.id === revealRequest.lineId)) return;
    setBlockOpen(true);
    // Only the reveal identity should re-trigger — `lines` is read from the
    // current closure when the nonce bumps (same contract as the row effect).
  }, [revealRequest?.nonce, revealRequest?.lineId]);
  // Collapsed-summary subtotal: the sum of the block's per-line totals (the
  // same persisted lineTotal figures the rows render), in cents.
  const blockSubtotalCents = lines.reduce((sum, l) => sum + toCents(l.lineTotal), 0);

  // ---- bulk-select (Task D): per-block select-all --------------------------
  // Indeterminate is a DOM property, not an attribute, so it's wired via a ref
  // effect. The checkbox follows the same quiet reveal grammar as the row
  // checkboxes: hidden at rest, revealed on block hover/focus-within, pinned
  // visible while any selection is active.
  const selectedInBlock = lines.reduce((n, l) => n + (isLineSelected(l.id) ? 1 : 0), 0);
  const allInBlockSelected = lines.length > 0 && selectedInBlock === lines.length;
  const selectAllRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (selectAllRef.current) selectAllRef.current.indeterminate = selectedInBlock > 0 && !allInBlockSelected;
  }, [selectedInBlock, allInBlockSelected]);

  // ---- row drag-to-reorder (HTML5 DnD, same vocabulary as blocks) ----------
  // The drag state lives here (one drag per table); drop gaps render between
  // rows only while a drag is active, and the drop commits through onDropLine
  // → the parent's single line-reorder path. Cross-block moves stay menu-only.
  const [dragLineId, setDragLineId] = useState<string | null>(null);
  const [lineDropIndex, setLineDropIndex] = useState<number | null>(null);
  const endLineDrag = useCallback(() => { setDragLineId(null); setLineDropIndex(null); }, []);
  const commitLineDrop = useCallback((targetIdx: number) => {
    const id = dragLineId;
    endLineDrag();
    if (!id) return;
    onDropLine(id, targetIdx);
  }, [dragLineId, endLineDrag, onDropLine]);

  // Inline drafts for editable block content; resync if the persisted value
  // changes (e.g. after a refresh) so server normalization wins.
  const [headingDraft, setHeadingDraft] = useState(heading);
  const [richDraft, setRichDraft] = useState(html);
  // Resync drafts from the server only when the user hasn't diverged from what we
  // last showed. A quiet reload (fired by an unrelated inline edit elsewhere) must
  // not clobber heading/rich text this user is mid-edit in: if the local draft no
  // longer matches the prop we last synced, the user has typed — keep their text.
  const lastHeading = useRef(heading);
  const lastHtml = useRef(html);
  const lastLabel = useRef(tableLabel);
  // Set right after our own rich_text save so the next html-prop resync adopts
  // the server-normalized body unconditionally (see commitRich).
  const forceRichResync = useRef(false);
  useEffect(() => {
    setHeadingDraft((cur) => (cur === lastHeading.current ? heading : cur));
    lastHeading.current = heading;
  }, [heading]);
  useEffect(() => {
    setRichDraft((cur) => (forceRichResync.current || cur === lastHtml.current ? html : cur));
    forceRichResync.current = false;
    lastHtml.current = html;
  }, [html]);
  useEffect(() => {
    setLabelDraft((cur) => (cur === lastLabel.current ? tableLabel : cur));
    lastLabel.current = tableLabel;
  }, [tableLabel]);

  // Quiet "Saved" flash for inline content edits (replaces the old per-edit
  // success toast). Cleared on unmount so a late timer can't setState a gone row.
  const [blockSaved, setBlockSaved] = useState(false);
  const savedTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (savedTimer.current) clearTimeout(savedTimer.current); }, []);
  const flashSaved = useCallback(() => {
    setBlockSaved(true);
    if (savedTimer.current) clearTimeout(savedTimer.current);
    savedTimer.current = setTimeout(() => setBlockSaved(false), 1500);
  }, []);

  // A save that failed keeps the text in the field, marked as unsaved; leaving the
  // field again sends it again.
  const { hold, refuse, release, isHeld, isRefused } = useHeldEdits();
  const headingUnsaved = isHeld('heading') && headingDraft.trim() !== heading;
  const richUnsaved = isHeld('rich') && richDraft !== html;
  const labelUnsaved = isHeld('label') && labelDraft.trim() !== tableLabel.trim();
  // A block has one of the three.
  useUnsavedForm(headingUnsaved || richUnsaved || labelUnsaved,
    headingUnsaved ? isRefused('heading') && { name: t('quotes.editor.addSection.headingPlaceholder'), fieldId: `quote-block-heading-input-${block.id}` }
      : richUnsaved ? isRefused('rich') && { name: t('quotes.editor.block.richTextContentAria'), fieldId: `quote-block-rich-input-${block.id}` }
        : isRefused('label') && { name: t('quotes.editor.table.labelAria'), fieldId: `quote-block-table-label-input-${block.id}` });
  // A new line counts from its first typed character, also while its form is folded.
  // Choices alone (cadence, taxable, device sets) do not: they are one click again.
  useUnsavedForm(!addLineBusy && (
    hasText(name, desc, price, cost, markup, sku, partNumber) || isTyped(qty, 1)
    || (deviceSetOn && allowanceOn && hasText(includedQuantity, overageUnitPrice))
  ));
  const saveContent = async (field: 'heading' | 'rich' | 'label', content: Record<string, unknown>) => {
    release(field);
    const ok = await onEditBlock(block, content);
    if (!ok) refuse(field);
    return ok;
  };
  const commitHeading = async () => {
    const text = headingDraft.trim();
    if (!text || text === heading) { setHeadingDraft(heading); return; }
    if (await saveContent('heading', { text, level: (block.content?.level as number | undefined) ?? 2 })) flashSaved();
  };
  const commitRich = async () => {
    if (richDraft === html) return;
    if (await saveContent('rich', { html: richDraft })) {
      // The server sanitizes the body on write (rel/attribute normalization), so
      // the reloaded html prop is the source of truth. Force the next resync to
      // adopt it — otherwise a residual TipTap-vs-sanitizer string mismatch would
      // keep the block flagged "unsaved" and re-PATCH on every blur. Mirrors the
      // force-reseed TemplateEditor uses after saveDraft.
      forceRichResync.current = true;
      flashSaved();
    }
  };
  // Rename a pricing table. An empty label is a valid clear (the document falls
  // back to its "Pricing" default), so — unlike heading — we commit the trimmed
  // value even when blank, only skipping when nothing actually changed.
  // Both the label and the subtotal toggle live in the SAME line_items content
  // object, and onEditBlock REPLACES content wholesale — so each edit must carry
  // the other's current value forward or it gets dropped.
  const lineItemsContent = (nextLabel: string, nextSubtotal: boolean) => ({
    ...(nextLabel.trim() ? { label: nextLabel.trim() } : {}),
    ...(nextSubtotal ? { showSubtotal: true } : {}),
  });
  const commitLabel = async () => {
    const label = labelDraft.trim();
    if (label === tableLabel.trim()) { setLabelDraft(tableLabel); return; }
    if (await saveContent('label', lineItemsContent(label, showSubtotal))) flashSaved();
  };
  const toggleSubtotal = async (next: boolean) => {
    if (await onEditBlock(block, lineItemsContent(tableLabel, next))) flashSaved();
  };

  // Inline errors for the manual-line form's qty/price/cost — same contract as
  // the edit-row fields (aria-invalid + destructive ring + text under the input).
  // The parent's addManual gates stay as a backstop, but validating here means
  // the message lands next to the field, not in a bottom-corner toast.
  const [manualErrors, setManualErrors] = useState<{ qty?: string; price?: string; cost?: string }>({});
  const clearManualError = (field: 'qty' | 'price' | 'cost') =>
    setManualErrors((e) => { if (!(field in e)) return e; const n = { ...e }; delete n[field]; return n; });

  const manualField = (field: 'name' | 'qty' | 'price' | 'cost') =>
    sectionRef.current?.querySelector<HTMLInputElement>(`[data-testid="quote-manual-${field}-${block.id}"]`);

  const submitManual = async () => {
    if (addLineBusy) return;
    const errs: { qty?: string; price?: string; cost?: string } = {};
    const qtyNum = Number(qty);
    if (!deviceSetOn && (!Number.isFinite(qtyNum) || qtyNum <= 0 || !Number.isInteger(qtyNum))) errs.qty = t('quotes.editor.errors.quantityWholeGreaterThanZero');
    const tooManyDecimals = t('quotes.editor.errors.atMostTwoDecimals');
    const noPrice = t('quotes.editor.errors.unitPriceZeroOrMore');
    // Empty is missing, not zero: Number('') would add the line for nothing.
    const priceProblem = price.trim() === '' ? noPrice : moneyError(price, noPrice, tooManyDecimals);
    if (priceProblem) errs.price = priceProblem;
    const costProblem = moneyError(cost, t('quotes.editor.errors.costZeroOrMore'), tooManyDecimals);
    if (costProblem) errs.cost = costProblem;
    setManualErrors(errs);
    const wrong = (['qty', 'price', 'cost'] as const).find((field) => errs[field]);
    if (wrong) { manualField(wrong)?.focus(); return; }
    if (descriptorIncomplete) return;
    const from = document.activeElement;
    lineForm.current += 1;
    adding.current = onAddManual(block.id, {
      name, description: desc, ...(deviceSetOn ? {} : { quantity: qty }), unitPrice: price, cost, sku, partNumber, taxable, recurrence, saveToCatalog,
      ...(deviceSetOn ? {
        contractLineType: deviceSetType,
        ...(deviceSetType === 'per_device_role' ? { deviceRoles } : {}),
        ...(deviceSetType === 'per_device_group' ? { deviceGroupId } : {}),
        ...((deviceSetType === 'per_device' || deviceSetType === 'per_device_role') && deviceSiteId ? { siteId: deviceSiteId } : {}),
        ...(allowanceOn ? {
          includedQuantity: Number(includedQuantity), overageMode,
          ...(overageMode === 'bill' ? { overageUnitPrice: Number(overageUnitPrice) } : {}),
        } : {}),
      } : {}),
    });
    const ok = await adding.current;
    // Only clear the form on success, so a rejected add (e.g. qty 0) keeps the
    // user's input to correct rather than wiping it.
    if (ok) {
      linesAdded.current += 1;
      setName(''); setDesc(''); setQty('1'); setPrice(''); setCost(''); setMarkup(''); setSku(''); setPartNumber('');
      setTaxable(false); setRecurrence('one_time'); setSaveToCatalog(false); setAutoFilled(null);
      clearDeviceSet();
      priceAuthority.current = 'price';
      // The button has nothing to add now; go on with the next line.
      const at = document.activeElement;
      if (!at || at === document.body || at === from) manualField('name')?.focus();
    }
  };

  return (
    <section ref={sectionRef} data-testid={`quote-block-${block.id}`}>
      {/* No card chrome, no uppercase type-label bar: on the canvas a block IS
          its content (a heading looks like a heading, a table like a table).
          The type is self-evident; arrangement lives in the gutter controls. */}
      <SrSaved show={blockSaved} testId={`quote-block-saved-${block.id}`} />
      <div>
        {block.blockType === 'heading' && (
          canWrite ? (
            <div className="relative">
              <input
                id={`quote-block-heading-input-${block.id}`}
                value={headingDraft}
                aria-label={t('quotes.editor.addSection.headingPlaceholder')}
                onChange={(e) => { setHeadingDraft(e.target.value); hold('heading'); }}
                onBlur={() => void commitHeading()}
                disabled={blockBusy}
                aria-describedby={headingUnsaved ? `quote-block-heading-unsaved-${block.id}` : undefined}
                data-testid={`quote-block-heading-input-${block.id}`}
                className={`w-full rounded-md border bg-transparent px-2 py-1 text-lg font-bold transition-colors focus:outline-hidden disabled:opacity-60 ${seamless(fieldRing(headingDraft.trim() !== heading, blockSaved))}`}
              />
              <UnsavedOnBorder id={`quote-block-heading-unsaved-${block.id}`} show={headingUnsaved} />
            </div>
          ) : (
            <p className="text-lg font-bold" data-testid={`quote-block-heading-content-${block.id}`}>{heading}</p>
          )
        )}
        {block.blockType === 'rich_text' && (
          canWrite ? (
            // The editor commits on blur. React's
            // onBlur fires on focusout of the contenteditable; toolbar buttons
            // preventDefault their mousedown so clicking them never blurs the
            // editor and never triggers a spurious commit.
            <div
              onBlur={() => void commitRich()}
              id={`quote-block-rich-input-${block.id}`}
              data-testid={`quote-block-rich-input-${block.id}`}
              // `border` is required, not decorative: fieldRing emits border-COLOR
              // only, and Tailwind's preflight leaves width at 0 — without it the
              // dirty/saved cue on this block renders nothing.
              className={`relative rounded-md border border-transparent transition-colors ${fieldRing(richDraft !== html, blockSaved)}`}
            >
              <RichTextEditor
                value={richDraft}
                onChange={(next) => { setRichDraft(next); hold('rich'); }}
                ariaLabel={t('quotes.editor.block.richTextContentAria')}
                testId={`quote-block-rich-editor-${block.id}`}
              />
              <UnsavedOnBorder id={`quote-block-rich-unsaved-${block.id}`} show={richUnsaved} />
            </div>
          ) : (
            // Read-only (no write permission): the API sanitizes every rich_text
            // block to the fixed p/br/strong/em/u/h3/h4/ul/ol/li/a allowlist on
            // read serialization (richTextSanitize.ts), so rendering it as real
            // HTML here is safe — same pattern as QuoteDocument.
            <div
              className="quote-rich-text prose prose-sm max-w-none text-sm text-foreground dark:prose-invert"
              data-testid={`quote-block-rich-content-${block.id}`}
              dangerouslySetInnerHTML={{ __html: html }}
            />
          )
        )}
        {block.blockType === 'image' && (
          imageId ? (
            <figure className="space-y-1" data-testid={`quote-block-image-content-${block.id}`}>
              <QuoteImagePreview quoteId={quoteId} imageId={imageId} caption={imageCaption} />
              {imageCaption && <figcaption className="text-xs text-muted-foreground">{imageCaption}</figcaption>}
            </figure>
          ) : (
            <p className="text-sm text-muted-foreground">{t('quotes.editor.block.imageSectionPdf')}</p>
          )
        )}

        {block.blockType === 'contract' && (
          <>
            <ContractBlockEditor block={block} canWrite={canWrite} onEditBlock={onEditBlock} autoValues={contractAutoValues} />
            {/* Agreements render after the totals wherever they sit here (#7040). */}
            <p className="mt-2 text-xs text-muted-foreground" data-testid={`quote-block-contract-placement-${block.id}`}>
              {t('quotes.editor.contract.placementHint')}
            </p>
          </>
        )}

        {block.blockType === 'table' && (
          <TableBlockEditor block={block} canWrite={canWrite} busy={blockBusy} onEditBlock={onEditBlock} />
        )}

        {block.blockType === 'callout' && (
          <CalloutBlockEditor block={block} canWrite={canWrite} busy={blockBusy} onEditBlock={onEditBlock} />
        )}

        {isTable && (
          <div className="space-y-3">
            {/* Header row: the collapse disclosure plus (expanded, writers) the
                label input. Collapsed, the whole strip is the toggle — label +
                line count + block subtotal in one compact row (mirroring the
                internal band's whole-strip trigger). */}
            <div className="flex items-center gap-2">
              {/* Select-all for this table's lines (writers, expanded only —
                  collapsed, the whole strip is the expand toggle). Indeterminate
                  while a strict subset is selected. */}
              {canWrite && blockExpanded && lines.length > 0 && (
                // The label takes the tap of a finger, as in the rows (QuoteLineRows.tsx).
                <label className="pointer-events-none -my-1 -ml-1 flex h-11 shrink-0 items-center pl-1 [@media(hover:none)]:pointer-events-auto [@media(hover:none)]:-mr-2 [@media(hover:none)]:w-9">
                  <input
                    ref={selectAllRef}
                    type="checkbox"
                    checked={allInBlockSelected}
                    onChange={(e) => onSetBlockSelection(lines.map((l) => l.id), e.target.checked)}
                    aria-label={t('quotes.editor.bulk.selectAllAria', { label: tableLabel.trim() || t('quotes.editor.blockTypes.pricingTable') })}
                    data-testid={`quote-block-select-all-${block.id}`}
                    className={`pointer-events-auto h-3.5 w-3.5 shrink-0 accent-primary transition-opacity focus-visible:opacity-100 ${
                      selectionActive || selectedInBlock > 0 ? 'opacity-100' : 'opacity-0 group-focus-within/block:opacity-100 group-hover/block:opacity-100 [@media(hover:none)]:opacity-100'
                    }`}
                  />
                </label>
              )}
              <button
                type="button"
                onClick={() => setBlockOpen((v) => !v)}
                aria-expanded={blockExpanded}
                aria-label={blockExpanded ? t('quotes.editor.actions.collapseSection') : undefined}
                title={blockExpanded ? t('quotes.editor.actions.collapseSection') : t('quotes.editor.actions.expandSection')}
                data-testid={`quote-block-collapse-${block.id}`}
                className={`flex items-center gap-2 rounded text-left focus:outline-hidden focus-visible:ring-2 focus-visible:ring-ring ${blockExpanded ? 'h-6 w-6 shrink-0 justify-center text-muted-foreground hover:bg-muted' : 'min-w-0 flex-1 py-0.5'}`}
              >
                <ChevronRight
                  className={`h-4 w-4 shrink-0 transition-transform duration-200 ease-out motion-reduce:transition-none ${blockExpanded ? 'rotate-90' : 'text-muted-foreground'}`}
                  aria-hidden="true"
                />
                {!blockExpanded && (
                  <span
                    className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2 gap-y-0.5"
                    data-testid={`quote-block-collapsed-summary-${block.id}`}
                  >
                    <span className="truncate text-sm font-bold">
                      {tableLabel.trim() || t('quotes.editor.blockTypes.pricingTable')}
                    </span>
                    <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
                      {t('quotes.editor.table.collapsedSummary', { count: lines.length, amount: formatMoney(fromCents(blockSubtotalCents), currency) })}
                    </span>
                  </span>
                )}
              </button>
              {blockExpanded && canWrite && (
                <div className="relative min-w-0 flex-1">
                  <input
                    id={`quote-block-table-label-input-${block.id}`}
                    type="text"
                    value={labelDraft}
                    aria-label={t('quotes.editor.table.labelAria')}
                    onChange={(e) => { setLabelDraft(e.target.value); hold('label'); }}
                    onBlur={() => void commitLabel()}
                    disabled={blockBusy}
                    aria-describedby={labelUnsaved ? `quote-block-table-label-unsaved-${block.id}` : undefined}
                    placeholder={t('quotes.editor.table.labelPlaceholder')}
                    data-testid={`quote-block-table-label-input-${block.id}`}
                    className={`h-9 w-full rounded-md border bg-transparent px-2 text-sm font-bold transition-colors focus:outline-hidden disabled:opacity-60 ${seamless(fieldRing(labelDraft.trim() !== tableLabel.trim(), blockSaved))}`}
                  />
                  <UnsavedOnBorder id={`quote-block-table-label-unsaved-${block.id}`} show={labelUnsaved} />
                </div>
              )}
            </div>
            <BlockCollapse expanded={blockExpanded} testId={`quote-block-body-${block.id}`}>
            <div className="space-y-3">
            {canWrite && (
              <label className="flex items-center gap-2 text-xs text-muted-foreground">
                <input
                  type="checkbox"
                  checked={showSubtotal}
                  onChange={(e) => void toggleSubtotal(e.target.checked)}
                  disabled={blockBusy}
                  data-testid={`quote-block-subtotal-toggle-${block.id}`}
                />
                {t('quotes.editor.table.showSubtotal')}
              </label>
            )}
            {/* Four data columns, ranked by priority (#4668): Item is the
                lowest-priority column and the one that gives — it already has
                its own text input plus a title tooltip for overflow, so it
                shrinks first. Qty/Price/Total are content-sized (never
                squeezed below their own natural width) and Total — the
                most-checked figure on a quote — stays on-screen without
                sideways scrolling at desktop widths, including 1280px with
                the left nav sidebar expanded (the sidebar's 256px plus the
                rail's 300px left ~576px for the table there; the table's own
                floor must stay safely under that). Billing cadence rides in
                the Price cell; Taxable moved to each line's controls row;
                per-line tax renders as a sub-line under the Total. The
                wrapper only scrolls HORIZONTALLY on genuinely narrow screens
                (phone) — the page is the editor's single vertical scroller.
                There the name keeps a readable width, since the table scrolls anyway.
                An earlier design capped this div at max-h-[70vh] to make
                sticky header cells work, but a vertical scrollport per
                pricing block made the editor read as nested boxes of
                scrollbars, so the block now grows to its content instead. */}
            <div className="overflow-x-auto rounded-md focus:outline-hidden focus-visible:ring-2 focus-visible:ring-ring" role="region" aria-label={t('quotes.editor.table.scrollAria')} tabIndex={0}>
            <table className="w-full min-w-[26rem] text-sm" data-testid={`quote-block-lines-${block.id}`}>
              <thead>
                <tr className="border-b text-left text-xs uppercase tracking-wide text-muted-foreground">
                  <th className="min-w-[14rem] px-1.5 py-2 font-medium sm:min-w-[8rem]">{t('quotes.editor.table.item')}</th>
                  <th className="px-1.5 py-2 text-right font-medium">{t('quotes.editor.table.qty')}</th>
                  <th className="px-1.5 py-2 text-right font-medium">{t('quotes.editor.table.unitPrice')}</th>
                  <th className="px-1.5 py-2 text-right font-medium">{t('quotes.editor.table.total')}</th>
                  {canWrite && <th className="px-1.5 py-2" />}
                </tr>
              </thead>
              <tbody>
                {lines.length === 0 && !canWrite ? (
                  <tr>
                    <td colSpan={4} className="px-2 py-6 text-center text-sm text-muted-foreground">
                      {t('quotes.editor.table.emptyLines')}
                    </td>
                  </tr>
                ) : (
                  lines.map((l, idx) =>
                    canWrite ? (
                      <Fragment key={l.id}>
                        {/* Drop gap above each row — only mounted mid-drag, so
                            the table's resting rhythm is untouched. */}
                        {dragLineId !== null && (
                          <LineDropGap
                            colSpan={5}
                            active={lineDropIndex === idx}
                            onDragOver={(e) => { e.preventDefault(); setLineDropIndex(idx); }}
                            onDrop={(e) => { e.preventDefault(); commitLineDrop(idx); }}
                            testId={`quote-line-drop-gap-${block.id}-${idx}`}
                          />
                        )}
                        <EditableLineRow
                          line={l}
                          quoteId={quoteId}
                          currency={currency}
                          taxRate={taxRate}
                          isPending={isPending}
                          isFirst={idx === 0}
                          isLast={idx === lines.length - 1}
                          showInternal={showInternal}
                          mixedCadence={mixedCadence}
                          depositSelectMode={depositSelectMode}
                          onEdit={onEditLine}
                          onMove={onMoveLine}
                          onRemove={onRemoveLine}
                          onDraft={onLineDraft}
                          moveTargets={moveTargets}
                          onMoveTo={onMoveLineToBlock}
                          revealRequest={revealRequest}
                          dragging={dragLineId === l.id}
                          onDragStartRow={() => setDragLineId(l.id)}
                          onDragEndRow={endLineDrag}
                          selected={isLineSelected(l.id)}
                          selectionActive={selectionActive}
                          onToggleSelected={() => onToggleLineSelected(l.id)}
                        />
                      </Fragment>
                    ) : (
                      <ReadonlyLineRow key={l.id} line={l} quoteId={quoteId} currency={currency} taxRate={taxRate} isFirst={idx === 0} showInternal={showInternal} mixedCadence={mixedCadence} revealRequest={revealRequest} />
                    ),
                  )
                )}
                {/* Final drop gap (below the last row) while a drag is active. */}
                {canWrite && dragLineId !== null && lines.length > 0 && (
                  <LineDropGap
                    colSpan={5}
                    active={lineDropIndex === lines.length}
                    onDragOver={(e) => { e.preventDefault(); setLineDropIndex(lines.length); }}
                    onDrop={(e) => { e.preventDefault(); commitLineDrop(lines.length); }}
                    testId={`quote-line-drop-gap-${block.id}-${lines.length}`}
                  />
                )}
                {/* Ghost row: the fast lane for manual entry — always ready at
                    the table foot, Enter commits and refocuses for the next. */}
                {canWrite && (
                  <GhostRow
                    blockId={block.id}
                    busy={addLineBusy}
                    currency={currency}
                    onAdd={(form) => onAddManual(block.id, form)}
                    colSpan={5}
                  />
                )}
              </tbody>
              {/* "Show subtotal row" previously only affected the document/PDF —
                  checking it in the editor had no visible effect here. Mirrors
                  it in the expanded table itself (same blockSubtotalCents the
                  collapsed header summary already computes) so the toggle does
                  something the tech can see without switching to Preview. */}
              {showSubtotal && (
                <tfoot>
                  <tr className="border-t-2 bg-muted/20" data-testid={`quote-block-subtotal-row-${block.id}`}>
                    <td className="px-1.5 py-2 text-right text-sm font-semibold text-foreground" colSpan={3}>
                      {t('quotes.editor.liveTotals.subtotal')}
                    </td>
                    <td className="whitespace-nowrap px-1.5 py-2 text-right text-sm font-semibold tabular-nums text-foreground">
                      {formatMoney(fromCents(blockSubtotalCents), currency)}
                    </td>
                    {canWrite && <td />}
                  </tr>
                </tfoot>
              )}
            </table>
            </div>

            {/* The full add-line picker (catalog / AI lookup / distributor /
                SKU + cost fields) collapses behind a disclosure — the ghost row
                covers the fast manual path, so this chrome only renders when a
                tech asks for the heavier modes. Three explicit, separately-
                labeled entry points (rather than one "more ways to add (…)"
                catch-all) so catalog search reads as a first-class action, not
                a buried extra — each jumps straight to its mode instead of
                requiring an open-then-pick-a-tab detour. */}
            {canWrite && (
              <div className="mt-2 flex flex-wrap items-center gap-1">
                <button
                  type="button"
                  onClick={() => { setMode('catalog'); setPickerOpen(true); onOpenCatalog(); }}
                  aria-expanded={pickerOpen && mode === 'catalog'}
                  data-testid={`quote-block-add-catalog-${block.id}`}
                  className="inline-flex items-center gap-1.5 rounded-md border border-transparent px-2 py-1 text-xs font-medium text-muted-foreground hover:border-border hover:text-foreground"
                >
                  <Package className="h-3.5 w-3.5" aria-hidden="true" /> {t('quotes.editor.addLine.addFromCatalog')}
                </button>
                {canCatalogWrite && (
                  <button
                    type="button"
                    onClick={() => { setMode('manual'); setPickerOpen(true); }}
                    aria-expanded={pickerOpen && mode === 'manual'}
                    data-testid={`quote-block-add-ai-lookup-${block.id}`}
                    className="inline-flex items-center gap-1.5 rounded-md border border-transparent px-2 py-1 text-xs font-medium text-muted-foreground hover:border-border hover:text-foreground"
                  >
                    <Sparkles className="h-3.5 w-3.5" aria-hidden="true" /> {t('quotes.editor.addLine.aiLookupAction')}
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => {
                    if (!pickerOpen) setMode('manual');
                    setPickerOpen((v) => !v);
                  }}
                  aria-expanded={pickerOpen}
                  data-testid={`quote-block-add-line-toggle-${block.id}`}
                  className="inline-flex items-center gap-1 rounded-md border border-transparent px-2 py-1 text-xs font-medium text-muted-foreground hover:border-border hover:text-foreground"
                >
                  <span aria-hidden="true">{pickerOpen ? '−' : '+'}</span> {t('quotes.editor.addLine.moreDetails')}
                </button>
              </div>
            )}
            {canWrite && pickerOpen && (
            <div className="mt-1 rounded-md border bg-background/40 p-4" data-testid={`quote-block-add-line-${block.id}`}>
              <div className="mb-3 flex gap-2">
                {(['catalog', 'manual', ...(ecActive ? ['distributor'] as const : []), ...(pax8Active ? ['pax8'] as const : [])] as const).map((m) => (
                  <button
                    key={m}
                    type="button"
                    aria-pressed={mode === m}
                    onClick={() => { setMode(m); if (m === 'catalog') onOpenCatalog(); }}
                    data-testid={`quote-line-mode-${block.id}-${m}`}
                    className={`rounded-md border px-3 py-1 text-xs font-medium ${
                      mode === m ? 'border-primary bg-primary/10 text-primary' : 'hover:bg-muted'
                    }`}
                  >
                    {m === 'catalog'
                      ? t('quotes.editor.addLine.catalogItem')
                      : m === 'manual'
                        ? t('quotes.editor.addLine.manualLine')
                        : m === 'distributor'
                          ? t('quotes.editor.addLine.searchDistributor')
                          : t('quotes.editor.addLine.searchPax8')}
                  </button>
                ))}
              </div>

              {markupFailed && (mode === 'distributor' || mode === 'pax8') && (
                <p className="mb-3 rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-xs" data-testid={`quote-lookup-markup-error-${block.id}`}>
                  {t('settings:catalogDistributorDrawer.markupNotRead')}
                </p>
              )}
              {mode === 'distributor' ? (
                <DistributorLookup
                  blockId={block.id}
                  busy={addLineBusy}
                  currencyCode={currency}
                  defaultMarkupPct={defaultMarkupPct}
                  onImportAdd={(product, sellPrice) => onImportAddDistributor(block.id, product, sellPrice)}
                />
              ) : mode === 'pax8' ? (
                <Pax8ProductLookup
                  blockId={block.id}
                  busy={addLineBusy}
                  currencyCode={currency}
                  defaultMarkupPct={defaultMarkupPct}
                  onImportAdd={(product, term, sellPrice) => onImportAddPax8(block.id, product, term, sellPrice)}
                />
              ) : mode === 'catalog' ? (
                catalog.length === 0 && catalogStatus !== 'loading' ? (
                  catalogStatus === 'error' ? (
                    <ReadFailed testId={`quote-catalog-error-${block.id}`} message={t('quotes.editor.catalog.loadError')} onRetry={onRetryCatalog} />
                  ) : (
                    <p className="text-xs text-muted-foreground" data-testid={`quote-catalog-empty-${block.id}`}>
                      {t('quotes.editor.catalog.empty')}{' '}
                      <a href="/settings/catalog" className="underline hover:text-foreground">{t('quotes.editor.catalog.addSome')}</a>.
                    </p>
                  )
                ) : (
                  <CatalogItemPicker
                    items={catalog}
                    currencyCode={currency}
                    includeBundles={false}
                    onSelect={(it) => onAddCatalog(block.id, it)}
                    testId={`quote-catalog-picker-${block.id}`}
                    placeholder={t('quotes.editor.catalog.searchPlaceholder')}
                    disabled={addLineBusy}
                  />
                )
              ) : (
                // While the line is added its fields keep the focus and take no change: the answer empties them.
                <div className={`space-y-3 ${addLineBusy ? '[&_:is(input,select,textarea):is(:read-only,[aria-disabled=true])]:opacity-60' : ''}`}>
                  <div className="flex flex-wrap items-center gap-2">
                    {canCatalogWrite && (
                      <CatalogEnrichButton
                        idSuffix={`quote-${block.id}`}
                        disabled={addLineBusy}
                        helpText={
                          defaultMarkupPct != null
                            ? t('quotes.editor.autoFill.helpWithDefaultMarkup', { markup: String(Number(defaultMarkupPct)) })
                            : t('quotes.editor.autoFill.help')
                        }
                        guidanceSuffix={null}
                        onApply={async (result) => {
                          await adding.current;
                          if (linesAdded.current !== addedWhenAsked) return false;
                          const d = result.draft;
                          setName(d.name);
                          setDesc(d.description ?? '');
                          setTaxable(d.taxable);
                          const filled = [
                            t('quotes.editor.autoFill.filledName'),
                            t('quotes.editor.autoFill.filledDescription'),
                            d.taxable ? t('quotes.editor.autoFill.filledTaxableOn') : t('quotes.editor.autoFill.filledTaxableOff'),
                          ];
                          // Pre-fill cost/price only into untouched fields — auto-fill
                          // must never overwrite a number the user already typed (read
                          // the refs: the lookup takes seconds and state may have moved).
                          if (result.estimatedCost != null && costRef.current.trim() === '') {
                            const c = result.estimatedCost.toFixed(2);
                            setCost(c);
                            filled.push(t('quotes.editor.autoFill.filledEstimatedCost', { amount: formatMoney(Number(c), currency) }));
                            if (markupApplies(c, defaultMarkupPct) && (priceRef.current.trim() === '' || Number(priceRef.current) === 0)) {
                              const p = priceFromMarkup(c, defaultMarkupPct, currency);
                              setPrice(p);
                              setMarkup(String(Number(defaultMarkupPct)));
                              priceAuthority.current = 'markup';
                              filled.push(t('quotes.editor.autoFill.filledPriceWithDefaultMarkup', { amount: formatMoney(Number(p), currency), markup: String(Number(defaultMarkupPct)) }));
                            }
                          }
                          setAutoFilled(filled);
                          return true;
                        }}
                      />
                    )}
                    {(name.trim() || desc.trim()) && (
                      <PolishButton
                        key={askedFor}
                        idSuffix={`quote-manual-${block.id}`}
                        disabled={addLineBusy}
                        label={t('quotes.editor.line.tidyWithAi')}
                        icon={<Sparkles className="h-3.5 w-3.5" aria-hidden="true" />}
                        getText={() => ({ name, description: desc })}
                        onApply={(r) => {
                          if (r.name !== null) setName(r.name);
                          if (r.description !== null) setDesc(r.description);
                        }}
                      />
                    )}
                  </div>
                  {/* What the last auto-fill actually touched — the AI applies
                      directly to the form, so the user must be told what changed. */}
                  {autoFilled && (
                    <p role="status" data-testid={`quote-manual-autofilled-${block.id}`} className="text-xs text-muted-foreground">
                      <span className="font-medium text-foreground">{t('quotes.editor.autoFill.label')}</span> {autoFilled.join(' · ')}. {t('quotes.editor.autoFill.review')}
                    </p>
                  )}
                  <input
                    type="text" placeholder={t('quotes.editor.line.namePlaceholder')} aria-label={t('quotes.editor.line.nameAria')} value={name}
                    onChange={(e) => setName(e.target.value)}
                    readOnly={addLineBusy}
                    title={name || undefined}
                    data-testid={`quote-manual-name-${block.id}`}
                    className="h-9 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                  />
                  <div className="grid grid-cols-1 items-start gap-2 sm:grid-cols-[1fr_70px_90px_110px]">
                    <label className="block">
                      <span className="mb-1 block text-xs text-muted-foreground">{t('quotes.editor.line.descriptionOptional')}</span>
                      <textarea
                        value={desc}
                        onChange={(e) => setDesc(e.target.value)}
                        readOnly={addLineBusy}
                        rows={2}
                        data-testid={`quote-manual-desc-${block.id}`}
                        className="min-h-9 w-full resize-y rounded-md border bg-background px-3 py-2 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                      />
                    </label>
                    {!deviceSetOn && <div>
                      <label className="block">
                        <span className="mb-1 block text-xs text-muted-foreground">{t('quotes.editor.table.qty')}</span>
                        <input
                          type="number" min="1" step="1" value={qty}
                          onChange={(e) => { setQty(e.target.value); clearManualError('qty'); }}
                          readOnly={addLineBusy}
                          aria-invalid={manualErrors.qty ? true : undefined}
                          aria-describedby={manualErrors.qty ? `quote-manual-qty-error-${block.id}` : undefined}
                          data-testid={`quote-manual-qty-${block.id}`}
                          className={`h-9 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring ${manualErrors.qty ? 'border-destructive' : ''}`}
                        />
                      </label>
                    </div>}
                    {/* Under the whole row: its own column is too narrow for a sentence. Without a message it takes no place in the grid. */}
                    {!deviceSetOn && <div className="not-has-[p]:absolute sm:order-last sm:col-span-full">
                      <FieldRefusal id={`quote-manual-qty-error-${block.id}`} text={manualErrors.qty} />
                    </div>}
                    <div>
                      <label className="block">
                        <span className="mb-1 block text-xs text-muted-foreground">{t('quotes.editor.table.unitPrice')}</span>
                        <input
                          type="number" min="0" step="0.01" value={price}
                          onChange={(e) => { onPriceChange(e.target.value); clearManualError('price'); }}
                          readOnly={addLineBusy}
                          aria-invalid={manualErrors.price ? true : undefined}
                          aria-describedby={manualErrors.price ? `quote-manual-price-error-${block.id}` : undefined}
                          data-testid={`quote-manual-price-${block.id}`}
                          className={`h-9 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring ${manualErrors.price ? 'border-destructive' : ''}`}
                        />
                      </label>
                    </div>
                    <div className="not-has-[p]:absolute sm:order-last sm:col-span-full">
                      <FieldRefusal id={`quote-manual-price-error-${block.id}`} text={manualErrors.price} />
                    </div>
                    <label className="block">
                      <span className="mb-1 block text-xs text-muted-foreground">{t('quotes.editor.line.billing')}</span>
                      <select
                        value={recurrence}
                        aria-disabled={addLineBusy}
                        onChange={(e) => {
                          if (addLineBusy) return;
                          const next = e.target.value as QuoteLineRecurrence;
                          setRecurrence(next);
                          if (next === 'one_time') clearDeviceSet();
                        }}
                        data-testid={`quote-manual-recurrence-${block.id}`}
                        className="h-9 w-full rounded-md border bg-background px-2 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                      >
                        <option value="one_time">{t('quotes.editor.recurrence.one_time')}</option>
                        <option value="monthly">{t('quotes.editor.recurrence.monthly')}</option>
                        <option value="annual">{t('quotes.editor.recurrence.annual')}</option>
                      </select>
                    </label>
                  </div>
                {recurrence !== 'one_time' && (
                    <div className="space-y-3 rounded-md border bg-muted/20 p-3" data-testid={`quote-manual-device-set-${block.id}`}>
                      <label className="flex items-center gap-2 text-sm font-medium">
                        <input type="checkbox" checked={deviceSetOn} aria-disabled={addLineBusy} onChange={(e) => { if (addLineBusy) return; if (e.target.checked) setDeviceSetOn(true); else clearDeviceSet(); }} data-testid={`quote-manual-device-set-toggle-${block.id}`} />
                        {t('quotes.editor.deviceSet.toggle')}
                      </label>
                      {deviceSetOn && (
                        <>
                          <label className="block text-xs text-muted-foreground">{t('quotes.editor.deviceSet.typeLabel')}
                            <select value={deviceSetType} aria-disabled={addLineBusy} onChange={(e) => { if (addLineBusy) return; setDeviceSetType(e.target.value as QuoteDeviceSetType); setDeviceRoles([]); setDeviceGroupId(''); setDeviceSiteId(''); }} data-testid={`quote-manual-device-set-type-${block.id}`} className="mt-1 h-9 w-full rounded-md border bg-background px-2 text-sm text-foreground">
                              {(['per_device', 'per_device_role', 'per_device_group', 'per_seat'] as const).map((type) => <option key={type} value={type}>{t(/* i18n-dynamic */ `quotes.editor.deviceSet.types.${type}`)}</option>)}
                            </select>
                          </label>
                          {deviceSetType === 'per_device_role' && (
                            <fieldset><legend className="mb-1 text-xs text-muted-foreground">{t('quotes.editor.deviceSet.rolesLabel')}</legend>
                              <div className="flex flex-wrap gap-2">{BILLABLE_DEVICE_ROLES.map((role) => <label key={role} className="flex items-center gap-1 text-xs"><input type="checkbox" checked={deviceRoles.includes(role)} aria-disabled={addLineBusy} onChange={() => { if (!addLineBusy) setDeviceRoles((r) => r.includes(role) ? r.filter((x) => x !== role) : [...r, role]); }} />{getDeviceRoleLabel(role)}</label>)}</div>
                            </fieldset>
                          )}
                          {deviceSetType === 'per_device_group' && (
                            <>
                            <label className="block text-xs text-muted-foreground">{t('quotes.editor.deviceSet.groupLabel')}
                              <select disabled={deviceGroups.status !== 'ready'} value={deviceGroupId} aria-disabled={addLineBusy} onChange={(e) => { if (!addLineBusy) setDeviceGroupId(e.target.value); }} data-testid={`quote-manual-device-set-group-${block.id}`} className="mt-1 h-9 w-full rounded-md border bg-background px-2 text-sm text-foreground disabled:opacity-50"><option value="">{deviceGroups.status === 'loading' ? t('common:states.loading') : ''}</option>{deviceGroups.items.map((g) => <option key={g.id} value={g.id}>{g.name} · {g.type === 'dynamic' ? t('devices:deviceGroupsPage.dynamic') : t('devices:deviceGroupsPage.static')}</option>)}</select>
                            </label>
                            {deviceGroups.status === 'error' && <ReadFailed testId={`quote-manual-device-set-group-error-${block.id}`} message={t('quotes.editor.deviceSet.groupsUnread')} onRetry={deviceGroups.retry} />}
                            </>
                          )}
                          {usesSite && (
                            <>
                            <label className="block text-xs text-muted-foreground">{t('quotes.editor.deviceSet.siteLabel')}
                              <select disabled={sites.status !== 'ready'} value={deviceSiteId} aria-disabled={addLineBusy} onChange={(e) => { if (!addLineBusy) setDeviceSiteId(e.target.value); }} data-testid={`quote-manual-device-set-site-${block.id}`} className="mt-1 h-9 w-full rounded-md border bg-background px-2 text-sm text-foreground disabled:opacity-50"><option value="">{sites.status === 'ready' ? t('quotes.editor.deviceSet.allSites') : sites.status === 'loading' ? t('common:states.loading') : ''}</option>{sites.items.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}</select>
                            </label>
                            {sites.status === 'error' && <ReadFailed testId={`quote-manual-device-set-site-error-${block.id}`} message={t('quotes.editor.deviceSet.sitesUnread')} onRetry={sites.retry} />}
                            </>
                          )}
                          <p className="text-xs text-muted-foreground">{t('quotes.editor.deviceSet.quantityAuto')}</p>
                          <fieldset className="space-y-2" data-testid={`quote-manual-device-set-allowance-group-${block.id}`}>
                            {/* Three different jobs, three different strings (#4937 — all three
                                used to render deviceSet.includedLabel, so the form read
                                "Included quantity ☐ / Included quantity [ ]" and a screen reader
                                heard it three times). Mirrors the contract editor's allowance
                                block: the legend names the GROUP, the checkbox names the ACTION,
                                and only the number input below is "Included quantity". */}
                            <legend className="sr-only">{t('quotes.editor.deviceSet.allowanceGroupLabel')}</legend>
                            <label className="flex items-center gap-2 text-xs"><input type="checkbox" checked={allowanceOn} aria-disabled={addLineBusy} onChange={(e) => { if (!addLineBusy) setAllowanceOn(e.target.checked); }} data-testid={`quote-manual-device-set-allowance-${block.id}`} />{t('quotes.editor.deviceSet.allowanceToggle')}</label>
                            {allowanceOn && <div className="grid gap-2 sm:grid-cols-3">
                              <label className="text-xs text-muted-foreground">{t('quotes.editor.deviceSet.includedLabel')}<input type="number" min="1" step="1" value={includedQuantity} onChange={(e) => setIncludedQuantity(e.target.value)} readOnly={addLineBusy} className="mt-1 h-9 w-full rounded-md border bg-background px-2 text-foreground" /></label>
                              <fieldset className="space-y-1 text-xs text-muted-foreground">
                                <legend>{t('quotes.editor.deviceSet.overageModeLabel')}</legend>
                                <div className="flex flex-wrap gap-3 text-sm text-foreground">
                                  <label className="inline-flex items-center gap-1.5"><input type="radio" name={`quote-manual-overage-mode-${block.id}`} checked={overageMode === 'bill'} aria-disabled={addLineBusy} onChange={() => { if (!addLineBusy) setOverageMode('bill'); }} />{t('quotes.editor.deviceSet.overageBill')}</label>
                                  <label className="inline-flex items-center gap-1.5"><input type="radio" name={`quote-manual-overage-mode-${block.id}`} checked={overageMode === 'flag'} aria-disabled={addLineBusy} onChange={() => { if (!addLineBusy) setOverageMode('flag'); }} />{t('quotes.editor.deviceSet.overageFlag')}</label>
                                </div>
                              </fieldset>
                              {overageMode === 'bill' && <label className="text-xs text-muted-foreground">{t('quotes.editor.deviceSet.overagePriceLabel')}<input type="number" min="0" step="0.01" value={overageUnitPrice} onChange={(e) => setOverageUnitPrice(e.target.value)} readOnly={addLineBusy} className="mt-1 h-9 w-full rounded-md border bg-background px-2 text-foreground" /></label>}
                            </div>}
                          </fieldset>
                        </>
                      )}
                    </div>
                  )}
                  {/* Internal-only cost & identity fields (never shown to the customer).
                      Divider + top padding sets them apart from the customer-facing
                      fields above so the two groups don't read as one dense block. */}
                  <p className="mt-1 border-t pt-3 text-xs font-medium uppercase tracking-wide text-muted-foreground">{t('quotes.editor.internal.full')}</p>
                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-[1fr_1fr_110px_100px]">
                    <label className="block">
                      <span className="mb-1 block text-xs text-muted-foreground">{t('quotes.editor.line.skuOptional')}</span>
                      <input
                        type="text" value={sku}
                        onChange={(e) => setSku(e.target.value)}
                        readOnly={addLineBusy}
                        title={t('quotes.editor.line.skuHelp')}
                        aria-describedby={`quote-manual-sku-help-${block.id}`}
                        data-testid={`quote-manual-sku-${block.id}`}
                        className="h-9 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                      />
                      <span id={`quote-manual-sku-help-${block.id}`} className="sr-only">{t('quotes.editor.line.skuHelp')}</span>
                    </label>
                    <label className="block">
                      <span className="mb-1 block text-xs text-muted-foreground">{t('quotes.editor.line.partNumberOptional')}</span>
                      <input
                        type="text" value={partNumber}
                        onChange={(e) => setPartNumber(e.target.value)}
                        readOnly={addLineBusy}
                        title={t('quotes.editor.line.partNumberHelp')}
                        aria-describedby={manualMissingPartNumber
                          ? `quote-manual-partnumber-help-${block.id} quote-manual-partnumber-hint-${block.id}`
                          : `quote-manual-partnumber-help-${block.id}`}
                        data-testid={`quote-manual-partnumber-${block.id}`}
                        className="h-9 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                      />
                      <span id={`quote-manual-partnumber-help-${block.id}`} className="sr-only">{t('quotes.editor.line.partNumberHelp')}</span>
                      {manualMissingPartNumber && (
                        <span
                          id={`quote-manual-partnumber-hint-${block.id}`}
                          className="mt-1 block text-xs text-warning-foreground dark:text-warning"
                          data-testid={`quote-manual-partnumber-hint-${block.id}`}
                        >
                          {t('quotes.editor.line.partNumberRequiredHint')}
                        </span>
                      )}
                    </label>
                    <div>
                      <label className="block">
                        <span className="mb-1 block text-xs text-muted-foreground">{t('quotes.editor.line.unitCost')}</span>
                        <input
                          type="number" min="0" step="0.01" value={cost}
                          onChange={(e) => { onCostChange(e.target.value); clearManualError('cost'); }}
                          readOnly={addLineBusy}
                          aria-invalid={manualErrors.cost ? true : undefined}
                          aria-describedby={manualErrors.cost ? `quote-manual-cost-error-${block.id}` : undefined}
                          data-testid={`quote-manual-cost-${block.id}`}
                          className={`h-9 w-full rounded-md border bg-background px-3 text-right text-sm tabular-nums focus:outline-hidden focus:ring-2 focus:ring-ring ${manualErrors.cost ? 'border-destructive' : ''}`}
                        />
                      </label>
                      <FieldRefusal id={`quote-manual-cost-error-${block.id}`} text={manualErrors.cost} className="mt-0.5" />
                    </div>
                    <label className="block">
                      <span className="mb-1 block text-xs text-muted-foreground">{t('quotes.editor.line.markupPercent')}</span>
                      <input
                        type="number" step="0.1" value={markup}
                        onChange={(e) => onMarkupChange(e.target.value)}
                        readOnly={addLineBusy}
                        disabled={cost.trim() === ''}
                        // Sighted users can see the empty cost field; AT users can't —
                        // mirror the edit-row band's disabled-reason wiring.
                        title={cost.trim() === '' ? t('quotes.editor.line.enterCostFirstMarkup') : undefined}
                        aria-describedby={cost.trim() === '' ? `quote-manual-markup-hint-${block.id}` : undefined}
                        data-testid={`quote-manual-markup-${block.id}`}
                        className="h-9 w-full rounded-md border bg-background px-3 text-right text-sm tabular-nums focus:outline-hidden focus:ring-2 focus:ring-ring disabled:opacity-60"
                      />
                      {cost.trim() === '' && <span id={`quote-manual-markup-hint-${block.id}`} className="sr-only">{t('quotes.editor.line.enterCostFirstMarkupSentence')}</span>}
                    </label>
                  </div>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-3 text-xs">
                      <label className="flex items-center gap-1">
                        <input type="checkbox" checked={taxable} aria-disabled={addLineBusy} onChange={(e) => { if (!addLineBusy) setTaxable(e.target.checked); }} data-testid={`quote-manual-taxable-${block.id}`} />
                        {t('quotes.editor.table.taxable')}
                      </label>
                      {canCatalogWrite && (
                        <label className="flex items-center gap-1">
                          <input type="checkbox" checked={saveToCatalog} aria-disabled={addLineBusy} onChange={(e) => { if (!addLineBusy) setSaveToCatalog(e.target.checked); }} data-testid={`quote-manual-save-catalog-${block.id}`} />
                          {t('quotes.editor.line.saveToCatalog')}
                        </label>
                      )}
                    </div>
                    <button
                      type="button"
                      onClick={() => void submitManual()}
                      // A line needs a name OR a description (mirrors the API + addManual
                      // refine). Gating on description alone silently blocked valid
                      // name-only lines like a titled SKU with no prose.
                      disabled={(!name.trim() && !desc.trim()) || descriptorIncomplete}
                      aria-disabled={addLineBusy}
                      aria-busy={addLineBusy}
                      data-testid={`quote-manual-add-${block.id}`}
                      className="inline-flex h-9 items-center justify-center gap-1.5 rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50 aria-disabled:opacity-50"
                    >
                      {addLineBusy && <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />}
                      {addLineBusy ? t('quotes.editor.actions.adding') : t('quotes.editor.actions.addLine')}
                    </button>
                  </div>
                </div>
              )}
            </div>
            )}
            {/* Mounted before it has words, so that they are announced. */}
            {canWrite && (
              <p role="status" className={readingCatalog ? 'mt-1 text-xs text-muted-foreground' : 'sr-only'} data-testid={`quote-catalog-reading-${block.id}`}>
                {readingCatalog ? t('common:states.loading') : null}
              </p>
            )}
            </div>
            </BlockCollapse>
          </div>
        )}
      </div>
    </section>
  );
}

// Animated expand/collapse shell for a pricing block's body (subtotal toggle +
// lines table + add-line picker). Same contract as the per-line internal band's
// collapse: a 0fr→1fr grid animation (200ms ease-out, instant under
// motion-reduce) with the collapsed content kept MOUNTED but inert +
// aria-hidden, so row-local field state, drafts and testids survive a collapse
// and the reveal-request focus retry can wait out the `[inert]` attribute.
function BlockCollapse({ expanded, testId, children }: { expanded: boolean; testId: string; children: ReactNode }) {
  return (
    <div
      className={`grid transition-[grid-template-rows] duration-200 ease-out motion-reduce:transition-none ${expanded ? 'grid-rows-[1fr]' : 'grid-rows-[0fr]'}`}
      inert={!expanded || undefined}
      aria-hidden={!expanded}
      data-testid={testId}
    >
      <div className="min-h-0 overflow-hidden">{children}</div>
    </div>
  );
}

// A thin drop target between two line rows, mounted only while a row drag is
// active (same role the editor's InsertGap plays for block drags). Highlights
// while dragged over; drop commits through the parent's single reorder path.
function LineDropGap({ colSpan, active, onDragOver, onDrop, testId }: {
  colSpan: number;
  active: boolean;
  onDragOver: (e: React.DragEvent) => void;
  onDrop: (e: React.DragEvent) => void;
  testId: string;
}) {
  return (
    <tr className="border-0">
      <td colSpan={colSpan} className="p-0">
        <div
          onDragOver={onDragOver}
          onDrop={onDrop}
          className={`h-2 rounded transition-colors duration-150 ease-out motion-reduce:transition-none ${active ? 'bg-primary/30' : ''}`}
          data-testid={testId}
        />
      </td>
    </tr>
  );
}

// Editor image preview. GET /quotes/:id/images/:imageId requires the Bearer auth
// header, so a bare <img src> would 401 (web-1): fetchWithAuth → blob → object
// URL, revoked on unmount/change (same pattern as useAuthedImage in
// useQuoteImage.ts, kept inline for its distinct loading/failed states).
export function QuoteImagePreview({ quoteId, imageId, caption, crop }: { quoteId: string; imageId: string; caption?: string; crop?: DocumentPageSize }) {
  const { t } = useTranslation('billing');
  const [url, setUrl] = useState<string>();
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let objectUrl: string | undefined;
    let cancelled = false;
    void (async () => {
      try {
        const res = await fetchWithAuth(quoteImageUrl(quoteId, imageId));
        if (!res.ok) { if (!cancelled) setFailed(true); return; }
        const blob = await res.blob();
        if (cancelled) return;
        objectUrl = window.URL.createObjectURL(blob);
        setUrl(objectUrl);
      } catch {
        if (!cancelled) setFailed(true);
      }
    })();
    return () => { cancelled = true; if (objectUrl) window.URL.revokeObjectURL(objectUrl); };
  }, [quoteId, imageId]);

  // `crop` (the cover image): the same page-aspect, centre-cropped frame the customer's
  // document and the PDF use (DocumentCoverCrop → document.css), so what the author sees
  // here is the crop that ships. Width is the editor's; the aspect is the page's.
  if (crop) {
    return (
      <DocumentCoverCrop pageSize={crop} testId="quote-cover-page-image-crop" className="w-40 shrink-0 rounded border bg-muted">
        {failed ? (
          <p className="absolute inset-0 overflow-auto p-2 text-xs text-muted-foreground">{t('quotes.editor.image.previewUnavailable')}</p>
        ) : url ? (
          <img src={url} alt={caption || t('quotes.editor.image.alt')} className="doc-cover-image" />
        ) : (
          <div className="absolute inset-0 animate-pulse" data-testid="quote-image-loading" />
        )}
      </DocumentCoverCrop>
    );
  }
  if (failed) return <p className="text-sm text-muted-foreground">{t('quotes.editor.image.previewUnavailable')}</p>;
  if (!url) return <div className="h-24 w-full animate-pulse rounded border bg-muted" data-testid="quote-image-loading" />;
  return <img src={url} alt={caption || t('quotes.editor.image.alt')} className="max-h-64 rounded border" />;
}
