import type {
  TicketComment,
  TicketPriority,
  TicketReplyFilter,
  TicketStatus,
  TicketSummary,
} from '../../services/tickets';
// Value import, deliberately from the leaf module rather than services/tickets:
// that module pulls `./api` (expo-secure-store, react-native) and would drag the
// RN runtime into this otherwise node-testable copy module.
import { SYSTEM_COMMENT_TYPES } from '../../services/ticketCommentTypes';
// Import the pure token module rather than the `../../theme` barrel: the barrel
// re-exports `useApprovalTheme`, which imports `useColorScheme` from react-native
// and drags the RN runtime into this otherwise node-testable copy module.
import { palette } from '../../theme/tokens';

/** Human label for a status, preferring the tenant's custom status name. */
export function statusLabel(ticket: Pick<TicketSummary, 'status' | 'statusName'>): string {
  if (ticket.statusName && ticket.statusName.trim()) return ticket.statusName.trim();
  switch (ticket.status) {
    case 'on_hold':
      return 'On hold';
    case 'new':
      return 'New';
    case 'open':
      return 'Open';
    case 'pending':
      return 'Pending';
    case 'resolved':
      return 'Resolved';
    case 'closed':
      return 'Closed';
    default:
      return ticket.status;
  }
}

export function priorityLabel(priority: TicketPriority): string {
  return priority.charAt(0).toUpperCase() + priority.slice(1);
}

export function priorityColor(priority: TicketPriority): string {
  switch (priority) {
    case 'urgent':
      return palette.deny.base;
    case 'high':
      return palette.warning.base;
    case 'normal':
      return palette.brand.soft;
    case 'low':
    default:
      return palette.dark.textLo;
  }
}

/**
 * `#1041` when the ticket has an internal number, else `null` so the caller
 * hides the reference entirely.
 *
 * `internalNumber` (not `ticketNumber`) is the display reference: it is what the
 * web queue renders, and it is a nullable varchar rather than an integer. The
 * service allocates one on every create (`T-YYYY-NNNN`), so a production ticket
 * always has one; only hand-inserted rows (fixtures, a seeded review tenant)
 * lack it. Web renders nothing for those rather than inventing a reference, and
 * so does mobile: an id-derived fallback either collides (seeded ids share a
 * long prefix, so `id.slice(0, 8)` showed three tickets as the same "#11110000")
 * or looks like a real number it is not.
 */
export function ticketRef(ticket: Pick<TicketSummary, 'internalNumber'>): string | null {
  const n = ticket.internalNumber?.trim();
  if (!n) return null;
  return n.startsWith('#') ? n : `#${n}`;
}

export function isBreached(ticket: Pick<TicketSummary, 'slaBreachedAt'>): boolean {
  return Boolean(ticket.slaBreachedAt);
}

/**
 * #5367: who the ticket is FOR, for the detail header.
 *
 * Reads the requester SNAPSHOT (`submitter_name` / `submitter_email`) rather
 * than resolving `requester_contact_id`, because the snapshot is what the API
 * already returns on the ticket read and what the notify worker actually mails
 * — so the header names the person who will receive the public replies. Null
 * when the ticket names nobody, so the caller hides the row instead of
 * rendering "Requester:" with nothing after it.
 */
export function requesterLabel(
  ticket: { submitterName?: string | null; submitterEmail?: string | null }
): string | null {
  const name = ticket.submitterName?.trim();
  if (name) return name;
  const email = ticket.submitterEmail?.trim();
  return email || null;
}

export const replyPushCopy = {
  label: 'A person replies',
  description: 'Push when a person replies to a ticket',
  offline: 'Reconnect to change this setting',
};

export const replyFilterLabels = {
  unread: 'Unread replies',
  waiting: 'Waiting for technician',
} satisfies Record<TicketReplyFilter, string>;

export function hasUnreadReplies(ticket: Pick<TicketSummary, 'unreadReplies'>): boolean {
  return (ticket.unreadReplies ?? 0) > 0;
}

