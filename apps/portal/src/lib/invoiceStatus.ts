import type { InvoiceStatus } from '@/lib/api';
import type { MarkTone } from '@/components/portal/ui';

// Customer-facing invoice status display, shared by InvoiceList and
// InvoiceDetailView (previously duplicated in both). Keyed by the SSOT
// InvoiceStatus (@breeze/shared) so an added status fails to compile here.
export const STATUS_LABELS: Record<InvoiceStatus, string> = {
  draft: 'Draft',
  sent: 'Sent',
  partially_paid: 'Partially paid',
  overdue: 'Overdue',
  paid: 'Paid',
  void: 'Void',
  refunded: 'Refunded',
};

// Keyed by the SSOT InvoiceStatus (not a switch/default) so adding a status is a
// compile error here rather than silently falling through to neutral.
//
// Amber is reserved for states the customer should actually act on (overdue,
// partially paid). 'sent' is informational: a freshly issued invoice that isn't
// due for another 30 days must not read as a warning to the person who owes it.
// The list renders the tone as a StatusMark dot; documents keep a stamped chip
// (markChipClass) — same tone, two presentations.
const STATUS_TONES: Record<InvoiceStatus, MarkTone> = {
  draft: 'neutral',
  sent: 'primary',
  partially_paid: 'warning',
  overdue: 'destructive',
  paid: 'success',
  void: 'neutral',
  refunded: 'neutral',
};

export function statusTone(status: InvoiceStatus): MarkTone {
  return STATUS_TONES[status];
}

/** Statuses in which the customer owes the balance. A draft was never sent; a void or refunded invoice asks for nothing. */
const OWED: Record<InvoiceStatus, boolean> = {
  draft: false,
  sent: true,
  partially_paid: true,
  overdue: true,
  paid: false,
  void: false,
  refunded: false,
};

/** What the customer still owes on an invoice. A void invoice keeps its balance in the data; nobody owes it. */
export function amountOwed(invoice: { status: InvoiceStatus; balance: string }): number {
  return OWED[invoice.status] ? Number(invoice.balance) || 0 : 0;
}

/** The invoice was withdrawn or never sent: it has no balance, open or settled. */
export function hasNoBalance(status: InvoiceStatus): boolean {
  return !OWED[status] && status !== 'paid';
}
