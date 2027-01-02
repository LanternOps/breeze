/**
 * #8606 (feature #8601 W05): "Refresh from time entries" for an unissued draft.
 *
 * A draft's time_entry lines are snapshots taken at assembly. When a technician
 * later edits the source entry (its note, its start time, its approval), the
 * draft goes stale. This module decides, for ONE line and its source entry,
 * what a refresh may change. It is pure: the transactional caller
 * (`refreshDraftTimeLines` in invoiceService.ts) reads the rows under the
 * invoice lock and applies `set`.
 *
 * What a refresh may change: `description` (unless the line was hand-edited,
 * `description_edited`), `work_date`, `worked_minutes`, `is_unapproved_time`.
 * What it never changes: `quantity`, `unit_price`, `line_total`, the line
 * set itself (it never adds or removes a line), or anything on an issued
 * invoice. When the entry's billed duration no longer matches the line's
 * quantity, the line is reported `quantityDrifted` and left entirely alone, so
 * the totals the operator already reviewed cannot move under them.
 *
 * Every value is derived through the SAME helper assembly uses
 * (`timeEntryToLineSpec`), so a refreshed line is byte-identical to what a
 * fresh assembly of the entry would write for those fields, including the
 * partner-local `work_date` (`toPartnerLocalDate`).
 */
import type { BillingStatus } from '@breeze/shared';
import { ticketPartToLineSpec, timeEntryToLineSpec } from './invoiceAssembly';
import { computeLineTotal } from './invoiceMath';

/** The invoice_lines columns a refresh reads. */
export interface RefreshLine {
  id: string;
  sourceId: string | null;
  description: string | null;
  descriptionEdited: boolean;
  quantity: string;
  workDate: string | null;
  workedMinutes: number | null;
  isUnapprovedTime: boolean;
}

/** The time_entries columns a refresh reads. */
export interface RefreshEntry {
  id: string;
  orgId: string | null;
  ticketId: string | null;
  description: string | null;
  durationMinutes: number | null;
  billableMinutes: number | null;
  hourlyRate: string | null;
  isApproved: boolean;
  isBillable: boolean;
  billingStatus: BillingStatus;
  currencyCode: string | null;
  startedAt: Date | null;
  endedAt: Date | null;
}

export interface RefreshContext {
  orgId: string;
  /** The draft's stamped currency. */
  currencyCode: string;
  /** The invoice partner's zone, for `work_date` (same as assembly). */
  timeZone: string;
  /** True when a block of hours will bill this entry at its period close. */
  isHeld: (endedAt: Date) => boolean;
}

/**
 * Why a line was left alone.
 * - `source_missing`: the entry was deleted (or the line has no source id).
 * - `billed_elsewhere`: the entry is `billed`. Drafts never flip
 *   billing_status (only issueInvoice does), so a billed entry was billed by
 *   ANOTHER invoice; this draft will fail SOURCE_ALREADY_BILLED at issue.
 * - `contract` / `no_charge`: the entry is now covered or comped.
 * - `awaiting_approval`: the entry is held until the customer approves it.
 * - `held_for_hour_block`: a block of hours will bill it at period close.
 * - `other_org`, `not_billable`, `not_ended`, `currency_mismatch`,
 *   `missing_rate`: the entry would no longer be gathered by assembly.
 */
export type RefreshSkipReason =
  | 'source_missing' | 'billed_elsewhere' | 'contract' | 'no_charge' | 'awaiting_approval' | 'held_for_hour_block'
  | 'other_org' | 'not_billable' | 'not_ended' | 'currency_mismatch' | 'missing_rate';

export type RefreshableField = 'description' | 'workDate' | 'workedMinutes' | 'isUnapprovedTime';

export type TimeLineRefreshOutcome =
  | { lineId: string; status: 'refreshed'; changed: RefreshableField[] }
  | { lineId: string; status: 'unchanged' }
  | { lineId: string; status: 'skipped'; reason: RefreshSkipReason }
  | { lineId: string; status: 'quantityDrifted'; lineQuantity: string; entryQuantity: string };

export type TimeLineRefreshSet = Partial<{
  description: string; workDate: string | null; workedMinutes: number | null; isUnapprovedTime: boolean;
}>;

export interface TimeLineRefreshPlan {
  outcome: TimeLineRefreshOutcome;
  /** Columns to write; undefined when nothing may or need change. */
  set?: TimeLineRefreshSet;
}

