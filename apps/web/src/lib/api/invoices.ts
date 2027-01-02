import { fetchWithAuth } from '../../stores/auth';
import { ActionError } from '../runAction';

/** The drafts that hold the work of a refused assembly (409 `WORK_ON_DRAFT`). */
export interface WorkOnDrafts {
  drafts: Array<{ id: string; createdAt: string; currencyCode: string; total: string }>;
  /** Drafts that this person may not open. */
  hidden: number;
  /** So many of the `of` items to invoice are on these drafts; the others are on none. */
  shared: number;
  of: number;
  /** Sent back as `draftsSeen` with "make another one": the server asks again when the drafts are others by then. */
  seen: string;
}
/** `draftsSeen` of a first press: ask before the work goes on a second draft. An older API ignores it. */
export const NO_DRAFTS_SEEN = 'none';
export const WORK_ON_DRAFT = 'WORK_ON_DRAFT';

const detailsOf = (err: unknown) => (err instanceof ActionError ? (err.body as { details?: Record<string, unknown> } | undefined)?.details : undefined);

/** The question that a refused assembly asks, or null when it was refused for something else. */
export function workOnDraftsOf(err: unknown): WorkOnDrafts | null {
  if (!(err instanceof ActionError) || err.code !== WORK_ON_DRAFT) return null;
  const q = detailsOf(err)?.onDrafts as WorkOnDrafts | undefined;
  return q && Array.isArray(q.drafts) && typeof q.seen === 'string' ? q : null;
}

/** Time that an assembly left out. Nothing of it was billed. */
export interface LeftOutEntry {
  timeEntryId: string; ticketId: string | null; description: string;
  /** The timesheet day (`YYYY-MM-DD`). */
  day: string;
  /** Absent while the timer runs. */
  hours?: string;
  /** Present when this person may open the timesheet the entry is on. */
  technicianId?: string; technicianName?: string;
}
/** `count` is of all; `entries` are those that this person may open. */
export interface LeftOutGroup { count: number; entries: LeftOutEntry[] }
export interface LeftOutWork { older: LeftOutGroup; waiting: LeftOutGroup; running: LeftOutGroup }

export const countLeftOut = (work: LeftOutWork | undefined): number => (work ? work.older.count + work.waiting.count + work.running.count : 0);
/** What a refused assembly left out; undefined on an older API. */
export const leftOutOf = (err: unknown): LeftOutWork | undefined => detailsOf(err)?.leftOut as LeftOutWork | undefined;

/** An invoice that bills work of a ticket. */
export interface TicketInvoice {
  id: string; invoiceNumber: string | null; status: string; sentAt: string | null; createdAt: string; issueDate: string | null;
}

/** The drafts and invoices of a ticket; none where this person may not see them or the API is older. Throws when they could not be read. */
export async function readTicketInvoices(ticketId: string): Promise<TicketInvoice[]> {
  const res = await fetchWithAuth(`/tickets/${encodeURIComponent(ticketId)}/invoices`);
  if (res.status === 403 || res.status === 404) return [];
  const data = res.ok ? ((await res.json()) as { data?: unknown } | null)?.data : undefined;
  if (!Array.isArray(data)) throw new Error('unreadable answer');
  return data as TicketInvoice[];
}

/** Which of these drafts hold the billing period of a contract; null when that is not known. */
export async function readDraftsOfContracts(ids: readonly string[]): Promise<string[] | null> {
  try {
    const res = await fetchWithAuth(`/invoices/drafts/of-contracts?ids=${ids.join(',')}`);
    const data = res.ok ? ((await res.json()) as { data?: unknown } | null)?.data : undefined;
    return Array.isArray(data) && data.every((id) => typeof id === 'string') ? data : null;
  } catch {
    return null;
  }
}
