// The pricing-table rows: GhostRow (fast manual entry), EditableLineRow,
// ReadonlyLineRow, and the per-line thumbnails. Split from QuoteEditor.tsx —
// see quoteEditorShared.tsx for the shared save-language plumbing.
import type { TFunction } from 'i18next';
import { scrollWithinNearest } from '@/lib/scrollWithin';
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ChangeEvent, type FocusEvent, type ReactNode, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { AlertTriangle, ChevronRight, GripVertical, Loader2, MoreHorizontal, Sparkles } from 'lucide-react';
import '../../../lib/i18n';
import { fetchWithAuth } from '../../../stores/auth';
import { useDeviceSetOptions } from './useDeviceSetOptions';
import ReadFailed from '../../shared/ReadFailed';
import { runAction, handleActionError } from '../../../lib/runAction';
import { formatNumber, formatPercent } from '@/lib/i18n/format';
import { uploadQuoteImage, addQuoteImageFromUrl, quoteImageUrl } from '../../../lib/api/quotes';
import { catalogItemImagePath } from '../../../lib/api/catalog';
import { hasAtMostTwoDecimals } from '@/lib/twoDecimals';
import { computeLineTotal, isUnorderableProductLine, markupPct, priceFromMarkup, toCents, fromCents, type QuoteLineForMath } from '@breeze/shared';
import PolishButton from '../../catalog/PolishButton';
import { useMenuKeyboard } from '../shared/menuKeyboard';
import { useAuthedImage } from './useQuoteImage';
import {
  type QuoteLine,
  type QuoteLineRecurrence,
  formatMoney,
  formatQuantity,
  quantityText,
  lineTaxAmount,
  lineTitle,
  lineBlurb,
} from './quoteTypes';
import { UNAUTHORIZED, type LineUpdate, SrSaved, fieldRing, pendingKey, seamless, unsavedHintId, UnsavedFieldHint } from './quoteEditorShared';
import { useHeldEdits } from '../shared/useHeldEdits';
import { measureTogether } from '../shared/measureTogether';
import { hasText, isTyped, useUnsavedForm } from '../shared/draftWork';
import { BILLABLE_DEVICE_ROLES, getDeviceRoleLabel } from '@/lib/deviceRoles';

/** A line's reveal-on-demand target for the rail's actionable "missing cost"
 *  notice (MarginPanel → QuoteEditor → here): `nonce` bumps on every click so
 *  the SAME first-offending line can be re-revealed after the user scrolls
 *  away, since a repeated `lineId` alone wouldn't re-trigger the effect. */
export interface LineRevealRequest {
  lineId: string;
  nonce: number;
}

/** Joins conditional aria-describedby ids (error + unsaved can co-occur). */
function describedByIds(...ids: (string | null | undefined | false)[]): string | undefined {
  const list = ids.filter((x): x is string => Boolean(x));
  return list.length ? list.join(' ') : undefined;
}

// ── Money-input helpers (unit price / internal cost / ghost price) ────────
// These fields show a currency-formatted value ("$1,234.56") while blurred and
// the raw editable decimal while focused — the adjacent read-only cells (Total,
// Cost/Markup/Profit summary) already render via formatMoney, so a plain
// "1234.56" in the editable twin read as a formatting bug. Values keep
// committing off the RAW decimal string (unchanged commit* functions below);
// only the rendered `value` and the onChange filter live here.

// Which sign of this amount is the decimal one. Two different signs say it
// themselves ("1.234,56", "1,234.56"), and one comma before one or two digits is
// no thousands sign; else the language of the person decides.
function commaIsDecimal(raw: string): boolean {
  const beforeDecimals = /\d([.,])\d{3}(?!\1)([.,])/.exec(raw)?.[2];
  if (beforeDecimals) return beforeDecimals === ',';
  return /^[^.,]*,\d{1,2}[^\d.,]*$/.test(raw) || formatNumber(1.5).includes(',');
}

// Keystroke filter: keep digits, at most one decimal sign (as a point) and a
// leading '-'. Letters can never be committed. The sign stays although price/cost
// never go negative: dropping it turned a typed "-4" into a saved 4, so the commit
// has to see it and refuse it (`moneyError`).
export function filterMoneyChars(raw: string): string {
  const comma = commaIsDecimal(raw);
  // The other sign groups thousands: always for a comma, for a point only before the decimal comma.
  const pointGroups = comma && /\d\.\d{3}[.,]/.test(raw);
  let out = '';
  let seenDecimal = false;
  for (const ch of raw) {
    if (ch === '-' && out === '') out += ch;
    else if (ch >= '0' && ch <= '9') out += ch;
    else if (!seenDecimal && ((ch === ',' && comma) || (ch === '.' && !pointGroups))) { out += '.'; seenDecimal = true; }
  }
  return out;
}

/**
 * The typed amount, or null when nothing of what was typed belongs to one: over a selected
 * amount, a letter would leave an empty field. The old amount then stays, and stays selected:
 * React puts it back without the selection, and "$30" over 25 became 2530.
 */
function typedAmount({ currentTarget: field }: ChangeEvent<HTMLInputElement>): string | null {
  const kept = filterMoneyChars(field.value);
  if (kept !== '' || field.value === '') return kept;
  queueMicrotask(() => field.select());
  return null;
}

/** What is wrong with a typed amount, as the server judges it, or null. */
export function moneyError(raw: string, belowZero: string, tooManyDecimals: string): string | null {
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return belowZero;
  return hasAtMostTwoDecimals(n) ? null : tooManyDecimals;
}

// The same characters for markup, which is derived from price/cost and CAN
// legitimately be negative (a line priced below cost is a real loss, not a typo).
export const filterPercentChars = filterMoneyChars;

/** Why a value was refused. The region stays in the page, so that the text that
 *  comes into it is read out; the field points at `id`. */
export function FieldRefusal({ id, text, className = '' }: { id: string; text?: string | null; className?: string }) {
  return (
    <div role="alert">
      {text && <p id={id} data-testid={id} className={`text-xs text-destructive ${className}`}>{text}</p>}
    </div>
  );
}

// Horizontal chrome (padding + border, both sides) of the two input shapes the
// money/percent fields use. `box-sizing: border-box` (Tailwind preflight) makes
// `width` INCLUDE these, so growWidth has to fund them on top of the character
// budget rather than letting them eat it.
const MONEY_INPUT_PAD_X = '1rem + 2px'; // px-2 + border
const BAND_INPUT_PAD_X = '0.5rem + 2px'; // px-1 + border

// ch-based width so a 7-digit price or a "155.1" markup is never clipped by the
// old fixed w-20/w-24/w-16 — grows with the displayed value, clamped so a
// single keystroke can't make the row jump wildly and floored so short values
// keep a stable resting rhythm.
//
// The two-character buffer is for GLYPHS, not chrome: `1ch` is the advance of
// the font's own "0", and the money strings render wider than that per
// character — in Plus Jakarta Sans at 14px a tabular digit is 9.60px and "$"
// is 10.34px against a 8.96px `ch`. It only works if the input's own padding
// and border are paid for separately. They weren't: `px-2` + 1px borders is
// 18px ≈ exactly the 2ch buffer, so a blurred "$45.00" ended up with 0.4px of
// slack and the browser clipped the final digit ("$45.0", issue #3318).
// (Those figures are measured, not estimated: the rendered row was compared
// against the app's compiled Tailwind CSS and self-hosted Plus Jakarta Sans in
// Chromium, per-input content box vs. the value's text width under that
// input's own computed `font`/`font-variant-numeric`. Numbers in #3370.)
//
// `maxChars` has to clear the WIDEST format the field can show, not just the
// "$" one: `currencyCode` is free-text, and Intl renders many ISO codes as a
// prefix rather than a symbol ("CHF 1,234,567.89" is 16 characters against
// "$1,234,567.89"'s 13), so a ceiling tuned to USD clamps those back into the
// very clip this function exists to prevent.
function growWidth(value: string, minChars: number, maxChars: number, padX: string): string {
  const chars = Math.min(maxChars, Math.max(minChars, value.length));
  return `calc(${chars + 2}ch + ${padX})`;
}

// ── Internal-band progressive disclosure (shared by both row variants) ────
// The cost/markup band defaults to a compact one-line summary per line
// ("Cost $45.00 · Markup 20% · Profit $108.00"); the full micro-form only
// appears after a per-line expand. Ten controls per line across a long quote
// was a wall of forms — the summary keeps the glanceable numbers without it.

// Compact summary shown while a line's band is collapsed. Values arrive as
// pre-formatted strings so the editable variant can reflect live (uncommitted)
// field state and the readonly variant the persisted line.
function InternalBandSummary({ lineId, sku, costStr, costMissing, noCost, markupStr, profitStr }: {
  lineId: string; sku: string; costStr: string;
  /** True when the line has no cost — flags the "Cost —" figure warning-colored
   *  (with an icon + aria-label) so the gap is visible even collapsed, not just
   *  once the band is expanded. */
  costMissing: boolean;
  /** True when the cost is an EXPLICIT 0 (deliberately "no cost", e.g. labor —
   *  Task B1), as distinct from `costMissing` (never entered / unknown). Swaps
   *  the "Cost $0.00" figure for a plain "No cost" label and drops the Markup
   *  segment (markup on a $0 cost base is undefined, mirrors markupPct's own
   *  null-on-zero-cost rule) rather than showing a confusing "Markup —". */
  noCost: boolean;
  markupStr: string; profitStr: string;
}) {
  const { t } = useTranslation('billing');
  const dot = <span aria-hidden="true">·</span>;
  return (
    <span
      className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-0.5 text-left font-normal normal-case tracking-normal"
      data-testid={`quote-line-internal-summary-${lineId}`}
    >
      {sku && (
        <>
          <span className="max-w-40 truncate" title={t('quotes.editor.line.skuHelp')}>{t('quotes.editor.line.sku')} {sku}</span>
          {dot}
        </>
      )}
      {costMissing ? (
        <span
          className="inline-flex items-center gap-1 tabular-nums text-warning-foreground dark:text-warning"
          aria-label={t('quotes.editor.line.costMissingAria')}
          data-testid={`quote-line-cost-missing-${lineId}`}
        >
          <AlertTriangle className="h-3 w-3 shrink-0" aria-hidden="true" />
          {t('quotes.editor.line.cost')} {costStr}
        </span>
      ) : noCost ? (
        <span className="tabular-nums" data-testid={`quote-line-nocost-summary-${lineId}`}>{t('quotes.editor.line.noCost')}</span>
      ) : (
        <span className="tabular-nums">{t('quotes.editor.line.cost')} {costStr}</span>
      )}
      {!noCost && (
        <>
          {dot}
          <span className="tabular-nums">{t('quotes.editor.line.markup')} {markupStr}</span>
        </>
      )}
      {dot}
      <span>{t('quotes.editor.line.profit')}{' '}
        <span className="font-medium tabular-nums text-foreground">{profitStr}</span>
      </span>
    </span>
  );
}

