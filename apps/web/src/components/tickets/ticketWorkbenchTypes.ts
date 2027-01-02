import type { useTranslation } from 'react-i18next';
import type { LeftOutWork } from '../../lib/api/invoices';
import type { TicketConfig } from '../../lib/ticketConfigApi';
import type { TicketPriority, TicketStatus } from './ticketConfig';
import type { TicketReplyClass, TicketReplyHoldCode } from '@breeze/shared';

export type TFunction = ReturnType<typeof useTranslation>['t'];

/** Mirrors the API's BlockedCurrencySummary (invoiceService.ts, #3776). */
export interface BlockedCurrencyGroup { currencyCode: string; count: number; amount: string }
/** Mirrors MissingRateEntry (invoiceService.ts, #3776 review #1): a billable time
 *  entry with no hourly rate. Never billed at zero — set a rate and assemble again. */
export interface MissingRateEntry { timeEntryId: string; ticketId: string | null; description: string; hours: string;
  /** The timesheet day (`YYYY-MM-DD`) and technician of the entry; absent on an older API. */
  day?: string; technicianId?: string;
  /** Absent on an older API. */
  isApproved?: boolean; technicianName?: string }
/** POST /tickets/:id/invoice success body. `blockedByCurrency` / `missingRate`
 *  are non-empty on a PARTIAL success: the draft exists but those rows were
 *  left out of it (review #3). */
export interface AssembleInvoiceResponse {
  data: { invoice: { id: string }; blockedByCurrency?: BlockedCurrencyGroup[]; missingRate?: MissingRateEntry[]; heldForHourBlock?: { count: number; hours: number };
    /** Absent on an older API. */
    leftOut?: LeftOutWork };
}
/** Mirrors MoveCurrencyGuardDetails (ticketMoveCurrencyGuard.ts, #3776). */
export interface MoveBlockedDetails {
  sourceCurrency: string;
  targetCurrency: string;
  unbilledTimeEntries: number;
  unbilledParts: number;
  /** Real per-snapshot groups (rows whose currency ≠ target); optional for older API builds. */
  blockedByCurrency?: Array<{ currencyCode: string; timeEntries: number; parts: number }>;
}

export type TicketTriageSuggestion = {
  modelVersion: string;
  confidence: number;
  priority: TicketPriority | null;
  categoryId: string | null;
  categoryName: string | null;
  reasons: string[];
};

// P2-4 (#4191), Task 11 — mirrors ActiveTicketDraftRow (ticketService.ts).
export type TicketAiDraft = {
  id: string;
  kind: 'reply' | 'resolution_note';
  content: string;
  /** W07: the saved edit, if any. A pending AI reply offer pins `editedBody ?? content`. */
  editedBody?: string | null;
  createdAt: string;
  runId: string | null;
  /** W01 (#12384): set on a reply draft written after W01; null otherwise. */
  replyClass?: TicketReplyClass | null;
  /** W07: how a reply draft is sent (review mode offers "Send as AI assistant"). */
  replyState?: TicketReplyState;
};

/** The text a draft card shows and sends: the saved edit, else the original. */
export function draftDisplayText(draft: Pick<TicketAiDraft, 'content' | 'editedBody'>): string {
  return draft.editedBody ?? draft.content;
}

export type TicketReplyState = {
  mode: 'draft' | 'review';
  offeredIntentId: string | null;
  viewerApprovalRequestId: string | null;
  canSendAsAi: boolean;
  /** #13580: where the AI reply offer stands, so a reload can tell "approved,
   *  waiting to send" and "sent" apart from "this viewer may not approve"
   *  (all three have canSendAsAi false). Null when not offered or spent. */
  approvalStatus?: 'awaiting_decision' | 'approved_pending_send' | 'sent' | null;
  recipient: string | null;
  disclosureLine: string | null;
  lastHold: TicketReplyHoldCode | null;
};

export type UserOption = { id: string; name: string | null; email: string; status?: string };

/** The people a ticket can be given to: those who can sign in, not the invited or disabled. */
export const assignableUsers = <U extends { status?: string }>(users: readonly U[]): U[] =>
  users.filter((u) => u.status === undefined || u.status === 'active');
export type OrgOption = { id: string; name: string; currencyCode?: string };

export const STATUS_OPTIONS: TicketStatus[] = ['new', 'open', 'pending', 'on_hold', 'resolved', 'closed'];
export const PRIORITY_OPTIONS: TicketPriority[] = ['urgent', 'high', 'normal', 'low'];

export function translatedPriorityLabel(config: TicketConfig | null, priority: TicketPriority, t: TFunction): string {
  return config?.priorities[priority]?.label ?? t(/* i18n-dynamic */ `tickets:ticketWorkbench.priority.${priority}`);
}
