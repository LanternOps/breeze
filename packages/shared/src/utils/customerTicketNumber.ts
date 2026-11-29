/**
 * The ticket number a customer sees (#12865): the per-partner T-number
 * (`tickets.internal_number`, e.g. T-2026-0003), falling back to the
 * 10-character `tickets.ticket_number` for a ticket that has no T-number.
 *
 * Every customer surface (portal pages, portal approvals, customer email
 * `{{ticket_number}}` and default subjects) goes through this one rule, so the
 * portal, the acknowledgement and the technician read out the same number.
 * Invoices apply the same rule in SQL (`invoiceTicketNumberSql`,
 * apps/api/src/services/invoiceRenderHelpers.ts).
 *
 * T-numbers are a per-partner, per-year sequence, so they are not unique to a
 * customer organization: anything that LOOKS UP a ticket by this number on a
 * customer's behalf must stay scoped to the caller's organization.
 */
export function customerTicketNumber(t: { internalNumber?: string | null; ticketNumber: string }): string;
export function customerTicketNumber(t: { internalNumber?: string | null; ticketNumber?: string | null }): string | null;
export function customerTicketNumber(t: { internalNumber?: string | null; ticketNumber?: string | null }): string | null {
  return t.internalNumber ?? t.ticketNumber ?? null;
}