// Animated expand/collapse shell for the band's full detail. A <tr> can't
// height-animate, so the inner grid does (rows 0fr→1fr), 200ms ease-out with
// an instant motion-reduce variant. Collapsed content stays MOUNTED — local
// field state, draft wiring and testids survive — but is inert + aria-hidden
// so it leaves the tab order and the a11y tree.
function InternalBandCollapse({ expanded, testId, children }: { expanded: boolean; testId: string; children: ReactNode }) {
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

// The band's disclosure trigger: chevron + "Internal" tag + (when collapsed)
// the summary. The whole strip is the button — a bigger target than a lone
// chevron — with the focus-visible ring pattern used across the editor.
function InternalBandToggle({ lineId, isFirst, expanded, onToggle, summary }: {
  lineId: string; isFirst: boolean; expanded: boolean; onToggle: () => void; summary: ReactNode;
}) {
  const { t } = useTranslation('billing');
  return (
    <button
      type="button"
      onClick={onToggle}
      aria-expanded={expanded}
      title={t('quotes.editor.internal.full')}
      data-testid={`quote-line-internal-toggle-${lineId}`}
      className="flex w-full items-center gap-2 rounded text-left focus:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
    >
      <ChevronRight
        className={`h-3 w-3 shrink-0 transition-transform duration-200 ease-out motion-reduce:transition-none ${expanded ? 'rotate-90' : ''}`}
        aria-hidden="true"
      />
      {/* Full disclaimer on the first row, the subtle "Internal" tag on the
          rest (the title tooltip carries the full wording everywhere). */}
      <span className="shrink-0 font-medium uppercase tracking-wide">
        {isFirst ? t('quotes.editor.internal.full') : t('quotes.editor.internal.short')}
      </span>
      {!expanded && summary}
    </button>
  );
}

// Read-only long-description clamp: > ~4 lines collapses behind a Show more /
// Show less affordance. Pure presentation — the full text always renders into
// the DOM. jsdom reports zero heights, so unit tests exercise the unclamped path.
function ClampedBlurb({ lineId, text }: { lineId: string; text: string }) {
  const { t } = useTranslation('billing');
  const ref = useRef<HTMLDivElement>(null);
  const [long, setLong] = useState(false);
  const [showAll, setShowAll] = useState(false);
  // Measure overflow only while clamped (expanded content never overflows);
  // once `long` latches the toggle persists so the user can re-collapse.
  useEffect(() => {
    if (showAll) return;
    const el = ref.current;
    if (el) setLong(el.scrollHeight > el.clientHeight + 1);
  }, [text, showAll]);
  return (
    <>
      <div ref={ref} className={`whitespace-pre-line text-xs text-muted-foreground ${showAll ? '' : 'line-clamp-4'}`}>{text}</div>
      {long && (
        <button
          type="button"
          onClick={() => setShowAll((v) => !v)}
          aria-expanded={showAll}
          data-testid={`quote-line-blurb-toggle-${lineId}`}
          className="mt-0.5 inline-flex items-center rounded text-xs font-medium text-muted-foreground hover:text-foreground focus:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
        >
          {showAll ? t('quotes.editor.line.showLess') : t('quotes.editor.line.showMore')}
        </button>
      )}
    </>
  );
}

type LiveDeviceSetCount = { lineId: string; counted: number; billed: number; error?: string };

/** A field of a line in the person's words: which line, and the label at the field. */
function lineFieldName(t: TFunction, line: Pick<QuoteLine, 'name' | 'description'>, field: string): string {
  const title = lineTitle(line);
  return title ? t('quotes.editor.unsavedField.line', { line: title, field }) : t('quotes.editor.unsavedField.lines');
}

function DeviceSetEditorSummary({ line, quoteId, editable, onEdit }: {
  line: QuoteLine;
  quoteId: string;
  editable: boolean;
  onEdit?: (body: LineUpdate, field?: string) => Promise<boolean>;
}) {
  const { t } = useTranslation('billing');
  const [live, setLive] = useState<LiveDeviceSetCount | null>(null);
  const [estimateFailed, setEstimateFailed] = useState(false);
  const { groups, sites } = useDeviceSetOptions(line.orgId, editable);
  const [allowanceOn, setAllowanceOn] = useState(line.includedQuantity != null);
  const [included, setIncluded] = useState(line.includedQuantity == null ? '' : String(Number(line.includedQuantity)));
  const [mode, setMode] = useState<'bill' | 'flag'>(line.overageMode ?? 'bill');
  const [overagePrice, setOveragePrice] = useState(line.overageUnitPrice ?? '');
  const { hold, refuse, release, isHeld, isRefused } = useHeldEdits();
  const allowanceValid = /^[1-9]\d*$/.test(included) && (mode !== 'bill' || /^\d+(\.\d{1,2})?$/.test(overagePrice));
  const differs = (typed: string, stored: string | null | undefined) => (typed.trim() === '' || stored == null ? typed.trim() !== (stored ?? '') : Number(typed) !== Number(stored));
  const allowanceDirty = allowanceOn !== (line.includedQuantity != null)
    || (allowanceOn && (differs(included, line.includedQuantity) || mode !== (line.overageMode ?? 'bill')
      || (mode === 'bill' && differs(overagePrice, line.overageUnitPrice))));
  useUnsavedForm(editable && isHeld('allowance') && allowanceDirty, isRefused('allowance') && {
    name: lineFieldName(t, line, t('quotes.editor.deviceSet.allowanceGroupLabel')), fieldId: `quote-line-device-set-allowance-${line.id}`,
  });
  // Out of range it cannot be saved, and it stands on the screen.
  const leaveAllowance = () => { if (isHeld('allowance') && !allowanceValid) refuse('allowance'); };
  const saveAllowance = async (body: LineUpdate) => {
    release('allowance');
    if (await onEdit?.(body, 'allowance') === false) refuse('allowance');
  };
  useEffect(() => {
    setAllowanceOn(line.includedQuantity != null);
    setIncluded(line.includedQuantity == null ? '' : String(Number(line.includedQuantity)));
    setMode(line.overageMode ?? 'bill');
    setOveragePrice(line.overageUnitPrice ?? '');
  }, [line.includedQuantity, line.overageMode, line.overageUnitPrice]);
  const load = useCallback(async () => {
    setEstimateFailed(false);
    try {
      const res = await fetchWithAuth(`/quotes/${quoteId}/device-set-estimate`);
      if (!res.ok) {
        setLive(null);
        setEstimateFailed(true);
        return;
      }
      const body = await res.json();
      const rows = (body.data ?? []) as LiveDeviceSetCount[];
      setLive(rows.find((row) => row.lineId === line.id) ?? null);
    } catch {
      setLive(null);
      setEstimateFailed(true);
    }
  }, [quoteId, line.id]);
  useEffect(() => { void load(); }, [load]);
  // A choice that needs an unread list stays locked: with no sites on offer, the
  // only thing to pick would be "All sites".
  const pickerList = line.contractLineType === 'per_device_group' ? groups
    : line.contractLineType === 'per_seat' ? null : sites;
  const stored = Number(line.quantity);
  const drifted = live && !live.error && live.billed !== stored;
  let noun = t('quotes.document.deviceSet.setDevices');
  if (line.contractLineType === 'per_device_role') {
    noun = (line.deviceRoles ?? []).map((role) => t(/* i18n-dynamic */ `quotes.deviceSet.roleNoun.${role}`)).join(', ') || noun;
  } else if (line.contractLineType === 'per_device_group' && line.deviceGroupName) {
    noun = t('quotes.document.deviceSet.setGroup', { name: line.deviceGroupName });
  } else if (line.contractLineType === 'per_seat') {
    noun = t('quotes.document.deviceSet.setSeats');
  }
  const refreshCounts = async () => {
    try {
      await runAction({
        request: () => fetchWithAuth(`/quotes/${quoteId}/lines/refresh-device-counts`, { method: 'POST' }),
        errorFallback: t('quotes.editor.errors.updateLine'),
        successMessage: t('quotes.editor.deviceSet.refresh'),
        onUnauthorized: UNAUTHORIZED,
      });
      window.dispatchEvent(new CustomEvent('breeze:quote-device-counts-refreshed', { detail: quoteId }));
      await load();
    } catch { /* runAction surfaced it */ }
  };
  if (!line.contractLineType) return null;
  return (
    <div className="mt-1 space-y-1 text-xs text-muted-foreground" data-testid={`quote-line-device-set-summary-${line.id}`}>
      <div className="flex flex-wrap items-center gap-2">
        <span>{t('quotes.editor.deviceSet.autoSummary', { count: formatQuantity(line.quantity), set: noun })}</span>
        {drifted && <span className="rounded-full bg-warning/15 px-2 py-0.5 text-warning-ink" data-testid={`quote-line-device-set-drift-${line.id}`}>{t('quotes.editor.deviceSet.driftChip', { stored: formatQuantity(line.quantity), live: live.billed })}</span>}
        {(drifted || estimateFailed) && editable && <button type="button" onClick={() => void refreshCounts()} className="font-medium text-primary hover:underline" data-testid={`quote-line-device-set-refresh-${line.id}`}>{t('quotes.editor.deviceSet.refresh')}</button>}
      </div>
      {estimateFailed && <p role="alert" className="text-warning-foreground dark:text-warning" data-testid={`quote-line-device-set-estimate-error-${line.id}`}>{t('quotes.editor.deviceSet.estimateError')}</p>}
      {editable && pickerList?.status === 'error' && (
        <ReadFailed
          testId={`quote-line-device-set-picker-error-${line.id}`}
          message={line.contractLineType === 'per_device_group' ? t('quotes.editor.deviceSet.groupsUnread') : t('quotes.editor.deviceSet.sitesUnread')}
          onRetry={pickerList.retry}
        />
      )}
      {line.descriptorUnresolved && line.contractLineType === 'per_device_group' && <p className="text-warning-foreground dark:text-warning" data-testid={`quote-line-device-set-orphan-${line.id}`}>{t('quotes.editor.deviceSet.groupDeleted', { name: line.deviceGroupName ?? '' })}</p>}
      {line.descriptorUnresolved && line.contractLineType !== 'per_device_group' && <p className="text-warning-foreground dark:text-warning" data-testid={`quote-line-device-set-orphan-${line.id}`}>{t('quotes.editor.deviceSet.siteDeleted', { name: line.siteName ?? '' })}</p>}
      <p>{t('quotes.editor.deviceSet.typeLocked')}</p>
      {editable && line.contractLineType === 'per_device_group' && (
        <label className="block">{t('quotes.editor.deviceSet.groupLabel')}
          <select disabled={groups.status !== 'ready'} value={line.deviceGroupId ?? ''} onChange={(e) => { if (e.target.value) void onEdit?.({ deviceGroupId: e.target.value }, 'deviceGroup'); }} className="ml-2 h-7 rounded border bg-background px-2 text-foreground" data-testid={`quote-line-device-set-group-${line.id}`}>
            <option value="" />
            {line.deviceGroupId && !groups.items.some((g) => g.id === line.deviceGroupId) && <option value={line.deviceGroupId}>{line.deviceGroupName ?? t('common:states.unknown')}</option>}
            {groups.items.map((g) => <option key={g.id} value={g.id}>{g.name} · {g.type === 'dynamic' ? t('devices:deviceGroupsPage.dynamic') : t('devices:deviceGroupsPage.static')}</option>)}
          </select>
        </label>
      )}
      {editable && line.contractLineType === 'per_device_role' && (
        <fieldset><legend>{t('quotes.editor.deviceSet.rolesLabel')}</legend><div className="mt-1 flex flex-wrap gap-2">
          {BILLABLE_DEVICE_ROLES.map((role) => {
            const selected = (line.deviceRoles ?? []).includes(role);
            return <label key={role} className="flex items-center gap-1"><input type="checkbox" checked={selected} onChange={() => {
              const next = selected ? (line.deviceRoles ?? []).filter((r) => r !== role) : [...(line.deviceRoles ?? []), role];
              if (next.length > 0) void onEdit?.({ deviceRoles: next }, 'deviceRoles');
            }} />{getDeviceRoleLabel(role)}</label>;
          })}
        </div></fieldset>
      )}
      {editable && (line.contractLineType === 'per_device' || line.contractLineType === 'per_device_role') && (
        <label className="block">{t('quotes.editor.deviceSet.siteLabel')}
          <select disabled={sites.status !== 'ready'} value={line.siteId ?? ''} onChange={(e) => void onEdit?.({ siteId: e.target.value || null }, 'site')} className="ml-2 h-7 rounded border bg-background px-2 text-foreground" data-testid={`quote-line-device-set-site-${line.id}`}>
            <option value="">{t('quotes.editor.deviceSet.allSites')}</option>
            {/* The stored site stays readable when it is not in the list. */}
            {line.siteId && !sites.items.some((s) => s.id === line.siteId) && <option value={line.siteId}>{line.siteName ?? t('common:states.unknown')}</option>}
            {sites.items.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
          </select>
        </label>
      )}
      {editable && (
        <fieldset id={`quote-line-device-set-allowance-${line.id}`} className="space-y-1 rounded border border-border/60 p-2" data-testid={`quote-line-device-set-allowance-${line.id}`}>
          {/* Group / action / field get three distinct strings — see the same
              block in QuoteBlockCard's create form (#4937). */}
          <legend className="sr-only">{t('quotes.editor.deviceSet.allowanceGroupLabel')}</legend>
          <label className="flex items-center gap-1"><input type="checkbox" checked={allowanceOn} onChange={(e) => {
            const next = e.target.checked; setAllowanceOn(next);
            if (!next) void saveAllowance({ includedQuantity: null, overageMode: null, overageUnitPrice: null });
          }} />{t('quotes.editor.deviceSet.allowanceToggle')}</label>
          {allowanceOn && <div className="flex flex-wrap items-end gap-2">
            <label>{t('quotes.editor.deviceSet.includedLabel')}<input type="number" min="1" step="1" value={included} onChange={(e) => { setIncluded(e.target.value); hold('allowance'); }} onBlur={leaveAllowance} className="ml-1 h-7 w-20 rounded border bg-background px-1 text-foreground" /></label>
            <fieldset className="space-y-1">
              <legend>{t('quotes.editor.deviceSet.overageModeLabel')}</legend>
              <div className="flex flex-wrap gap-3 text-foreground">
                <label className="inline-flex items-center gap-1"><input type="radio" name={`quote-line-overage-mode-${line.id}`} checked={mode === 'bill'} onChange={() => setMode('bill')} />{t('quotes.editor.deviceSet.overageBill')}</label>
                <label className="inline-flex items-center gap-1"><input type="radio" name={`quote-line-overage-mode-${line.id}`} checked={mode === 'flag'} onChange={() => setMode('flag')} />{t('quotes.editor.deviceSet.overageFlag')}</label>
              </div>
            </fieldset>
            {mode === 'bill' && <label>{t('quotes.editor.deviceSet.overagePriceLabel')}<input type="number" min="0" step="0.01" value={overagePrice} onChange={(e) => { setOveragePrice(e.target.value); hold('allowance'); }} onBlur={leaveAllowance} className="ml-1 h-7 w-24 rounded border bg-background px-1 text-foreground" /></label>}
            <button type="button" disabled={!allowanceValid} onClick={() => void saveAllowance({ includedQuantity: Number(included), overageMode: mode, overageUnitPrice: mode === 'bill' ? Number(overagePrice) : null })} className="h-7 rounded border px-2 font-medium disabled:opacity-50">{t('common:actions.save')}</button>
          </div>}
        </fieldset>
      )}
    </div>
  );
}

/**
 * Whether a money field has the focus. It shows "$100.00" at rest and "100.00"
 * while it is edited, and that new value drops the selection that Tab made: a
 * typed 150 read "100.00150". So a field that was entered with all of it selected
 * is selected again with the new value, before the next key. A click is not.
 */
function useMoneyFocus(field: RefObject<HTMLInputElement | null>) {
  const [focus, setFocus] = useState<'none' | 'cursor' | 'all'>('none');
  useLayoutEffect(() => { if (focus === 'all') field.current?.select(); }, [focus, field]);
  const enter = (e: FocusEvent<HTMLInputElement>) => {
    const { value, selectionStart, selectionEnd } = e.currentTarget;
    setFocus(value !== '' && selectionStart === 0 && selectionEnd === value.length ? 'all' : 'cursor');
  };
  return [focus !== 'none', enter, () => setFocus('none')] as const;
}

// The ghost row: an always-ready entry row at the foot of every pricing table.
// Type a name, Tab through qty/price/cadence, press Enter — the line commits
// and focus returns to the name for the next one. This is the fast lane for the
// daily compose loop; the full picker (catalog / AI lookup / distributor / SKU
// and cost fields) stays available behind the explicit "Add from catalog" /
// "AI lookup" / "More details" entry points (QuoteBlockCard).
export function GhostRow({ blockId, busy, currency, onAdd, colSpan }: {
  blockId: string;
  busy: boolean;
  currency: string;
  onAdd: (form: { name: string; description: string; quantity: string; unitPrice: string; cost: string; sku: string; partNumber: string; taxable: boolean; recurrence: QuoteLineRecurrence; saveToCatalog: boolean }) => Promise<boolean>;
  colSpan: number;
}) {
  const { t } = useTranslation('billing');
  const [name, setName] = useState('');
  const [qty, setQty] = useState('1');
  const [price, setPrice] = useState('');
  const [rec, setRec] = useState<QuoteLineRecurrence>('one_time');
  const [refused, setRefused] = useState<{ field: 'qty' | 'price'; text: string } | null>(null);
  const nameRef = useRef<HTMLInputElement>(null);
  const qtyRef = useRef<HTMLInputElement>(null);
  const priceRef = useRef<HTMLInputElement>(null);
  const [priceFocused, enterPrice, leavePrice] = useMoneyFocus(priceRef);
  const errorId = `quote-ghost-error-${blockId}`;
  useUnsavedForm(!busy && (hasText(name) || isTyped(qty, 1) || isTyped(price, 0)));

  const commit = async () => {
    if (busy) return;
    if (!name.trim()) return; // nothing typed — Enter is a no-op, not an error
    const qtyNum = Number(qty);
    if (!Number.isFinite(qtyNum) || qtyNum <= 0 || !Number.isInteger(qtyNum)) {
      setRefused({ field: 'qty', text: t('quotes.editor.errors.quantityWholeGreaterThanZero') });
      qtyRef.current?.focus();
      return;
    }
    const priceProblem = moneyError(price, t('quotes.editor.errors.unitPriceZeroOrMore'), t('quotes.editor.errors.atMostTwoDecimals'));
    if (priceProblem) {
      setRefused({ field: 'price', text: priceProblem });
      priceRef.current?.focus();
      return;
    }
    setRefused(null);
    const from = document.activeElement;
    const ok = await onAdd({
      name, description: '', quantity: qty, unitPrice: price.trim() === '' ? '0' : price,
      cost: '', sku: '', partNumber: '', taxable: false, recurrence: rec, saveToCatalog: false,
    });
    if (ok) {
      setName(''); setQty('1'); setPrice(''); setRec('one_time');
      // On to the next line, unless the person went elsewhere during the save.
      const at = document.activeElement;
      if (!at || at === document.body || at === from) nameRef.current?.focus();
    }
  };
  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Enter') { e.preventDefault(); void commit(); }
  };
  const ghostField = 'h-9 rounded-md border border-transparent bg-transparent transition-colors hover:border-border focus:border-border focus:outline-hidden read-only:opacity-60 aria-disabled:opacity-60';

  // An untouched ghost row is a single quiet affordance: only the name field
  // shows until the user types a name or focuses into the row — then the
  // qty/price/cadence chrome appears. Focus is tracked on the row (bubbling
  // focus/blur) so tabbing between the row's own fields never hides them.
  const [focusWithin, setFocusWithin] = useState(false);
  const active = name.trim() !== '' || focusWithin;
  // Width is sized off whichever string is actually on screen — the formatted
  // display ("$1,234.56") is longer than the raw decimal, so basing width on
  // the raw value alone would clip the currency symbol/separators once unfocused.
  // A price that cannot be saved stays as typed: formatted, 10.005 would read $10.01.
  const ghostPriceValid = moneyError(price, 'invalid', 'invalid') === null;
  const ghostPriceDisplay = priceFocused || price.trim() === '' || !ghostPriceValid ? price : formatMoney(price, currency);

  return (
    <>
      <tr
        className="border-t"
        data-testid={`quote-ghost-row-${blockId}`}
        onFocus={() => setFocusWithin(true)}
        onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setFocusWithin(false); }}
      >
        <td className="px-1.5 py-1.5">
          <input
            ref={nameRef}
            type="text"
            value={name}
            onChange={(e) => { setName(e.target.value); setRefused(null); }}
            onKeyDown={onKeyDown}
            readOnly={busy}
            placeholder={t('quotes.editor.ghost.placeholder')}
            aria-label={t('quotes.editor.ghost.nameAria')}
            title={name || undefined}
            data-testid={`quote-ghost-name-${blockId}`}
            className={`${ghostField} w-full px-2 text-sm placeholder:text-muted-foreground/70`}
          />
        </td>
        <td className="px-1.5 py-1.5 text-right">
          <input
            ref={qtyRef}
            type="number" min="1" step="1"
            value={qty}
            onChange={(e) => { setQty(e.target.value); setRefused(null); }}
            onKeyDown={onKeyDown}
            readOnly={busy}
            aria-invalid={refused?.field === 'qty' ? true : undefined}
            aria-describedby={refused?.field === 'qty' ? errorId : undefined}
            // The new-line row and every persisted row used to share the bare
            // "Quantity" label, so a screen reader's form-controls list read as
            // N identical entries with nothing to tell them apart (#2151). The
            // ghost row names itself; persisted rows name their item below.
            aria-label={t('quotes.editor.ghost.quantityAria')}
            data-testid={`quote-ghost-qty-${blockId}`}
            className={`${ghostField} w-14 px-2 text-right text-sm tabular-nums aria-invalid:border-destructive ${active ? '' : 'hidden'}`}
          />
        </td>
        <td className="px-1.5 py-1.5 text-right">
          <input
            ref={priceRef}
            type="text" inputMode="decimal"
            value={ghostPriceDisplay}
            onFocus={enterPrice}
            onChange={(e) => { const typed = typedAmount(e); if (typed === null) return; setPrice(typed); setRefused(null); }}
            onBlur={() => leavePrice()}
            onKeyDown={onKeyDown}
            readOnly={busy}
            aria-invalid={refused?.field === 'price' ? true : undefined}
            aria-describedby={refused?.field === 'price' ? errorId : undefined}
            placeholder="0.00"
            aria-label={t('quotes.editor.ghost.unitPriceAria')}
            data-testid={`quote-ghost-price-${blockId}`}
            style={{ width: growWidth(ghostPriceDisplay, 6, 18, MONEY_INPUT_PAD_X) }}
            className={`${ghostField} px-2 text-right text-sm tabular-nums aria-invalid:border-destructive ${active ? '' : 'hidden'}`}
          />
          <select
            value={rec}
            onChange={(e) => { if (!busy) setRec(e.target.value as QuoteLineRecurrence); }}
            onKeyDown={onKeyDown}
            aria-disabled={busy}
            aria-label={t('quotes.editor.line.billingFrequencyAria')}
            data-testid={`quote-ghost-recurrence-${blockId}`}
            className={`ml-auto mt-1 h-7 w-24 rounded-md border border-transparent bg-transparent py-0 pl-2 pr-6 text-xs text-muted-foreground transition-colors hover:border-border focus:border-border focus:outline-hidden aria-disabled:opacity-60 ${active ? 'block' : 'hidden'}`}
          >
            <option value="one_time">{t('quotes.editor.recurrence.one_time')}</option>
            <option value="monthly">{t('quotes.editor.recurrence.monthly')}</option>
            <option value="annual">{t('quotes.editor.recurrence.annual')}</option>
          </select>
        </td>
        <td className="px-1.5 py-1.5 text-right align-middle">
          {name.trim() && (
            <button
              type="button"
              onClick={() => void commit()}
              aria-disabled={busy}
              data-testid={`quote-ghost-add-${blockId}`}
              className="inline-flex h-7 items-center gap-1 rounded-md border px-2 text-xs font-medium hover:bg-muted aria-disabled:opacity-50"
            >
              {busy && <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />}
              {t('quotes.editor.ghost.add')}
            </button>
          )}
        </td>
        <td className="px-1.5 py-1.5" />
      </tr>
      <tr className="border-0">
        <td colSpan={colSpan} className={refused ? 'px-1.5 pb-1.5' : 'p-0'}>
          <FieldRefusal id={errorId} text={refused?.text} />
        </td>
      </tr>
    </>
  );
}