function skip(lineId: string, reason: RefreshSkipReason): TimeLineRefreshPlan {
  return { outcome: { lineId, status: 'skipped', reason } };
}

/** Only `not_billed` is refreshable (the only state assembly gathers). Every
 *  other status maps to its own reason; the default keeps a future enum value
 *  from slipping through as refreshable. */
function statusSkipReason(status: BillingStatus): RefreshSkipReason | null {
  switch (status) {
    case 'not_billed': return null;
    case 'billed': return 'billed_elsewhere';
    case 'contract': return 'contract';
    case 'no_charge': return 'no_charge';
    case 'awaiting_approval': return 'awaiting_approval';
    default: return 'not_billable';
  }
}

function skipReason(entry: RefreshEntry, ctx: RefreshContext): RefreshSkipReason | null {
  const byStatus = statusSkipReason(entry.billingStatus);
  if (byStatus) return byStatus;
  if (entry.orgId !== ctx.orgId) return 'other_org';
  if (!entry.isBillable) return 'not_billable';
  if (entry.endedAt === null) return 'not_ended';
  if (ctx.isHeld(entry.endedAt)) return 'held_for_hour_block';
  if (entry.currencyCode !== ctx.currencyCode) return 'currency_mismatch';
  if (entry.hourlyRate == null) return 'missing_rate';
  return null;
}

export function planTimeLineRefresh(
  line: RefreshLine, entry: RefreshEntry | undefined, ctx: RefreshContext,
): TimeLineRefreshPlan {
  if (!line.sourceId || !entry || entry.id !== line.sourceId) return skip(line.id, 'source_missing');
  const reason = skipReason(entry, ctx);
  if (reason) return skip(line.id, reason);

  const spec = timeEntryToLineSpec(entry, ctx.currencyCode, ctx.timeZone);
  if (spec.quantity !== line.quantity) {
    return { outcome: { lineId: line.id, status: 'quantityDrifted', lineQuantity: line.quantity, entryQuantity: spec.quantity } };
  }

  const set: TimeLineRefreshSet = {};
  const changed: RefreshableField[] = [];
  if (!line.descriptionEdited && spec.description !== line.description) {
    set.description = spec.description; changed.push('description');
  }
  if (spec.workDate !== line.workDate) { set.workDate = spec.workDate; changed.push('workDate'); }
  if (spec.workedMinutes !== line.workedMinutes) { set.workedMinutes = spec.workedMinutes; changed.push('workedMinutes'); }
  if (spec.isUnapprovedTime !== line.isUnapprovedTime) { set.isUnapprovedTime = spec.isUnapprovedTime; changed.push('isUnapprovedTime'); }

  if (changed.length === 0) return { outcome: { lineId: line.id, status: 'unchanged' } };
  return { outcome: { lineId: line.id, status: 'refreshed', changed }, set };
}

/** A customer-visible time line whose entry now bills other hours (#15335). */
export interface InvoiceTimeChange {
  lineId: string;
  timeEntryId: string;
  description: string | null;
  workDate: string | null;
  /** What the invoice bills today. */
  lineQuantity: string;
  lineTotal: string;
  /** What the timesheet says, at the price of the line. */
  entryQuantity: string;
  entryTotal: string;
}

/**
 * The lines to ask about before a draft is issued: the refresh's own
 * `quantityDrifted` verdict. A line whose quantity was changed by hand is among
 * them, because the invoice does not record who changed it.
 */
export function invoiceTimeChanges(
  lines: ReadonlyArray<RefreshLine & { unitPrice: string; lineTotal: string; customerVisible: boolean }>,
  entries: ReadonlyMap<string, RefreshEntry>, ctx: RefreshContext,
): InvoiceTimeChange[] {
  return lines.flatMap((line) => {
    if (!line.customerVisible) return [];
    const entry = line.sourceId ? entries.get(line.sourceId) : undefined;
    const { outcome } = planTimeLineRefresh(line, entry, ctx);
    if (outcome.status !== 'quantityDrifted') return [];
    return [{
      lineId: line.id, timeEntryId: entry!.id, description: line.description, workDate: line.workDate,
      lineQuantity: outcome.lineQuantity, lineTotal: line.lineTotal,
      entryQuantity: outcome.entryQuantity, entryTotal: computeLineTotal(outcome.entryQuantity, line.unitPrice, ctx.currencyCode),
    }];
  });
}

