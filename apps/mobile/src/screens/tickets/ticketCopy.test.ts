import { describe, it, expect } from 'vitest';

import {
  emptyStateCopy,
  hasUnreadReplies,
  emptyStateKind,
  listFooterCopy,
  isBreached,
  isVisibleActivityEntry,
  priorityLabel,
  requesterLabel,
  statusLabel,
  ticketRef,
  visibleActivityCount,
} from './ticketCopy';

describe('statusLabel', () => {
  it('prefers the tenant custom status name', () => {
    expect(statusLabel({ status: 'open', statusName: 'Awaiting parts' })).toBe('Awaiting parts');
  });

  it('falls back to a readable label when the custom name is blank', () => {
    expect(statusLabel({ status: 'on_hold', statusName: '   ' })).toBe('On hold');
    expect(statusLabel({ status: 'on_hold', statusName: null })).toBe('On hold');
  });
});

describe('ticketRef', () => {
  it('uses the internal number when present', () => {
    expect(ticketRef({ internalNumber: '1041' })).toBe('#1041');
  });

  it('does not double-prefix a number that already carries a #', () => {
    expect(ticketRef({ internalNumber: '#1041' })).toBe('#1041');
  });

  it('preserves a non-numeric internal reference verbatim', () => {
    expect(ticketRef({ internalNumber: 'TKT-1041' })).toBe('#TKT-1041');
  });

  it('returns null when the ticket has no internal number, so callers hide the reference', () => {
    // Web precedent: the queue renders nothing when internalNumber is null
    // rather than inventing a reference. A production ticket always has one
    // because the service allocates it on create; only hand-inserted rows
    // (fixtures, the App Review tenant's seed) lack it. No fallback also
    // closes the review-tenant regression where every seeded id started
    // `11110000-...` and an id-derived fallback showed three different
    // tickets as the same "#11110000".
    expect(ticketRef({ internalNumber: null })).toBeNull();
    expect(ticketRef({ internalNumber: '   ' })).toBeNull();
  });
});

describe('isBreached', () => {
  it('is true only when a breach timestamp exists', () => {
    expect(isBreached({ slaBreachedAt: '2026-08-18T00:00:00Z' })).toBe(true);
    expect(isBreached({ slaBreachedAt: null })).toBe(false);
  });
});

describe('priorityLabel', () => {
  it('capitalises for display', () => {
    expect(priorityLabel('urgent')).toBe('Urgent');
    expect(priorityLabel('low')).toBe('Low');
  });
});

it('shows an unread mark only for a positive count', () => {
  expect(hasUnreadReplies({})).toBe(false);
  expect(hasUnreadReplies({ unreadReplies: 0 })).toBe(false);
  expect(hasUnreadReplies({ unreadReplies: 1 })).toBe(true);
});

describe('emptyStateCopy', () => {
  it('describes the selected reply filter before queue and assignee', () => {
    expect(emptyStateCopy('open', 'me', 'unread').title).toBe('No unread replies.');
    expect(emptyStateCopy('closed', 'all', 'waiting').title).toBe('Nothing is waiting for a technician.');
  });

  it('distinguishes "none assigned to you" from "queue is empty"', () => {
    expect(emptyStateCopy('open', 'me').title).toBe('Nothing assigned to you');
    expect(emptyStateCopy('open', 'all').title).toBe('No open tickets');
  });

  it('varies by queue as well as assignee', () => {
    expect(emptyStateCopy('closed', 'me').title).toBe('Nothing closed by you');
    expect(emptyStateCopy('closed', 'all').title).toBe('No closed tickets');
  });
});

describe('emptyStateKind', () => {
  const state = { loaded: true, loading: false, error: null as string | null };
  it('says that it reads while the rows of the chosen filter are not there yet', () => {
    // Between the tap on a filter and the request, nothing is loading yet: that
    // moment must not say "No closed tickets".
    expect(emptyStateKind({ ...state, loaded: false })).toBe('reading');
    expect(emptyStateKind({ ...state, loaded: false, loading: true })).toBe('reading');
    expect(emptyStateKind({ ...state, loading: true })).toBe('reading');
  });

  it('never calls a queue clear that could not be reached', () => {
    expect(emptyStateKind({ loaded: false, loading: false, error: 'boom' })).toBe('error');
    expect(emptyStateKind({ loaded: true, loading: false, error: 'boom' })).toBe('error');
  });

  it('says empty only after an answer', () => {
    expect(emptyStateKind(state)).toBe('empty');
  });
});