// ── A single read-only pricing-table line (no write permission) ───────────
// Mirrors EditableLineRow's two-row shape — the customer-facing cells plus the
// internal cost/markup/net band — but renders everything as plain text.
export function ReadonlyLineRow({ line: l, quoteId, currency, taxRate, isFirst, showInternal, mixedCadence, revealRequest }: { line: QuoteLine; quoteId: string; currency: string; taxRate: string | null; isFirst: boolean; showInternal: boolean; mixedCadence: boolean; revealRequest?: LineRevealRequest | null }) {
  const { t } = useTranslation('billing');
  const na = t('quotes.editor.symbols.notAvailable');
  const mk = markupPct(l.unitPrice, l.unitCost);
  const markupStr = mk === null ? na : formatPercent(mk / 100, { maximumFractionDigits: 2 });
  const netCents = l.unitCost === null
    ? null
    : toCents(computeLineTotal(l.quantity, l.unitPrice, currency)) - toCents(computeLineTotal(l.quantity, l.unitCost, currency));
  // Explicit cost=0 ("no cost", e.g. labor/service — Task B1) is distinct from
  // a never-entered cost (null, flagged by costMissing below): it's a real,
  // deliberately-zero value, not a gap.
  const noCost = l.unitCost !== null && Number(l.unitCost) === 0;
  const tax = lineTaxAmount(l.lineTotal, l.taxable, taxRate);
  // Billing cadence rides in the money cells ('/mo', '/yr'); one-time is
  // unmarked. When every line on the quote shares one cadence the suffix is
  // pure repetition, so it only renders when cadences are actually mixed.
  const suffix = !mixedCadence ? '' : l.recurrence === 'monthly' ? t('quotes.editor.units.perMonth') : l.recurrence === 'annual' ? t('quotes.editor.units.perYear') : '';
  const blurb = lineBlurb(l);
  // Collapsed summary by default; expanding shows the full SKU/PN/cost detail.
  const [internalOpen, setInternalOpen] = useState(false);
  // Reveal-on-demand: the rail's "missing cost" notice can request this exact
  // line be scrolled into view + expanded (see EditableLineRow for the fuller
  // writer-side version, which also focuses the cost input). Read-only rows
  // have no cost input to focus, so this is scroll + expand only.
  const rowRef = useRef<HTMLTableRowElement>(null);
  useEffect(() => {
    if (!revealRequest || revealRequest.lineId !== l.id) return;
    setInternalOpen(true);
    if (rowRef.current) scrollWithinNearest(rowRef.current, { block: 'center', behavior: 'smooth' });
  }, [revealRequest?.nonce, revealRequest?.lineId, l.id]);
  return (
    <>
      <tr ref={rowRef} className="border-t [&>td]:pt-4" data-testid={`quote-line-${l.id}`}>
        <td className="px-1.5 py-2">
          <div className="flex items-start gap-2">
            {l.imageId
              ? <LineImageThumb quoteId={quoteId} imageId={l.imageId} />
              : l.catalogItemId && <CatalogLineThumb catalogItemId={l.catalogItemId} />}
            <div>
              <div className="font-medium" title={lineTitle(l) || undefined}>{lineTitle(l)}</div>
              {blurb && <ClampedBlurb lineId={l.id} text={blurb} />}
              <DeviceSetEditorSummary line={l} quoteId={quoteId} editable={false} />
            </div>
          </div>
        </td>
        <td className="px-1.5 py-2 text-right tabular-nums">{quantityText(l.quantity)}</td>
        <td className="whitespace-nowrap px-1.5 py-2 text-right tabular-nums">
          {formatMoney(l.unitPrice, currency)}{suffix && <span className="text-xs text-muted-foreground">{suffix}</span>}
        </td>
        <td className="whitespace-nowrap px-1.5 py-2 text-right tabular-nums">
          {formatMoney(l.lineTotal, currency)}{suffix && <span className="text-xs text-muted-foreground">{suffix}</span>}
          <div className="text-xs font-normal text-muted-foreground" data-testid={`quote-line-tax-${l.id}`}>
            {tax !== null
              ? t('quotes.editor.table.taxSuffix', { amount: formatMoney(tax, currency) })
              : l.taxable ? t('quotes.editor.table.taxable') : null}
          </div>
        </td>
      </tr>
      <tr className={`border-0 ${showInternal ? '' : 'hidden'}`} data-testid={`quote-line-internal-${l.id}`}>
        <td colSpan={4} className="px-2 pb-2">
          <div className="rounded-md bg-muted/40 px-2 py-1 text-xs text-foreground/70 dark:text-muted-foreground">
            <InternalBandToggle
              lineId={l.id}
              isFirst={isFirst}
              expanded={internalOpen}
              onToggle={() => setInternalOpen((v) => !v)}
              summary={
                <InternalBandSummary
                  lineId={l.id}
                  sku={l.sku ?? ''}
                  costStr={l.unitCost === null ? na : formatMoney(l.unitCost, currency)}
                  costMissing={l.unitCost === null}
                  noCost={noCost}
                  markupStr={markupStr}
                  profitStr={netCents === null ? na : formatMoney(fromCents(netCents), currency)}
                />
              }
            />
            <InternalBandCollapse expanded={internalOpen} testId={`quote-line-internal-detail-${l.id}`}>
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1 pb-0.5 pt-1.5">
                <span title={t('quotes.editor.line.skuHelp')} data-testid={`quote-line-sku-${l.id}`}>{t('quotes.editor.line.sku')} {l.sku || na}</span>
                <span title={t('quotes.editor.line.partNumberHelp')} data-testid={`quote-line-partnumber-${l.id}`}>{t('quotes.editor.line.partNumberAbbr')} {l.partNumber || na}</span>
                <span data-testid={`quote-line-cost-${l.id}`}>{t('quotes.editor.line.cost')} {l.unitCost === null ? na : formatMoney(l.unitCost, currency)}</span>
                <span data-testid={`quote-line-markup-${l.id}`}>{t('quotes.editor.line.markup')} {markupStr}</span>
                <span className="ml-auto">{t('quotes.editor.line.profit')}{' '}
                  <span className="font-medium tabular-nums text-foreground" data-testid={`quote-line-net-${l.id}`}>
                    {netCents === null ? na : formatMoney(fromCents(netCents), currency)}
                  </span>
                </span>
              </div>
            </InternalBandCollapse>
          </div>
        </td>
      </tr>
    </>
  );
}