/** A difference as a person was shown it: the hours and the amounts on both sides. */
export type ShownTimeChange = Pick<InvoiceTimeChange, 'lineId' | 'lineQuantity' | 'lineTotal' | 'entryQuantity' | 'entryTotal'>;

/** Does this difference still have the hours and amounts that were shown? Only what the caller names is compared. */
export const asShown = (change: InvoiceTimeChange, shown: Partial<ShownTimeChange>): boolean =>
  (['lineQuantity', 'lineTotal', 'entryQuantity', 'entryTotal'] as const)
    .every((field) => shown[field] === undefined || Number(shown[field]) === Number(change[field]));

/**
 * Are the differences exactly the ones that were shown? One that is gone counts
 * too: the draft may bill other hours now than those the person chose to keep.
 */
export const sameTimeChanges = (changes: readonly InvoiceTimeChange[], shown: readonly ShownTimeChange[]): boolean =>
  changes.length === shown.length
  && changes.every((change) => shown.some((line) => line.lineId === change.lineId && asShown(change, line)));

/** The ticket_parts columns that the comparison reads. */
export interface RefreshPart {
  id: string;
  orgId: string;
  ticketId: string | null;
  catalogItemId: string | null;
  description: string;
  quantity: string;
  unitPrice: string;
  costBasis: string | null;
  isBillable: boolean;
  billingStatus: BillingStatus;
  currencyCode: string | null;
}

/** An invoice line that bills a time entry or a part, as the comparison reads it. */
export interface SourceLine {
  id: string;
  sourceType: string;
  sourceId: string | null;
  description: string | null;
  quantity: string;
  unitPrice: string;
  lineTotal: string;
  workDate: string | null;
  customerVisible: boolean;
}

/**
 * - `changed`: the hours, the quantity or the price are others now.
 * - `not_billable`: the work was written off, or a contract covers it.
 * - `no_rate`: the entry is billable and has no rate any more.
 * - `gone`: the entry or part was deleted, or belongs to another customer.
 */
export type SourceChangeKind = 'changed' | 'not_billable' | 'no_rate' | 'gone';

/** A line of a draft whose time entry or part says something else now. */
export interface InvoiceSourceChange {
  lineId: string;
  sourceType: 'time_entry' | 'part';
  kind: SourceChangeKind;
  /** False when issuing would refuse the line as it is: it can only come off. */
  keepable: boolean;
  description: string | null;
  workDate: string | null;
  /** What the invoice bills today. */
  lineQuantity: string;
  lineUnitPrice: string;
  lineTotal: string;
  /** What the timesheet or the part says. All three null: taking it over removes the line. */
  sourceQuantity: string | null;
  sourceUnitPrice: string | null;
  sourceTotal: string | null;
}

type SourceVerdict =
  | { kind: 'changed'; quantity: string; unitPrice: string; lineTotal: string }
  | { kind: Exclude<SourceChangeKind, 'changed'>; keepable: boolean };

/**
 * What one source says about its line; null when there is nothing to ask. A
 * source that waits for an approval, was billed by another invoice, still runs
 * or has another currency is not asked about: issuing refuses it with words of
 * its own. Work held for a block of hours is refused there too.
 */
function sourceVerdict(
  line: SourceLine, source: RefreshEntry | RefreshPart | undefined, ctx: { orgId: string; currencyCode: string },
): SourceVerdict | null {
  if (!source || source.orgId !== ctx.orgId) return { kind: 'gone', keepable: false };
  if (source.billingStatus === 'contract' || source.billingStatus === 'no_charge') return { kind: 'not_billable', keepable: false };
  if (source.billingStatus !== 'not_billed') return null;
  if (!source.isBillable) return { kind: 'not_billable', keepable: true };
  if (source.currencyCode !== ctx.currencyCode) return null;
  let spec: { quantity: string; unitPrice: string; lineTotal: string };
  if ('unitPrice' in source) {
    spec = ticketPartToLineSpec(source, ctx.currencyCode);
  } else {
    if (source.endedAt === null) return null;
    if (source.hourlyRate == null) return { kind: 'no_rate', keepable: true };
    spec = timeEntryToLineSpec(source, ctx.currencyCode);
  }
  if (Number(spec.quantity) === Number(line.quantity) && Number(spec.unitPrice) === Number(line.unitPrice)) return null;
  return { kind: 'changed', quantity: spec.quantity, unitPrice: spec.unitPrice, lineTotal: spec.lineTotal };
}