/**
 * Empty-state copy depends on both filters — "no tickets at all" and "none
 * assigned to you" are different situations and a single string reads as a bug
 * when the tech knows the queue is not empty.
 */
export function emptyStateCopy(
  queue: 'open' | 'closed',
  assignee: 'me' | 'all',
  replies?: TicketReplyFilter | null
): { title: string; body: string } {
  if (replies) {
    return {
      title: replies === 'unread' ? 'No unread replies.' : 'Nothing is waiting for a technician.',
      body: `Tap “${replyFilterLabels[replies]}” again to clear this filter.`,
    };
  }
  if (assignee === 'me') {
    return queue === 'open'
      ? { title: 'Nothing assigned to you', body: 'Switch to All to see the rest of the queue.' }
      : { title: 'Nothing closed by you', body: 'Switch to All to see closed tickets.' };
  }
  return queue === 'open'
    ? { title: 'No open tickets', body: 'The open queue is clear.' }
    : { title: 'No closed tickets', body: 'Closed tickets will appear here.' };
}

/**
 * What stands in the place of an empty list.
 *
 * `error` is part of the decision, not just decoration. A rejected fetch leaves
 * `tickets` empty, so a list gated on `loading` alone rendered the error line
 * and the reassuring "The open queue is clear." copy together, in one viewport.
 * `loaded` is too: after a tap on a filter the rows are gone before the request
 * has even begun, and that moment is "reading", not "none".
 */
export function emptyStateKind(state: {
  loaded: boolean;
  loading: boolean;
  error: string | null;
}): 'reading' | 'error' | 'empty' {
  if (state.loading) return 'reading';
  if (state.error) return 'error';
  return state.loaded ? 'empty' : 'reading';
}

/** The end of a list that the server has more of; null when it is whole. */
export function listFooterCopy(list: {
  shown: number;
  total: number;
  hasMore: boolean;
  loadingMore: boolean;
  moreFailed: boolean;
}): { count: string; note: string | null; action: 'Load more' | 'Try again' | null } | null {
  if (!list.hasMore || list.shown === 0) return null;
  const count = `${list.shown} of ${list.total} tickets`;
  if (list.loadingMore) return { count, note: 'Loading more…', action: null };
  if (list.moreFailed) {
    return { count, note: 'The next tickets could not be loaded.', action: 'Try again' };
  }
  return { count, note: null, action: 'Load more' };
}

/**
 * Whether an activity-feed row should be rendered at all.
 *
 * A system entry (status change, assignment, time entry) with blank
 * `content` carries no information: the row has only `content` and a
 * timestamp, no author chip or subject line to anchor it, so an empty one
 * rendered as a lone "10w ago" with nothing to its left — observed live
 * against a real tenant. Skip it rather than render it blank.
 *
 * A person comment always renders, even with empty content: it can
 * legitimately be attachment-only, and its own render branch already has
 * placeholder handling (soft-deleted / attachment-only) — that's not this
 * function's call to make.
 */
export function isVisibleActivityEntry(
  comment: Pick<TicketComment, 'commentType' | 'content'>
): boolean {
  const isSystem = Boolean(comment.commentType && SYSTEM_COMMENT_TYPES.has(comment.commentType));
  if (!isSystem) return true;
  return Boolean(comment.content && comment.content.trim());
}

/**
 * Count of rows the "ACTIVITY" feed actually renders below its header.
 *
 * Must stay in lockstep with `isVisibleActivityEntry` above — the header
 * previously counted only non-system comments while the list below also
 * rendered every system row, so a tenant saw "ACTIVITY (1)" printed over
 * five visible rows (four system rows plus one comment). Counting exactly
 * what's rendered keeps the number honest.
 */
export function visibleActivityCount(
  comments: ReadonlyArray<Pick<TicketComment, 'commentType' | 'content'>>
): number {
  return comments.filter(isVisibleActivityEntry).length;
}