// ── A single editable pricing-table line (writers only) ───────────────────
// Each field is locally controlled and committed on blur (text/number) or on
// change (taxable checkbox, recurrence select) — but only when the value
// actually differs from the persisted line, so a focus-without-edit doesn't
// fire a redundant PATCH. The parent's onEdit routes through updateLine +
// runAction and then refresh()es, which re-pulls the line; we resync local
// state to the incoming prop so server-side normalization (e.g. recomputed
// totals, clamped quantity) wins.
export function EditableLineRow({
  line, quoteId, currency, taxRate, isPending, isFirst, isLast, showInternal, mixedCadence, depositSelectMode, onEdit, onMove, onRemove, onDraft,
  moveTargets, onMoveTo, revealRequest, dragging, onDragStartRow, onDragEndRow,
  selected, selectionActive, onToggleSelected,
}: {
  line: QuoteLine;
  quoteId: string;
  currency: string;
  taxRate: string | null;
  isPending: (key: string) => boolean;
  isFirst: boolean;
  isLast: boolean;
  showInternal: boolean;
  /** True when the quote's lines span more than one billing cadence — only then
   *  does the Total cell repeat the '/mo' | '/yr' suffix. */
  mixedCadence: boolean;
  /** Show the deposit-eligible checkbox (quote deposit = 'selected_lines'). */
  depositSelectMode: boolean;
  onEdit: (lineId: string, body: LineUpdate, scopeKey?: string) => Promise<boolean>;
  onMove: (line: QuoteLine, direction: 'up' | 'down') => void;
  onRemove: (line: QuoteLine) => void;
  onDraft: (lineId: string, draft: QuoteLineForMath | null) => void;
  /** Other pricing panels (empty → the Move-to control is hidden). */
  moveTargets: { id: string; label: string }[];
  onMoveTo: (line: QuoteLine, targetBlockId: string) => void;
  /** Set (with a bumped nonce) when the rail's "missing cost" notice targets
   *  THIS line: scrolls it into view, expands the internal band, and focuses
   *  the cost input. See the effect below and LineRevealRequest's doc. */
  revealRequest?: LineRevealRequest | null;
  /** True while THIS row is being dragged (dims the row, like block drags). */
  dragging?: boolean;
  /** Wired by BlockCard when within-block drag-reorder is available: the grip
   *  handle renders only when this is set. Keyboard users keep the ⋯ menu's
   *  Move up/down as the accessible alternative (noted in the handle's title). */
  onDragStartRow?: () => void;
  onDragEndRow?: () => void;
  /** Bulk-edit selection (Task D). The checkbox is quiet — visible on row
   *  hover/focus-within, when THIS row is selected, or while any selection is
   *  active anywhere (`selectionActive`), so a started selection keeps every
   *  target visible without the resting table growing permanent chrome. */
  selected?: boolean;
  selectionActive?: boolean;
  onToggleSelected?: () => void;
}) {
  const { t } = useTranslation('billing');
  // Per-field pending: only the in-flight control disables, so a slow qty save
  // never freezes price/name/desc (the scoped-pending backport — InvoiceEditor's
  // LineRow got this first). Remove keeps the whole-row key: the confirm-dialog
  // removal flow runs under `line:<id>` and should hold the row's actions.
  const fieldBusy = (field: string) => isPending(pendingKey.lineField(line.id, field));
  const removeBusy = isPending(pendingKey.line(line.id));
  // Accessible names for this row's numeric fields. Every row previously
  // labelled its qty/price inputs "Quantity"/"Unit price", so a screen reader's
  // form-controls list was N indistinguishable pairs (#2151). Scoping the name
  // to the line's item makes each one addressable. Deliberately the PERSISTED
  // title, not the live `name` draft — an accessible name that changes on every
  // keystroke is itself SR churn — and it falls back to the same "this line"
  // phrase the bulk-select checkbox already uses for an untitled row.
  const rowLabelItem = lineTitle(line) || t('quotes.editor.confirm.thisLine');
  const [name, setName] = useState(line.name ?? '');
  const [desc, setDesc] = useState(line.description ?? '');
  // Rest-state density: an EMPTY description renders no textarea — a compact
  // "+ description" affordance opens it. Lines with prose keep it open (and a
  // server resync that lands prose re-opens it).
  const [descOpen, setDescOpen] = useState(Boolean((line.description ?? '').trim()));
  useEffect(() => { if ((line.description ?? '').trim()) setDescOpen(true); }, [line.description]);
  // Quantity edits/displays in its bare form ('3', not the stored '3.00') so the
  // input matches its own step="1" and the customer-facing rendering.
  const [qty, setQty] = useState(formatQuantity(line.quantity));
  const [price, setPrice] = useState(line.unitPrice);
  // Money-input focus tracking: formatted (currency, thousands-separated) while
  // blurred, raw editable decimal while focused — see the filterMoneyChars /
  // growWidth helpers above. An in-flight field error keeps the RAW string
  // visible even unfocused, so a rejected entry stays legible to correct rather
  // than collapsing into a misleading "$0.00".
  const priceInputRef = useRef<HTMLInputElement>(null);
  const [priceFocused, enterPrice, leavePrice] = useMoneyFocus(priceInputRef);
  const costInputRef = useRef<HTMLInputElement>(null);
  const [costFocused, enterCost, leaveCost] = useMoneyFocus(costInputRef);
  // recurrence/taxable are committed on change (not blur); keep them in local
  // state so the control updates instantly rather than lagging until the
  // refresh() round-trip lands, and revert if the save fails.
  const [rec, setRec] = useState(line.recurrence);
  const [taxable, setTaxable] = useState(line.taxable);
  // Deposit-eligibility is committed on change (like taxable) and reverts on a
  // failed save; resynced from the server prop after each refresh().
  const [depositEligible, setDepositEligible] = useState(line.depositEligible ?? false);
  // Internal cost/identity fields (cost drives the markup/net strip below the row).
  const [cost, setCost] = useState(line.unitCost ?? '');
  const [sku, setSku] = useState(line.sku ?? '');
  const [partNumber, setPartNumber] = useState(line.partNumber ?? '');

  // Line-actions overflow menu (move up/down/to, image, remove).
  // Fixed-position so the overflow-x-auto table wrapper can't
  // clip it; closes on outside click or Escape (which refocuses the trigger —
  // focus moved into the menu on open, so it would otherwise drop to <body>).
  const [movePos, setMovePos] = useState<{ top: number; left: number; flip?: boolean } | null>(null);
  const moveMenuRef = useRef<HTMLDivElement>(null);
  const moveTriggerRef = useRef<HTMLButtonElement>(null);
  const { listRef: moveListRef, onKeyDown: onMoveListKeyDown } = useMenuKeyboard(movePos !== null, () => setMovePos(null));
  useEffect(() => {
    if (!movePos) return;
    const onDown = (e: MouseEvent) => {
      if (moveMenuRef.current && !moveMenuRef.current.contains(e.target as Node)) setMovePos(null);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { setMovePos(null); moveTriggerRef.current?.focus(); }
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('mousedown', onDown); document.removeEventListener('keydown', onKey); };
  }, [movePos]);

  // Resync the typed fields from the server, but never over an edit in progress.
  // We track "has the user typed since the last commit?" rather than comparing
  // values: local state holds a raw string ('9.999') while the prop is a
  // formatted decimal ('10.00'), so a value comparison both (a) fails to re-adopt
  // a server-normalized value — leaving the row stuck amber-dirty showing a wrong
  // optimistic total when the server rounds — and (b) is fragile across formats.
  // The flag is set on keystroke and cleared when a commit is initiated (on blur), so:
  //   • a quiet/leading-edge refresh landing mid-type keeps the user's keystrokes
  //     ("edit qty→5, blur, type 7" never loses the 7), and
  //   • after the user stops editing, the next prop adopts the server's canonical
  //     value (e.g. 9.999 → 10.00), clearing the dirty ring and the optimism.
  const nameEdited = useRef(false);
  const descEdited = useRef(false);
  // Auto-grow the (full-width) description textarea to fit its content — the
  // box always matches what's typed, so the manual corner resize handle is
  // dropped (resize-none below) rather than left as redundant, fightable chrome.
  // Long descriptions (> ~4 lines) clamp to a fixed cap while the field is
  // neither focused nor explicitly expanded — a Show more/less affordance and
  // focus both lift the cap. Presentation only: the full text always stays in
  // the field value. (jsdom reports scrollHeight 0, so unit tests always take
  // the unclamped path unless they stub the metric.)
  const DESC_CLAMP_PX = 88; // ≈ 4 lines of text-sm (20px line-height) + padding
  const descRef = useRef<HTMLTextAreaElement>(null);
  const [descFocused, setDescFocused] = useState(false);
  const [descShowAll, setDescShowAll] = useState(false);
  const [descLong, setDescLong] = useState(false);
  const descClamped = descLong && !descFocused && !descShowAll;
  const qtyEdited = useRef(false);
  const priceEdited = useRef(false);
  const costEdited = useRef(false);
  const skuEdited = useRef(false);
  const partEdited = useRef(false);
  useEffect(() => { if (!nameEdited.current) setName(line.name ?? ''); }, [line.name]);
  useEffect(() => { if (!descEdited.current) setDesc(line.description ?? ''); }, [line.description]);
  // Re-fit the description box after any value change (typing or server resync)
  // or clamp-state flip: measure the full height at auto, latch whether the
  // content is long, then apply either the cap or the full height.
  useEffect(() => {
    const el = descRef.current;
    if (!el) return;
    return measureTogether(el, (full) => {
      setDescLong(full > DESC_CLAMP_PX + 8);
      el.style.height = `${descClamped ? Math.min(full, DESC_CLAMP_PX) : full}px`;
    });
  }, [desc, descClamped, descOpen]);
  useEffect(() => { if (!qtyEdited.current) setQty(formatQuantity(line.quantity)); }, [line.quantity]);
  useEffect(() => { if (!priceEdited.current) setPrice(line.unitPrice); }, [line.unitPrice]);
  useEffect(() => { if (!costEdited.current) setCost(line.unitCost ?? ''); }, [line.unitCost]);
  useEffect(() => { if (!skuEdited.current) setSku(line.sku ?? ''); }, [line.sku]);
  useEffect(() => { if (!partEdited.current) setPartNumber(line.partNumber ?? ''); }, [line.partNumber]);
  // recurrence/taxable are committed on change (the PATCH resolves before the
  // refresh GET fires), so a stale resync can't race them — a plain resync wins.
  useEffect(() => { setRec(line.recurrence); }, [line.recurrence]);
  useEffect(() => { setTaxable(line.taxable); }, [line.taxable]);
  useEffect(() => { setDepositEligible(line.depositEligible ?? false); }, [line.depositEligible]);

  // Inline validation errors for the money/qty fields. A rejected entry keeps
  // the user's input in the field (to correct, not re-type) with the message
  // rendered directly under the row — replacing the old toast-1000px-away +
  // silent snap-back. Same visual contract as the contract-variable errors
  // (aria-invalid + destructive border + text). Cleared on the next keystroke.
  // Server-side rejections still surface through runAction's toast.
  const [fieldErrors, setFieldErrors] = useState<{ qty?: string; price?: string; cost?: string }>({});
  const setFieldError = useCallback((field: 'qty' | 'price' | 'cost', msg: string | null) => {
    setFieldErrors((e) => {
      if (msg === null) {
        if (!(field in e)) return e;
        const n = { ...e }; delete n[field]; return n;
      }
      return { ...e, [field]: msg };
    });
  }, []);

  // Quiet "Saved" flash in place of the old per-field success toast. This is a
  // single row-level flag on purpose: committing any one field briefly pulses the
  // green ring across the row's fields, reading as "this line saved" rather than
  // tracking which individual cell changed.
  const [saved, setSaved] = useState(false);
  const savedTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (savedTimer.current) clearTimeout(savedTimer.current); }, []);
  const flashSaved = useCallback(() => {
    setSaved(true);
    if (savedTimer.current) clearTimeout(savedTimer.current);
    savedTimer.current = setTimeout(() => setSaved(false), 1500);
  }, []);
  // `field` scopes the pending key to the one control being committed; commits
  // without a field (none today) would fall back to freezing the whole row.
  const edit = useCallback(async (body: LineUpdate, field?: string): Promise<boolean> => {
    const ok = await onEdit(line.id, body, field ? pendingKey.lineField(line.id, field) : undefined);
    if (ok) flashSaved();
    return ok;
  }, [onEdit, line.id, flashSaved]);
  // The same for what was typed: until it is saved, leaving the page would lose it.
  const { hold, refuse, release, isHeld, isRefused } = useHeldEdits();
  const editTyped = async (body: LineUpdate, field: string, typed: string[] = [field]) => {
    typed.forEach(release);
    const ok = await edit(body, field);
    if (!ok) typed.forEach(refuse);
  };

  // Per-line product image: resolve an imageId from an uploaded file OR a pasted
  // URL (the server copies the bytes in — not a hotlink), then PATCH the line's
  // imageId. Local busy (not the pending map) because the upload itself runs
  // before any line mutation exists to scope. The URL path is a disclosure — a
  // "From URL" button reveals `imageUrlOpen`'s inline field — rather than a
  // per-row tab toggle, which would bloat every line; the add-block form (which
  // has room) uses tabs instead.
  const imageInputRef = useRef<HTMLInputElement>(null);
  const [imageBusy, setImageBusy] = useState(false);
  const [imageUrlOpen, setImageUrlOpen] = useState(false);
  const [imageUrlDraft, setImageUrlDraft] = useState('');
  // Attach `uploaded.imageId` to the line, and only on a successful PATCH reset the
  // URL disclosure. Shared by both the file and URL paths so success behaves
  // identically. `edit` swallows a failed PATCH inside runScoped (toasts, returns
  // false, never throws), so gating the reset on its result keeps the disclosure
  // open with the URL intact on failure — otherwise the panel would collapse and
  // wipe the URL exactly as if it had saved, contradicting the error toast.
  const applyImageId = useCallback(async (imageId: string) => {
    if (await edit({ imageId }, 'image')) {
      setImageUrlDraft('');
      setImageUrlOpen(false);
    }
  }, [edit]);
  const attachImage = useCallback((file: File) => {
    if (file.size > 5 * 1024 * 1024) {
      handleActionError(new Error('image too large'), t('quotes.editor.errors.imageTooLarge'));
      return;
    }
    void (async () => {
      setImageBusy(true);
      try {
        const uploaded = await runAction<{ imageId: string }>({
          request: () => uploadQuoteImage(quoteId, file),
          errorFallback: t('quotes.editor.errors.uploadImage'),
          onUnauthorized: UNAUTHORIZED,
          parseSuccess: (d) => (d as { data: { imageId: string } }).data,
        });
        await applyImageId(uploaded.imageId);
      } catch {
        // runAction already surfaced the failure (toast/redirect).
      } finally {
        setImageBusy(false);
      }
    })();
  }, [quoteId, applyImageId, t]);
  // URL path: the server fetches + copies the remote bytes (SSRF-guarded, 5 MB
  // cap enforced server-side — unlike the file path there's no local size check
  // because the bytes aren't in hand here). Mirrors the image block's URL flow.
  const attachImageFromUrl = useCallback(() => {
    const url = imageUrlDraft.trim();
    if (!url) return;
    void (async () => {
      setImageBusy(true);
      try {
        const uploaded = await runAction<{ imageId: string }>({
          request: () => addQuoteImageFromUrl(quoteId, url),
          errorFallback: t('quotes.editor.errors.fetchImageFromUrl'),
          onUnauthorized: UNAUTHORIZED,
          parseSuccess: (d) => (d as { data: { imageId: string } }).data,
        });
        await applyImageId(uploaded.imageId);
      } catch {
        // runAction already surfaced the failure (toast/redirect).
      } finally {
        setImageBusy(false);
      }
    })();
  }, [quoteId, imageUrlDraft, applyImageId, t]);
  // Per-field dirty cue (mirrors the terms/tax ring) so every editable surface
  // signals unsaved state the same way.
  const nameDirty = name.trim() !== (line.name ?? '');
  const descDirty = desc.trim() !== (line.description ?? '');
  const qtyDirty = Number(qty) !== Number(line.quantity);
  const priceDirty = Number(price) !== Number(line.unitPrice);

  // Effective qty/price for the optimistic Total/Tax and the rail draft. A blank
  // qty/price or one that cannot be saved (the commit functions refuse it) isn't an
  // optimism input: the total stays the persisted one until the field holds a real one.
  const qtyNum = Number(qty);
  const qtyValid = qty.trim() !== '' && Number.isInteger(qtyNum) && qtyNum > 0;
  const priceValid = price.trim() !== '' && moneyError(price, 'invalid', 'invalid') === null;
  const costValid = moneyError(cost, 'invalid', 'invalid') === null;
  const effQty = qtyValid ? qty : line.quantity;
  const effPrice = priceValid ? price : line.unitPrice;
  const draftCost = costValid ? cost || null : line.unitCost;
  const totalDiverged = Number(effQty) !== Number(line.quantity) || Number(effPrice) !== Number(line.unitPrice);

  // The row's Total/Tax use the SAME shared cents math as the rail
  // (computeLineTotal — round-half-up at the cent boundary), so a sub-cent unit
  // price can't make the row Total and the rail contribution disagree by a cent
  // while typing. When qty/price are unchanged we defer to the authoritative
  // persisted lineTotal so server normalization still wins on settle.
  const displayTotal = totalDiverged ? computeLineTotal(effQty, effPrice, currency) : line.lineTotal;
  const displayTax = lineTaxAmount(displayTotal, taxable, taxRate);

  // Markup is derived from price+cost. The input is controlled by local state that
  // resyncs from the derived value when price/cost change — but only while the
  // field is NOT focused, so a cross-field cost edit never yanks the caret. (This
  // replaces the old key={markupStr} remount, which dropped focus on every
  // commit.) Net is (price − cost) × qty in cents; "—" when no cost is set.
  const mk = markupPct(effPrice, cost);
  const markupStr = mk === null ? '' : String(Number(mk.toFixed(2)));
  const markupFocused = useRef(false);
  const [markupInput, setMarkupInput] = useState(markupStr);
  useEffect(() => { if (!markupFocused.current) setMarkupInput(markupStr); }, [markupStr]);
  // "-" or "." alone is a cost being typed: no amount yet, and no reason to fail.
  const netCents = cost.trim() === '' || !costValid
    ? null
    : toCents(computeLineTotal(effQty, effPrice, currency)) - toCents(computeLineTotal(effQty, cost, currency));
  // "No cost known" is not a cost of 0, although both are 0 as numbers.
  const costDirty = cost.trim() === '' ? line.unitCost !== null : line.unitCost === null || Number(cost) !== Number(line.unitCost);
  // Independent of `costDirty` (unsaved-vs-persisted): true whenever the FIELD
  // is currently empty, saved or not — drives the warning treatment (Task 2)
  // that flags a genuinely missing cost, as opposed to an in-flight edit.
  const costMissing = cost.trim() === '';
  // Explicit cost=0 ("no cost", e.g. labor/service — Task B1): a real,
  // deliberately-zero value, distinct from costMissing (never entered).
  const noCost = cost.trim() !== '' && Number(cost) === 0;
  // Displayed strings for the price/cost inputs — currency-formatted while
  // blurred (matching the adjacent read-only Total/summary cells), the raw
  // decimal while focused or mid-error (so a rejected entry stays legible to
  // correct). Width is sized off these — the formatted form ("$1,234.56") is
  // longer than the raw decimal, so basing width on the raw value alone would
  // clip the currency symbol/separators once unfocused.
  const priceDisplay = priceFocused || !priceValid ? price : formatMoney(price, currency);
  const costDisplay = costFocused || !costValid ? cost : (cost.trim() === '' ? '' : formatMoney(cost, currency));
  const skuDirty = sku.trim() !== (line.sku ?? '');
  const partDirty = partNumber.trim() !== (line.partNumber ?? '');
  // #8232: product-like lines need a SKU or part number to reach the parts
  // order. Evaluated against the LIVE field values so the hint clears as the
  // tech types, not after the save round-trip.
  const missingPartNumber = isUnorderableProductLine({ itemType: line.itemType, sku, partNumber, unitCost: cost });
  const partNumberHintId = `quote-line-partnumber-hint-${line.id}`;

  const unsaved = ([
    ['name', nameDirty, 'name', 'line.namePlaceholder'], ['desc', descDirty, 'desc', 'line.descriptionAria'],
    ['qty', qtyDirty, 'qty', 'line.quantityAria'], ['price', priceDirty, 'price', 'table.unitPrice'], ['cost', costDirty, 'cost', 'line.cost'],
    ['sku', skuDirty, 'sku', 'line.sku'], ['pn', partDirty, 'partnumber', 'line.partNumberAbbr'],
  ] as const).filter(([field, dirty]) => dirty && isHeld(field));
  const refusedField = unsaved.find(([field]) => isRefused(field));
  useUnsavedForm(
    unsaved.length > 0 || (isHeld('markup') && markupInput !== markupStr) || (imageUrlOpen && !imageBusy && hasText(imageUrlDraft)),
    refusedField && {
      name: lineFieldName(t, { name: name.trim() || line.name, description: line.description }, t(/* i18n-dynamic */ `quotes.editor.${refusedField[3]}`)),
      fieldId: `quote-line-${refusedField[2]}-${line.id}`,
    },
  );

  // Per-line internal-band disclosure: collapsed (summary-only) by default,
  // component-local, never persisted. An unsaved cost/SKU/PN edit (or an inline
  // cost error) pins the band open — a collapse request only takes effect once
  // the edit lands and the server prop resync clears the dirty flag, so unsaved
  // internal edits are never hidden mid-flight.
  const [internalOpen, setInternalOpen] = useState(false);
  const internalDirty = costDirty || skuDirty || partDirty;
  const internalExpanded = internalOpen || internalDirty || Boolean(fieldErrors.cost);

  // Reveal-on-demand (Task 3 UX pass): the rail's actionable "missing cost"
  // notice can target THIS line — scroll it into view, force the internal band
  // open, and focus the cost input. `rowRef` anchors the scroll; `costInputRef`
  // is the focus target.
  const rowRef = useRef<HTMLTableRowElement>(null);
  useEffect(() => {
    if (!revealRequest || revealRequest.lineId !== line.id) return;
    setInternalOpen(true);
    if (rowRef.current) scrollWithinNearest(rowRef.current, { block: 'center', behavior: 'smooth' });
    // The band can still be `inert` for one render right after setInternalOpen
    // (React hasn't committed yet) — retry across a few frames until the input
    // is actually reachable, the same idiom as GhostRow's post-save refocus
    // above. Checked via the DOM attribute directly rather than relying on
    // `inert`'s focus-blocking behavior, which jsdom doesn't implement.
    const tryFocus = (tries: number) => {
      const el = costInputRef.current;
      if (el && !el.closest('[inert]')) { el.focus(); return; }
      if (tries > 0) requestAnimationFrame(() => tryFocus(tries - 1));
    };
    requestAnimationFrame(() => tryFocus(10));
    // Only the reveal request identity should re-trigger this — line.id is
    // stable per row instance, and re-running on every internalOpen/dirty
    // change would fight the user's own toggle.
  }, [revealRequest?.nonce, revealRequest?.lineId, line.id]);

  // Report this row's effective values to the parent so the rail "Live totals"
  // recompute uses the same inputs. Emit null once nothing diverges, so the rail
  // reverts to the authoritative server figures; cleanup on unmount avoids a
  // phantom draft skewing the rail after a delete.
  const depositEligibleDirty = depositEligible !== (line.depositEligible ?? false);
  const diverged = totalDiverged || taxable !== line.taxable || rec !== line.recurrence || costDirty || depositEligibleDirty;
  useEffect(() => {
    onDraft(line.id, diverged
      ? { quantity: String(effQty), unitPrice: String(effPrice), unitCost: draftCost, taxable, customerVisible: line.customerVisible, recurrence: rec, depositEligible, itemType: line.itemType ?? null }
      : null);
  }, [onDraft, line.id, line.customerVisible, line.itemType, diverged, effQty, effPrice, draftCost, taxable, rec, depositEligible]);
  // Clear this row's draft when it unmounts (e.g. removed) so the rail doesn't
  // keep a phantom override.
  useEffect(() => () => onDraft(line.id, null), [onDraft, line.id]);

  const commitName = () => {
    const next = name.trim();
    nameEdited.current = false; // committing — let the server value re-adopt next
    if (next === (line.name ?? '')) { setName(line.name ?? ''); return; }
    // A line can't have both name and description blank (mirrors the API refine).
    if (!next && !(line.description ?? '').trim()) {
      handleActionError(new Error('empty line'), t('quotes.editor.errors.lineNeedsNameOrDescription'));
      setName(line.name ?? '');
      return;
    }
    void editTyped({ name: next || null }, 'name');
  };
  const commitDesc = () => {
    const next = desc.trim();
    descEdited.current = false; // committing — let the server value re-adopt next
    if (next === (line.description ?? '')) { setDesc(line.description ?? ''); return; }
    if (!next && !(line.name ?? '').trim()) {
      handleActionError(new Error('empty line'), t('quotes.editor.errors.lineNeedsNameOrDescription'));
      setDesc(line.description ?? '');
      return;
    }
    void editTyped({ description: next || null }, 'desc');
  };
  const commitQty = () => {
    const n = Number(qty);
    qtyEdited.current = false;
    if (n === Number(line.quantity)) { setQty(formatQuantity(line.quantity)); setFieldError('qty', null); return; } // unchanged — silent
    // A rejected entry stays in the field with an inline error under the row —
    // never a far-away toast plus a silent snap-back. The optimistic Total/rail
    // already fall back to the persisted value while the field holds an invalid
    // one (qtyValid), so nothing downstream computes from the bad input.
    if (!Number.isFinite(n) || n <= 0 || !Number.isInteger(n)) {
      setFieldError('qty', t('quotes.editor.errors.quantityWholeGreaterThanZero'));
      refuse('qty');
      return;
    }
    setFieldError('qty', null);
    void editTyped({ quantity: n }, 'qty');
  };
  const commitPrice = () => {
    const n = Number(price);
    priceEdited.current = false;
    if (n === Number(line.unitPrice)) { setPrice(line.unitPrice); setFieldError('price', null); return; } // unchanged — silent
    const zeroOrMore = t('quotes.editor.errors.unitPriceZeroOrMore');
    // An empty field is no price: Number('') is 0.
    const problem = price.trim() === '' ? zeroOrMore : moneyError(price, zeroOrMore, t('quotes.editor.errors.atMostTwoDecimals'));
    if (problem) {
      setFieldError('price', problem);
      refuse('price');
      return;
    }
    setFieldError('price', null);
    void editTyped({ unitPrice: n }, 'price');
  };
  const commitCost = () => {
    costEdited.current = false;
    if (cost.trim() === '') { setFieldError('cost', null); if (line.unitCost !== null) void editTyped({ unitCost: null }, 'cost'); return; }
    const n = Number(cost);
    const problem = moneyError(cost, t('quotes.editor.errors.costZeroOrMore'), t('quotes.editor.errors.atMostTwoDecimals'));
    if (problem) {
      setFieldError('cost', problem);
      refuse('cost');
      return;
    }
    setFieldError('cost', null);
    if (costDirty) void editTyped({ unitCost: n }, 'cost');
  };
  // "No cost" (Task B1): an explicit shortcut for labor/service lines that
  // genuinely have no cost basis — sets unitCost to a literal 0 through the
  // SAME commit path as typing "0" into the field, so it's excluded from
  // linesMissingCost exactly like any other cost-bearing line. Unchecking
  // reverts to empty/null (the same "unknown cost" state as clearing the
  // field by hand), which re-enters the missing-cost warning.
  const toggleNoCost = (checked: boolean) => {
    costEdited.current = false;
    setFieldError('cost', null);
    if (checked) {
      setCost('0');
      if (line.unitCost === null || Number(line.unitCost) !== 0) void editTyped({ unitCost: 0 }, 'cost');
    } else {
      setCost('');
      if (line.unitCost !== null) void editTyped({ unitCost: null }, 'cost');
    }
  };
  const commitSku = () => {
    skuEdited.current = false;
    const next = sku.trim();
    if (next !== (line.sku ?? '')) void editTyped({ sku: next || null }, 'sku');
  };
  const commitPartNumber = () => {
    partEdited.current = false;
    const next = partNumber.trim();
    if (next !== (line.partNumber ?? '')) void editTyped({ partNumber: next || null }, 'pn');
  };
  // Editing markup% commits a new unit price derived from cost: price = cost·(1+m).
  const onMarkupCommit = (raw: string) => {
    const m = Number(raw);
    // Need a cost base, and treat an emptied markup field as "leave price alone" —
    // Number('') is 0 (finite), which would otherwise rewrite unitPrice down to cost
    // (zero margin) just because the user cleared the field.
    if (cost.trim() === '' || !costValid || raw.trim() === '' || !Number.isFinite(m)) return;
    const nextPrice = priceFromMarkup(cost, m, currency);
    setPrice(nextPrice);
    priceEdited.current = false;
    setFieldError('price', null); // the refused price it stood under is gone
    if (Number(nextPrice) !== Number(line.unitPrice)) void editTyped({ unitPrice: Number(nextPrice) }, 'price');
  };

  return (
    <>
    <tr ref={rowRef} className={`group/row border-t align-top [&>td]:pt-4 ${dragging ? 'opacity-40' : ''}`} data-testid={`quote-line-${line.id}`}>
      {/* Column min-width (min-w-[8rem]) is declared on the cell so table
          auto-layout reserves the name column instead of squeezing it below the
          input's width (which used to overflow into the qty cell). Item is the
          lowest-priority column (#4668) — this floor must match the header
          th's in QuoteBlockCard.tsx, and stay well under the space available
          at 1280px with the left nav sidebar open, so Qty/Price/Total never
          get pushed into horizontal scroll to make room for it. On a phone
          the table scrolls anyway, and there the name gets enough to be read. */}
      <td className="min-w-[14rem] px-1.5 py-2 sm:min-w-[8rem]">
        <div className="flex min-w-0 items-start gap-2">
          {/* Bulk-select checkbox — leading, in the same quiet reveal grammar as
              the gutter grip: hidden at rest, shown on row hover/focus-within,
              and pinned visible once any selection is active (or this row is
              selected) so mid-selection the targets never vanish. It stays a
              real, focusable checkbox even while transparent, so keyboard users
              can Tab to it (focus reveals it via focus-within). */}
          {onToggleSelected && (
            // With a finger the whole height of the row beside the name takes the tap:
            // next to a 14px box it would open the keyboard of the name.
            <label className="pointer-events-none -mb-2 -ml-1.5 -mt-4 flex shrink-0 items-start self-stretch pl-1.5 pt-4 [@media(hover:none)]:pointer-events-auto [@media(hover:none)]:-mr-2 [@media(hover:none)]:w-9">
              <input
                type="checkbox"
                checked={selected ?? false}
                onChange={onToggleSelected}
                disabled={removeBusy}
                aria-label={t('quotes.editor.bulk.selectLineAria', { name: lineTitle(line) || t('quotes.editor.confirm.thisLine') })}
                data-testid={`quote-line-select-${line.id}`}
                className={`pointer-events-auto mt-2.5 h-3.5 w-3.5 shrink-0 accent-primary transition-opacity focus-visible:opacity-100 ${
                  selected || selectionActive ? 'opacity-100' : 'opacity-0 group-focus-within/row:opacity-100 group-hover/row:opacity-100 [@media(hover:none)]:opacity-100'
                }`}
              />
            </label>
          )}
          {line.imageId
            ? <LineImageThumb quoteId={quoteId} imageId={line.imageId} />
            : line.catalogItemId && <CatalogLineThumb catalogItemId={line.catalogItemId} />}
          <div className="w-full min-w-0 space-y-1">
            <input
              id={`quote-line-name-${line.id}`}
              type="text"
              value={name}
              aria-label={t('quotes.editor.line.nameAria')}
              placeholder={t('quotes.editor.line.namePlaceholder')}
              onChange={(e) => { setName(e.target.value); nameEdited.current = true; hold('name'); }}
              onBlur={commitName}
              disabled={fieldBusy('name')}
              // Exposes the full value on hover when it overflows the input's width —
              // harmless (native no-op tooltip) when the name already fits.
              title={name || undefined}
              aria-describedby={nameDirty ? unsavedHintId(line.id, 'name') : undefined}
              data-testid={`quote-line-name-${line.id}`}
              className={`h-9 w-full rounded-md border bg-transparent px-2 py-1 text-sm font-medium transition-colors focus:outline-hidden disabled:opacity-60 ${seamless(fieldRing(nameDirty, saved))}`}
            />
            <UnsavedFieldHint id={unsavedHintId(line.id, 'name')} show={nameDirty} />
            <DeviceSetEditorSummary line={line} quoteId={quoteId} editable onEdit={edit} />
          </div>
        </div>
      </td>
      <td className="px-1.5 py-2 text-right">
        {!line.contractLineType && <input
          id={`quote-line-qty-${line.id}`}
          type="number" min="1" step="1"
          value={qty}
          aria-label={t('quotes.editor.line.quantityForAria', { item: rowLabelItem })}
          onChange={(e) => { setQty(e.target.value); qtyEdited.current = true; hold('qty'); setFieldError('qty', null); }}
          onBlur={commitQty}
          disabled={fieldBusy('qty')}
          aria-invalid={fieldErrors.qty ? true : undefined}
          aria-describedby={describedByIds(fieldErrors.qty && `quote-line-qty-error-${line.id}`, qtyDirty && unsavedHintId(line.id, 'qty'))}
          data-testid={`quote-line-qty-${line.id}`}
          className={`h-9 w-14 rounded-md border bg-transparent px-2 text-right text-sm tabular-nums transition-colors focus:outline-hidden disabled:opacity-60 ${seamless(fieldRing(qtyDirty, saved), !!fieldErrors.qty)}`}
        />}
        {!line.contractLineType && <UnsavedFieldHint id={unsavedHintId(line.id, 'qty')} show={qtyDirty} />}
      </td>
      <td className="px-1.5 py-2 text-right">
        <input
          ref={priceInputRef}
          id={`quote-line-price-${line.id}`}
          type="text" inputMode="decimal"
          value={priceDisplay}
          aria-label={t('quotes.editor.line.unitPriceForAria', { item: rowLabelItem })}
          onFocus={enterPrice}
          onChange={(e) => { const typed = typedAmount(e); if (typed === null) return; setPrice(typed); priceEdited.current = true; hold('price'); setFieldError('price', null); }}
          onBlur={() => { leavePrice(); commitPrice(); }}
          disabled={fieldBusy('price')}
          aria-invalid={fieldErrors.price ? true : undefined}
          aria-describedby={describedByIds(fieldErrors.price && `quote-line-price-error-${line.id}`, priceDirty && unsavedHintId(line.id, 'price'))}
          data-testid={`quote-line-price-${line.id}`}
          style={{ width: growWidth(priceDisplay, 6, 18, MONEY_INPUT_PAD_X) }}
          className={`h-9 rounded-md border bg-transparent px-2 text-right text-sm tabular-nums transition-colors focus:outline-hidden disabled:opacity-60 ${seamless(fieldRing(priceDirty, saved), !!fieldErrors.price)}`}
        />
        <UnsavedFieldHint id={unsavedHintId(line.id, 'price')} show={priceDirty} />
        {/* Billing cadence belongs with the price ("$1,499.00 /mo"), so its
            select rides directly under the price input instead of claiming a
            table column of its own. */}
        <select
          value={rec}
          aria-label={t('quotes.editor.line.billingFrequencyAria')}
          onChange={(e) => {
            const next = e.target.value as QuoteLineRecurrence;
            if (line.contractLineType && next === 'one_time') return;
            setRec(next); // optimistic — revert if the save fails
            void edit({ recurrence: next }, 'rec').then((ok) => { if (!ok) setRec(line.recurrence); });
          }}
          disabled={fieldBusy('rec') || Boolean(line.contractLineType)}
          data-testid={`quote-line-recurrence-${line.id}`}
          className="ml-auto mt-1 block h-7 w-24 rounded-md border border-transparent bg-transparent py-0 pl-2 pr-6 text-xs text-muted-foreground transition-colors hover:border-border focus:border-border focus:outline-hidden disabled:opacity-60"
        >
          <option value="one_time">{t('quotes.editor.recurrence.one_time')}</option>
          <option value="monthly">{t('quotes.editor.recurrence.monthly')}</option>
          <option value="annual">{t('quotes.editor.recurrence.annual')}</option>
        </select>
      </td>
      <td className="whitespace-nowrap px-1.5 py-2 text-right tabular-nums">
        <span data-testid={`quote-line-total-${line.id}`} className={totalDiverged ? 'italic' : undefined}>{formatMoney(displayTotal, currency)}</span>
        {/* Cadence suffix only when the quote actually mixes cadences — on a
            uniform quote it's repetition (the recurrence select still shows it). */}
        {mixedCadence && rec !== 'one_time' && (
          <span className="text-xs text-muted-foreground">{rec === 'monthly' ? t('quotes.editor.units.perMonth') : t('quotes.editor.units.perYear')}</span>
        )}
        {totalDiverged && <div className="text-xs font-normal text-warning-ink" data-testid={`quote-line-total-unsaved-${line.id}`}>{t('billingUi.unsaved')}</div>}
        <div className="text-xs font-normal text-muted-foreground" data-testid={`quote-line-tax-${line.id}`}>
          {displayTax !== null
            ? t('quotes.editor.table.taxSuffix', { amount: formatMoney(displayTax, currency) })
            : taxable ? t('quotes.editor.table.taxable') : null}
        </div>
        <SrSaved show={saved} testId={`quote-line-saved-${line.id}`} />
      </td>
      <td className="whitespace-nowrap px-1.5 py-2 text-right">
        {/* Drag-to-reorder grip (writers, within this table only). Mouse/touch
            affordance — keyboard users reorder via the ⋯ menu's Move up/down,
            which the title spells out. Cross-block moves stay menu-only. */}
        {onDragStartRow && (
          <button
            type="button"
            draggable
            onDragStart={(e) => {
              e.dataTransfer.effectAllowed = 'move';
              e.dataTransfer.setData('text/plain', line.id);
              onDragStartRow();
            }}
            onDragEnd={() => onDragEndRow?.()}
            disabled={removeBusy}
            aria-label={t('quotes.editor.actions.dragLine')}
            title={t('quotes.editor.actions.dragLineTitle')}
            data-testid={`quote-line-drag-${line.id}`}
            className="mr-0.5 inline-flex h-7 w-7 cursor-grab items-center justify-center rounded align-middle text-muted-foreground hover:bg-muted focus:outline-hidden focus-visible:ring-2 focus-visible:ring-ring active:cursor-grabbing disabled:opacity-30"
          >
            <GripVertical className="h-4 w-4" aria-hidden />
          </button>
        )}
        {/* ALL row-level actions live behind one overflow menu, so tabbing
            through a line is data-entry only — one stop instead of four, and
            no destructive button sitting mid-path between the price fields and
            the description. Same menu grammar as the header kebab
            (useMenuKeyboard: focus-on-open + arrow cycling; Esc-to-trigger is
            the local document-level handler above). */}
        <div ref={moveMenuRef} className="inline-block align-middle">
          <button
            ref={moveTriggerRef}
            type="button"
            onClick={(e) => {
              if (movePos) { setMovePos(null); return; }
              const r = e.currentTarget.getBoundingClientRect();
              // Flip above the trigger near the viewport bottom so the menu
              // never extends off-screen (fixed positioning doesn't scroll).
              const flip = r.bottom + 280 > window.innerHeight;
              setMovePos({ top: flip ? r.top - 4 : r.bottom + 4, left: r.right, flip });
            }}
            disabled={removeBusy}
            aria-label={t('quotes.editor.actions.lineActions')}
            aria-haspopup="menu"
            aria-expanded={movePos !== null}
            data-testid={`quote-line-actions-${line.id}`}
            className="inline-flex h-7 w-7 items-center justify-center rounded text-muted-foreground hover:bg-muted focus:outline-hidden focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-30"
          >
            <MoreHorizontal className="h-4 w-4" aria-hidden />
          </button>
          {movePos && (
            <div
              role="menu"
              ref={moveListRef}
              onKeyDown={onMoveListKeyDown}
              aria-label={t('quotes.editor.actions.lineActions')}
              style={{ position: 'fixed', top: movePos.top, left: movePos.left, transform: movePos.flip ? 'translateX(-100%) translateY(-100%)' : 'translateX(-100%)' }}
              className="z-50 w-max min-w-40 max-w-[min(20rem,calc(100vw-1rem))] rounded-md border bg-card py-1 shadow-md"
              data-testid={`quote-line-actions-menu-${line.id}`}
            >
              <button
                type="button"
                role="menuitem"
                tabIndex={-1}
                disabled={isFirst}
                onClick={() => { setMovePos(null); moveTriggerRef.current?.focus(); onMove(line, 'up'); }}
                data-testid={`quote-line-move-up-${line.id}`}
                className="block w-full px-3 py-1.5 text-left text-sm hover:bg-muted focus:bg-muted focus:outline-hidden disabled:opacity-40"
              >
                {t('quotes.editor.actions.moveLineUp')}
              </button>
              <button
                type="button"
                role="menuitem"
                tabIndex={-1}
                disabled={isLast}
                onClick={() => { setMovePos(null); moveTriggerRef.current?.focus(); onMove(line, 'down'); }}
                data-testid={`quote-line-move-down-${line.id}`}
                className="block w-full px-3 py-1.5 text-left text-sm hover:bg-muted focus:bg-muted focus:outline-hidden disabled:opacity-40"
              >
                {t('quotes.editor.actions.moveLineDown')}
              </button>
              {moveTargets.length > 0 && !line.parentLineId && (
                <>
                  <p className="mt-1 border-t px-3 pb-0.5 pt-1.5 text-xs font-semibold uppercase tracking-wide text-muted-foreground">{t('quotes.editor.actions.moveTo')}</p>
                  {moveTargets.map((t) => (
                    <button
                      key={t.id}
                      type="button"
                      role="menuitem"
                      tabIndex={-1}
                      title={t.label}
                      onClick={() => { setMovePos(null); onMoveTo(line, t.id); }}
                      data-testid={`quote-line-move-to-${line.id}-${t.id}`}
                      className="block w-full truncate px-3 py-1.5 text-left text-sm hover:bg-muted focus:bg-muted focus:outline-hidden"
                    >
                      {t.label}
                    </button>
                  ))}
                </>
              )}
              <div className="mt-1 border-t pt-1">
                <button
                  type="button"
                  role="menuitem"
                  tabIndex={-1}
                  disabled={imageBusy || fieldBusy('image')}
                  onClick={() => { setMovePos(null); imageInputRef.current?.click(); }}
                  data-testid={`quote-line-image-attach-${line.id}`}
                  className="block w-full px-3 py-1.5 text-left text-sm hover:bg-muted focus:bg-muted focus:outline-hidden disabled:opacity-40"
                >
                  {line.imageId ? t('quotes.editor.actions.replaceImage') : t('quotes.editor.actions.addImage')}
                </button>
                <button
                  type="button"
                  role="menuitem"
                  tabIndex={-1}
                  disabled={imageBusy || fieldBusy('image')}
                  onClick={() => { setMovePos(null); setImageUrlOpen(true); }}
                  data-testid={`quote-line-image-url-toggle-${line.id}`}
                  className="block w-full px-3 py-1.5 text-left text-sm hover:bg-muted focus:bg-muted focus:outline-hidden disabled:opacity-40"
                >
                  {t('quotes.editor.actions.imageFromUrl')}
                </button>
                {line.imageId && (
                  <button
                    type="button"
                    role="menuitem"
                    tabIndex={-1}
                    disabled={imageBusy || fieldBusy('image')}
                    onClick={() => { setMovePos(null); void edit({ imageId: null }, 'image'); }}
                    data-testid={`quote-line-image-remove-${line.id}`}
                    className="block w-full px-3 py-1.5 text-left text-sm hover:bg-muted focus:bg-muted focus:outline-hidden disabled:opacity-40"
                  >
                    {t('quotes.editor.actions.removeImage')}
                  </button>
                )}
              </div>
              <div className="mt-1 border-t pt-1">
                <button
                  type="button"
                  role="menuitem"
                  tabIndex={-1}
                  onClick={() => { setMovePos(null); onRemove(line); }}
                  data-testid={`quote-line-remove-${line.id}`}
                  className="block w-full px-3 py-1.5 text-left text-sm text-destructive hover:bg-destructive/10 focus:bg-destructive/10 focus:outline-hidden"
                >
                  {t('quotes.editor.actions.removeLine')}
                </button>
              </div>
            </div>
          )}
        </div>
      </td>
    </tr>
    {/* Full-width description row, so writers get a roomy, expandable box instead
        of a cramped textarea squeezed into the narrow Description column. */}
    <tr className={`border-0 ${dragging ? 'opacity-40' : ''}`} data-testid={`quote-line-desc-row-${line.id}`}>
      <td colSpan={5} className="px-2 pb-2">
        {/* Inline errors for the row's qty/price inputs — rendered full-width
            directly under the row (the narrow cells above can't hold a message);
            the offending input carries aria-invalid + a destructive ring. */}
        <FieldRefusal id={`quote-line-qty-error-${line.id}`} text={fieldErrors.qty} className="mb-1" />
        <FieldRefusal id={`quote-line-price-error-${line.id}`} text={fieldErrors.price} className="mb-1" />
        {descOpen && (
          <>
            <textarea
              ref={descRef}
              id={`quote-line-desc-${line.id}`}
              value={desc}
              aria-label={t('quotes.editor.line.descriptionAria')}
              placeholder={t('quotes.editor.line.descriptionOptional')}
              onChange={(e) => { setDesc(e.target.value); descEdited.current = true; hold('desc'); }}
              onFocus={() => setDescFocused(true)}
              onBlur={() => { setDescFocused(false); commitDesc(); }}
              rows={2}
              autoFocus={!(line.description ?? '').trim()}
              disabled={fieldBusy('desc')}
              aria-describedby={descDirty ? unsavedHintId(line.id, 'desc') : undefined}
              data-testid={`quote-line-desc-${line.id}`}
              // resize-none: the effect above already keeps the box fit to its
              // content on every change/clamp-state flip, so the manual drag
              // handle is redundant chrome that only lets a user fight the
              // auto-fit (drag taller, then the next keystroke snaps it back).
              className={`min-h-9 w-full resize-none overflow-hidden rounded-md border bg-transparent px-2 py-1 text-sm text-muted-foreground transition-colors focus:outline-hidden disabled:opacity-60 ${seamless(fieldRing(descDirty, saved))}`}
            />
            <UnsavedFieldHint id={unsavedHintId(line.id, 'desc')} show={descDirty} />
            {/* Show more/less for a clamped long description. Focusing the
                textarea also expands it, so this is mainly the mouse/AT path. */}
            {descLong && (
              <button
                type="button"
                onClick={() => setDescShowAll((v) => !v)}
                aria-expanded={!descClamped}
                data-testid={`quote-line-desc-clamp-toggle-${line.id}`}
                className="mt-0.5 inline-flex items-center rounded text-xs font-medium text-muted-foreground hover:text-foreground focus:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
              >
                {descClamped ? t('quotes.editor.line.showMore') : t('quotes.editor.line.showLess')}
              </button>
            )}
          </>
        )}
        <div className="mt-1 flex flex-wrap items-center gap-2">
          {/* Taxable moved out of its own table column: it's an editing control,
              not a per-glance figure (the computed tax shows under the Total). */}
          <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
            <input
              type="checkbox"
              checked={taxable}
              onChange={(e) => {
                const next = e.target.checked;
                setTaxable(next); // optimistic — revert if the save fails
                void edit({ taxable: next }, 'taxable').then((ok) => { if (!ok) setTaxable(line.taxable); });
              }}
              disabled={fieldBusy('taxable')}
              data-testid={`quote-line-taxable-${line.id}`}
            />
            {t('quotes.editor.table.taxable')}
          </label>
          {/* Deposit-eligible toggle appears only when the quote's deposit is
              'selected_lines'. It's meaningful for one-time lines only (recurring
              lines never count toward a deposit), so it's hidden for recurring rows. */}
          {depositSelectMode && rec === 'one_time' && (
            <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
              <input
                type="checkbox"
                checked={depositEligible}
                onChange={(e) => {
                  const next = e.target.checked;
                  setDepositEligible(next); // optimistic — revert if the save fails
                  void edit({ depositEligible: next }, 'deposit').then((ok) => { if (!ok) setDepositEligible(line.depositEligible ?? false); });
                }}
                disabled={fieldBusy('deposit')}
                data-testid={`line-deposit-eligible-${line.id}`}
              />
              {t('quotes.editor.deposit.eligibleAria')}
            </label>
          )}
          {!descOpen && (
            <button
              type="button"
              onClick={() => setDescOpen(true)}
              data-testid={`quote-line-desc-open-${line.id}`}
              className="inline-flex h-8 items-center rounded-md border border-transparent px-2 text-xs font-medium text-muted-foreground hover:border-border hover:text-foreground"
            >
              <span aria-hidden="true">+</span>&nbsp;{t('quotes.editor.line.addDescription')}
            </button>
          )}
          {descOpen && (name.trim() || desc.trim()) && (
            <PolishButton
              disabled={fieldBusy('polish')}
              idSuffix={`quote-line-${line.id}`}
              compact
              label={t('quotes.editor.line.tidyWithAi')}
              icon={<Sparkles className="h-3 w-3" aria-hidden="true" />}
              getText={() => ({ name, description: desc })}
              onApply={(r) => {
                const patch: { name?: string | null; description?: string | null } = {};
                if (r.name !== null) { setName(r.name); nameEdited.current = false; patch.name = r.name || null; }
                if (r.description !== null) { setDesc(r.description); descEdited.current = false; patch.description = r.description || null; }
                if (Object.keys(patch).length) void editTyped(patch, 'polish', ['name' in patch ? 'name' : '', 'description' in patch ? 'desc' : ''].filter(Boolean));
              }}
            />
          )}
          {/* Per-line product image controls. The thumbnail itself renders next
              to the name; these manage it. Same 5MB/type limits as image blocks. */}
          <input
            ref={imageInputRef}
            type="file"
            accept="image/png,image/jpeg"
            className="hidden"
            data-testid={`quote-line-image-input-${line.id}`}
            onChange={(e) => {
              const f = e.target.files?.[0];
              e.target.value = ''; // allow re-picking the same file
              if (f) attachImage(f);
            }}
          />
          {/* Image actions live in the line's ⋯ menu (rare actions off the
              daily scan path); the busy spinner is the only inline trace. */}
          {imageBusy && (
            <span className="inline-flex h-8 items-center gap-1 px-2 text-xs text-muted-foreground" data-testid={`quote-line-image-busy-${line.id}`}>
              <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />
              {t('quotes.editor.actions.uploading')}
            </span>
          )}
          {/* URL disclosure: w-full forces it onto its own row under the parent's
              flex-wrap so the input has room. Server copies the bytes in
              (SSRF-guarded); Fetch is disabled until a URL is entered, matching
              the image block's submit gate. */}
          {imageUrlOpen && (
            <div className="flex w-full items-center gap-2">
              <input
                type="url"
                value={imageUrlDraft}
                onChange={(e) => setImageUrlDraft(e.target.value)}
                placeholder={t('quotes.editor.addSection.imageUrlPlaceholder')}
                disabled={imageBusy}
                aria-label={t('quotes.editor.line.imageUrlAria')}
                data-testid={`quote-line-image-url-input-${line.id}`}
                className="h-8 min-w-0 flex-1 rounded-md border bg-background px-2 text-xs focus:outline-hidden focus:ring-2 focus:ring-ring disabled:opacity-60"
              />
              <button
                type="button"
                onClick={attachImageFromUrl}
                disabled={imageBusy || fieldBusy('image') || !imageUrlDraft.trim()}
                data-testid={`quote-line-image-url-fetch-${line.id}`}
                className="inline-flex h-8 items-center rounded-md bg-primary px-2 text-xs font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
              >
                {t('quotes.editor.actions.fetch')}
              </button>
              <button
                type="button"
                onClick={() => { setImageUrlOpen(false); setImageUrlDraft(''); }}
                disabled={imageBusy}
                data-testid={`quote-line-image-url-cancel-${line.id}`}
                className="inline-flex h-8 items-center rounded-md border px-2 text-xs font-medium text-muted-foreground hover:bg-muted disabled:opacity-50"
              >
                {t('quotes.editor.actions.cancel')}
              </button>
            </div>
          )}
        </div>
      </td>
    </tr>
    {/* Internal-only cost/markup/profit band — never shown to the customer.
        Hidden entirely via the editor's "Show cost & margin" toggle; kept in
        the DOM (hidden) rather than unmounted so totals/draft wiring stays live.
        When shown, each line defaults to the compact summary; the full editing
        micro-form appears behind the per-line disclosure. */}
    <tr className={`border-0 ${showInternal ? '' : 'hidden'} ${dragging ? 'opacity-40' : ''}`} data-testid={`quote-line-internal-${line.id}`}>
      <td colSpan={5} className="px-2 pb-2">
        <div className="rounded-md bg-muted/40 px-2 py-1 text-xs text-foreground/70 dark:text-muted-foreground">
          {/* The toggle carries the disclaimer (full wording on the first row, the
              subtle "Internal" tag on the rest) so a writer scanning mid-table
              never mistakes the cost/markup band for customer-facing copy. The
              summary reflects LIVE field state, not just the persisted line. */}
          <InternalBandToggle
            lineId={line.id}
            isFirst={isFirst}
            expanded={internalExpanded}
            onToggle={() => setInternalOpen((v) => !v)}
            summary={
              <InternalBandSummary
                lineId={line.id}
                sku={sku.trim()}
                costStr={cost.trim() === '' ? t('quotes.editor.symbols.notAvailable') : formatMoney(cost, currency)}
                costMissing={costMissing}
                noCost={noCost}
                markupStr={markupStr === '' ? t('quotes.editor.symbols.notAvailable') : `${markupStr}${t('quotes.editor.symbols.percent')}`}
                profitStr={netCents === null ? t('quotes.editor.symbols.notAvailable') : formatMoney(fromCents(netCents), currency)}
              />
            }
          />
          <InternalBandCollapse expanded={internalExpanded} testId={`quote-line-internal-detail-${line.id}`}>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 pb-0.5 pt-1.5">
          <label className="flex items-center gap-1">{t('quotes.editor.line.sku')}
            <input
              id={`quote-line-sku-${line.id}`}
              type="text"
              value={sku}
              onChange={(e) => { setSku(e.target.value); skuEdited.current = true; hold('sku'); }}
              onBlur={commitSku}
              disabled={fieldBusy('sku')}
              title={t('quotes.editor.line.skuHelp')}
              aria-describedby={describedByIds(`quote-line-sku-help-${line.id}`, skuDirty && unsavedHintId(line.id, 'sku'))}
              data-testid={`quote-line-sku-${line.id}`}
              className={`h-6 w-28 rounded border bg-background px-1 text-foreground transition-colors ${fieldRing(skuDirty, saved)}`}
            />
            <span id={`quote-line-sku-help-${line.id}`} className="sr-only">{t('quotes.editor.line.skuHelp')}</span>
            <UnsavedFieldHint id={unsavedHintId(line.id, 'sku')} show={skuDirty} />
          </label>
          <label className="flex items-center gap-1">{t('quotes.editor.line.partNumberAbbr')}
            <input
              id={`quote-line-partnumber-${line.id}`}
              type="text"
              value={partNumber}
              onChange={(e) => { setPartNumber(e.target.value); partEdited.current = true; hold('pn'); }}
              onBlur={commitPartNumber}
              disabled={fieldBusy('pn')}
              title={t('quotes.editor.line.partNumberHelp')}
              aria-describedby={describedByIds(
                `quote-line-partnumber-help-${line.id}`,
                missingPartNumber && partNumberHintId,
                partDirty && unsavedHintId(line.id, 'pn'),
              )}
              data-testid={`quote-line-partnumber-${line.id}`}
              className={`h-6 w-28 rounded border bg-background px-1 text-foreground transition-colors ${fieldRing(partDirty, saved)}`}
            />
            <span id={`quote-line-partnumber-help-${line.id}`} className="sr-only">{t('quotes.editor.line.partNumberHelp')}</span>
            <UnsavedFieldHint id={unsavedHintId(line.id, 'pn')} show={partDirty} />
          </label>
          <label className="flex items-center gap-1">{t('quotes.editor.line.cost')}
            <input
              ref={costInputRef}
              id={`quote-line-cost-${line.id}`}
              type="text" inputMode="decimal"
              value={costDisplay}
              onFocus={enterCost}
              onChange={(e) => { const typed = typedAmount(e); if (typed === null) return; setCost(typed); costEdited.current = true; hold('cost'); setFieldError('cost', null); }}
              onBlur={() => { leaveCost(); commitCost(); }}
              disabled={fieldBusy('cost')}
              aria-invalid={fieldErrors.cost ? true : undefined}
              aria-describedby={describedByIds(
                fieldErrors.cost && `quote-line-cost-error-${line.id}`,
                costDirty && unsavedHintId(line.id, 'cost'),
              )}
              data-testid={`quote-line-cost-${line.id}`}
              style={{ width: growWidth(costDisplay, 4, 18, BAND_INPUT_PAD_X) }}
              // Priority: validation error (destructive) > unsaved edit (amber
              // dirty border) > a genuinely missing cost (warning tint —
              // "distinct from the amber dirty border" treatment, using the same
              // warning token family at lower opacity so it reads as related but
              // not identical) > saved flash / rest.
              // The transition names both channels because this field is the one
              // place they mix: the error branch is a ring (box-shadow) while
              // every other branch is border-color.
              className={`h-6 rounded border bg-background px-1 text-right tabular-nums text-foreground transition-[border-color,box-shadow] ${
                fieldErrors.cost
                  ? 'border-destructive ring-1 ring-destructive'
                  : costDirty
                    ? fieldRing(costDirty, saved)
                    : costMissing
                      ? 'border-warning/50'
                      : fieldRing(false, saved)
              }`}
            />
            <UnsavedFieldHint id={unsavedHintId(line.id, 'cost')} show={costDirty} />
          </label>
          {/* Explicit "no cost" shortcut (Task B1) — for labor/service lines
              that deliberately have no cost. Checked whenever the cost is a
              literal 0 (not just falls to 0 while typing); toggling off
              reverts to empty/unknown, same as clearing the field by hand. */}
          <label className="flex items-center gap-1 text-muted-foreground" title={t('quotes.editor.line.noCostHelp')}>
            <input
              type="checkbox"
              checked={noCost}
              onChange={(e) => toggleNoCost(e.target.checked)}
              disabled={fieldBusy('cost')}
              data-testid={`quote-line-nocost-${line.id}`}
            />
            {t('quotes.editor.line.noCost')}
          </label>
          <label className="flex items-center gap-1">{t('quotes.editor.line.markup')}
            <input
              type="text" inputMode="decimal"
              value={markupInput}
              onFocus={() => { markupFocused.current = true; }}
              onChange={(e) => { setMarkupInput(filterPercentChars(e.target.value)); hold('markup'); }}
              onBlur={(e) => { markupFocused.current = false; release('markup'); onMarkupCommit(e.target.value); }}
              disabled={fieldBusy('price') || cost.trim() === ''}
              // Tell keyboard/SR users WHY the field is disabled — sighted users can
              // see the empty cost field, AT users can't.
              title={cost.trim() === '' ? t('quotes.editor.line.enterCostFirstMarkup') : undefined}
              aria-describedby={cost.trim() === '' ? `quote-line-markup-hint-${line.id}` : undefined}
              data-testid={`quote-line-markup-${line.id}`}
              style={{ width: growWidth(markupInput, 3, 8, BAND_INPUT_PAD_X) }}
              className="h-6 rounded border bg-background px-1 text-right tabular-nums text-foreground disabled:opacity-60"
            />{t('quotes.editor.symbols.percent')}
            {cost.trim() === '' && <span id={`quote-line-markup-hint-${line.id}`} className="sr-only">{t('quotes.editor.line.enterCostFirstMarkupSentence')}</span>}
          </label>
          <span className="ml-auto">{t('quotes.editor.line.profit')}{' '}
            <span className="font-medium tabular-nums text-foreground" data-testid={`quote-line-net-${line.id}`}>
              {netCents === null ? t('quotes.editor.symbols.notAvailable') : formatMoney(fromCents(netCents), currency)}
            </span>
          </span>
          </div>
          <FieldRefusal id={`quote-line-cost-error-${line.id}`} text={fieldErrors.cost} className="pb-1 font-normal normal-case tracking-normal" />
          </InternalBandCollapse>
          {/* Outside the collapse so it shows on the summary too — a line that
              won't reach the parts order shouldn't need a click to find out. */}
          {missingPartNumber && (
            <p id={partNumberHintId} className="flex items-center gap-1 pt-1 text-warning-foreground dark:text-warning" data-testid={partNumberHintId}>
              <AlertTriangle className="h-3 w-3 shrink-0" aria-hidden="true" />
              {t('quotes.editor.line.partNumberRequiredHint')}
            </p>
          )}
        </div>
      </td>
    </tr>
    </>
  );
}