/**
 * The lines to ask about before a draft is issued, in the order of `lines`:
 * every customer-visible one that bills something else than its source says,
 * and the hidden ones that issuing would refuse. A quantity or price that was
 * typed on the invoice is among them, because the invoice does not record who
 * changed it.
 */
export function invoiceSourceChanges(
  lines: readonly SourceLine[],
  sources: { entries: ReadonlyMap<string, RefreshEntry>; parts: ReadonlyMap<string, RefreshPart> },
  ctx: { orgId: string; currencyCode: string },
): InvoiceSourceChange[] {
  return lines.flatMap((line): InvoiceSourceChange[] => {
    const { sourceType } = line;
    if (sourceType !== 'time_entry' && sourceType !== 'part') return [];
    // Issuing looks for the source of such a line only when it names one.
    if (!line.sourceId) return [];
    const verdict = sourceVerdict(line, (sourceType === 'part' ? sources.parts : sources.entries).get(line.sourceId), ctx);
    if (!verdict) return [];
    const keepable = verdict.kind === 'changed' || verdict.keepable;
    if (!line.customerVisible && keepable) return [];
    const taken = verdict.kind === 'changed' ? verdict : null;
    return [{
      lineId: line.id, sourceType, kind: verdict.kind, keepable, description: line.description, workDate: line.workDate,
      lineQuantity: line.quantity, lineUnitPrice: line.unitPrice, lineTotal: line.lineTotal,
      sourceQuantity: taken?.quantity ?? null, sourceUnitPrice: taken?.unitPrice ?? null, sourceTotal: taken?.lineTotal ?? null,
    }];
  });
}

const SHOWN_AMOUNTS = ['lineQuantity', 'lineUnitPrice', 'lineTotal', 'sourceQuantity', 'sourceUnitPrice', 'sourceTotal'] as const;
/** A change as a person was shown it. */
export type ShownSourceChange = Pick<InvoiceSourceChange, 'lineId' | 'kind' | (typeof SHOWN_AMOUNTS)[number]>;
/** What a person answered: lines that stay as they are, and lines that took over what their source says. */
export interface SourceChangesAnswer { kept: readonly ShownSourceChange[]; taken: readonly ShownSourceChange[] }

const sameAmount = (a: string | null, b: string | null): boolean => (a === null || b === null ? a === b : Number(a) === Number(b));

/** Is this change still exactly what was shown? */
export const sameSourceChange = (change: InvoiceSourceChange, shown: ShownSourceChange): boolean =>
  change.lineId === shown.lineId && change.kind === shown.kind && SHOWN_AMOUNTS.every((field) => sameAmount(change[field], shown[field]));

/** Are the changes exactly the ones that were shown, none more and none fewer? */
export const sameSourceChanges = (changes: readonly InvoiceSourceChange[], shown: readonly ShownSourceChange[]): boolean =>
  changes.length === shown.length && changes.every((change) => shown.some((s) => sameSourceChange(change, s)));

/** Does the draft bill what the person took over: each line at the amounts that were shown, or not at all? */
export const tookOverAsShown = (
  lines: ReadonlyArray<Pick<SourceLine, 'id' | 'quantity' | 'unitPrice' | 'lineTotal'>>, taken: readonly ShownSourceChange[],
): boolean => taken.every((shown) => {
  const line = lines.find((l) => l.id === shown.lineId);
  if (!line) return shown.sourceTotal === null;
  return sameAmount(line.quantity, shown.sourceQuantity) && sameAmount(line.unitPrice, shown.sourceUnitPrice) && sameAmount(line.lineTotal, shown.sourceTotal);
});

export interface TimeLineRefreshSummary { refreshed: number; unchanged: number; skipped: number; quantityDrifted: number }

export function summarizeRefresh(outcomes: readonly TimeLineRefreshOutcome[]): TimeLineRefreshSummary {
  const s: TimeLineRefreshSummary = { refreshed: 0, unchanged: 0, skipped: 0, quantityDrifted: 0 };
  for (const o of outcomes) s[o.status] += 1;
  return s;
}