describe('listFooterCopy', () => {
  const list = { shown: 50, total: 213, hasMore: true, loadingMore: false, moreFailed: false };
  it('says how many of how many, and offers the rest', () => {
    expect(listFooterCopy(list)).toEqual({ count: 'Showing 50 of 213 tickets', note: null, action: 'Show more' });
  });
  it('says that the next page is on its way', () => {
    expect(listFooterCopy({ ...list, loadingMore: true })).toEqual({
      count: 'Showing 50 of 213 tickets', note: 'Loading more…', action: null,
    });
  });
  it('says that a page failed', () => {
    expect(listFooterCopy({ ...list, moreFailed: true })).toEqual({
      count: 'Showing 50 of 213 tickets', note: 'Could not load more tickets.', action: 'Try again',
    });
  });
  it('is not there when the list is whole', () => {
    expect(listFooterCopy({ ...list, shown: 7, total: 7, hasMore: false })).toBeNull();
  });
});

describe('isVisibleActivityEntry', () => {
  it('renders a system entry that has content', () => {
    expect(isVisibleActivityEntry({ commentType: 'status_change', content: 'Status changed to Open' })).toBe(
      true
    );
  });

  it('skips a system entry with blank content — it carries no information', () => {
    // Live-tenant regression: a system row rendered with NO text on the left,
    // only the "10w ago" timestamp on the right, because `c.content` was
    // interpolated unguarded. Unlike a person's comment (which has an author
    // chip and can legitimately be attachment-only), a system row has
    // nothing else to anchor an empty one — so it should be skipped, not
    // rendered blank.
    expect(isVisibleActivityEntry({ commentType: 'status_change', content: '' })).toBe(false);
    expect(isVisibleActivityEntry({ commentType: 'time_entry', content: '   ' })).toBe(false);
  });

  it('always renders a person comment, even with empty content', () => {
    // Person comments can be legitimately attachment-only, and the render
    // path has its own placeholder/attachment handling — that decision is
    // not this function's job.
    expect(isVisibleActivityEntry({ commentType: undefined, content: '' })).toBe(true);
    expect(isVisibleActivityEntry({ commentType: 'comment', content: '' })).toBe(true);
  });
});

describe('visibleActivityCount', () => {
  it('counts every row the feed actually renders, system rows included', () => {
    const comments = [
      { commentType: 'status_change' as const, content: 'Status changed to Open' },
      { commentType: 'assignment' as const, content: 'Assigned to Dana' },
      { commentType: 'comment' as const, content: 'Looking into it' },
    ];
    expect(visibleActivityCount(comments)).toBe(3);
  });

  it('does not count a system row that will be skipped as blank', () => {
    // The live-tenant regression: the header read "ACTIVITY (1)" over FIVE
    // visible rows (4 system + 1 comment) because the count only tallied
    // non-system comments while the list below also rendered the system
    // rows. The header count must track what's on screen, not a different
    // subset of it.
    const comments = [
      { commentType: 'status_change' as const, content: 'Status changed to Open' },
      { commentType: 'assignment' as const, content: '' }, // skipped by isVisibleActivityEntry
      { commentType: 'comment' as const, content: 'Looking into it' },
    ];
    expect(visibleActivityCount(comments)).toBe(2);
  });
});

// #5367: who the ticket is FOR, on the detail header.
describe('requesterLabel', () => {
  it('prefers the requester name, falls back to the address', () => {
    expect(requesterLabel({ submitterName: 'Jane Doe', submitterEmail: 'jane@acme.test' })).toBe('Jane Doe');
    expect(requesterLabel({ submitterName: null, submitterEmail: 'jane@acme.test' })).toBe('jane@acme.test');
    expect(requesterLabel({ submitterName: '   ', submitterEmail: 'jane@acme.test' })).toBe('jane@acme.test');
  });

  it('is null when the ticket names nobody, so the row is hidden rather than blank', () => {
    expect(requesterLabel({ submitterName: null, submitterEmail: null })).toBeNull();
    expect(requesterLabel({})).toBeNull();
    expect(requesterLabel({ submitterName: '  ', submitterEmail: '  ' })).toBeNull();
  });
});