// Small product thumbnail for a catalog-sourced quote line. GET /catalog/:id/image
// needs the Bearer header (a bare <img src> would 401), and 404s when the item has
// no image — so we fetchWithAuth → blob → object URL and render nothing on miss.
export function CatalogLineThumb({ catalogItemId }: { catalogItemId: string }) {
  const [url, setUrl] = useState<string>();
  useEffect(() => {
    let objectUrl: string | undefined;
    let cancelled = false;
    void (async () => {
      try {
        const res = await fetchWithAuth(catalogItemImagePath(catalogItemId));
        if (!res.ok) return; // 404 = no image; render nothing
        const blob = await res.blob();
        if (cancelled) return;
        objectUrl = window.URL.createObjectURL(blob);
        setUrl(objectUrl);
      } catch {
        // no image / load failure — render nothing
      }
    })();
    return () => { cancelled = true; if (objectUrl) window.URL.revokeObjectURL(objectUrl); };
  }, [catalogItemId]);

  if (!url) return null;
  return <img src={url} alt="" className="h-10 w-10 shrink-0 rounded border object-contain" data-testid="quote-line-thumb" />;
}

// Per-line uploaded image thumbnail (GET /quotes/:id/images/:imageId needs the
// Bearer header — same contract as CatalogLineThumb: render nothing on miss).
export function LineImageThumb({ quoteId, imageId }: { quoteId: string; imageId: string }) {
  const { url } = useAuthedImage(quoteImageUrl(quoteId, imageId));
  if (!url) return null;
  return <img src={url} alt="" className="h-10 w-10 shrink-0 rounded border object-contain" data-testid="quote-line-image-thumb" />;
}
